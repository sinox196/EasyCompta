import { Router } from 'express';
import { query } from '../db.js';
import { requireAuth, loadCompany, requireCabinet } from '../auth.js';
import { toMillimes, fromMillimes } from '../accounting/money.js';
import { depreciationTable, reportNotes } from '../accounting/etats-annexes.js';
import { financialPdf, reportName } from '../accounting/etats-pdf.js';
import { financialStatements } from '../accounting/etats.js';
import {
  bilanTN, resultatTN, sigTN, fluxTN, fluxDirectTN, treasury, openingBalances, immobilisationsNote, capitauxNote, netResult, detailNotes,
} from '../accounting/etats-tn.js';
import {
  runLettrage, clearLettrage, manualLettrage, lettrageLetters, echeancier, immobilisationsWithSchedule, generateDotations, runControls, syncImmobilisations,
} from '../accounting/automation.js';
import { aiConfigured } from '../ai/extract.js';
import { TIERS_SQL, LETTRABLE_SQL } from '../accounting/lettrage.js';
import { openingFilter } from '../accounting/opening.js';
import { loadPlan } from '../accounting/plan.js';
import { resolveEntries, ResolveError } from './agent.js';

export const analyseRouter = Router();
analyseRouter.use('/companies/:companyId', requireAuth, loadCompany);

const yearOf = (req) => Number(req.query.year || req.body?.year) || new Date().getFullYear();
const mapMoney = (obj) => Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, typeof v === 'number' ? fromMillimes(v) : v]));

// --- Lettrage et échéancier ----------------------------------------------------

analyseRouter.post('/companies/:companyId/lettrage/auto', async (req, res) => {
  res.json({ matched: await runLettrage(req.company.id) });
});

analyseRouter.post('/companies/:companyId/lettrage', async (req, res) => {
  const r = await manualLettrage(req.company.id, req.body?.line_ids);
  if (r.error) return res.status(400).json({ error: r.error });
  res.json(r);
});

analyseRouter.delete('/companies/:companyId/lettrage/:code', async (req, res) => {
  await clearLettrage(req.company.id, req.params.code);
  res.json({ ok: true });
});

analyseRouter.get('/companies/:companyId/lettrage', async (req, res) => {
  const { rows } = await query(
    `SELECT l.id, l.account, l.third_party, l.account_label, COALESCE(NULLIF(l.label, ''), e.label) AS label, l.debit, l.credit, l.lettrage, e.journal, e.document_id, e.piece_ref,
            to_char(e.entry_date, 'YYYY-MM-DD') AS date
       FROM entry_lines l JOIN entries e ON e.id = l.entry_id
      WHERE e.company_id = $1 AND ${LETTRABLE_SQL} AND ${TIERS_SQL}
      ORDER BY l.lettrage NULLS FIRST, e.entry_date, l.id`,
    [req.company.id]
  );
  const letters = await lettrageLetters(req.company.id);
  for (const r of rows) { const x = letters.get(r.lettrage); r.lettre = r.lettrage ? x?.letter || r.lettrage : ''; r.lettre_partiel = Boolean(x?.partial); }
  res.json({ lines: rows });
});

analyseRouter.get('/companies/:companyId/echeancier', async (req, res) => {
  res.json({ items: await echeancier(req.company.id) });
});

// --- Immobilisations -------------------------------------------------------------

analyseRouter.get('/companies/:companyId/immobilisations', async (req, res) => {
  await syncImmobilisations(req.company.id);
  res.json({ year: yearOf(req), items: await immobilisationsWithSchedule(req.company.id, yearOf(req)) });
});

analyseRouter.put('/companies/:companyId/immobilisations/:id', async (req, res) => {
  const rate = Number(req.body?.rate);
  if (!(rate > 0 && rate <= 100)) return res.status(400).json({ error: 'Taux entre 0 et 100 %' });
  const { rowCount } = await query(`UPDATE immobilisations SET rate = $3, label = COALESCE($4, label) WHERE id = $1 AND company_id = $2`, [
    Number(req.params.id), req.company.id, rate, req.body?.label ?? null,
  ]);
  if (!rowCount) return res.status(404).json({ error: 'Immobilisation introuvable' });
  res.json({ ok: true });
});

analyseRouter.post('/companies/:companyId/immobilisations/dotations', async (req, res) => {
  res.json(await generateDotations(req.company.id, yearOf(req)));
});

// --- États financiers et contrôles -----------------------------------------------

async function balanceUntil(companyId, from, to) {
  const { rows } = await query(
    `SELECT l.account, sum(l.debit) AS debit, sum(l.credit) AS credit
       FROM entries e JOIN entry_lines l ON l.entry_id = e.id
      WHERE e.company_id = $1 AND e.entry_date BETWEEN $2::date AND $3::date AND ${openingFilter('e', '$2::date')}
      GROUP BY l.account`,
    [companyId, from, to]
  );
  return rows.map((r) => ({ account: r.account, debit: toMillimes(r.debit), credit: toMillimes(r.credit) }));
}

analyseRouter.get('/companies/:companyId/etats', async (req, res) => {
  const year = yearOf(req);
  // Bilan : tous les mouvements jusqu'au 31/12 ; résultat : l'année seule.
  const [cumul, annee] = await Promise.all([
    balanceUntil(req.company.id, '1900-01-01', `${year}-12-31`),
    balanceUntil(req.company.id, `${year}-01-01`, `${year}-12-31`),
  ]);
  const { bilan } = financialStatements(cumul);
  const { resultat } = financialStatements(annee);
  // Le résultat des années précédentes non affecté reste dans le bilan comme « report ».
  const resultatCumul = financialStatements(cumul).resultat.net;
  const report = resultatCumul - resultat.net;
  const passif = bilan.passif.map((l) => (l.label === 'Résultat de la période' ? { ...l, amount: resultat.net } : l));
  if (report) passif.splice(1, 0, { label: 'Résultats des années précédentes', amount: report });
  res.json({
    year,
    resultat: {
      lines: resultat.lines.map(mapMoney),
      exploitation: fromMillimes(resultat.exploitation),
      totalProduits: fromMillimes(resultat.totalProduits),
      totalCharges: fromMillimes(resultat.totalCharges),
      net: fromMillimes(resultat.net),
    },
    bilan: {
      actif: bilan.actif.map(mapMoney),
      passif: passif.map(mapMoney),
      totalActif: fromMillimes(bilan.totalActif),
      totalPassif: fromMillimes(passif.reduce((s, l) => s + l.amount, 0)),
    },
  });
});

// États financiers complets (système comptable tunisien, NC 01) : exercice N et N-1.
async function movementsOf(companyId, from, to) {
  const { rows } = await query(
    `SELECT l.account, sum(l.debit) AS debit, sum(l.credit) AS credit
       FROM entries e JOIN entry_lines l ON l.entry_id = e.id
      WHERE e.company_id = $1 AND e.entry_date BETWEEN $2::date AND $3::date AND e.journal <> 'AN'
      GROUP BY l.account`,
    [companyId, from, to]
  );
  return rows.map((r) => ({ account: r.account, debit: toMillimes(r.debit), credit: toMillimes(r.credit) }));
}

// Écritures de l'exercice qui touchent la trésorerie (53 à 58, 506), avec toutes leurs lignes.
async function treasuryEntriesOf(companyId, from, to) {
  const { rows } = await query(
    `SELECT e.id, e.opening, l.account, l.debit, l.credit
       FROM entries e JOIN entry_lines l ON l.entry_id = e.id
      WHERE e.company_id = $1 AND e.entry_date BETWEEN $2::date AND $3::date AND e.journal <> 'AN'
        AND EXISTS (SELECT 1 FROM entry_lines t WHERE t.entry_id = e.id AND t.account ~ '^(5[3-8]|506)')
      ORDER BY e.id`,
    [companyId, from, to]
  );
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.id)) map.set(r.id, { lines: [], synthetic: r.opening === 'exercice' });
    map.get(r.id).lines.push({ account: r.account, debit: toMillimes(r.debit), credit: toMillimes(r.credit) });
  }
  return [...map.values()];
}

async function yearData(companyId, year) {
  const [cumul, annee, moves, cashEntries] = await Promise.all([
    balanceUntil(companyId, '1900-01-01', `${year}-12-31`),
    balanceUntil(companyId, `${year}-01-01`, `${year}-12-31`),
    movementsOf(companyId, `${year}-01-01`, `${year}-12-31`),
    treasuryEntriesOf(companyId, `${year}-01-01`, `${year}-12-31`),
  ]);
  const opening = openingBalances(cumul, moves);
  return { cumul, annee, moves, cashEntries, opening, hasData: annee.length > 0 || cumul.length > 0 };
}

const amounts = (v) => (v === null ? null : fromMillimes(v));
// Fusionne les colonnes N et N-1 d'un état (mêmes rubriques, même ordre).
const twoCols = (cur, prev) => cur.map((l, i) => ({ ...l, amount: amounts(l.amount), prev: prev ? amounts(prev[i].amount) : null }));

export async function financialData(company, year, forPdf = false) {
  const id = company.id;
  const [n, p, plan, drafts] = await Promise.all([
    yearData(id, year),
    yearData(id, year - 1),
    loadPlan(id),
    query(`SELECT count(*)::int AS n FROM entries WHERE company_id = $1 AND status = 'draft' AND date_part('year', entry_date) = $2`, [id, year]),
  ]);
  const withPrev = p.hasData;
  const bilanN = bilanTN(n.cumul, n.annee);
  const bilanP = withPrev ? bilanTN(p.cumul, p.annee) : null;
  const contributions = [];
  const collect = (key, account, effect) => contributions.push({key, account, effect});
  const fluxN = fluxTN(n.moves, treasury(n.opening), forPdf ? collect : undefined);
  const fluxP = withPrev ? fluxTN(p.moves, treasury(p.opening)) : null;
  const directN = fluxDirectTN(n.cashEntries, treasury(n.opening));
  const directP = withPrev ? fluxDirectTN(p.cashEntries, treasury(p.opening)) : null;
  const immo = immobilisationsNote(n.cumul, n.moves, (g) => plan.get(g)?.label);
  const startEquity = bilanTN(n.opening, []).equity;
  const cp = capitauxNote(startEquity, bilanN.equity, withPrev ? netResult(p.annee) : 0);
  const dn = detailNotes({
    cumul: n.cumul, year: n.annee, cumulPrev: withPrev ? p.cumul : null, yearPrev: withPrev ? p.annee : null,
    labelOf: (code) => plan.get(code)?.label, hasImmo: immo.rows.length > 0,
  });
  const withNote = (lines, refs) => lines.map((l) => (refs[l.key] ? { ...l, note: refs[l.key] } : l));
  const noteJson = (nt) => (nt.type !== 'detail' ? nt : {
    ...nt,
    total: fromMillimes(nt.total),
    prev: nt.prev === null ? null : fromMillimes(nt.prev),
    sections: nt.sections.map((sec) => ({ ...sec, rows: sec.rows.map((r) => ({ ...r, amount: fromMillimes(r.amount), prev: withPrev ? fromMillimes(r.prev) : null })) })),
  });
  const mapObj = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'number' ? fromMillimes(v) : v]));
  const report = {
    year,
    with_prev: withPrev,
    company: { name: company.name, matricule_fiscal: company.matricule_fiscal, activity: company.activity },
    drafts: drafts.rows[0].n,
    bilan: {
      actif: withNote(twoCols(bilanN.actif, bilanP?.actif), dn.refs.bilan),
      passif: withNote(twoCols(bilanN.passif, bilanP?.passif), dn.refs.bilan),
      ecart: fromMillimes(bilanN.ecart),
    },
    resultat: withNote(twoCols(resultatTN(n.annee), withPrev ? resultatTN(p.annee) : null), dn.refs.resultat),
    flux: {
      lines: twoCols(fluxN.lines, fluxP?.lines),
      ecart: fromMillimes(fluxN.variation - fluxN.treasuryMove),
      direct: twoCols(directN.lines, directP?.lines),
      direct_ecart: fromMillimes(directN.variation - fluxN.treasuryMove),
      attente: fromMillimes(directN.attente),
      imported: n.cashEntries.some((e) => e.synthetic),
    },
    sig: twoCols(sigTN(n.annee), withPrev ? sigTN(p.annee) : null),
    notes: {
      immobilisations: { rows: immo.rows.map(mapObj), total: mapObj(immo.total) },
      capitaux: cp.map(mapObj),
      list: dn.list.map(noteJson),
    },
  };
  if (forPdf) {
    const { rows } = await query('SELECT year FROM closed_years WHERE company_id = $1 AND year = $2', [id, year]);
    report.closed = rows.length > 0;
    reportNotes(n, p, (code) => plan.get(code)?.label || '', report, contributions);
    report.depreciation = depreciationTable(n.opening, n.moves);
  }
  return report;
}

analyseRouter.get('/companies/:companyId/etats-financiers', async (req, res) => {
  res.json(await financialData(req.company, yearOf(req)));
});

analyseRouter.get('/companies/:companyId/etats-financiers.pdf', requireCabinet, async (req, res) => {
  const year = Number(req.query.year);
  if (!Number.isInteger(year) || year < 1901 || year > 9999) return res.status(400).json({ error: 'Exercice invalide.' });
  const data = await financialData(req.company, year, true);
  const pdf = await financialPdf(data);
  res.set('Cache-Control', 'private, no-store');
  res.attachment(reportName(req.company.name, year));
  res.send(Buffer.from(pdf));
});

analyseRouter.get('/companies/:companyId/controles', async (req, res) => {
  res.json({ checks: await runControls(req.company.id, yearOf(req)) });
});

analyseRouter.get('/companies/:companyId/evolution', async (req, res) => {
  const { rows } = await query(
    `SELECT to_char(e.entry_date, 'MM') AS month,
            COALESCE(sum(CASE WHEN l.account LIKE '7%' THEN l.credit - l.debit END), 0) AS produits,
            COALESCE(sum(CASE WHEN l.account LIKE '6%' THEN l.debit - l.credit END), 0) AS charges
       FROM entries e JOIN entry_lines l ON l.entry_id = e.id
      WHERE e.company_id = $1 AND e.journal <> 'AN' AND date_part('year', e.entry_date) = $2
      GROUP BY 1 ORDER BY 1`,
    [req.company.id, yearOf(req)]
  );
  const { rows: lettrer } = await query(
    `SELECT count(*)::int AS n FROM entry_lines l JOIN entries e ON e.id = l.entry_id
      WHERE e.company_id = $1 AND l.lettrage IS NULL AND ${LETTRABLE_SQL} AND ${TIERS_SQL}`,
    [req.company.id]
  );
  const { rows: lastBank } = await query(
    `SELECT max(processed_at) AS at FROM documents WHERE company_id = $1 AND doc_type = 'releve_bancaire'`,
    [req.company.id]
  );
  // Avancement de la saisie : par journal et par mois (sans les dotations calculées par EasyCompta).
  const { rows: saisie } = await query(
    `SELECT journal, date_part('month', entry_date)::int AS month, count(*)::int AS n,
            count(*) FILTER (WHERE status = 'draft')::int AS drafts, to_char(max(entry_date), 'YYYY-MM-DD') AS last
       FROM entries WHERE company_id = $1 AND journal IN ('ACH', 'VTE', 'BQ', 'OD') AND opening IS NULL
        AND COALESCE(piece_ref, '') NOT LIKE 'AMORT-%' AND date_part('year', entry_date) = $2
      GROUP BY 1, 2 ORDER BY 1, 2`,
    [req.company.id, yearOf(req)]
  );
  res.json({ months: rows, saisie, a_lettrer: lettrer[0].n, dernier_releve: lastBank[0].at });
});

