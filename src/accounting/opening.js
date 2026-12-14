// À-nouveaux (balance d'ouverture) : au 1er janvier de chaque exercice, les soldes
// des comptes de bilan (classes 1 à 5) de la fin de l'exercice précédent sont repris
// dans une écriture du journal AN.
//
//  - « auto »   : générée par EasyCompta à partir des écritures des années précédentes,
//                 et recalculée à chaque changement de ces écritures.
//  - « manual » : saisie ou importée (Excel) par le cabinet, en général pour la première
//                 année suivie dans EasyCompta. Jamais écrasée automatiquement.
//
// Le résultat de l'exercice précédent (classes 6 et 7) est repris en 13100000 (bénéfice)
// ou 13500000 (perte) ; un résultat plus ancien encore en 13 passe en 12100000
// (résultats reportés). Tout est en millimes.

import { query, withTransaction } from '../db.js';
import { toMillimes, fromMillimes } from './money.js';
import { loadPlan, accountFor } from './plan.js';

export const AN = 'AN';

// Une écriture d'à-nouveaux n'est comptée que si aucune écriture ordinaire ne la
// précède dans la période : sinon ses montants sont déjà dans l'historique et seraient
// comptés deux fois (« toutes les dates » sur plusieurs exercices).
export function openingFilter(alias = 'e', fromParam = null) {
  return `(${alias}.journal <> 'AN' OR NOT EXISTS (
    SELECT 1 FROM entries p WHERE p.company_id = ${alias}.company_id AND p.journal <> 'AN'
      AND p.entry_date < ${alias}.entry_date${fromParam ? ` AND p.entry_date >= ${fromParam}` : ''}))`;
}

/**
 * Lignes d'à-nouveaux à partir des soldes de clôture.
 * @param {{account:string, solde:number}[]} bilan  soldes (débit − crédit) des comptes 1 à 5 à la clôture
 * @param {number} resultPrev   résultat de l'exercice précédent (produits − charges)
 * @param {number} resultOlder  résultats plus anciens jamais repris en à-nouveaux
 * @returns {{account:string, debit:number, credit:number}[]}
 */
export function openingLines(bilan, resultPrev, resultOlder) {
  const lines = [];
  let toReported = resultOlder; // vers 121 Résultats reportés (crédit si positif)
  for (const b of bilan) {
    if (!b.solde) continue;
    if (b.account.startsWith('13')) {
      // Ancien résultat de l'exercice : considéré comme reporté.
      toReported += -b.solde;
      continue;
    }
    lines.push({ account: b.account, debit: b.solde > 0 ? b.solde : 0, credit: b.solde < 0 ? -b.solde : 0 });
  }
  const add = (root, amount) => {
    if (!amount) return;
    const ex = lines.find((l) => l.account === root);
    const solde = (ex ? ex.debit - ex.credit : 0) - amount; // un résultat positif est un crédit
    if (ex) lines.splice(lines.indexOf(ex), 1);
    if (solde) lines.push({ account: root, debit: solde > 0 ? solde : 0, credit: solde < 0 ? -solde : 0 });
  };
  add('121', toReported);
  add(resultPrev >= 0 ? '131' : '135', resultPrev);
  return lines.sort((a, b) => a.account.localeCompare(b.account));
}

async function closingData(companyId, year) {
  const start = `${year}-01-01`;
  const { rows: bal } = await query(
    `SELECT l.account, sum(l.debit) AS debit, sum(l.credit) AS credit
       FROM entries e JOIN entry_lines l ON l.entry_id = e.id
      WHERE e.company_id = $1 AND e.entry_date < $2::date AND ${openingFilter('e')}
      GROUP BY l.account`,
    [companyId, start]
  );
  const bilan = [];
  let resultPrev = 0;
  let resultOlder = 0;
  for (const r of bal) {
    const solde = toMillimes(r.debit) - toMillimes(r.credit);
    if (/^[1-5]/.test(r.account)) bilan.push({ account: r.account, solde });
  }
  // Résultats par exercice (classes 6 et 7) : le dernier va en 13, les autres en 12.
  const { rows: res } = await query(
    `SELECT date_part('year', e.entry_date)::int AS y,
            sum(CASE WHEN l.account LIKE '7%' THEN l.credit - l.debit WHEN l.account LIKE '6%' THEN l.credit - l.debit ELSE 0 END) AS r
       FROM entries e JOIN entry_lines l ON l.entry_id = e.id
      WHERE e.company_id = $1 AND e.entry_date < $2::date AND e.journal <> 'AN'
      GROUP BY 1`,
    [companyId, start]
  );
  for (const r of res) {
    if (r.y === year - 1) resultPrev += toMillimes(r.r);
    else resultOlder += toMillimes(r.r);
  }
  return { bilan, resultPrev, resultOlder };
}

export async function openingStatus(companyId, year) {
  const { rows } = await query(
    `SELECT e.id, e.opening, to_char(e.entry_date, 'YYYY-MM-DD') AS entry_date,
            (SELECT sum(debit) FROM entry_lines WHERE entry_id = e.id) AS total,
            (SELECT count(*)::int FROM entry_lines WHERE entry_id = e.id) AS lines
       FROM entries e WHERE e.company_id = $1 AND e.journal = 'AN' AND date_part('year', e.entry_date) = $2
      ORDER BY e.id`,
    [companyId, year]
  );
  return rows;
}

async function writeOpening(companyId, year, lines, kind, label) {
  const plan = await loadPlan(companyId);
  const resolved = [];
  for (const l of lines) {
    const acc = await accountFor(companyId, plan, l.account, '', { labelHint: l.label || '' });
    resolved.push({ ...l, account: acc.code, account_label: acc.label, third_party: acc.auxiliary ? acc.label : '' });
  }
  return withTransaction(async (client) => {
    await client.query(
      `DELETE FROM entries WHERE company_id = $1 AND journal = 'AN' AND date_part('year', entry_date) = $2 AND opening = $3`,
      [companyId, year, kind]
    );
    if (!resolved.length) return null;
    const { rows } = await client.query(
      `INSERT INTO entries (company_id, journal, entry_date, piece_ref, label, status, opening)
       VALUES ($1, 'AN', $2, $3, $4, 'validated', $5) RETURNING id`,
      [companyId, `${year}-01-01`, `AN-${year}`, label, kind]
    );
    let n = 0;
    for (const l of resolved) {
      await client.query(
        `INSERT INTO entry_lines (entry_id, line_no, account, account_label, label, third_party, debit, credit)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [rows[0].id, n++, l.account, l.account_label, label, l.third_party || '', fromMillimes(l.debit), fromMillimes(l.credit)]
      );
    }
    return rows[0].id;
  });
}

// À-nouveaux automatiques de l'exercice `year` (sauf s'il a une ouverture saisie à la main).
export async function generateOpening(companyId, year) {
  const status = await openingStatus(companyId, year);
  if (status.some((s) => s.opening === 'manual')) return { skipped: 'manual' };
  const { bilan, resultPrev, resultOlder } = await closingData(companyId, year);
  // Le tiers de chaque compte auxiliaire est repris pour le lettrage et le grand livre.
  const lines = openingLines(bilan, resultPrev, resultOlder);
  const id = await writeOpening(companyId, year, lines, 'auto', `À nouveaux ${year} (soldes au 31/12/${year - 1})`);
  return { id, lines: lines.length, result: fromMillimes(resultPrev) };
}

// Après chaque changement d'écritures : à-nouveaux de chaque exercice qui suit une année
// d'activité, jusqu'à l'exercice en cours.
export async function syncOpenings(companyId) {
  const { rows } = await query(
    `SELECT min(date_part('year', entry_date))::int AS first, max(date_part('year', entry_date))::int AS last
       FROM entries WHERE company_id = $1 AND journal <> 'AN'`,
    [companyId]
  );
  const { first, last } = rows[0];
  if (!first) {
    await query(`DELETE FROM entries WHERE company_id = $1 AND journal = 'AN' AND opening = 'auto'`, [companyId]);
    return;
  }
  const until = Math.max(last, new Date().getFullYear());
  for (let y = first + 1; y <= until; y++) await generateOpening(companyId, y);
  // Pas d'à-nouveaux automatiques avant le premier exercice suivi.
  await query(
    `DELETE FROM entries WHERE company_id = $1 AND journal = 'AN' AND opening = 'auto' AND date_part('year', entry_date) <= $2`,
    [companyId, first]
  );
}

export class OpeningImportError extends Error {}

const fmt = (m) => new Intl.NumberFormat('fr-FR', { minimumFractionDigits: 3, maximumFractionDigits: 3 }).format(m / 1000);

/**
 * Balance importée → lignes de l'écriture d'ouverture de `year`, compte par compte, telles
 * qu'elles sont dans le fichier (classes 6 et 7 comprises). Seuls contrôles :
 *  - fichier au format écriture daté d'une autre année : refus expliqué ;
 *  - libellé identique sur toutes les lignes (« BALANCE 2025 ») : c'est le libellé de
 *    l'écriture, pas l'intitulé des comptes, il n'est pas repris comme nom de compte.
 * @param {{account:string, label:string, debit:number, credit:number}[]} rows  soldes en millimes
 * @param {{year:number, years?:number[]}} opts
 */
export function prepareOpeningImport(rows, { year, years = [] }) {
  const notes = [];
  if (years.length === 1 && years[0] !== year) {
    throw new OpeningImportError(`Le fichier est daté de ${years[0]} : importez-le dans l'exercice ${years[0]} (choisissez l'année en haut de la page).`);
  }
  const labels = new Set(rows.map((r) => r.label.trim()).filter(Boolean));
  const sameLabel = rows.length > 2 && labels.size === 1;
  const lines = rows.map((r) => ({ account: r.account, label: sameLabel ? '' : r.label.trim(), debit: r.debit, credit: r.credit }));
  const pl = lines.filter((l) => /^[67]/.test(l.account));
  if (pl.length) {
    const result = pl.reduce((t, l) => t + l.credit - l.debit, 0);
    notes.push(`${pl.length} comptes de charges et produits (classes 6 et 7) repris dans l'écriture d'ouverture : ils comptent dans le résultat ${year} (${result >= 0 ? 'bénéfice' : 'perte'} de ${fmt(Math.abs(result))} DT venant du fichier).`);
  }
  if (!lines.length) throw new OpeningImportError('Aucun solde trouvé dans le fichier.');
  return { lines, notes };
}

/**
 * Balance d'ouverture saisie par le cabinet (première année suivie) : lignes
 * { account, debit, credit } déjà vérifiées et équilibrées, montants en millimes.
 */
export async function saveManualOpening(companyId, year, lines) {
  await query(`DELETE FROM entries WHERE company_id = $1 AND journal = 'AN' AND date_part('year', entry_date) = $2 AND opening = 'auto'`, [companyId, year]);
  return writeOpening(companyId, year, lines, 'manual', `Balance d'ouverture ${year}`);
}

export async function deleteOpening(companyId, year, kind) {
  await query(
    `DELETE FROM entries WHERE company_id = $1 AND journal = 'AN' AND date_part('year', entry_date) = $2 AND opening = $3`,
    [companyId, year, kind]
  );
}

// Aperçu (sans rien écrire) des à-nouveaux calculés pour un exercice.
export async function previewOpening(companyId, year) {
  const { bilan, resultPrev, resultOlder } = await closingData(companyId, year);
  return { lines: openingLines(bilan, resultPrev, resultOlder), resultPrev, resultOlder };
}
