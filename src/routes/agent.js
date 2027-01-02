import { Router } from 'express';
import { query, withTransaction } from '../db.js';
import { requireAuth, loadCompany, requireCabinet, accessSql } from '../auth.js';
import { partnerKey, bankLabelKey } from '../accounting/entries.js';
import { loadPlan, transferAccount, removeTransfer, addTransfer } from '../accounting/plan.js';
import { isBankAccountCode, isCashAccountCode, withoutTransfer } from '../accounting/plan-resolve.js';
import { afterChange } from '../worker.js';
import { syncAccounts } from './entries.js';
import { AGENT_LEVELS } from '../agent.js';

// File « À vérifier » : les écritures que l'agent n'a pas validées seul, avec sa
// question et les comptes qu'il propose. On y répond en un clic, et l'agent apprend.
export const agentRouter = Router();

agentRouter.get('/agent/levels', requireAuth, (req, res) => res.json({ levels: AGENT_LEVELS }));

// Ligne principale d'une écriture, celle dont on choisit le compte : contrepartie de la
// banque, charge d'une facture d'achat, produit d'une facture de vente.
export function mainLine(e, lines) {
  if (e.journal === 'BQ') {
    const two = withoutTransfer(lines);
    return two.length === 2 ? two.find((l) => !isBankAccountCode(l.account)) : null;
  }
  if (e.partner_scope === 'achat') return lines.find((l) => /^[26]/.test(l.account));
  if (e.partner_scope === 'vente') return lines.find((l) => l.account.startsWith('7'));
  return null;
}

agentRouter.get('/companies/:companyId/queue', requireAuth, loadCompany, requireCabinet, async (req, res) => {
  const id = req.company.id;
  // Exercice choisi dans l'application (toutes les années sans paramètre).
  const y = Number(req.query.year);
  const year = Number.isInteger(y) && y >= 1990 && y <= 2100 ? y : null;
  const { rows: entries } = await query(
    `SELECT e.id, e.document_id, e.journal, to_char(e.entry_date, 'YYYY-MM-DD') AS date, e.label, e.partner, e.partner_scope,
            e.agent_note, e.agent_suggestions, d.doc_type, d.original_name
       FROM entries e LEFT JOIN documents d ON d.id = e.document_id
      WHERE e.company_id = $1 AND e.status = 'draft' AND e.opening IS NULL
        AND ($2::int IS NULL OR date_part('year', e.entry_date) = $2)
      ORDER BY e.entry_date, e.id LIMIT 1000`,
    [id, year]
  );
  const { rows: lines } = entries.length
    ? await query(
      'SELECT entry_id, account, account_label, third_party, debit, credit FROM entry_lines WHERE entry_id = ANY($1::int[]) ORDER BY entry_id, line_no',
      [entries.map((e) => e.id)]
    )
    : { rows: [] };
  const byEntry = new Map();
  for (const l of lines) {
    if (!byEntry.has(l.entry_id)) byEntry.set(l.entry_id, []);
    byEntry.get(l.entry_id).push({ ...l, debit: Number(l.debit), credit: Number(l.credit) });
  }
  const items = entries.map((e) => {
    const ls = byEntry.get(e.id) || [];
    const main = mainLine(e, ls);
    const bank = e.journal === 'BQ' ? ls.find((l) => isBankAccountCode(l.account)) : null;
    return {
      id: e.id, document_id: e.document_id, doc_type: e.doc_type, original_name: e.original_name, journal: e.journal,
      date: e.date, label: e.label, partner: e.partner,
      amount: bank ? bank.debit || bank.credit : ls.reduce((a, l) => a + l.debit, 0),
      sens: bank ? (bank.debit > 0 ? 'entree' : 'sortie') : '',
      account: main?.account || '', account_label: main?.account_label || '',
      editable: Boolean(main), lines: ls.length,
      note: e.agent_note || '', suggestions: e.agent_suggestions || [],
      group: e.journal === 'BQ' ? (e.partner ? partnerKey('banque', e.partner) : bankLabelKey(e.label)) : partnerKey(e.partner_scope, e.partner),
    };
  });

  // Les autres dossiers du cabinet avec des écritures à vérifier (pour passer de l'un à l'autre).
  const a = accessSql('c', '$1');
  const { rows: dossiers } = await query(
    `SELECT c.id, c.name, count(e.id)::int AS n FROM companies c
       JOIN entries e ON e.company_id = c.id AND e.status = 'draft' AND e.opening IS NULL
                     AND ($2::int IS NULL OR date_part('year', e.entry_date) = $2)
      WHERE ${a.where} AND ${a.role} <> 'client'
      GROUP BY c.id, c.name ORDER BY n DESC, c.name LIMIT 100`,
    [req.user.id, year]
  );
  // Ce que l'agent a fait sur les écritures de l'exercice (ce mois-ci sans exercice).
  const { rows: stats } = await query(
    `SELECT count(*) FILTER (WHERE status = 'validated' AND validated_by IS NULL)::int AS agent,
            count(*) FILTER (WHERE status = 'validated' AND validated_by IS NOT NULL)::int AS human,
            count(*) FILTER (WHERE status = 'draft')::int AS draft
       FROM entries WHERE company_id = $1 AND document_id IS NOT NULL
        AND (CASE WHEN $2::int IS NULL THEN created_at >= date_trunc('month', now()) ELSE date_part('year', entry_date) = $2 END)`,
    [id, year]
  );
  res.json({ items, dossiers, stats: stats[0] });
});

// Réponses : compte choisi (facultatif) et validation, pour une ou plusieurs écritures.
// Utilisé par la file « À vérifier » et par l'agent du chat (après confirmation).
export class ResolveError extends Error {}

export async function resolveEntries(companyId, userId, raw, { validate = true } = {}) {
  if (!raw.length) throw new ResolveError('Aucune écriture choisie');
  const ids = raw.map((i) => Number(i?.entry_id)).filter(Boolean);
  const { rows: entries } = await query(
    'SELECT id, document_id, journal, label, partner, partner_scope FROM entries WHERE company_id = $1 AND id = ANY($2::int[])',
    [companyId, ids]
  );
  const byId = new Map(entries.map((e) => [e.id, e]));
  const { rows: lines } = await query(
    'SELECT id, entry_id, account, debit, credit FROM entry_lines WHERE entry_id = ANY($1::int[]) ORDER BY entry_id, line_no',
    [ids]
  );
  const linesOf = new Map();
  for (const l of lines) {
    if (!linesOf.has(l.entry_id)) linesOf.set(l.entry_id, []);
    linesOf.get(l.entry_id).push(l);
  }

  const plan = await loadPlan(companyId);
  const accLabels = new Map();
  for (const i of raw) {
    const code = String(i?.account || '').trim();
    if (code && String(i?.account_label || '').trim()) accLabels.set(code, i.account_label);
  }
  const accounts = await syncAccounts(companyId, [...accLabels].map(([account, account_label]) => ({ account, account_label })), plan);

  const steps = [];
  for (const i of raw) {
    const e = byId.get(Number(i?.entry_id));
    if (!e) throw new ResolveError('Écriture introuvable dans ce dossier');
    const step = { e };
    const code = String(i?.account || '').trim();
    if (code) {
      const acc = plan.get(code);
      if (!acc) throw new ResolveError(`Le compte ${code} n'existe pas dans le plan comptable : saisissez son intitulé pour le créer`);
      if (acc.nature === 'R') throw new ResolveError(`Le compte ${code} est un compte de regroupement : choisissez un compte de détail`);
      const main = mainLine(e, linesOf.get(e.id) || []);
      if (!main) throw new ResolveError(`« ${e.label} » a plusieurs lignes : modifiez-la dans le document`);
      step.main = main;
      step.acc = acc;
      step.third_party = i.third_party === undefined ? undefined : String(i.third_party || '').slice(0, 200);
      // Paiement rattaché à une facture précise : pas de règle (« VIR RECU REF » n'est pas toujours ce client).
      step.learn = i.learn !== false;
    }
    steps.push(step);
  }

  const transfer = steps.some((s) => isCashAccountCode(s.acc?.code)) ? await transferAccount(companyId, plan) : null;
  const docs = new Set();
  await withTransaction(async (client) => {
    for (const { e, main, acc, third_party: tp, learn } of steps) {
      if (e.document_id) docs.add(e.document_id);
      if (acc && main.account !== acc.code) {
        await client.query(
          `UPDATE entry_lines SET lettrage = NULL WHERE lettrage IN (SELECT lettrage FROM entry_lines WHERE entry_id = $1 AND lettrage IS NOT NULL)`,
          [e.id]
        );
        await removeTransfer(client, e.id);
        await client.query('UPDATE entry_lines SET account = $2, account_label = $3, third_party = COALESCE($4, third_party) WHERE id = $1', [main.id, acc.code, acc.label, tp ?? null]);
      }
      if (isCashAccountCode(acc?.code)) await addTransfer(client, e.id, transfer);
      if (acc && learn) {
        // L'agent apprend : même tiers ou même libellé de relevé -> ce compte la prochaine fois.
        const key = e.journal === 'BQ' ? (e.partner ? partnerKey('banque', e.partner) : bankLabelKey(e.label)) : partnerKey(e.partner_scope, e.partner);
        if (key) {
          await client.query(
            `INSERT INTO partner_rules (company_id, partner_key, account, account_label) VALUES ($1, $2, $3, $4)
             ON CONFLICT (company_id, partner_key) DO UPDATE SET account = EXCLUDED.account, account_label = EXCLUDED.account_label, updated_at = now()`,
            [companyId, key, acc.code, acc.label]
          );
        }
      }
      if (validate) {
        await client.query(
          `UPDATE entries SET status = 'validated', validated_by = $2, validated_at = now(), agent_suggestions = NULL WHERE id = $1`,
          [e.id, userId]
        );
      }
    }
    for (const docId of docs) {
      const { rows } = await client.query(`SELECT count(*)::int AS n FROM entries WHERE document_id = $1 AND status = 'draft'`, [docId]);
      await client.query(`UPDATE documents SET status = $2 WHERE id = $1 AND status IN ('review', 'done')`, [docId, rows[0].n ? 'review' : 'done']);
    }
  });
  await afterChange(companyId);
  return { updated: steps.filter((s) => s.acc).length, validated: validate ? steps.length : 0, accounts };
}

agentRouter.post('/companies/:companyId/queue/resolve', requireAuth, loadCompany, requireCabinet, async (req, res) => {
  const raw = Array.isArray(req.body?.items) ? req.body.items.slice(0, 2000) : [];
  try {
    res.json(await resolveEntries(req.company.id, req.user.id, raw, { validate: req.body?.validate !== false }));
  } catch (err) {
    if (err instanceof ResolveError) return res.status(400).json({ error: err.message });
    throw err;
  }
});
