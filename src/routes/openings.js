import { Router } from 'express';
import multer from 'multer';
import ExcelJS from 'exceljs';
import { query, withTransaction } from '../db.js';
import { requireAuth, loadCompany, requireCabinet, requirePerm } from '../auth.js';
import { toMillimes, fromMillimes } from '../accounting/money.js';
import { loadPlan } from '../accounting/plan.js';
import { generateOpening, syncOpenings, closedYears, openingStatus, previewOpening, saveManualOpening, deleteOpening, prepareOpeningImport, OpeningImportError, importYearBalance, deleteYearBalance, yearBalanceStatus } from '../accounting/opening.js';

// Ouverture d'exercice : à-nouveaux automatiques et balance d'ouverture importée.
export const openingsRouter = Router();
openingsRouter.use('/companies/:companyId/openings', requireAuth, loadCompany);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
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

// --- Import d'une balance d'ouverture (Excel ou CSV) ---------------------------------
// Colonnes reconnues : Compte (ou N° compte), Intitulé / Libellé compte (facultatif), Débit et
// Crédit (soldes, ou à défaut cumuls), ou un seul Solde (positif = débiteur). Le fichier devient
// une seule écriture d'ouverture (journal AN) avec tous ses comptes. Format du modèle : une
// écriture (N° pièce, Date, Journal, Libellé, N° compte, Libellé compte, Débit, Crédit).

const plain = (t) => String(t ?? '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const COLS = {
  account: /^(compte|code|n.?\s*(de\s*)?compte|numero( de compte)?|account)$/,
  accountLabel: /^(intitule|libelle|designation|nom)\s*(du\s*)?compte$/,
  label: /^(intitule|libelle|designation|nom)$/,
  debit: /^(debit|solde debiteur|debiteur|sd)$/,
  credit: /^(credit|solde crediteur|crediteur|sc)$/,
  solde: /^(solde|balance|montant)$/,
  cumulDebit: /^(cumul|total|mouvements?)\s*(des\s*)?debits?$/,
  cumulCredit: /^(cumul|total|mouvements?)\s*(des\s*)?credits?$/,
  date: /^date/,
};

// Année d'une cellule de date (objet Date d'Excel, « 2026-01-01 » ou « 01/01/2026 »).
function yearOfCell(v) {
  if (v instanceof Date) return v.getUTCFullYear();
  const s = String(v ?? '');
  const m = /^(\d{4})-\d{2}-\d{2}/.exec(s) || /^\d{1,2}[/.-]\d{1,2}[/.-](\d{4})/.exec(s);
  return m ? Number(m[1]) : null;
}

const num = (v) => {
  if (v === null || v === undefined || v === '') return 0;
  if (typeof v === 'number') return toMillimes(v);
  const s = String(v).replace(/\s/g, '').replace(/[^\d,.-]/g, '');
  // « 1.234,567 » (virgule décimale) ou « 1,234.567 » (point décimal)
  const normalized = /,\d{1,3}$/.test(s) ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  return toMillimes(normalized);
};

export function balanceRowsFromMatrix(matrix) {
  let cols = null;
  const out = [];
  const years = new Set();
  for (const cells of matrix) {
    const texts = cells.map((c) => (typeof c === 'number' ? c : String(c ?? '').trim()));
    if (!cols) {
      const found = {};
      texts.forEach((t, i) => {
        for (const [k, re] of Object.entries(COLS)) if (found[k] === undefined && re.test(plain(t))) found[k] = i;
      });
      if (found.debit === undefined && found.credit === undefined && found.cumulDebit !== undefined && found.cumulCredit !== undefined) {
        found.debit = found.cumulDebit;
        found.credit = found.cumulCredit;
      }
      if (found.accountLabel !== undefined) found.label = found.accountLabel;
      if (found.account !== undefined && (found.solde !== undefined || found.debit !== undefined || found.credit !== undefined)) cols = found;
      continue;
    }
    if (cols.date !== undefined) {
      const y = yearOfCell(cells[cols.date]);
      if (y) years.add(y);
    }
    const account = String(texts[cols.account] ?? '').replace(/\s/g, '').replace(/\.0+$/, '');
    if (!/^\d{2,10}$/.test(account)) continue; // lignes de total, titres
    let debit = cols.debit !== undefined ? num(texts[cols.debit]) : 0;
    let credit = cols.credit !== undefined ? num(texts[cols.credit]) : 0;
    if (cols.solde !== undefined && cols.debit === undefined && cols.credit === undefined) {
      const s = num(texts[cols.solde]);
      debit = s > 0 ? s : 0;
      credit = s < 0 ? -s : 0;
    }
    // Ne garder que le solde du compte.
    const solde = debit - credit;
    if (!solde) continue;
    out.push({ account, label: cols.label !== undefined ? String(texts[cols.label] ?? '') : '', debit: solde > 0 ? solde : 0, credit: solde < 0 ? -solde : 0 });
  }
  return { rows: out, found: Boolean(cols), years: [...years] };
}

const cellValue = (v) => {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v;
  if (typeof v === 'object') return v.result ?? v.text ?? (v.richText ? v.richText.map((t) => t.text).join('') : '');
  return v;
};

export async function readMatrix(buffer) {
  if (buffer[0] === 0x50 && buffer[1] === 0x4b) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer);
    const ws = wb.worksheets[0];
    const matrix = [];
    ws.eachRow({ includeEmpty: false }, (row) => matrix.push(row.values.slice(1).map(cellValue)));
    return matrix;
  }
  const text = buffer.toString('utf8').replace(/^﻿/, '');
  const first = text.split('\n')[0];
  const sep = (first.match(/;/g) || []).length >= (first.match(/,/g) || []).length ? ';' : ',';
  return text.split(/\r?\n/).filter((l) => l.trim()).map((l) => l.split(sep).map((c) => c.replace(/^"|"$/g, '')));
}

openingsRouter.post('/companies/:companyId/openings/:year/import', (req, res, next) => {
  upload.single('file')(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    try {
      if (!req.file) return res.status(400).json({ error: 'Aucun fichier reçu' });
      let parsed;
      try {
        parsed = balanceRowsFromMatrix(await readMatrix(req.file.buffer));
      } catch {
        return res.status(400).json({ error: 'Fichier illisible : envoyez un fichier Excel (.xlsx) ou CSV.' });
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

// Balance de clôture de l'exercice (ancien logiciel) → écriture des mouvements de l'année.
openingsRouter.post('/companies/:companyId/openings/:year/exercice', (req, res, next) => {
  upload.single('file')(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    try {
      if (!req.file) return res.status(400).json({ error: 'Aucun fichier reçu' });
      let parsed;
      try {
        parsed = balanceRowsFromMatrix(await readMatrix(req.file.buffer));
      } catch {
        return res.status(400).json({ error: 'Fichier illisible : envoyez un fichier Excel (.xlsx) ou CSV.' });
      }
      if (!parsed.found) return res.status(400).json({ error: 'Colonnes non trouvées : il faut « Compte » et « Débit » / « Crédit » (ou « Solde »).' });
      if (!parsed.rows.length) return res.status(400).json({ error: 'Aucun solde trouvé dans le fichier.' });
      const year = yearParam(req.params.year);
      if (parsed.years.length === 1 && parsed.years[0] !== year) {
        return res.status(400).json({ error: `Le fichier est daté de ${parsed.years[0]} : ici il faut la balance de clôture ${year} (au 31/12/${year}).` });
      }
      const fileYears = [...new Set((req.file.originalname || '').match(/20\d\d/g) || [])].map(Number);
      if (fileYears.length === 1 && fileYears[0] !== year) {
        return res.status(400).json({ error: `Le nom du fichier indique ${fileYears[0]} : importez ici la balance de clôture ${year}. Si c'est bien la balance ${year}, renommez le fichier.` });
      }
      try {
        res.json(await importYearBalance(req.company.id, year, parsed.rows));
      } catch (e) {
        if (e instanceof OpeningImportError) return res.status(400).json({ error: e.message });
        throw e;
      }
    } catch (e) {
      next(e);
    }
  });
});

openingsRouter.delete('/companies/:companyId/openings/:year/exercice', async (req, res) => {
  await deleteYearBalance(req.company.id, yearParam(req.params.year));
  res.json({ ok: true });
});
