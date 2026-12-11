import { Router } from 'express';
import multer from 'multer';
import ExcelJS from 'exceljs';
import { query } from '../db.js';
import { requireAuth, loadCompany } from '../auth.js';
import { toMillimes, fromMillimes } from '../accounting/money.js';
import { loadPlan } from '../accounting/plan.js';
import { generateOpening, openingStatus, previewOpening, saveManualOpening, deleteOpening } from '../accounting/opening.js';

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
  res.json({ year, kind, entries: status, lines, preview, previous_entries: prev[0].n });
});

openingsRouter.post('/companies/:companyId/openings/:year/generate', async (req, res) => {
  const year = yearParam(req.params.year);
  const r = await generateOpening(req.company.id, year);
  if (r.skipped === 'manual') return res.status(409).json({ error: 'Une balance d\'ouverture a été saisie pour cette année : supprimez-la d\'abord pour revenir au calcul automatique.' });
  res.json(r);
});

openingsRouter.delete('/companies/:companyId/openings/:year/manual', async (req, res) => {
  const year = yearParam(req.params.year);
  await deleteOpening(req.company.id, year, 'manual');
  await generateOpening(req.company.id, year);
  res.json({ ok: true });
});

// --- Import d'une balance d'ouverture (Excel ou CSV) ---------------------------------
// Colonnes reconnues : Compte (ou Code), Intitulé (facultatif), Débit et Crédit, ou un
// seul Solde (positif = débiteur). Typiquement la balance de clôture de l'année d'avant.

const plain = (t) => String(t ?? '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const COLS = {
  account: /^(compte|code|n.?\s*(de\s*)?compte|numero( de compte)?|account)$/,
  label: /^(intitule|libelle|designation|nom)$/,
  debit: /^(debit|solde debiteur|debiteur|sd)$/,
  credit: /^(credit|solde crediteur|crediteur|sc)$/,
  solde: /^(solde|balance|montant)$/,
};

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
  for (const cells of matrix) {
    const texts = cells.map((c) => (typeof c === 'number' ? c : String(c ?? '').trim()));
    if (!cols) {
      const found = {};
      texts.forEach((t, i) => {
        for (const [k, re] of Object.entries(COLS)) if (found[k] === undefined && re.test(plain(t))) found[k] = i;
      });
      if (found.account !== undefined && (found.solde !== undefined || found.debit !== undefined || found.credit !== undefined)) cols = found;
      continue;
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
  return { rows: out, found: Boolean(cols) };
}

const cellValue = (v) => {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return v.result ?? v.text ?? (v.richText ? v.richText.map((t) => t.text).join('') : '');
  return v;
};

async function readMatrix(buffer) {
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
      const d = parsed.rows.reduce((s, r) => s + r.debit, 0);
      const c = parsed.rows.reduce((s, r) => s + r.credit, 0);
      if (d !== c) {
        return res.status(400).json({ error: `Balance déséquilibrée : total débit ${fromMillimes(d)} ≠ total crédit ${fromMillimes(c)} (écart ${fromMillimes(d - c)}). Corrigez le fichier.` });
      }
      // Les comptes de résultat (6, 7) n'ont pas de solde d'ouverture.
      const bad = parsed.rows.filter((r) => /^[67]/.test(r.account));
      if (bad.length) return res.status(400).json({ error: `Le fichier contient des comptes de charges ou de produits (${bad.slice(0, 3).map((r) => r.account).join(', ')}…) : une balance d'ouverture ne reprend que les comptes de bilan (classes 1 à 5). Affectez d'abord le résultat.` });
      const year = yearParam(req.params.year);
      await saveManualOpening(req.company.id, year, parsed.rows);
      res.json({ lines: parsed.rows.length, total: fromMillimes(d) });
    } catch (e) {
      next(e);
    }
  });
});
