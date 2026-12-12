import { Router } from 'express';
import { query, withTransaction } from '../db.js';
import { requireAuth, loadCompany, accessSql } from '../auth.js';
import { sendWorkbook } from '../xlsx-export.js';
import { entriesWithLines } from './documents.js';
import { toMillimes, fromMillimes } from '../accounting/money.js';
import { partnerKey, localCurrencySql } from '../accounting/entries.js';
import { computeDeclaration } from '../accounting/declaration.js';
import { afterChange } from '../worker.js';
import { loadPlan } from '../accounting/plan.js';
import { isAuxiliary } from '../accounting/plan-resolve.js';
import { openingFilter } from '../accounting/opening.js';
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

entriesRouter.get('/companies/:companyId/entries', loadCompany, async (req, res) => {
  const params = [req.company.id];
  let where = 'e.company_id = $1' + periodFilter(req, params);
  if (JOURNALS[req.query.journal]) {
    params.push(req.query.journal);
    where += ` AND e.journal = $${params.length}`;
  }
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
  if (scope === 'banque') return lines.find((l) => !l.account.startsWith('532'));
  return null;
}

async function loadEntry(req, res, next) {
  const access = accessSql('c', '$2');
  const { rows } = await query(
    `SELECT e.* FROM entries e JOIN companies c ON c.id = e.company_id
      WHERE e.id = $1 AND ${access.where} AND ${access.role} <> 'client'`,
    [Number(req.params.id), req.user.id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Écriture introuvable' });
  req.entry = rows[0];
  next();
}

entriesRouter.put('/entries/:id', loadEntry, async (req, res) => {
  const plan = await loadPlan(req.entry.company_id);
  const accounts = await syncAccounts(req.entry.company_id, req.body?.lines, plan);
  const { lines, error } = validateLines(req.body?.lines, plan);
  if (error) return res.status(400).json({ error, accounts });
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.body?.entry_date || '') ? req.body.entry_date : null;
  const journal = JOURNALS[req.body?.journal] ? req.body.journal : req.entry.journal;
  const status = req.body?.validate ? 'validated' : req.entry.status;
  const human = Boolean(req.body?.validate);

  await withTransaction(async (client) => {
    await client.query(
      `UPDATE entries SET journal = $2, entry_date = COALESCE($3::date, entry_date), label = $4, piece_ref = $5, status = $6,
              validated_by = CASE WHEN $7 THEN $8::int ELSE validated_by END, validated_at = CASE WHEN $7 THEN now() ELSE validated_at END
        WHERE id = $1`,
      [req.entry.id, journal, date, String(req.body?.label ?? req.entry.label).slice(0, 250), String(req.body?.piece_ref ?? req.entry.piece_ref).slice(0, 100), status, human, req.user.id]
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

entriesRouter.post('/companies/:companyId/entries', loadCompany, async (req, res) => {
  const plan = await loadPlan(req.company.id);
  const accounts = await syncAccounts(req.company.id, req.body?.lines, plan);
  const { lines, error } = validateLines(req.body?.lines, plan);
  if (error) return res.status(400).json({ error, accounts });
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.body?.entry_date || '') ? req.body.entry_date : new Date().toISOString().slice(0, 10);
  const journal = JOURNALS[req.body?.journal] ? req.body.journal : 'OD';
  const id = await withTransaction(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO entries (company_id, journal, entry_date, piece_ref, label, status, opening, validated_by, validated_at)
       VALUES ($1, $2, $3, $4, $5, 'validated', $6, $7, now()) RETURNING id`,
      [req.company.id, journal, date, String(req.body?.piece_ref || '').slice(0, 100), String(req.body?.label || '').slice(0, 250), journal === 'AN' ? 'manual' : null, req.user.id]
    );
    await writeLines(client, rows[0].id, lines);
    return rows[0].id;
  });
  await afterChange(req.company.id);
  const [entry] = await entriesWithLines('e.id = $1', [id]);
  res.json({ entry, accounts });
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
        COALESCE(sum(CASE WHEN l.account = '532' OR l.account LIKE '532%' THEN l.debit - l.credit END), 0) AS banque,
        count(DISTINCT e.id)::int AS entries
       FROM entries e JOIN entry_lines l ON l.entry_id = e.id
      WHERE e.company_id = $1 AND e.journal <> 'AN' AND date_part('year', e.entry_date) = $2`,
    [req.company.id, Number(req.query.year) || new Date().getFullYear()]
  );
  res.json({ documents: Object.fromEntries(docs.map((d) => [d.status, d.n])), totals: totals[0] });
});

entriesRouter.get('/companies/:companyId/balance', loadCompany, async (req, res) => {
  const params = [req.company.id];
  const where = periodFilter(req, params, 'e', { opening: true });
  const { rows } = await query(
    `SELECT l.account, max(l.account_label) AS account_label, sum(l.debit) AS debit, sum(l.credit) AS credit
       FROM entries e JOIN entry_lines l ON l.entry_id = e.id
      WHERE e.company_id = $1 ${where}
      GROUP BY l.account ORDER BY l.account`,
    params
  );
  res.json({ accounts: rows });
});

entriesRouter.get('/companies/:companyId/ledger', loadCompany, async (req, res) => {
  // Sans compte : grand livre de tous les comptes.
  const account = String(req.query.account || '');
  if (account && !/^\d{1,10}$/.test(account)) return res.status(400).json({ error: 'Compte invalide' });
  const params = [req.company.id, `${account}%`];
  const where = periodFilter(req, params, 'e', { opening: true });
  const { rows } = await query(
    `SELECT e.id AS entry_id, to_char(e.entry_date, 'YYYY-MM-DD') AS entry_date, e.journal, e.piece_ref, e.document_id,
            l.account, l.account_label, l.label, l.third_party, l.debit, l.credit
       FROM entries e JOIN entry_lines l ON l.entry_id = e.id
      WHERE e.company_id = $1 AND l.account LIKE $2 ${where}
      ORDER BY l.account, e.entry_date, e.id, l.line_no`,
    params
  );
  res.json({ lines: rows });
});

// Synthèse TVA mensuelle (aide à la déclaration mensuelle des impôts).
entriesRouter.get('/companies/:companyId/tva', loadCompany, async (req, res) => {
  const year = Number(req.query.year) || new Date().getFullYear();
  const { rows } = await query(
    `SELECT to_char(e.entry_date, 'YYYY-MM') AS month,
            COALESCE(sum(CASE WHEN l.account LIKE '43671%' THEN l.credit - l.debit END), 0) AS collectee,
            COALESCE(sum(CASE WHEN (l.account LIKE '43662%' OR l.account LIKE '43663%' OR l.account LIKE '43666%') THEN l.debit - l.credit END), 0) AS deductible,
            COALESCE(sum(CASE WHEN l.account LIKE '7%' THEN l.credit - l.debit END), 0) AS chiffre_affaires
       FROM entries e JOIN entry_lines l ON l.entry_id = e.id
      WHERE e.company_id = $1 AND e.journal <> 'AN' AND date_part('year', e.entry_date) = $2
      GROUP BY 1 ORDER BY 1`,
    [req.company.id, year]
  );
  res.json({ year, months: rows });
});

// Déclaration mensuelle des impôts (aide au dépôt, montants indicatifs).
entriesRouter.get('/companies/:companyId/declaration', loadCompany, async (req, res) => {
  res.json(await declarationData(req.company, req.query.month));
});

// Déclaration mensuelle (TVA, retenues, droit de timbre) d'un mois « AAAA-MM ».
// Aussi utilisée par l'agent du chat.
export async function declarationData(company, monthArg) {
  const month = /^\d{4}-\d{2}$/.test(monthArg || '') ? monthArg : new Date().toISOString().slice(0, 7);
  const start = `${month}-01`;
  const id = company.id;
  const m = (v) => toMillimes(v);

  const totals = `
    COALESCE(sum(CASE WHEN l.account LIKE '43671%' THEN l.credit - l.debit END), 0) AS collectee,
    COALESCE(sum(CASE WHEN (l.account LIKE '43662%' OR l.account LIKE '43663%' OR l.account LIKE '43666%') THEN l.debit - l.credit END), 0) AS deductible`;
  const [{ rows: cur }, { rows: hist }, { rows: sales }, { rows: rsDocs }, { rows: drafts }] = await Promise.all([
    query(
      `SELECT ${totals},
              COALESCE(sum(CASE WHEN l.account LIKE '7%' THEN l.credit - l.debit END), 0) AS ca_ht,
              COALESCE(sum(CASE WHEN l.account LIKE '432%' THEN l.credit - l.debit END), 0) AS rs
         FROM entries e JOIN entry_lines l ON l.entry_id = e.id
        WHERE e.company_id = $1 AND e.journal <> 'AN' AND e.entry_date >= $2::date AND e.entry_date < ($2::date + interval '1 month')`,
      [id, start]
    ),
    query(
      `SELECT to_char(e.entry_date, 'YYYY-MM') AS month, ${totals}
         FROM entries e JOIN entry_lines l ON l.entry_id = e.id
        WHERE e.company_id = $1 AND e.journal <> 'AN' AND e.entry_date < $2::date GROUP BY 1`,
      [id, start]
    ),
    query(
      `SELECT d.id, d.doc_type, d.extracted->'invoice'->>'number' AS number, d.extracted->'invoice'->>'customer_name' AS customer,
              COALESCE((d.extracted->'invoice'->>'stamp_duty')::numeric, 0) AS stamp,
              COALESCE((d.extracted->'invoice'->>'fodec')::numeric, 0) AS fodec
         FROM documents d
        WHERE d.company_id = $1 AND d.doc_type IN ('facture_vente', 'avoir_vente') AND d.status IN ('done', 'review')
          AND EXISTS (SELECT 1 FROM entries e WHERE e.document_id = d.id
                       AND e.entry_date >= $2::date AND e.entry_date < ($2::date + interval '1 month'))`,
      [id, start]
    ),
    query(
      `SELECT d.id, d.extracted->'invoice'->>'supplier_name' AS supplier, d.extracted->'invoice'->>'number' AS number,
              (d.extracted->'invoice'->>'withholding_tax')::numeric AS amount
         FROM documents d
        WHERE d.company_id = $1 AND d.doc_type IN ('facture_achat', 'ticket_caisse')
          AND COALESCE((d.extracted->'invoice'->>'withholding_tax')::numeric, 0) > 0
          AND ${localCurrencySql('d')}
          AND EXISTS (SELECT 1 FROM entries e WHERE e.document_id = d.id
                       AND e.entry_date >= $2::date AND e.entry_date < ($2::date + interval '1 month'))`,
      [id, start]
    ),
    query(
      `SELECT count(*)::int AS n FROM entries
        WHERE company_id = $1 AND status = 'draft' AND entry_date >= $2::date AND entry_date < ($2::date + interval '1 month')`,
      [id, start]
    ),
  ]);

  const salesTaxes = { stamp: 0, fodec: 0 };
  for (const s of sales) {
    const sign = s.doc_type === 'avoir_vente' ? -1 : 1;
    salesTaxes.stamp += sign * m(s.stamp);
    salesTaxes.fodec += sign * m(s.fodec);
  }
  const decl = computeDeclaration({
    month,
    current: { collectee: m(cur[0].collectee), deductible: m(cur[0].deductible), caHt: m(cur[0].ca_ht), rs: m(cur[0].rs) },
    history: hist.map((h) => ({ month: h.month, collectee: m(h.collectee), deductible: m(h.deductible) })),
    salesTaxes,
  });

  const dt = (v) => fromMillimes(v);
  return {
    ...decl,
    tva: Object.fromEntries(Object.entries(decl.tva).map(([k, v]) => [k, dt(v)])),
    chiffreAffairesHt: dt(decl.chiffreAffairesHt),
    chiffreAffairesTtc: dt(decl.chiffreAffairesTtc),
    lines: decl.lines.map((l) => ({ ...l, base: l.base === null ? null : dt(l.base), amount: dt(l.amount) })),
    total: dt(decl.total),
    company: { name: company.name, matricule_fiscal: company.matricule_fiscal },
    drafts: drafts[0].n,
    sales_documents: sales.length,
    withholding_detected: rsDocs.map((r) => ({ document_id: r.id, supplier: r.supplier, number: r.number, amount: r.amount })),
  };
}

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
entriesRouter.get('/companies/:companyId/export.xlsx', loadCompany, async (req, res) => {
  const params = [req.company.id];
  const where = 'e.company_id = $1' + periodFilter(req, params);
  const entries = await entriesWithLines(where, params);
  const rows = [];
  let lines = 0;
  for (const e of entries) {
    rows.push({ style: 'entry', cells: [e.entry_date, e.journal, e.piece_ref, '', '', e.label, '', null, null, e.status === 'validated' ? 'Validée' : 'Brouillon'] });
    for (const l of e.lines) {
      lines++;
      rows.push([null, null, null, l.account, l.account_label, l.label || e.label, l.third_party, Number(l.debit) || null, Number(l.credit) || null, null]);
    }
  }
  await sendWorkbook(res, `ecritures-${req.company.name}`, {
    company: companyHeader(req.company),
    title: 'Journal des écritures',
    subtitle: `${periodText(req.query)} · ${entries.length} écritures, ${lines} lignes · montants en dinars`,
    sheets: [{
      name: 'Écritures',
      columns: [
        { header: 'Date', type: 'date' }, { header: 'Journal', type: 'text' }, { header: 'N° pièce', type: 'text' },
        { header: 'Compte', type: 'code' }, { header: 'Intitulé compte', type: 'text', width: 38 }, { header: 'Libellé', type: 'text', width: 40 },
        { header: 'Tiers', type: 'text', width: 24 }, { header: 'Débit', type: 'money' }, { header: 'Crédit', type: 'money' }, { header: 'Statut', type: 'text' },
      ],
      rows,
      totals: `Total (${entries.length} écritures)`,
      filter: false,
    }],
  });
});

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
