import { Router } from 'express';
import { balanceAmounts, filterBalance, filterEntries, filterLedger, ledgerGroups } from '../../public/books.js';
import { booksPdf } from '../accounting/books-pdf.js';
import { query, withTransaction } from '../db.js';
import { requireAuth, loadCompany, accessSql, canWrite, READ_ONLY } from '../auth.js';
import { sendWorkbook, axeaneLedgerWorkbook, safeFilename } from '../xlsx-export.js';
import { entriesWithLines } from './documents.js';
import { DECLARABLE, TAX_LINE, SETTLEMENT } from './declaration.js';
import { toMillimes, fromMillimes } from '../accounting/money.js';
import { partnerKey } from '../accounting/entries.js';
import { afterChange } from '../worker.js';
import { loadPlan, transferAccount } from '../accounting/plan.js';
import { isAuxiliary, isBankAccountCode, isCashAccountCode, throughTransfer, withoutTransfer } from '../accounting/plan-resolve.js';
import { openingFilter } from '../accounting/opening.js';
import { lettrageLetters } from '../accounting/automation.js';
import { ACCOUNTS, JOURNALS, DOC_TYPES, EXPENSE_CATEGORIES, BANK_CATEGORIES, accountLabel } from '../accounting/plan-comptable.js';

export const entriesRouter = Router();

entriesRouter.get('/plan-comptable', (req, res) => {
  res.json({ accounts: ACCOUNTS, journals: JOURNALS, doc_types: DOC_TYPES, expense_categories: EXPENSE_CATEGORIES, bank_categories: BANK_CATEGORIES });
});

entriesRouter.use(requireAuth);

// opening : n'inclure les à-nouveaux que s'ils ouvrent la période (voir opening.js),
// pour les soldes (balance, grand livre). Le journal, lui, liste toutes les écritures.
function periodFilter(req, params, alias = 'e', { opening = false } = {}) {
  let sql = '';
  let fromRef = null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '')) {
    params.push(req.query.from);
    fromRef = `$${params.length}::date`;
    sql += ` AND ${alias}.entry_date >= $${params.length}`;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.to || '')) {
    params.push(req.query.to);
    sql += ` AND ${alias}.entry_date <= $${params.length}`;
  }
  if (req.query.status === 'validated' || req.query.status === 'draft') {
    params.push(req.query.status);
    sql += ` AND ${alias}.status = $${params.length}`;
  }
  if (opening) sql += ` AND ${openingFilter(alias, fromRef)}`;
  return sql;
}

function journalFilter(req, params, opts) {
  const where = 'e.company_id = $1' + periodFilter(req, params, 'e', opts);
  const journal = req.query.journal;
  if (journal === 'saisie') return where + " AND e.journal NOT IN ('BQ','AN') AND e.opening IS NULL";
  if (!Object.hasOwn(JOURNALS, journal)) return where;
  params.push(journal);
  return where + ` AND e.journal = $${params.length}`;
}

entriesRouter.get('/companies/:companyId/entries', loadCompany, async (req, res) => {
  const params = [req.company.id];
  const where = journalFilter(req, params);
  const { rows: all } = await query('SELECT count(*)::int AS n FROM entries WHERE company_id = $1', [req.company.id]);
  res.json({ entries: await entriesWithLines(where, params), total_all: all[0].n });
});

// Plan comptable depuis l'écriture : un compte inconnu saisi avec son intitulé est
// créé, et l'intitulé modifié d'un compte existant est enregistré dans le plan
// (toutes les écritures de ce compte prennent le nouvel intitulé).
export async function syncAccounts(companyId, rawLines, plan) {
  if (!Array.isArray(rawLines)) return { created: [], renamed: [] };
  const created = [];
  const renamed = [];
  for (const l of rawLines) {
    const code = String(l?.account || '').trim();
    const label = String(l?.account_label || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!/^\d{2,10}$/.test(code) || !label) continue;
    const acc = plan.get(code);
    if (!acc) {
      if (!/^[1-7]\d{3,9}$/.test(code)) continue;
      await query(
        `INSERT INTO accounts (company_id, code, label, nature, sens, auxiliary) VALUES ($1, $2, $3, 'C', '', $4) ON CONFLICT DO NOTHING`,
        [companyId, code, label, isAuxiliary(code)]
      );
      plan.set(code, { code, label, nature: 'C', sens: '', auxiliary: isAuxiliary(code) });
      created.push(code);
    } else if (acc.nature !== 'R' && acc.label !== label) {
      await query('UPDATE accounts SET label = $3 WHERE company_id = $1 AND code = $2', [companyId, code, label]);
      await query(
        `UPDATE entry_lines l SET account_label = $3 FROM entries e WHERE e.id = l.entry_id AND e.company_id = $1 AND l.account = $2`,
        [companyId, code, label]
      );
      acc.label = label;
      renamed.push(code);
    }
  }
  return { created, renamed };
}

function validateLines(rawLines, plan) {
  if (!Array.isArray(rawLines) || rawLines.length < 2) return { error: 'Une écriture a au moins 2 lignes' };
  const lines = [];
  for (const l of rawLines) {
    const account = String(l.account || '').trim();
    if (!/^\d{2,10}$/.test(account)) return { error: `Compte invalide : "${account}"` };
    const acc = plan.get(account);
    if (!acc) return { error: `Le compte ${account} n'existe pas dans le plan comptable : saisissez son intitulé sous le numéro pour le créer, ou choisissez un compte proposé.` };
    if (acc.nature === 'R') return { error: `Le compte ${account} (${acc.label}) est un compte de regroupement : choisissez un compte de détail (8 chiffres).` };
    l.account_label = acc.label;
    const debit = toMillimes(l.debit);
    const credit = toMillimes(l.credit);
    if (debit < 0 || credit < 0) return { error: 'Montants négatifs interdits' };
    if (debit === 0 && credit === 0) continue;
    lines.push({
      account,
      account_label: String(l.account_label || accountLabel(account) || '').slice(0, 200),
      label: String(l.label || '').slice(0, 250),
      third_party: String(l.third_party || '').slice(0, 200),
      debit,
      credit,
    });
  }
  const d = lines.reduce((a, l) => a + l.debit, 0);
  const c = lines.reduce((a, l) => a + l.credit, 0);
  if (d !== c) return { error: `Écriture déséquilibrée : débit ${fromMillimes(d)} ≠ crédit ${fromMillimes(c)}` };
  if (d === 0) return { error: 'Écriture vide' };
  return { lines };
}

// Mouvement entre la caisse et la banque : toujours par le compte 58 (sauf à-nouveaux).
async function viaTransfer(companyId, plan, lines, journal) {
  if (journal === 'AN' || !lines.some((l) => isCashAccountCode(l.account)) || !lines.some((l) => isBankAccountCode(l.account))) return lines;
  // Montant modifié : les deux lignes 58 déjà là suivent (même compte 58, s'il a été choisi).
  const old = lines.find((l) => l.account.startsWith('58'));
  const next = throughTransfer(withoutTransfer(lines), old ? { code: old.account, label: old.account_label } : await transferAccount(companyId, plan));
  const sum58 = (list) => list.reduce((a, l) => a + (l.account.startsWith('58') ? l.debit : 0), 0);
  return sum58(next) === sum58(lines) ? lines : next;
}

async function writeLines(client, entryId, lines) {
  await client.query('DELETE FROM entry_lines WHERE entry_id = $1', [entryId]);
  let n = 0;
  for (const l of lines) {
    await client.query(
      `INSERT INTO entry_lines (entry_id, line_no, account, account_label, label, third_party, debit, credit)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [entryId, n++, l.account, l.account_label, l.label, l.third_party, fromMillimes(l.debit), fromMillimes(l.credit)]
    );
  }
}

// Compte "principal" d'une écriture, celui qu'on mémorise pour le tiers.
function mainLine(scope, lines) {
  if (scope === 'achat') return lines.find((l) => l.debit > 0 && /^[26]/.test(l.account)) || lines.find((l) => l.credit > 0 && /^[26]/.test(l.account));
  if (scope === 'vente') return lines.find((l) => l.credit > 0 && l.account.startsWith('7')) || lines.find((l) => l.debit > 0 && l.account.startsWith('7'));
  if (scope === 'banque') return withoutTransfer(lines).find((l) => !isBankAccountCode(l.account));
  return null;
}

async function loadEntry(req, res, next) {
  const access = accessSql('c', '$2');
  const { rows } = await query(
    `SELECT e.*, ${access.level} AS access_level FROM entries e JOIN companies c ON c.id = e.company_id
      WHERE e.id = $1 AND ${access.where} AND ${access.role} <> 'client'`,
    [Number(req.params.id), req.user.id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Écriture introuvable' });
  if (!canWrite(rows[0].access_level, req.method)) return res.status(403).json({ error: READ_ONLY });
  req.entry = rows[0];
  next();
}

// Date réelle (refuse le 31/02, etc.).
const isDate = (v) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v || '')) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};
const SAME_GROUP = `(journal = $2 AND to_char(entry_date, 'YYYY-MM') = to_char(COALESCE($3::date, entry_date), 'YYYY-MM'))`;

// Une écriture avec ses lignes (ouverture depuis le grand livre).
entriesRouter.get('/entries/:id', loadEntry, async (req, res) => {
  const [entry] = await entriesWithLines('e.id = $1', [req.entry.id]);
  res.json({ entry });
});

entriesRouter.put('/entries/:id', loadEntry, async (req, res) => {
  const plan = await loadPlan(req.entry.company_id);
  const accounts = await syncAccounts(req.entry.company_id, req.body?.lines, plan);
  const { lines: typed, error } = validateLines(req.body?.lines, plan);
  if (error) return res.status(400).json({ error, accounts });
  if (req.body?.entry_date && !isDate(req.body.entry_date)) return res.status(400).json({ error: 'Date invalide : vérifiez le jour et le mois.' });
  const date = isDate(req.body?.entry_date) ? req.body.entry_date : null;
  const journal = JOURNALS[req.body?.journal] ? req.body.journal : req.entry.journal;
  const lines = await viaTransfer(req.entry.company_id, plan, typed, journal);
  const status = req.body?.validate ? 'validated' : req.entry.status;
  const human = Boolean(req.body?.validate);

  await withTransaction(async (client) => {
    await client.query(
      `UPDATE entries SET journal = $2, entry_date = COALESCE($3::date, entry_date), label = $4, status = $6,
              validated_by = CASE WHEN $7 THEN $8::int ELSE validated_by END, validated_at = CASE WHEN $7 THEN now() ELSE validated_at END,
              -- Autre journal ou autre mois : nouveau Mvt (et nouvelle référence si c'était celle par défaut).
              mvt = CASE WHEN ${SAME_GROUP} THEN mvt END,
              piece_ref = CASE WHEN ${SAME_GROUP} THEN (CASE WHEN $5 = '' AND mvt IS NOT NULL THEN date_part('month', entry_date)::int || '-' || mvt ELSE $5 END)
                               WHEN $5 = date_part('month', entry_date)::int || '-' || mvt THEN '' ELSE $5 END
        WHERE id = $1`,
      [req.entry.id, journal, date, String(req.body?.label ?? req.entry.label).slice(0, 250), String(req.body?.piece_ref ?? req.entry.piece_ref).trim().slice(0, 100), status, human, req.user.id]
    );
    // Une écriture modifiée doit être re-lettrée : on libère ses codes et ceux de ses partenaires.
    await client.query(
      `UPDATE entry_lines SET lettrage = NULL WHERE lettrage IN
         (SELECT lettrage FROM entry_lines WHERE entry_id = $1 AND lettrage IS NOT NULL)`,
      [req.entry.id]
    );
    await writeLines(client, req.entry.id, lines);

    // Apprentissage : le compte choisi par l'utilisateur pour ce tiers sera
    // réutilisé automatiquement pour ses prochains documents.
    const key = partnerKey(req.entry.partner_scope, req.entry.partner);
    const main = key ? mainLine(req.entry.partner_scope, lines) : null;
    if (main) {
      await client.query(
        `INSERT INTO partner_rules (company_id, partner_key, account, account_label) VALUES ($1, $2, $3, $4)
         ON CONFLICT (company_id, partner_key) DO UPDATE SET account = EXCLUDED.account, account_label = EXCLUDED.account_label, updated_at = now()`,
        [req.entry.company_id, key, main.account, main.account_label]
      );
    }

    if (req.entry.document_id) {
      const { rows } = await client.query(
        `SELECT count(*)::int AS drafts FROM entries WHERE document_id = $1 AND status = 'draft'`,
        [req.entry.document_id]
      );
      if (rows[0].drafts === 0) {
        await client.query(`UPDATE documents SET status = 'done' WHERE id = $1 AND status = 'review'`, [req.entry.document_id]);
      }
    }
  });
  await afterChange(req.entry.company_id);
  const [entry] = await entriesWithLines('e.id = $1', [req.entry.id]);
  res.json({ entry, accounts });
});

// Modification en masse des écritures choisies : remplacer un compte, ou ajouter une ligne
// (ex. droit de timbre 1 DT) équilibrée sur une ligne existante (tiers, banque…).
// preview = true : rien n'est enregistré, on renvoie ce qui serait fait.
entriesRouter.post('/companies/:companyId/entries/bulk', loadCompany, async (req, res) => {
  const companyId = req.company.id;
  const b = req.body || {};
  const ids = [...new Set((Array.isArray(b.entry_ids) ? b.entry_ids : []).map(Number).filter(Number.isInteger))];
  if (!ids.length) return res.status(400).json({ error: 'Choisissez au moins une écriture.' });
  if (ids.length > 5000) return res.status(400).json({ error: 'Trop d\'écritures à la fois (5 000 au plus).' });
  if (!['replace_account', 'add_line'].includes(b.action)) return res.status(400).json({ error: 'Action inconnue.' });

  const plan = await loadPlan(companyId);
  const target = String(b.account || '').trim();
  if (!b.preview) await syncAccounts(companyId, [{ account: target, account_label: b.account_label }], plan);
  const acc = plan.get(target);
  if (!acc && !(b.preview && /^[1-7]\d{3,9}$/.test(target) && String(b.account_label || '').trim())) {
    return res.status(400).json({ error: `Le compte ${target || '?'} n'existe pas dans le plan comptable : saisissez son intitulé pour le créer.` });
  }
  if (acc?.nature === 'R') return res.status(400).json({ error: `Le compte ${target} est un compte de regroupement : choisissez un compte de détail.` });
  const targetLabel = acc?.label || String(b.account_label || '').trim();

  let from = '', amount = 0, side = 'D', prefix = '';
  if (b.action === 'replace_account') {
    from = String(b.from || '').trim();
    if (!/^\d{2,10}$/.test(from)) return res.status(400).json({ error: 'Compte à remplacer invalide.' });
    if (from === target) return res.status(400).json({ error: 'Le nouveau compte est le même que l\'ancien.' });
  } else {
    amount = toMillimes(b.amount);
    if (!(amount > 0)) return res.status(400).json({ error: 'Montant invalide.' });
    side = b.side === 'C' ? 'C' : 'D';
    prefix = String(b.balance_prefix || '').trim();
    if (!/^\d{1,10}$/.test(prefix)) return res.status(400).json({ error: 'Compte d\'équilibre invalide.' });
  }

  // Lignes précises choisies (fenêtre « même changement ») : seules celles-ci sont touchées.
  const lineSet = Array.isArray(b.line_ids) && b.line_ids.length ? new Set(b.line_ids.map(Number)) : null;
  const entries = await entriesWithLines('e.company_id = $1 AND e.id = ANY($2::int[])', [companyId, ids]);
  const changes = [];
  const skipped = [];
  for (const e of entries) {
    const stored = e.lines.map((l) => ({ id: l.id, account: l.account, account_label: l.account_label, label: l.label, third_party: l.third_party, debit: toMillimes(l.debit), credit: toMillimes(l.credit) }));
    const lines = from.startsWith('58') ? stored : withoutTransfer(stored);
    if (b.action === 'replace_account') {
      const hit = lines.filter((l) => l.account === from && (!lineSet || lineSet.has(l.id)));
      if (!hit.length) { skipped.push({ id: e.id, reason: `pas de compte ${from}` }); continue; }
      hit.forEach((l) => { l.account = target; l.account_label = targetLabel; });
    } else {
      if (b.skip_if_present && lines.some((l) => l.account === target)) { skipped.push({ id: e.id, reason: `compte ${target} déjà présent` }); continue; }
      // Ligne d'équilibre : même préfixe, du côté opposé à la nouvelle ligne.
      const bal = lines.find((l) => l.account.startsWith(prefix) && (!lineSet || lineSet.has(l.id)) && (side === 'D' ? l.credit > 0 : l.debit > 0));
      if (!bal) { skipped.push({ id: e.id, reason: `pas de ligne ${prefix}… au ${side === 'D' ? 'crédit' : 'débit'}` }); continue; }
      if (side === 'D') bal.credit += amount; else bal.debit += amount;
      const line = { account: target, account_label: targetLabel, label: String(b.label || targetLabel).slice(0, 250), third_party: '', debit: side === 'D' ? amount : 0, credit: side === 'C' ? amount : 0 };
      // Rangée avec les autres lignes du même côté.
      let at = -1;
      lines.forEach((l, i) => { if (side === 'D' ? l.debit > 0 : l.credit > 0) at = i; });
      lines.splice(at + 1, 0, line);
    }
    changes.push({ id: e.id, lines, journal: e.journal });
  }

  if (!b.preview && changes.length) {
    for (const ch of changes) ch.lines = await viaTransfer(companyId, plan, ch.lines, ch.journal);
    await withTransaction(async (client) => {
      for (const ch of changes) {
        const { lines, error } = validateLines(ch.lines.map(({ id, ...l }) => ({ ...l, debit: fromMillimes(l.debit), credit: fromMillimes(l.credit) })), plan);
        if (error) throw Object.assign(new Error(`Écriture ${ch.id} : ${error}`), { status: 400 });
        await client.query(
          `UPDATE entry_lines SET lettrage = NULL WHERE lettrage IN
             (SELECT lettrage FROM entry_lines WHERE entry_id = $1 AND lettrage IS NOT NULL)`,
          [ch.id]
        );
        await writeLines(client, ch.id, lines);
      }
    }).catch((err) => { if (err.status === 400) { res.status(400).json({ error: err.message }); return 'sent'; } throw err; });
    if (res.headersSent) return;
    await afterChange(companyId);
  }
  res.json({ changed: changes.length, skipped, preview: Boolean(b.preview) });
});

entriesRouter.post('/companies/:companyId/entries', loadCompany, async (req, res) => {
  const plan = await loadPlan(req.company.id);
  const accounts = await syncAccounts(req.company.id, req.body?.lines, plan);
  const { lines: typed, error } = validateLines(req.body?.lines, plan);
  if (error) return res.status(400).json({ error, accounts });
  if (req.body?.entry_date && !isDate(req.body.entry_date)) return res.status(400).json({ error: 'Date invalide : vérifiez le jour et le mois.' });
  const date = isDate(req.body?.entry_date) ? req.body.entry_date : new Date().toISOString().slice(0, 10);
  const journal = JOURNALS[req.body?.journal] ? req.body.journal : 'OD';
  const lines = await viaTransfer(req.company.id, plan, typed, journal);
  // Saisie à la main depuis la page d'un document (l'IA n'a pas su le lire ou le
  // comprendre) : l'écriture est rattachée au document, qui passe en « traité ».
  let docId = null;
  if (req.body?.document_id != null) {
    const { rows: [doc] } = await query('SELECT id, status FROM documents WHERE id = $1 AND company_id = $2', [Number(req.body.document_id) || 0, req.company.id]);
    if (!doc) return res.status(400).json({ error: 'Document introuvable dans ce dossier.' });
    if (doc.status === 'processing') return res.status(409).json({ error: 'L\'IA lit encore ce document : attendez la fin de la lecture.' });
    docId = doc.id;
  }
  const id = await withTransaction(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO entries (company_id, journal, entry_date, piece_ref, label, status, opening, validated_by, validated_at, document_id)
       VALUES ($1, $2, $3, $4, $5, 'validated', $6, $7, now(), $8) RETURNING id`,
      [req.company.id, journal, date, String(req.body?.piece_ref || '').trim().slice(0, 100), String(req.body?.label || '').slice(0, 250), journal === 'AN' ? 'manual' : null, req.user.id, docId]
    );
    await writeLines(client, rows[0].id, lines);
    if (docId) {
      await client.query(
        `UPDATE documents SET status = 'done', error = NULL, retry_after = NULL WHERE id = $1 AND status IN ('error', 'pending')`,
        [docId]
      );
    }
    return rows[0].id;
  });
  await afterChange(req.company.id);
  const [entry] = await entriesWithLines('e.id = $1', [id]);
  res.json({ entry, accounts });
});

// --- Écritures modèles -------------------------------------------------------
// Comptes, libellés et sens (débit / crédit) sans montants : on les rappelle dans la saisie
// manuelle et on ne tape que les montants. Visibles par tous les utilisateurs du dossier ;
// un modèle « commun » est proposé dans tous les dossiers du cabinet.

function cleanTemplate(body) {
  const name = String(body?.name || '').trim().slice(0, 120);
  if (!name) return { error: 'Donnez un nom au modèle.' };
  const lines = (Array.isArray(body?.lines) ? body.lines : []).slice(0, 60).map((l) => ({
    account: String(l?.account || '').trim().slice(0, 10),
    account_label: String(l?.account_label || '').trim().slice(0, 200),
    label: String(l?.label || '').slice(0, 250),
    side: l?.side === 'C' ? 'C' : l?.side === 'D' ? 'D' : '',
  })).filter((l) => /^\d{2,10}$/.test(l.account));
  if (lines.length < 2) return { error: 'Un modèle a au moins 2 lignes avec un compte.' };
  return {
    name, lines,
    journal: JOURNALS[body?.journal] ? body.journal : 'OD',
    label: String(body?.label || '').slice(0, 250),
  };
}

const TEMPLATE_VISIBLE = '(t.company_id = $1 OR (t.company_id IS NULL AND t.cabinet_id IS NOT NULL AND t.cabinet_id = $2))';

async function visibleTemplate(company, id) {
  const { rows } = await query(`SELECT t.* FROM entry_templates t WHERE t.id = $3 AND ${TEMPLATE_VISIBLE}`, [company.id, company.cabinet_id, Number(id) || 0]);
  return rows[0] || null;
}

entriesRouter.get('/companies/:companyId/entry-templates', loadCompany, async (req, res) => {
  const { rows } = await query(
    `SELECT t.id, t.name, t.journal, t.label, t.lines, t.use_count, t.last_used_at, t.created_at, t.updated_at,
            (t.company_id IS NULL) AS shared, u.name AS created_by_name
       FROM entry_templates t LEFT JOIN users u ON u.id = t.created_by
      WHERE ${TEMPLATE_VISIBLE}
      ORDER BY t.use_count DESC, t.last_used_at DESC NULLS LAST, t.name`,
    [req.company.id, req.company.cabinet_id]
  );
  res.json({ templates: rows, can_share: Boolean(req.company.cabinet_id) });
});

entriesRouter.post('/companies/:companyId/entry-templates', loadCompany, async (req, res) => {
  const t = cleanTemplate(req.body);
  if (t.error) return res.status(400).json({ error: t.error });
  const shared = Boolean(req.body?.shared) && Boolean(req.company.cabinet_id);
  const { rows } = await query(
    `INSERT INTO entry_templates (cabinet_id, company_id, name, journal, label, lines, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [req.company.cabinet_id, shared ? null : req.company.id, t.name, t.journal, t.label, JSON.stringify(t.lines), req.user.id]
  );
  res.json({ ok: true, id: rows[0].id });
});

entriesRouter.put('/companies/:companyId/entry-templates/:id', loadCompany, async (req, res) => {
  const cur = await visibleTemplate(req.company, req.params.id);
  if (!cur) return res.status(404).json({ error: 'Modèle introuvable' });
  const t = cleanTemplate({ ...cur, ...req.body, lines: req.body?.lines ?? cur.lines });
  if (t.error) return res.status(400).json({ error: t.error });
  const shared = req.body?.shared === undefined ? cur.company_id === null : Boolean(req.body.shared) && Boolean(req.company.cabinet_id);
  await query(
    `UPDATE entry_templates SET name = $2, journal = $3, label = $4, lines = $5, company_id = $6, updated_at = now() WHERE id = $1`,
    [cur.id, t.name, t.journal, t.label, JSON.stringify(t.lines), shared ? null : (cur.company_id ?? req.company.id)]
  );
  res.json({ ok: true });
});

entriesRouter.post('/companies/:companyId/entry-templates/:id/used', loadCompany, async (req, res) => {
  const cur = await visibleTemplate(req.company, req.params.id);
  if (!cur) return res.status(404).json({ error: 'Modèle introuvable' });
  await query('UPDATE entry_templates SET use_count = use_count + 1, last_used_at = now() WHERE id = $1', [cur.id]);
  res.json({ ok: true });
});

entriesRouter.delete('/companies/:companyId/entry-templates/:id', loadCompany, async (req, res) => {
  const cur = await visibleTemplate(req.company, req.params.id);
  if (!cur) return res.status(404).json({ error: 'Modèle introuvable' });
  await query('DELETE FROM entry_templates WHERE id = $1', [cur.id]);
  res.json({ ok: true });
});

entriesRouter.delete('/entries/:id', loadEntry, async (req, res) => {
  await query('DELETE FROM entries WHERE id = $1', [req.entry.id]);
  await afterChange(req.entry.company_id);
  res.json({ ok: true });
});

// --- États ------------------------------------------------------------------

entriesRouter.get('/companies/:companyId/stats', loadCompany, async (req, res) => {
  const { rows: docs } = await query(
    `SELECT status, count(*)::int AS n FROM documents WHERE company_id = $1 GROUP BY status`,
    [req.company.id]
  );
  const { rows: totals } = await query(
    `SELECT
        COALESCE(sum(CASE WHEN l.account LIKE '6%' THEN l.debit - l.credit END), 0) AS charges,
        COALESCE(sum(CASE WHEN l.account LIKE '7%' THEN l.credit - l.debit END), 0) AS produits,
        COALESCE(sum(CASE WHEN l.account ~ '^53[2-9]' THEN l.debit - l.credit END), 0) AS banque,
        COALESCE(sum(CASE WHEN l.account ~ '^53[2-9]' THEN l.debit END), 0) AS banque_debit,
        COALESCE(sum(CASE WHEN l.account ~ '^53[2-9]' THEN l.credit END), 0) AS banque_credit,
        count(DISTINCT e.id)::int AS entries
       FROM entries e JOIN entry_lines l ON l.entry_id = e.id
      WHERE e.company_id = $1 AND e.journal <> 'AN' AND date_part('year', e.entry_date) = $2`,
    [req.company.id, Number(req.query.year) || new Date().getFullYear()]
  );
  res.json({ documents: Object.fromEntries(docs.map((d) => [d.status, d.n])), totals: totals[0] });
});

// Un compte auxiliaire dédié garde son intitulé du plan. Sur un collectif,
// ventiler par tiers, y compris les mouvements sans tiers renseigné.
function bookScope(req, params) {
  let where = journalFilter(req, params, { opening: true });
  const aux = ['all', 'clients', 'suppliers'].includes(req.query.aux);
  if (aux) {
    where += req.query.aux === 'clients' ? " AND l.account LIKE '41%'"
      : req.query.aux === 'suppliers' ? " AND l.account LIKE '40%'" : " AND (l.account LIKE '40%' OR l.account LIKE '41%' OR a.auxiliary)";
  }
  const party = aux ? `CASE WHEN a.auxiliary THEN a.label ELSE
    COALESCE(NULLIF(trim(l.third_party), ''), NULLIF(trim(e.partner), ''), 'Tiers non renseigné') END` : 'NULL::text';
  if (aux && req.query.party) {
    params.push(String(req.query.party));
    where += ` AND (${party}) = $${params.length}`;
  }
  return { where, party };
}

async function balanceRows(req) {
  const params = [req.company.id];
  const { where, party } = bookScope(req, params);
  const { rows } = await query(
    `SELECT l.account, COALESCE(max(a.label), max(l.account_label)) AS account_label, ${party} AS party,
            sum(l.debit) AS debit, sum(l.credit) AS credit
       FROM entries e JOIN entry_lines l ON l.entry_id = e.id
       LEFT JOIN accounts a ON a.company_id = e.company_id AND a.code = l.account
      WHERE ${where}
      GROUP BY l.account, 3 ORDER BY l.account, 3`,
    params
  );
  return rows.map(a => balanceAmounts({ ...a, label: a.party || a.account_label || accountLabel(a.account) || '' }));
}

entriesRouter.get('/companies/:companyId/balance', loadCompany, async (req, res) => {
  res.json({ accounts: await balanceRows(req) });
});

async function ledgerLines(req) {
  const account = String(req.query.account || '');
  const params = [req.company.id, `${account}%`];
  const { where, party } = bookScope(req, params);
  const { rows } = await query(
    `SELECT e.id AS entry_id, to_char(e.entry_date, 'YYYY-MM-DD') AS entry_date, e.journal, e.mvt, e.piece_ref, e.document_id,
            l.id AS line_id, l.line_no, l.account, COALESCE(a.label, l.account_label) AS account_label, ${party} AS party,
            COALESCE(NULLIF(l.label, ''), e.label) AS label, l.third_party, l.debit, l.credit, l.lettrage
       FROM entries e JOIN entry_lines l ON l.entry_id = e.id
       LEFT JOIN accounts a ON a.company_id = e.company_id AND a.code = l.account
      WHERE ${where} AND l.account LIKE $2
      ORDER BY l.account, party, e.entry_date, e.mvt NULLS LAST, e.id, l.line_no`,
    params
  );
  for (const row of rows) row.account_label ||= accountLabel(row.account);
  // Lettre du lettrage (A, B…) : la même sur toutes les lignes rapprochées ensemble.
  if (rows.some((r) => r.lettrage)) {
    const letters = await lettrageLetters(req.company.id);
    for (const r of rows) { const x = letters.get(r.lettrage); r.lettre = r.lettrage ? x?.letter || r.lettrage : ''; r.lettre_partiel = Boolean(x?.partial); }
  }
  return rows;
}

entriesRouter.get('/companies/:companyId/ledger', loadCompany, async (req, res) => {
  // Sans compte : grand livre de tous les comptes.
  if (req.query.account && !/^\d{1,10}$/.test(req.query.account)) return res.status(400).json({ error: 'Compte invalide' });
  res.json({ lines: await ledgerLines(req) });
});

const MOIS = ['Janvier', 'Fevrier', 'Mars', 'Avril', 'Mai', 'Juin', 'Juillet', 'Aout', 'Septembre', 'Octobre', 'Novembre', 'Decembre'];
// Nom de la période comme Axeane : « Janvier_2026 » pour un mois entier, « 2026 » pour une année.
function periodName(q) {
  const from = isDate(q.from) ? q.from : '';
  const to = isDate(q.to) ? q.to : '';
  if (from && to) {
    const last = new Date(Date.UTC(Number(to.slice(0, 4)), Number(to.slice(5, 7)), 0)).getUTCDate();
    if (from.slice(0, 7) === to.slice(0, 7) && from.endsWith('-01') && Number(to.slice(8)) === last) return `${MOIS[Number(from.slice(5, 7)) - 1]}_${from.slice(0, 4)}`;
    if (from.slice(5) === '01-01' && to.slice(5) === '12-31' && from.slice(0, 4) === to.slice(0, 4)) return from.slice(0, 4);
    return `${from}_${to}`;
  }
  return from ? `depuis_${from}` : to ? `jusqu_${to}` : 'toutes_dates';
}

async function titled(company, lines) {
  // Intitulé du compte : celui du plan comptable de la société, sinon celui de la ligne.
  const plan = await loadPlan(company.id);
  for (const l of lines) l.account_title = l.party || plan.get(l.account)?.label || l.account_label || accountLabel(l.account) || '';
  return lines;
}

for (const type of ['balance', 'ledger']) {
  entriesRouter.get(`/companies/:companyId/${type}.pdf`, loadCompany, async (req, res) => {
    if (req.query.account && !/^\d{1,10}$/.test(req.query.account)) return res.status(400).json({ error: 'Compte invalide' });
    const data = type === 'ledger' ? ledgerGroups(await ledgerLines(req), req.query) : filterBalance(await balanceRows(req), req.query);
    const bytes = await booksPdf(type, req.company, req.query, data);
    const name = [type === 'ledger' ? 'Grand livre' : 'Balance', req.query.aux && 'auxiliaire',
      req.company.name, periodName(req.query)].filter(Boolean).join(' - ').replace(/[\\/:*?"<>|\p{Cc}]/gu, '-');
    res.attachment(name.slice(0, 175) + '.pdf').send(Buffer.from(bytes));
  });
}

// Grand livre en Excel, au format d'export d'Axeane (feuille à plat).
entriesRouter.get('/companies/:companyId/ledger.xlsx', loadCompany, async (req, res) => {
  if (req.query.account && !/^\d{1,10}$/.test(req.query.account)) return res.status(400).json({ error: 'Compte invalide' });
  const lines = filterLedger(await ledgerLines(req), req.query);
  const year = (isDate(req.query.from) ? req.query.from : isDate(req.query.to) ? req.query.to : new Date().toISOString()).slice(0, 4);
  const buffer = await axeaneLedgerWorkbook(await titled(req.company, lines), `Grand_Livre_${year}`);
  const company = String(req.company.name || '').trim().replace(/\s+/g, '_');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${safeFilename(`Grand_livre_${company}${req.query.account ? `_${req.query.account}` : ''}_${periodName(req.query)}`)}"`);
  res.send(Buffer.from(buffer));
});

// Synthèse TVA mensuelle (aide à la déclaration mensuelle des impôts).
// Mêmes écritures que la déclaration : l'écriture de liquidation ou de paiement de la TVA ne doit
// pas annuler la TVA du mois, et les reprises d'ouverture ne sont pas des opérations du mois.
entriesRouter.get('/companies/:companyId/tva', loadCompany, async (req, res) => {
  const year = Number(req.query.year) || new Date().getFullYear();
  const { rows } = await query(
    `SELECT to_char(e.entry_date, 'YYYY-MM') AS month,
            COALESCE(sum(CASE WHEN l.account LIKE '43671%' THEN l.credit - l.debit END), 0) AS collectee,
            COALESCE(sum(CASE WHEN (l.account LIKE '43662%' OR l.account LIKE '43663%' OR l.account LIKE '43666%') THEN l.debit - l.credit END), 0) AS deductible,
            COALESCE(sum(CASE WHEN l.account LIKE '7%' THEN l.credit - l.debit END), 0) AS chiffre_affaires
       FROM entries e JOIN entry_lines l ON l.entry_id = e.id
      WHERE e.company_id = $1 AND ${DECLARABLE} AND date_part('year', e.entry_date) = $2
        AND NOT (${TAX_LINE} AND ${SETTLEMENT})
      GROUP BY 1 ORDER BY 1`,
    [req.company.id, year]
  );
  res.json({ year, months: rows });
});

const fr = (d) => d.split('-').reverse().join('/');
export function periodText(q) {
  const from = /^\d{4}-\d{2}-\d{2}$/.test(q.from || '') ? q.from : '';
  const to = /^\d{4}-\d{2}-\d{2}$/.test(q.to || '') ? q.to : '';
  if (from && to) return `Du ${fr(from)} au ${fr(to)}`;
  if (from) return `À partir du ${fr(from)}`;
  if (to) return `Jusqu'au ${fr(to)}`;
  return 'Toutes les dates';
}

export function companyHeader(company) {
  return company.matricule_fiscal ? `${company.name} · MF ${company.matricule_fiscal}` : company.name;
}

// Journal des écritures en Excel : une ligne d'en-tête par écriture puis ses lignes, comme à l'écran.
async function journalSpec(req) {
  const params = [req.company.id];
  const where = journalFilter(req, params);
  const entries = filterEntries(await entriesWithLines(where, params), req.query);
  const rows = [];
  let lines = 0;
  for (const e of entries) {
    rows.push({ style: 'entry', cells: [e.entry_date, e.journal, e.mvt ?? null, e.piece_ref, '', '', e.label, '', null, null, e.status === 'validated' ? 'Validée' : 'Brouillon'] });
    for (const l of e.lines) {
      lines++;
      rows.push([null, null, null, null, l.account, l.account_label, l.label || e.label, l.third_party, Number(l.debit) || null, Number(l.credit) || null, null]);
    }
  }
  return {
    company: companyHeader(req.company),
    title: 'Journal des écritures',
    subtitle: `${periodText(req.query)} · ${entries.length} écritures, ${lines} lignes · montants en dinars`,
    sheets: [{
      name: 'Écritures',
      columns: [
        { header: 'Date', type: 'date' }, { header: 'Journal', type: 'text' }, { header: 'Mvt', type: 'int' }, { header: 'Réf.', type: 'text' },
        { header: 'Compte', type: 'code' }, { header: 'Intitulé compte', type: 'text', width: 38 }, { header: 'Libellé', type: 'text', width: 40 },
        { header: 'Tiers', type: 'text', width: 24 }, { header: 'Débit', type: 'money' }, { header: 'Crédit', type: 'money' }, { header: 'Statut', type: 'text' },
      ],
      rows,
      totals: `Total (${entries.length} écritures)`,
      filter: false,
    }],
  };
}

entriesRouter.get('/companies/:companyId/export.xlsx', loadCompany, async (req, res) => {
  await sendWorkbook(res, `ecritures-${req.company.name}`, await journalSpec(req));
});

/** Données de la balance, du grand livre (avec lettrage) et des écritures d'un exercice, à mettre en Excel (sauvegardes). */
export const yearTables = {
  async balance(company, query) {
    const plan = await loadPlan(company.id);
    const rows = (await balanceRows({ company, query })).map((a) => {
      const solde = fromMillimes(toMillimes(a.debit) - toMillimes(a.credit));
      return [a.account, plan.get(a.account)?.label || a.account_label || accountLabel(a.account) || '', Number(a.debit), Number(a.credit), solde > 0 ? Number(solde) : null, solde < 0 ? -solde : null];
    });
    return {
      company: companyHeader(company), title: 'Balance générale', subtitle: `${periodText(query)} · montants en dinars`,
      sheets: [{
        name: 'Balance',
        columns: [{ header: 'Compte', type: 'code' }, { header: 'Intitulé', width: 40 }, { header: 'Débit', type: 'money' }, { header: 'Crédit', type: 'money' }, { header: 'Solde débiteur', type: 'money' }, { header: 'Solde créditeur', type: 'money' }],
        rows, totals: `Total (${rows.length} comptes)`, zebra: 'row',
      }],
    };
  },
  ledger: async (company, query) => titled(company, await ledgerLines({ company, query })),
  journal: (company, query) => journalSpec({ company, query }),
};

// Export Excel générique des tableaux de l'application (balance, grand livre, TVA, états...).
// Le navigateur envoie le tableau tel qu'affiché ; le serveur le met en forme.
entriesRouter.post('/companies/:companyId/export/xlsx', loadCompany, async (req, res) => {
  const b = req.body || {};
  const sheets = Array.isArray(b.sheets) ? b.sheets : [{ name: b.title, columns: b.columns, rows: b.rows, totals: b.totals }];
  if (!sheets.length || sheets.length > 20 || sheets.some((s) => !Array.isArray(s?.columns) || !Array.isArray(s?.rows))) {
    return res.status(400).json({ error: 'Tableau à exporter invalide' });
  }
  await sendWorkbook(res, b.filename || b.title || 'export', {
    company: companyHeader(req.company),
    title: String(b.title || ''),
    subtitle: b.subtitle ? String(b.subtitle) : '',
    sheets,
  });
});
