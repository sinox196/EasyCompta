// Agent de traitement : après la lecture d'un document par l'IA, il décide écriture par
// écriture ce qui peut être validé seul et ce qui doit être vu par une personne.
//  - Validé seul : tiers ou libellé déjà classé par le cabinet (règle apprise), paiement
//    qui correspond à une facture ouverte du même tiers, nature claire sans anomalie.
//  - À vérifier : doute sur le document (montants, lisibilité, devise), mouvement de
//    nature inconnue, paiement qui ressemble à une facture d'un autre tiers...
//    avec la question posée et des comptes proposés (historique, factures, IA).
// Le niveau d'autonomie est choisi par l'administrateur du cabinet.

import { query } from './db.js';
import { toMillimes, fromMillimes } from './accounting/money.js';
import { loadPlan } from './accounting/plan.js';
import { resolveAccount, isBankAccountCode } from './accounting/plan-resolve.js';
import { aiConfigured, suggestBankAccounts } from './ai/extract.js';

export const AGENT_LEVELS = {
  propose: { label: 'Proposer seulement', help: 'L\'agent prépare toutes les écritures ; une personne les valide toutes.' },
  prudent: { label: 'Valider ce qui est déjà connu', help: 'Validation automatique des tiers et libellés déjà classés par le cabinet et des paiements de factures identifiés. Le reste est à vérifier.' },
  auto: { label: 'Valider tout ce qui est sûr', help: 'Validation automatique de tout ce qui ne présente aucun doute (recommandé). Seuls les cas douteux sont à vérifier.' },
};

export async function agentSettings(companyId) {
  const { rows } = await query(
    'SELECT cb.agent_level, cb.agent_ai FROM companies c LEFT JOIN cabinets cb ON cb.id = c.cabinet_id WHERE c.id = $1',
    [companyId]
  );
  const r = rows[0] || {};
  return { level: AGENT_LEVELS[r.agent_level] ? r.agent_level : 'auto', ai: r.agent_ai !== false };
}

const STOP = new Set(['sarl', 'suarl', 'ste', 'societe', 'ets', 'vir', 'virement', 'prlv', 'prelevement', 'cheque', 'chq', 'fact', 'facture',
  'recu', 'emis', 'paiement', 'reglement', 'regl', 'ref', 'sur', 'pour', 'des', 'les', 'du', 'de', 'la', 'le', 'en', 'et', 'au', 'aux', 'avoir']);
function words(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z؀-ۿ]+/g, ' ')
    .split(' ')
    .filter((w) => w.length >= 3 && !STOP.has(w));
}
function overlap(a, b) {
  const B = new Set(words(b));
  return words(a).some((w) => B.has(w));
}
function similarity(a, b) {
  const A = new Set(words(a));
  const B = new Set(words(b));
  if (!A.size || !B.size) return 0;
  let n = 0;
  for (const w of A) if (B.has(w)) n++;
  return n / Math.max(A.size, B.size);
}
const fmtDate = (d) => (d ? d.split('-').reverse().join('/') : '');
const isBankLine = (l) => isBankAccountCode(l.account);

// Compte de tiers « générique » (racine 401/411 sans auxiliaire, ou attente 461) :
// le paiement n'est rattaché à aucun fournisseur ou client précis.
function isGeneric(code, plan) {
  if (code.startsWith('461')) return true;
  if (!/^(401|404|411)/.test(code)) return false;
  return !plan.get(code)?.auxiliary;
}

function bankParts(e) {
  if (e.lines.length !== 2) return null;
  const bank = e.lines.find(isBankLine);
  const counter = e.lines.find((l) => !isBankLine(l));
  if (!bank || !counter) return null;
  return { bank, counter, amount: bank.debit || bank.credit, sens: bank.debit > 0 ? 'entree' : 'sortie' };
}

/**
 * Décide du statut de chaque écriture (validated / draft) et prépare la note et les
 * comptes proposés. Modifie les écritures en place.
 * @param {number} companyId
 * @param {object} company
 * @param {{entries:object[], needsReview:boolean, reviewReasons:string[]}} built
 * @param {{ai?:boolean, forceReason?:string, documentId?:number}} opts  ai : appel à l'IA pour les inconnus ;
 *   documentId : document recalculé (ses anciens lettrages ne comptent pas)
 */
export async function runAgent(companyId, company, built, { ai = false, forceReason = '', documentId = null } = {}) {
  const settings = await agentSettings(companyId);
  const plan = await loadPlan(companyId);
  const { entries } = built;
  const docReasons = forceReason ? [forceReason] : built.needsReview ? built.reviewReasons.slice(0, 3) : [];

  for (const e of entries) {
    e.reasons = [...docReasons, ...(e.review || [])];
    e.suggestions = [];
  }

  // 1. Paiements et encaissements : rapprochement avec les factures ouvertes (même montant).
  const bankEntries = entries.filter((e) => e.journal === 'BQ' && e.source !== 'regle' && bankParts(e));
  if (bankEntries.length) {
    const { rows: open } = await query(
      `SELECT l.id, l.account, l.account_label, l.third_party, l.debit, l.credit, e.piece_ref, e.label, to_char(e.entry_date, 'YYYY-MM-DD') AS date
         FROM entry_lines l JOIN entries e ON e.id = l.entry_id
        WHERE e.company_id = $1 AND e.journal IN ('ACH', 'VTE') AND e.opening IS DISTINCT FROM 'auto'
          AND (l.account LIKE '401%' OR l.account LIKE '404%' OR l.account LIKE '411%')
          -- Ouverte : non lettrée, ou lettrée seulement avec les anciennes écritures de ce document.
          AND (l.lettrage IS NULL OR NOT EXISTS (
                SELECT 1 FROM entry_lines l2 JOIN entries e2 ON e2.id = l2.entry_id
                 WHERE l2.lettrage = l.lettrage AND l2.id <> l.id AND e2.document_id IS DISTINCT FROM $2::int))`,
      [companyId, documentId]
    );
    const used = new Set();
    for (const e of bankEntries) {
      const p = bankParts(e);
      if (!isGeneric(p.counter.account, plan)) continue;
      const candidates = open.filter((o) => !used.has(o.id) && (p.sens === 'entree'
        ? o.account.startsWith('411') && toMillimes(o.debit) === p.amount
        : !o.account.startsWith('411') && toMillimes(o.credit) === p.amount));
      if (!candidates.length) continue;
      const text = `${e.label} ${e.partner}`;
      const named = candidates.filter((o) => overlap(text, o.third_party));
      if (named.length === 1) {
        const o = named[0];
        used.add(o.id);
        p.counter.account = o.account;
        p.counter.account_label = o.account_label;
        p.counter.third_party = o.third_party;
        e.source = 'facture';
        e.reasons = e.reasons.filter((r) => !r.includes('461'));
        e.agent_note = `Paiement de « ${o.label} » du ${fmtDate(o.date)} : même montant, même tiers.`;
        continue;
      }
      for (const o of (named.length ? named : candidates).slice(0, 3)) {
        e.suggestions.push({
          account: o.account, account_label: o.account_label, third_party: o.third_party, source: 'facture',
          reason: `Même montant que « ${o.label} » du ${fmtDate(o.date)}`,
        });
      }
      e.reasons.push(candidates.length === 1
        ? `Ce mouvement correspond peut-être à « ${candidates[0].label} » (même montant) : confirmez le tiers.`
        : `${candidates.length} factures ouvertes ont ce montant : choisissez la bonne.`);
    }
  }

  // 2. Mouvements encore inconnus : comptes déjà utilisés pour des libellés semblables.
  const unknown = entries.filter((e) => e.journal === 'BQ' && e.reasons.length && bankParts(e) && bankParts(e).counter.account.startsWith('461'));
  if (unknown.length) {
    const { rows: history } = await query(
      `SELECT e.label, to_char(e.entry_date, 'YYYY-MM-DD') AS date, l.account, l.account_label, l.third_party
         FROM entries e JOIN entry_lines l ON l.entry_id = e.id
        WHERE e.company_id = $1 AND e.journal = 'BQ' AND e.status = 'validated' AND e.document_id IS DISTINCT FROM $2::int
          AND l.account NOT LIKE '532%' AND l.account NOT LIKE '461%'
          -- Caisse ↔ banque : la contrepartie est la caisse, pas le passage par le 58.
          AND NOT (l.account LIKE '58%' AND EXISTS (SELECT 1 FROM entry_lines k WHERE k.entry_id = e.id AND k.account LIKE '54%'))
        ORDER BY e.entry_date DESC LIMIT 3000`,
      [companyId, documentId]
    );
    // Mouvements sûrs du même relevé : « PRLV STEG » déjà reconnu plus haut sert aussi.
    for (const o of entries) {
      const p = o.journal === 'BQ' && !o.reasons.length && bankParts(o);
      if (p && !p.counter.account.startsWith('461')) {
        history.push({ label: o.label, date: o.date, account: p.counter.account, account_label: p.counter.account_label, third_party: p.counter.third_party });
      }
    }
    for (const e of unknown) {
      const scored = new Map();
      for (const h of history) {
        const score = similarity(e.label, h.label);
        if (score < 0.5) continue;
        const prev = scored.get(h.account);
        if (!prev || score > prev.score) scored.set(h.account, { score, h });
      }
      [...scored.values()].sort((a, b) => b.score - a.score).slice(0, 2).forEach(({ h }) => {
        if (e.suggestions.some((s) => s.account === h.account)) return;
        e.suggestions.push({
          account: h.account, account_label: h.account_label, third_party: h.third_party, source: 'historique',
          reason: `Déjà classé ainsi : « ${h.label} » du ${fmtDate(h.date)}`,
        });
      });
    }

    // 3. Toujours sans piste : l'IA propose un compte du plan (un seul appel par relevé).
    const forAI = unknown.filter((e) => !e.suggestions.length).slice(0, 80);
    if (ai && settings.ai && forAI.length && aiConfigured()) {
      try {
        const accounts = [...plan.values()]
          .filter((a) => a.nature !== 'R' && !a.auxiliary && /^[1-7]/.test(a.code) && !isBankAccountCode(a.code))
          .map((a) => ({ code: a.code, label: a.label }));
        const items = forAI.map((e, i) => {
          const p = bankParts(e);
          return { i, date: e.date, label: e.label, partner: e.partner || '', amount: Number(fromMillimes(p.amount)), sens: p.sens };
        });
        const answers = await suggestBankAccounts(company, accounts, items);
        for (const a of answers) {
          const e = forAI[a.i];
          const code = plan.get(String(a.account)) ? String(a.account) : resolveAccount(plan, String(a.account || ''));
          const acc = code && plan.get(code);
          if (!e || !acc || acc.nature === 'R' || code.startsWith('461') || isBankAccountCode(code)) continue;
          e.suggestions.push({ account: acc.code, account_label: acc.label, third_party: '', source: 'ia', reason: String(a.reason || 'Proposé par l\'IA').slice(0, 120) });
        }
      } catch (err) {
        console.error('[agent] suggestions IA indisponibles :', err.message);
      }
    }
  }

  // 4. Décision selon le niveau d'autonomie du cabinet.
  for (const e of entries) {
    if (e.reasons.length) {
      e.status = 'draft';
      e.agent_note = e.reasons.join(' ');
    } else if (settings.level === 'propose') {
      e.status = 'draft';
      e.agent_note = `Écriture préparée par l'agent (${describe(e)}) : le cabinet valide toutes les écritures.`;
    } else if (settings.level === 'prudent' && !['regle', 'facture'].includes(e.source)) {
      e.status = 'draft';
      e.agent_note = `Première fois : compte choisi d'après la nature lue par l'IA (${describe(e)}). Confirmez-le, l'agent s'en souviendra.`;
    } else {
      e.status = 'validated';
      e.agent_note = e.agent_note || `Validée par l'agent : ${describe(e)}.`;
    }
    e.suggestions = e.status === 'draft' ? e.suggestions.slice(0, 4) : [];
  }
  return { settings, drafts: entries.filter((e) => e.status === 'draft').length, total: entries.length };
}

function describe(e) {
  if (e.source === 'regle') return e.journal === 'BQ' ? 'libellé déjà classé par le cabinet' : 'tiers déjà connu du cabinet';
  if (e.source === 'facture') return 'paiement d\'une facture identifiée';
  if (e.journal === 'BQ') {
    const counter = e.lines.find((l) => !isBankLine(l));
    return `nature lue sur le relevé, compte ${counter?.account || ''}`.trim();
  }
  return e.journal === 'VTE' ? 'facture de vente sans anomalie' : 'facture sans anomalie, montants cohérents';
}
