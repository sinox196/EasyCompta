// Reprise d'un grand livre d'un autre logiciel (Excel, CSV, PDF) en écritures validées.
//
// 1. « preview » lit le fichier (src/import), le met au modèle EasyCompta et rend un aperçu ;
//    un fichier non reconnu passe par l'IA ;
// 2. le cabinet vérifie, corrige au besoin les journaux ou les colonnes ;
// 3. « import » enregistre exactement ce qui a été montré. Chaque écriture doit être
//    équilibrée, sinon rien n'est importé.

import { importedCodes } from '../accounting/lettrage.js';
import { Router } from 'express';
import multer from 'multer';
import { query, withTransaction } from '../db.js';
import { requireAuth, loadCompany, requireCabinet } from '../auth.js';
import { fromMillimes } from '../accounting/money.js';
import { loadPlan } from '../accounting/plan.js';
import { isAuxiliary, normalizeName } from '../accounting/plan-resolve.js';
import { accountLabel, JOURNALS } from '../accounting/plan-comptable.js';
import { closedYears } from '../accounting/opening.js';
import { afterChange } from '../worker.js';
import { FormatError } from '../import/read.js';
import { parseLedger, FIELDS } from '../import/ledger.js';
import { signedOf } from '../import/values.js';
import { saveSession, getSession, dropSession, readImport, columnsOf, layoutFrom, EXPIRED } from '../import/session.js';
import { askLayout, importAiReady, aiErrorText } from '../ai/import-ai.js';

export const ledgerImportRouter = Router();
ledgerImportRouter.use(requireAuth);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 30 * 1024 * 1024, files: 1 } });
const PAGE = 100;
const settingKey = (companyId) => `ledger_import_${companyId}`;
const good = (p) => !p.error && p.entries.length > 0 && p.debit === p.credit && !p.skipped.some((s) => s.account);
const usable = (p) => !p.error && p.lines > 0;
const fileName = (f) => Buffer.from(String(f.originalname || ''), 'latin1').toString('utf8').replace(/\uFFFD/g, '').slice(0, 200);

// Comptes de détail déjà au plan : un numéro court du fichier qui y figure est gardé tel quel.
const knownCodes = (plan) => new Set([...plan.values()].filter((a) => a.nature !== 'R').map((a) => a.code));

// Intitulé d'un compte à créer : celui du fichier, sinon celui du compte parent.
function newLabel(plan, code, label) {
  if (label) return label.slice(0, 200);
  const own = accountLabel(code);
  if (own && own !== code) return own.slice(0, 200);
  let parent = null;
  for (let n = code.length - 1; n >= 2 && !parent; n--) parent = plan.get(code.slice(0, n).padEnd(8, '0')) || plan.get(code.slice(0, n));
  return parent?.label && !isAuxiliary(code) ? parent.label.slice(0, 200) : `Compte ${code}`;
}

/** Ce qui existe déjà dans le dossier sur les mêmes périodes. */
async function conflictsOf(companyId, entries) {
  const anYears = [...new Set(entries.filter((ls) => ls[0].journal === 'AN').map((ls) => Number(ls[0].date.slice(0, 4))))];
  const { rows: an } = anYears.length ? await query(
    `SELECT DISTINCT date_part('year', entry_date)::int AS y FROM entries
      WHERE company_id = $1 AND journal = 'AN' AND date_part('year', entry_date) = ANY($2::int[]) ORDER BY 1`,
    [companyId, anYears]
  ) : { rows: [] };
  // Écritures déjà saisies sur les mêmes journaux et mois : risque de doublon.
  const keys = [...new Set(entries.filter((ls) => !(ls[0].journal === 'AN' && an.some((r) => r.y === Number(ls[0].date.slice(0, 4))))).map((ls) => `${ls[0].journal}|${ls[0].date.slice(0, 7)}`))];
  const { rows: existing } = await query(
    `SELECT journal || '|' || to_char(entry_date, 'YYYY-MM') AS k, count(*)::int AS n FROM entries
      WHERE company_id = $1 AND journal || '|' || to_char(entry_date, 'YYYY-MM') = ANY($2::text[])
      GROUP BY 1`,
    [companyId, keys]
  );
  const closed = await closedYears(companyId);
  return {
    an_years: an.map((r) => r.y),
    busy: new Map(existing.map((r) => [r.k, r.n])),
    existing: existing.reduce((s, r) => s + r.n, 0),
    closed: [...new Set(entries.map((ls) => Number(ls[0].date.slice(0, 4))))].filter((y) => closed.has(y)).sort(),
  };
}

// Solde de chaque compte comparé au solde progressif imprimé dans le fichier.
function soldeCheck(s) {
  const c = s.parsed.layout?.cols || {};
  if (c.solde === undefined) return null;
  const sums = new Map();
  for (const l of s.parsed.entries.flat()) {
    const x = sums.get(l.file_account) || sums.set(l.file_account, { sum: 0, row: 0 }).get(l.file_account);
    x.sum += l.debit - l.credit;
    if (l.row > x.row) x.row = l.row;
  }
  let same = 0;
  for (const x of sums.values()) if (Math.abs(signedOf(s.matrix[x.row - 1]?.[c.solde])) === Math.abs(x.sum)) same++;
  return same >= sums.size * 0.8 ? { same, total: sums.size } : null;
}

const lineOf = (l, i) => ({ entry: i, date: l.date, journal: l.journal, piece: l.piece, account: l.account, account_label: l.account_label, label: l.label, debit: fromMillimes(l.debit), credit: fromMillimes(l.credit) });
const pageOf = (s, page) => {
  if (!s.sorted) {
    s.sorted = s.parsed.entries.map((ls, i) => [ls, i]).sort((a, b) => a[0][0].date.localeCompare(b[0][0].date) || a[1] - b[1]).flatMap(([ls], i) => ls.map((l) => lineOf(l, i)));
  }
  return s.sorted.slice(page * PAGE, (page + 1) * PAGE);
};

async function summary(s) {
  const p = s.parsed;
  const plan = await loadPlan(s.companyId);
  const byAccount = new Map();
  for (const l of p.entries.flat()) {
    const a = byAccount.get(l.account) || byAccount.set(l.account, { account: l.account, file_account: l.file_account, label: '', debit: 0, credit: 0 }).get(l.account);
    a.label = a.label || l.account_label;
    a.debit += l.debit;
    a.credit += l.credit;
  }
  const accounts = [...byAccount.values()].sort((a, b) => a.account.localeCompare(b.account)).map((a) => {
    const known = plan.get(a.account);
    const other = known && isAuxiliary(a.account) && a.label && normalizeName(known.label) !== normalizeName(a.label) ? known.label : '';
    return { ...a, label: known?.label || newLabel(plan, a.account, a.label), is_new: !known, group: known?.nature === 'R', other: other ? a.label : '', debit: fromMillimes(a.debit), credit: fromMillimes(a.credit), solde: fromMillimes(a.debit - a.credit) };
  });
  // Libellés des comptes montrés comme ils seront enregistrés.
  const labels = new Map(accounts.map((a) => [a.account, a.label]));
  for (const l of p.entries.flat()) l.account_label = l.account_label || labels.get(l.account);
  s.sorted = null;
  const c = await conflictsOf(s.companyId, p.entries);
  const dates = p.entries.map((ls) => ls[0].date).sort();
  const count = {};
  for (const ls of p.entries) { const k = ls[0].source; (count[k] ||= { entries: 0, lines: 0 }).entries++; count[k].lines += ls.length; }
  const grouped = accounts.filter((a) => a.group).map((a) => a.account);
  return {
    token: s.token, file: s.file, format: s.format, pages: s.pages, sheet: s.sheet, ignored_sheets: s.ignored, by: s.by, ai_ready: importAiReady(), ai_error: s.ai_error || '',
    entries: p.entries.length, lines: p.lines, from: dates[0] || null, to: dates.at(-1) || null,
    debit: fromMillimes(p.debit), credit: fromMillimes(p.credit), ecart: fromMillimes(p.debit - p.credit), balanced: p.debit === p.credit,
    unbalanced: p.unbalanced.slice(0, 50), unbalanced_count: p.unbalanced.length,
    skipped: p.skipped.slice(0, 30), skipped_count: p.skipped.length, spread: p.spread,
    solde_check: soldeCheck(s),
    journals: Object.entries(p.journals).map(([code, to]) => ({ code, to, ...(count[code] || { entries: 0, lines: 0 }) })).sort((a, b) => b.lines - a.lines),
    journal_list: JOURNALS,
    accounts, grouped, no_labels: accounts.filter((a) => a.is_new).length > 0 && p.layout?.cols.accountLabel === undefined && p.layout?.cols.account !== undefined,
    columns: columnsOf(s.matrix, p.layout), layout: p.layout?.cols || {}, fields: FIELDS,
    an_years: c.an_years, existing: c.existing, closed: c.closed,
    can_import: p.entries.length > 0 && !p.unbalanced.length && !grouped.length && !c.closed.length,
    page_size: PAGE, total_lines: p.entries.reduce((n, ls) => n + ls.length, 0), rows: pageOf(s, 0),
  };
}

const owner = (req) => ({ kind: 'ledger', companyId: req.company.id, userId: req.user.id });

ledgerImportRouter.post('/companies/:companyId/ledger/preview', loadCompany, requireCabinet, (req, res, next) => {
  upload.single('file')(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Fichier trop lourd (30 Mo au maximum).' : err.message });
    try {
      if (!req.file) return res.status(400).json({ error: 'Aucun fichier reçu' });
      const known = knownCodes(await loadPlan(req.company.id));
      const parse = (matrix, opts) => parseLedger(matrix, { known, ...opts });
      let r;
      try {
        r = await readImport('ledger', req.file.buffer, { allowPages: req.body.ai === '1', parse, good, usable });
      } catch (e) {
        if (e instanceof FormatError) return res.status(400).json({ error: e.message });
        console.error('[import] grand livre :', e.message);
        return res.status(400).json({ error: `Lecture par l'IA impossible : ${aiErrorText(e)}` });
      }
      if (r.needs_ai) return res.json(r);
      if (r.empty) return res.status(400).json({ error: 'Le fichier est vide.' });
      const s = saveSession({ ...owner(req), ...r, file: fileName(req.file) });
      // Colonnes inconnues : le cabinet peut les choisir lui-même à l'écran.
      if (r.unknown || r.parsed.error) {
        return res.json({ token: s.token, unknown: true, file: s.file, ai_ready: importAiReady(), ai_error: r.ai_error || '', error: r.parsed.error || 'Aucune écriture trouvée dans le fichier.', columns: columnsOf(s.matrix, null), layout: {}, fields: FIELDS });
      }
      res.json(await summary(s));
    } catch (e) { next(e); }
  });
});

// Aperçu recalculé : journaux ou colonnes corrigés par le cabinet, ou colonnes relues par l'IA.
ledgerImportRouter.post('/companies/:companyId/ledger/preview/:token', loadCompany, requireCabinet, async (req, res) => {
  const s = getSession(req.params.token, owner(req));
  if (!s) return res.status(410).json({ error: EXPIRED });
  const options = { ...s.options };
  let by = s.by;
  if (req.body?.ai) {
    if (!importAiReady()) return res.status(400).json({ error: 'La lecture par l\'IA n\'est pas disponible.' });
    try {
      const ai = await askLayout('ledger', s.matrix);
      if (!ai.layout) return res.status(400).json({ error: 'L\'IA n\'a pas trouvé les colonnes de ce fichier : choisissez-les à la main.' });
      Object.assign(options, { layout: ai.layout, journals: ai.journals });
      by = 'ai_layout';
    } catch (e) { return res.status(400).json({ error: `Lecture par l'IA impossible : ${aiErrorText(e)}` }); }
  }
  if (req.body?.columns) {
    options.layout = layoutFrom(req.body.columns, FIELDS, s.matrix, s.parsed.layout);
    const c = options.layout.cols;
    if (c.date === undefined || !((c.debit !== undefined && c.credit !== undefined) || (c.amount !== undefined && c.sens !== undefined))) return res.status(400).json({ error: 'Choisissez au moins la date, le débit et le crédit.' });
    by = 'given';
  }
  if (req.body?.journals && typeof req.body.journals === 'object') {
    options.journals = { ...options.journals };
    for (const [k, v] of Object.entries(req.body.journals)) if (Object.hasOwn(JOURNALS, v)) options.journals[k] = v;
  }
  const parsed = parseLedger(s.matrix, { known: knownCodes(await loadPlan(req.company.id)), ...options });
  if (!usable(parsed)) return res.status(400).json({ error: parsed.error || 'Aucune écriture trouvée avec ces colonnes.' });
  Object.assign(s, { options, parsed, by, sorted: null });
  res.json(await summary(s));
});

ledgerImportRouter.get('/companies/:companyId/ledger/preview/:token', loadCompany, requireCabinet, (req, res) => {
  const s = getSession(req.params.token, owner(req));
  if (!s) return res.status(410).json({ error: EXPIRED });
  res.json({ rows: pageOf(s, Math.max(0, Number.parseInt(req.query.page, 10) || 0)) });
});

ledgerImportRouter.post('/companies/:companyId/ledger/import', loadCompany, requireCabinet, async (req, res) => {
  const s = getSession(req.body?.token, owner(req));
  if (!s) return res.status(410).json({ error: EXPIRED });
  if (s.importing) return res.status(409).json({ error: 'Import déjà en cours.' });
  s.importing = true;
  try {
    const p = s.parsed;
    if (p.unbalanced.length) return res.status(400).json({ error: `${p.unbalanced.length} écriture(s) déséquilibrée(s) : rien n'a été importé.` });
    const companyId = req.company.id;
    const c = await conflictsOf(companyId, p.entries);
    if (c.closed.length) return res.status(400).json({ error: `L'exercice ${c.closed.join(', ')} est clôturé : rouvrez-le avant d'importer.` });
    // À-nouveaux déjà présents pour la même année : on ne les double pas.
    const entries = p.entries.filter((ls) => !(ls[0].journal === 'AN' && c.an_years.includes(Number(ls[0].date.slice(0, 4)))));
    if (c.existing && !req.body.confirm_existing) return res.status(409).json({ code: 'existing', count: c.existing, error: `${c.existing} écriture(s) existent déjà sur les mêmes journaux et mois que le fichier.` });
    if (!entries.length) return res.status(400).json({ error: 'Aucune écriture à importer.' });
    const result = await saveEntries(companyId, req.user.id, entries, c.busy, s.file);
    dropSession(s.token);
    await afterChange(companyId);
    const dates = entries.map((ls) => ls[0].date).sort();
    res.json({ entries: result.ids.length, lines: entries.reduce((n, ls) => n + ls.length, 0), accounts_created: result.created, skipped_an: p.entries.length - entries.length, from: dates[0], to: dates.at(-1) });
  } catch (e) {
    if (e.status === 400) return res.status(400).json({ error: e.message });
    throw e;
  } finally { s.importing = false; }
});

async function saveEntries(companyId, userId, entries, busy, file) {
  const plan = await loadPlan(companyId);
  return withTransaction(async (client) => {
    let created = 0;
    for (const ls of entries) for (const l of ls) {
      let a = plan.get(l.account);
      if (a?.nature === 'R') throw Object.assign(new Error(`Le compte ${l.account} est un compte de regroupement : utilisez des comptes de détail.`), { status: 400 });
      if (!a) {
        a = { code: l.account, label: newLabel(plan, l.account, l.account_label), nature: 'C', auxiliary: isAuxiliary(l.account) };
        await client.query(
          `INSERT INTO accounts (company_id, code, label, nature, sens, auxiliary) VALUES ($1, $2, $3, 'C', '', $4) ON CONFLICT DO NOTHING`,
          [companyId, a.code, a.label, a.auxiliary]
        );
        plan.set(l.account, a);
        created++;
      }
      l.account_label = a.label;
      if (!l.third_party && (a.auxiliary ?? isAuxiliary(l.account))) l.third_party = a.label;
    }
    // Lettres du fichier : propres à chaque compte, gardées seulement si le groupe est soldé.
    const all = entries.flat();
    importedCodes(all).forEach((code, i) => { all[i].lettrage = code; });
    const ids = [];
    const rows = [];
    for (const ls of entries) {
      const head = ls[0];
      // Le numéro de mouvement du fichier est gardé, sauf si le journal du mois a déjà
      // des écritures : il sera alors renuméroté à la suite.
      const mvt = head.mvt && !busy.has(`${head.journal}|${head.date.slice(0, 7)}`) ? head.mvt : null;
      const { rows: [e] } = await client.query(
        `INSERT INTO entries (company_id, journal, entry_date, piece_ref, label, status, validated_by, validated_at, mvt, opening)
         VALUES ($1, $2, $3, $4, $5, 'validated', $6, now(), $7, $8) RETURNING id`,
        [companyId, head.journal, head.date, head.piece, (ls.find((l) => l.label)?.label || 'Reprise grand livre').slice(0, 250), userId, mvt, head.journal === 'AN' ? 'manual' : null]
      );
      ids.push(e.id);
      ls.forEach((l, n) => rows.push([e.id, n, l.account, l.account_label, l.label, l.third_party, fromMillimes(l.debit), fromMillimes(l.credit), l.lettrage || null]));
    }
    for (let i = 0; i < rows.length; i += 500) {
      const part = rows.slice(i, i + 500);
      await client.query(
        `INSERT INTO entry_lines (entry_id, line_no, account, account_label, label, third_party, debit, credit, lettrage)
         SELECT * FROM unnest($1::int[], $2::int[], $3::text[], $4::text[], $5::text[], $6::text[], $7::numeric[], $8::numeric[], $9::text[])`,
        Array.from({ length: 9 }, (_, k) => part.map((r) => r[k]))
      );
    }
    await client.query(
      `INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [settingKey(companyId), JSON.stringify({ ids, at: new Date().toISOString(), file })]
    );
    return { ids, created };
  });
}

// Dernier import : nombre d'écritures encore présentes (pour proposer de l'annuler).
async function lastImport(companyId) {
  const { rows } = await query('SELECT value FROM app_settings WHERE key = $1', [settingKey(companyId)]);
  if (!rows[0]) return { ids: [], at: null, file: '' };
  const v = JSON.parse(rows[0].value);
  return Array.isArray(v) ? { ids: v, at: null, file: '' } : v;
}

ledgerImportRouter.get('/companies/:companyId/ledger/import', loadCompany, requireCabinet, async (req, res) => {
  const last = await lastImport(req.company.id);
  const { rows } = await query('SELECT count(*)::int AS n FROM entries WHERE company_id = $1 AND id = ANY($2::int[])', [req.company.id, last.ids]);
  res.json({ imported: rows[0].n, at: last.at, file: last.file });
});

ledgerImportRouter.delete('/companies/:companyId/ledger/import', loadCompany, requireCabinet, async (req, res) => {
  const last = await lastImport(req.company.id);
  const { rowCount } = await query('DELETE FROM entries WHERE company_id = $1 AND id = ANY($2::int[])', [req.company.id, last.ids]);
  await query('DELETE FROM app_settings WHERE key = $1', [settingKey(req.company.id)]);
  await afterChange(req.company.id);
  res.json({ deleted: rowCount });
});
