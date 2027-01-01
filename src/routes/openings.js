import { Router } from 'express';
import multer from 'multer';
import { query, withTransaction } from '../db.js';
import { requireAuth, loadCompany, requireCabinet, requirePerm } from '../auth.js';
import { fromMillimes } from '../accounting/money.js';
import { loadPlan } from '../accounting/plan.js';
import { resolveAccount } from '../accounting/plan-resolve.js';
import { readTable, FormatError } from '../import/read.js';
import { balanceRowsFromMatrix, BALANCE_FIELDS } from '../import/balance.js';
import { accountMap } from '../import/ledger.js';
import { saveSession, getSession, dropSession, readImport, columnsOf, layoutFrom, EXPIRED } from '../import/session.js';
import { askLayout, importAiReady, aiErrorText } from '../ai/import-ai.js';
import { generateOpening, syncOpenings, closedYears, openingStatus, previewOpening, saveManualOpening, deleteOpening, prepareOpeningImport, OpeningImportError, importYearBalance, deleteYearBalance, yearBalanceStatus } from '../accounting/opening.js';

// Ouverture d'exercice : à-nouveaux automatiques et balance d'ouverture importée.
export const openingsRouter = Router();
openingsRouter.use('/companies/:companyId/openings', requireAuth, loadCompany);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 30 * 1024 * 1024, files: 1 } });
const yearParam = (v) => {
  const y = Number(v);
  return y >= 1990 && y <= 2100 ? y : new Date().getFullYear();
};

async function entryLines(entryIds) {
  if (!entryIds.length) return [];
  const { rows } = await query(
    `SELECT account, account_label, third_party, debit, credit FROM entry_lines WHERE entry_id = ANY($1::int[]) ORDER BY account`,
    [entryIds]
  );
  return rows;
}

openingsRouter.get('/companies/:companyId/openings', async (req, res) => {
  const year = yearParam(req.query.year);
  const status = await openingStatus(req.company.id, year);
  const { rows: prev } = await query(
    `SELECT count(*)::int AS n FROM entries WHERE company_id = $1 AND journal <> 'AN' AND entry_date < $2::date`,
    [req.company.id, `${year}-01-01`]
  );
  const kind = status.find((s) => s.opening === 'manual') ? 'manual' : status.length ? 'auto' : null;
  let lines = await entryLines(status.map((s) => s.id));
  let preview = false;
  if (!lines.length && prev[0].n) {
    // Rien d'enregistré mais un historique : on montre ce qui serait repris.
    const plan = await loadPlan(req.company.id);
    const p = await previewOpening(req.company.id, year);
    lines = p.lines.map((l) => ({ account: l.account, account_label: plan.get(l.account)?.label || '', debit: fromMillimes(l.debit), credit: fromMillimes(l.credit) }));
    preview = true;
  }
  const exercice = await yearBalanceStatus(req.company.id, year);
  res.json({
    year, kind, entries: status, lines, preview, previous_entries: prev[0].n,
    exercice: exercice && { id: exercice.id, lines: exercice.lines, total: Number(exercice.total), created_at: exercice.created_at },
  });
});

// --- Clôture manuelle d'un exercice -------------------------------------------------------
// Une fois clôturé, l'exercice est figé (la base refuse toute écriture datée de cette année)
// et ses soldes passent en à-nouveaux de l'exercice suivant.
openingsRouter.use('/companies/:companyId/closures', requireAuth, loadCompany, requireCabinet);

openingsRouter.get('/companies/:companyId/closures', async (req, res) => {
  const { rows } = await query(
    `SELECT cy.year, cy.closed_at, u.name AS closed_by FROM closed_years cy LEFT JOIN users u ON u.id = cy.closed_by
      WHERE cy.company_id = $1 ORDER BY cy.year`,
    [req.company.id]
  );
  res.json({ closures: rows });
});

openingsRouter.post('/companies/:companyId/closures/:year', requirePerm('closure'), async (req, res) => {
  const year = yearParam(req.params.year);
  const closed = await closedYears(req.company.id);
  if (closed.has(year)) return res.status(409).json({ error: `L'exercice ${year} est déjà clôturé.` });
  const { rows: [st] } = await query(
    `SELECT count(*) FILTER (WHERE opening IS NULL)::int AS n,
            count(*) FILTER (WHERE status = 'draft' AND opening IS NULL)::int AS drafts
       FROM entries WHERE company_id = $1 AND date_part('year', entry_date) = $2`,
    [req.company.id, year]
  );
  if (st.drafts) {
    return res.status(400).json({ error: `${st.drafts} écriture(s) de ${year} sont encore « À vérifier » : validez-les (ou supprimez-les) avant de clôturer.`, drafts: st.drafts });
  }
  const { rows: [docs] } = await query(
    `SELECT count(*)::int AS n FROM documents WHERE company_id = $1 AND status IN ('pending', 'processing')`,
    [req.company.id]
  );
  if (docs.n && !req.body?.force) {
    return res.status(409).json({ error: `${docs.n} document(s) sont encore en cours de lecture : attendez la fin de la lecture, ou confirmez la clôture.`, pending_documents: docs.n });
  }
  // À-nouveaux de l'exercice suivant d'abord (soldes définitifs), puis le verrou.
  const opening = closed.has(year + 1) ? { skipped: 'closed' } : await generateOpening(req.company.id, year + 1);
  await withTransaction(async (client) => {
    await client.query('INSERT INTO closed_years (company_id, year, closed_by) VALUES ($1, $2, $3)', [req.company.id, year, req.user.id]);
  });
  res.json({ ok: true, year, entries: st.n, opening });
});

openingsRouter.delete('/companies/:companyId/closures/:year', requirePerm('closure'), async (req, res) => {
  const year = yearParam(req.params.year);
  const closed = await closedYears(req.company.id);
  if (closed.has(year + 1)) return res.status(409).json({ error: `Rouvrez d'abord l'exercice ${year + 1}, clôturé après ${year}.` });
  await query('DELETE FROM closed_years WHERE company_id = $1 AND year = $2', [req.company.id, year]);
  await syncOpenings(req.company.id); // les à-nouveaux ${year + 1} automatiques sont retirés
  res.json({ ok: true });
});

openingsRouter.post('/companies/:companyId/openings/:year/generate', async (req, res) => {
  const year = yearParam(req.params.year);
  // Les à-nouveaux ne se passent qu'à la clôture de l'exercice précédent.
  if (!(await closedYears(req.company.id)).has(year - 1)) {
    return res.status(409).json({ error: `Clôturez d'abord l'exercice ${year - 1} : ses soldes passeront alors en à-nouveaux ${year}.` });
  }
  const r = await generateOpening(req.company.id, year);
  if (r.skipped === 'manual') return res.status(409).json({ error: 'Une balance d\'ouverture a été saisie pour cette année : supprimez-la d\'abord pour revenir au calcul automatique.' });
  res.json(r);
});

openingsRouter.delete('/companies/:companyId/openings/:year/manual', async (req, res) => {
  const year = yearParam(req.params.year);
  await deleteOpening(req.company.id, year, 'manual');
  await syncOpenings(req.company.id); // à-nouveaux automatiques seulement si ${year - 1} est clôturé
  res.json({ ok: true });
});

// --- Import d'une balance (Excel, CSV, PDF) : lecture dans src/import/balance.js ----------

openingsRouter.post('/companies/:companyId/openings/:year/import', (req, res, next) => {
  upload.single('file')(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    try {
      if (!req.file) return res.status(400).json({ error: 'Aucun fichier reçu' });
      let parsed;
      try {
        const table = await readTable(req.file.buffer);
        if (table.scanned) return res.status(400).json({ error: 'PDF scanné : envoyez la balance en Excel ou en PDF avec du texte.' });
        parsed = balanceRowsFromMatrix(table.matrix);
      } catch {
        return res.status(400).json({ error: 'Fichier illisible : envoyez un fichier Excel, CSV ou PDF.' });
      }
      if (!parsed.found) return res.status(400).json({ error: 'Colonnes non trouvées : il faut « Compte » et « Débit » / « Crédit » (ou « Solde »).' });
      if (!parsed.rows.length) return res.status(400).json({ error: 'Aucun solde trouvé dans le fichier.' });
      const year = yearParam(req.params.year);
      let prepared;
      try {
        prepared = prepareOpeningImport(parsed.rows, { year, years: parsed.years });
      } catch (e) {
        if (e instanceof OpeningImportError) return res.status(400).json({ error: e.message });
        throw e;
      }
      const { lines, notes } = prepared;
      const d = lines.reduce((s, r) => s + r.debit, 0);
      const c = lines.reduce((s, r) => s + r.credit, 0);
      if (d !== c) {
        return res.status(400).json({ error: `Balance déséquilibrée : total débit ${fromMillimes(d)} ≠ total crédit ${fromMillimes(c)} (écart ${fromMillimes(d - c)}). Corrigez le fichier.` });
      }
      await saveManualOpening(req.company.id, year, lines);
      res.json({ lines: lines.length, total: fromMillimes(d), notes });
    } catch (e) {
      next(e);
    }
  });
});

// Balance de clôture de l'exercice (ancien logiciel) : aperçu, puis écriture des mouvements
// de l'année une fois le contenu vérifié par le cabinet.
// Codes de tiers avec des lettres (« 401STEG ») : un compte 4011xxxx pour chacun.
async function numericRows(companyId, parsed) {
  const letters = parsed.rows.filter((r) => /\D/.test(r.account));
  if (!letters.length) return parsed;
  const map = accountMap(new Set(letters.map((r) => r.account)), new Set((await loadPlan(companyId)).keys()));
  return { ...parsed, rows: parsed.rows.map((r) => (map.has(r.account) ? { ...r, file_account: r.account, account: map.get(r.account), label: r.label || r.account } : r)) };
}

const gapOf = (rows) => rows.reduce((t, r) => t + r.debit - r.credit, 0);
const good = (p) => p.rows.length > 0 && !gapOf(p.rows);
const usable = (p) => p.rows.length > 0;
const owner = (req) => ({ kind: 'balance', companyId: req.company.id, userId: req.user.id });

async function balanceSummary(s) {
  const plan = await loadPlan(s.companyId);
  const { rows, layout } = s.parsed;
  const d = rows.reduce((t, r) => t + r.debit, 0);
  const c = rows.reduce((t, r) => t + r.credit, 0);
  return {
    token: s.token, year: s.year, file: s.file, format: s.format, pages: s.pages, sheet: s.sheet, ignored_sheets: s.ignored, by: s.by, ai_ready: importAiReady(), ai_error: s.ai_error || '',
    rows: rows.map((r) => {
      const account = resolveAccount(plan, r.account);
      const known = plan.get(account);
      return { file_account: r.file_account || r.account, account, label: known?.label || r.label, is_new: !known, debit: fromMillimes(r.debit), credit: fromMillimes(r.credit) };
    }),
    debit: fromMillimes(d), credit: fromMillimes(c), ecart: fromMillimes(d - c), can_import: rows.length > 0 && d === c,
    columns: columnsOf(s.matrix, layout), layout: layout?.cols || {}, fields: BALANCE_FIELDS,
  };
}

openingsRouter.post('/companies/:companyId/openings/:year/exercice/preview', requireCabinet, (req, res, next) => {
  upload.single('file')(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    try {
      if (!req.file) return res.status(400).json({ error: 'Aucun fichier reçu' });
      const year = yearParam(req.params.year);
      const file = Buffer.from(String(req.file.originalname || ''), 'latin1').toString('utf8').replace(/\uFFFD/g, '').slice(0, 200);
      const fileYears = [...new Set(file.match(/20\d\d/g) || [])].map(Number);
      if (fileYears.length === 1 && fileYears[0] !== year) {
        return res.status(400).json({ error: `Le nom du fichier indique ${fileYears[0]} : importez ici la balance de clôture ${year}. Si c'est bien la balance ${year}, renommez le fichier.` });
      }
      let r;
      try {
        r = await readImport('balance', req.file.buffer, { allowPages: req.body.ai === '1', parse: balanceRowsFromMatrix, good, usable });
      } catch (e) {
        if (e instanceof FormatError) return res.status(400).json({ error: e.message });
        console.error('[import] balance :', e.message);
        return res.status(400).json({ error: `Lecture par l'IA impossible : ${aiErrorText(e)}` });
      }
      if (r.needs_ai) return res.json(r);
      if (r.empty) return res.status(400).json({ error: 'Le fichier est vide.' });
      const years = r.parsed.years;
      if (years.length === 1 && years[0] !== year) {
        return res.status(400).json({ error: `Le fichier est daté de ${years[0]} : ici il faut la balance de clôture ${year} (au 31/12/${year}).` });
      }
      const s = saveSession({ ...owner(req), ...r, parsed: await numericRows(req.company.id, r.parsed), year, file });
      if (r.unknown || !usable(r.parsed)) {
        return res.json({ token: s.token, unknown: true, file, ai_ready: importAiReady(), ai_error: r.ai_error || '', error: r.parsed.found ? 'Aucun solde trouvé dans le fichier.' : 'Colonnes non trouvées : il faut « Compte » et « Débit » / « Crédit » (ou « Solde »).', columns: columnsOf(s.matrix, null), layout: {}, fields: BALANCE_FIELDS });
      }
      res.json(await balanceSummary(s));
    } catch (e) {
      next(e);
    }
  });
});

// Colonnes corrigées par le cabinet, ou relues par l'IA.
openingsRouter.post('/companies/:companyId/openings/:year/exercice/preview/:token', requireCabinet, async (req, res) => {
  const s = getSession(req.params.token, owner(req));
  if (!s) return res.status(410).json({ error: EXPIRED });
  let layout;
  let by = 'given';
  if (req.body?.ai) {
    if (!importAiReady()) return res.status(400).json({ error: 'La lecture par l\'IA n\'est pas disponible.' });
    try { layout = (await askLayout('balance', s.matrix)).layout; } catch (e) { return res.status(400).json({ error: `Lecture par l'IA impossible : ${aiErrorText(e)}` }); }
    if (!layout) return res.status(400).json({ error: 'L\'IA n\'a pas trouvé les colonnes de ce fichier : choisissez-les à la main.' });
    by = 'ai_layout';
  } else layout = layoutFrom(req.body?.columns, BALANCE_FIELDS, s.matrix, s.parsed.layout);
  const c = layout.cols;
  if (c.account === undefined || (c.solde === undefined && (c.debit === undefined || c.credit === undefined))) return res.status(400).json({ error: 'Choisissez au moins le compte, le débit et le crédit (ou le solde).' });
  const parsed = balanceRowsFromMatrix(s.matrix, { layout });
  if (!usable(parsed)) return res.status(400).json({ error: 'Aucun solde trouvé avec ces colonnes.' });
  Object.assign(s, { parsed: await numericRows(req.company.id, parsed), by });
  res.json(await balanceSummary(s));
});

openingsRouter.post('/companies/:companyId/openings/:year/exercice', requireCabinet, async (req, res) => {
  const s = getSession(req.body?.token, owner(req));
  const year = yearParam(req.params.year);
  if (!s || s.year !== year) return res.status(410).json({ error: EXPIRED });
  try {
    const r = await importYearBalance(req.company.id, year, s.parsed.rows);
    dropSession(s.token);
    res.json(r);
  } catch (e) {
    if (e instanceof OpeningImportError) return res.status(400).json({ error: e.message });
    throw e;
  }
});

openingsRouter.delete('/companies/:companyId/openings/:year/exercice', async (req, res) => {
  await deleteYearBalance(req.company.id, yearParam(req.params.year));
  res.json({ ok: true });
});
