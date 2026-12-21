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
        AND COALESCE(e.opening, '') <> 'reprise'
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

export async function closedYears(companyId) {
  const { rows } = await query('SELECT year FROM closed_years WHERE company_id = $1', [companyId]);
  return new Set(rows.map((r) => r.year));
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

// À-nouveaux automatiques : seulement pour un exercice dont le précédent est clôturé
// (passés à la clôture, puis figés). Sans clôture, pas d'à-nouveaux automatiques.
export async function syncOpenings(companyId) {
  const closed = await closedYears(companyId);
  await query(
    `DELETE FROM entries WHERE company_id = $1 AND journal = 'AN' AND opening = 'auto'
        AND NOT (date_part('year', entry_date)::int = ANY($2::int[]) OR date_part('year', entry_date)::int - 1 = ANY($2::int[]))`,
    [companyId, [...closed]]
  );
  // Exercice précédent clôturé mais à-nouveaux absents (ex. balance saisie supprimée) : les repasser.
  for (const y of closed) {
    if (!closed.has(y + 1) && !(await openingStatus(companyId, y + 1)).length) await generateOpening(companyId, y + 1);
  }
}

// À-nouveaux que l'exercice recevra à la clôture du précédent, tant qu'ils ne sont pas passés.
async function expectedOpening(companyId, year) {
  if ((await openingStatus(companyId, year)).length) return [];
  const { bilan, resultPrev, resultOlder } = await closingData(companyId, year);
  const lines = openingLines(bilan, resultPrev, resultOlder);
  if (!lines.length) return [];
  // Mêmes comptes que les à-nouveaux passés (121 / 131 / 135 → compte de détail du plan).
  const plan = await loadPlan(companyId);
  const out = [];
  for (const l of lines) out.push({ ...l, account: (await accountFor(companyId, plan, l.account, '', { labelHint: '' })).code });
  return out;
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
    notes.push(`${pl.length} comptes de charges et produits (classes 6 et 7) repris dans l'écriture d'ouverture : ils comptent dans le résultat ${year} (${result >= 0 ? 'bénéfice' : 'perte'} de ${fmt(Math.abs(result))} DT venant du fichier). Pour les reprendre en résultat ${year - 1} et obtenir les flux de trésorerie ${year}, importez aussi la balance de clôture ${year} dans « Balance de l'exercice ${year} ».`);
  }
  if (!lines.length) throw new OpeningImportError('Aucun solde trouvé dans le fichier.');
  return { lines, notes };
}

/**
 * Balance d'ouverture saisie par le cabinet (première année suivie) : lignes
 * { account, debit, credit } déjà vérifiées et équilibrées, montants en millimes.
 */
export async function saveManualOpening(companyId, year, lines) {
  await query(`DELETE FROM entries WHERE company_id = $1 AND journal = 'AN' AND date_part('year', entry_date) = $2 AND opening IN ('auto', 'reprise')`, [companyId, year]);
  return writeOpening(companyId, year, lines, 'manual', `Balance d'ouverture ${year}`);
}

export async function deleteOpening(companyId, year, kind) {
  await query(
    `DELETE FROM entries WHERE company_id = $1 AND journal = 'AN' AND date_part('year', entry_date) = $2
        AND (opening = $3 OR ($3 = 'manual' AND opening = 'reprise'))`,
    [companyId, year, kind]
  );
}

// --- Balance de l'exercice importée (mouvements de l'année) -------------------------------
// Le cabinet a la balance de clôture N de l'ancien logiciel mais pas le détail des écritures.
// EasyCompta passe une écriture OD au 31/12/N (opening = 'exercice') égale à
// « balance de clôture N du fichier − soldes déjà dans EasyCompta au 31/12/N » : après
// l'import, la balance au 31/12/N est exactement celle du fichier, et les mouvements de
// l'année (flux de trésorerie, variations) sont calculés.
// Si la balance d'ouverture N contient des charges et produits (classes 6 et 7, balance de
// clôture N-1 importée telle quelle), ils sont repris dans une écriture AN du 01/01/N
// (opening = 'reprise') qui les solde et porte le résultat N-1 en 131 / 135 : sans cela, le
// résultat N-1 serait compté comme un mouvement de N.

/** Écriture de reprise : solde les classes 6 et 7 de l'ouverture, résultat en 13100000 / 13500000. */
export function repriseLines(anLines) {
  const byAccount = new Map();
  for (const l of anLines) {
    if (!/^[67]/.test(l.account)) continue;
    byAccount.set(l.account, (byAccount.get(l.account) || 0) + l.debit - l.credit);
  }
  const lines = [];
  let result = 0; // produits − charges
  for (const [account, solde] of byAccount) {
    if (!solde) continue;
    result -= solde;
    lines.push({ account, debit: solde < 0 ? -solde : 0, credit: solde > 0 ? solde : 0 });
  }
  if (!lines.length) return { lines, result: 0 };
  if (result) lines.push({ account: result > 0 ? '13100000' : '13500000', debit: result < 0 ? -result : 0, credit: result > 0 ? result : 0 });
  return { lines: lines.sort((a, b) => a.account.localeCompare(b.account)), result };
}

/** Lignes de l'OD : différence, compte par compte, entre la clôture du fichier et les soldes actuels. */
export function movementLines(fileSoldes, currentSoldes) {
  const accounts = new Set([...fileSoldes.keys(), ...currentSoldes.keys()]);
  const lines = [];
  for (const account of accounts) {
    const delta = (fileSoldes.get(account) || 0) - (currentSoldes.get(account) || 0);
    if (delta) lines.push({ account, debit: delta > 0 ? delta : 0, credit: delta < 0 ? -delta : 0 });
  }
  return lines.sort((a, b) => a.account.localeCompare(b.account));
}

// Balance de l'exercice telle qu'EasyCompta la présente (à-nouveaux de l'année + mouvements),
// hors import précédent de la balance de l'exercice (remplacé).
async function yearSoldes(companyId, year, exclude = ['exercice', 'reprise']) {
  const { rows } = await query(
    `SELECT l.account, sum(l.debit) AS debit, sum(l.credit) AS credit
       FROM entries e JOIN entry_lines l ON l.entry_id = e.id
      WHERE e.company_id = $1 AND e.entry_date BETWEEN $2::date AND $3::date
        AND COALESCE(e.opening, '') <> ALL($4::text[]) AND ${openingFilter('e', '$2::date')}
      GROUP BY l.account`,
    [companyId, `${year}-01-01`, `${year}-12-31`, exclude]
  );
  const soldes = new Map(rows.map((r) => [r.account, toMillimes(r.debit) - toMillimes(r.credit)]));
  // Balance importée : calculée comme si les à-nouveaux étaient passés, pour qu'elle reste
  // juste quand l'exercice précédent sera clôturé.
  for (const l of await expectedOpening(companyId, year)) {
    soldes.set(l.account, (soldes.get(l.account) || 0) + l.debit - l.credit); // millimes
  }
  return new Map([...soldes].filter(([, v]) => v));
}

async function writeEntry(client, companyId, { journal, date, piece, label, opening, lines }) {
  const { rows } = await client.query(
    `INSERT INTO entries (company_id, journal, entry_date, piece_ref, label, status, opening)
     VALUES ($1, $2, $3, $4, $5, 'validated', $6) RETURNING id`,
    [companyId, journal, date, piece, label, opening]
  );
  let n = 0;
  for (const l of lines) {
    await client.query(
      `INSERT INTO entry_lines (entry_id, line_no, account, account_label, label, third_party, debit, credit)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [rows[0].id, n++, l.account, l.account_label || '', label, l.third_party || '', fromMillimes(l.debit), fromMillimes(l.credit)]
    );
  }
  return rows[0].id;
}

// Balances des exercices suivants déjà importés, telles qu'elles sont avant un changement
// d'un exercice antérieur : elles restent la cible quand leurs à-nouveaux changent.
async function laterTargets(companyId, year) {
  const { rows } = await query(
    `SELECT DISTINCT date_part('year', entry_date)::int AS y FROM entries
      WHERE company_id = $1 AND opening = 'exercice' AND date_part('year', entry_date) > $2 ORDER BY 1`,
    [companyId, year]
  );
  const out = [];
  for (const r of rows) out.push({ year: r.y, target: await yearSoldes(companyId, r.y, []) });
  return out;
}

// Recalcule l'écriture BAL de chaque exercice suivant pour qu'il garde sa balance de clôture.
async function refreshLater(companyId, targets) {
  if (!targets.length) return;
  const plan = await loadPlan(companyId);
  for (const { year, target } of targets) {
    const lines = movementLines(target, await yearSoldes(companyId, year, ['exercice'])).map((l) => {
      const acc = plan.get(l.account);
      return { ...l, account_label: acc?.label || '', third_party: acc?.auxiliary ? acc.label : '' };
    });
    await withTransaction(async (client) => {
      await client.query(
        `DELETE FROM entries WHERE company_id = $1 AND date_part('year', entry_date) = $2 AND opening = 'exercice'`,
        [companyId, year]
      );
      if (lines.length) {
        await writeEntry(client, companyId, {
          journal: 'OD', date: `${year}-12-31`, piece: `BAL-${year}`, opening: 'exercice',
          label: `Mouvements de l'exercice ${year} (balance importée)`, lines,
        });
      }
    });
    await syncOpenings(companyId);
  }
}

/**
 * Importe la balance de clôture de l'exercice `year`.
 * @param {{account:string, label:string, debit:number, credit:number}[]} rows soldes du fichier (millimes)
 */
export async function importYearBalance(companyId, year, rows) {
  const notes = [];
  const later = await laterTargets(companyId, year);
  const plan = await loadPlan(companyId);
  // Comptes du fichier traduits comme à l'ouverture (même compte de détail).
  const fileSoldes = new Map();
  const labels = new Map();
  for (const r of rows) {
    const acc = await accountFor(companyId, plan, r.account, '', { labelHint: r.label || '' });
    fileSoldes.set(acc.code, (fileSoldes.get(acc.code) || 0) + r.debit - r.credit);
    labels.set(acc.code, acc);
  }
  for (const [k, v] of fileSoldes) if (!v) fileSoldes.delete(k);
  const total = [...fileSoldes.values()].reduce((t, v) => t + v, 0);
  if (total) throw new OpeningImportError(`Balance déséquilibrée : écart de ${fmt(Math.abs(total))} DT entre débit et crédit. Corrigez le fichier.`);

  const { rows: an } = await query(
    `SELECT l.account, l.debit, l.credit FROM entries e JOIN entry_lines l ON l.entry_id = e.id
      WHERE e.company_id = $1 AND e.journal = 'AN' AND date_part('year', e.entry_date) = $2
        AND COALESCE(e.opening, '') <> 'reprise'`,
    [companyId, year]
  );
  // Pas encore d'à-nouveaux : ceux que passera la clôture de l'exercice précédent.
  const expected = an.length ? [] : await expectedOpening(companyId, year);
  if (!an.length && !expected.length) notes.push(`Pas de balance d'ouverture ${year} : tous les soldes du fichier sont traités comme des mouvements de ${year}. Pour des flux de trésorerie ${year} justes, importez aussi la balance de clôture ${year - 1} (exercice ${year - 1}).`);
  if (expected.length && !(await closedYears(companyId)).has(year - 1)) notes.push(`Les à-nouveaux ${year} (soldes au 31/12/${year - 1}) seront passés à la clôture de l'exercice ${year - 1} : la balance ${year} sera alors identique au fichier.`);
  const anLines = an.length ? an.map((l) => ({ account: l.account, debit: toMillimes(l.debit), credit: toMillimes(l.credit) })) : expected;
  // Fichier identique à l'ouverture : c'est la même balance, pas celle de l'exercice.
  const anSoldes = new Map();
  for (const l of anLines) anSoldes.set(l.account, (anSoldes.get(l.account) || 0) + l.debit - l.credit);
  const same = anLines.length && [...new Set([...anSoldes.keys(), ...fileSoldes.keys()])]
    .filter((a) => /^[1-5]/.test(a)).every((a) => (anSoldes.get(a) || 0) === (fileSoldes.get(a) || 0));
  if (same) throw new OpeningImportError(`Cette balance est identique à la balance d'ouverture ${year} : il faut ici la balance de clôture ${year} (31/12/${year}), et en ouverture ${year} la balance de clôture ${year - 1}.`);

  const reprise = repriseLines(anLines);
  const current = await yearSoldes(companyId, year);
  for (const l of reprise.lines) current.set(l.account, (current.get(l.account) || 0) + l.debit - l.credit);
  const lines = movementLines(fileSoldes, current);
  if (!lines.length) throw new OpeningImportError(`Rien à importer : la balance au 31/12/${year} dans EasyCompta est déjà identique au fichier.`);

  const label = async (l) => {
    const acc = labels.get(l.account) || plan.get(l.account);
    return { ...l, account_label: acc?.label || '', third_party: acc?.auxiliary ? acc.label : '' };
  };
  const odLines = await Promise.all(lines.map(label));
  const repLines = await Promise.all(reprise.lines.map(async (l) => {
    const acc = await accountFor(companyId, plan, l.account, '');
    return { ...l, account: acc.code, account_label: acc.label, third_party: acc.auxiliary ? acc.label : '' };
  }));
  const id = await withTransaction(async (client) => {
    await client.query(
      `DELETE FROM entries WHERE company_id = $1 AND date_part('year', entry_date) = $2 AND opening IN ('exercice', 'reprise')`,
      [companyId, year]
    );
    if (repLines.length) {
      await writeEntry(client, companyId, {
        journal: 'AN', date: `${year}-01-01`, piece: `AN-${year}-R`, opening: 'reprise',
        label: `Reprise du résultat ${year - 1} (charges et produits de la balance d'ouverture)`, lines: repLines,
      });
    }
    return writeEntry(client, companyId, {
      journal: 'OD', date: `${year}-12-31`, piece: `BAL-${year}`, opening: 'exercice',
      label: `Mouvements de l'exercice ${year} (balance importée)`, lines: odLines,
    });
  });
  if (repLines.length) notes.push(`La balance d'ouverture ${year} contenait des charges et produits : ils sont soldés au 01/01/${year} et le résultat ${year - 1} (${reprise.result >= 0 ? 'bénéfice' : 'perte'} de ${fmt(Math.abs(reprise.result))} DT) est repris en ${reprise.result >= 0 ? '13100000' : '13500000'}.`);
  await syncOpenings(companyId);
  await refreshLater(companyId, later);
  if (later.length) notes.push(`Exercice${later.length > 1 ? 's' : ''} ${later.map((l) => l.year).join(', ')} déjà importé${later.length > 1 ? 's' : ''} : écriture${later.length > 1 ? 's' : ''} BAL recalculée${later.length > 1 ? 's' : ''} pour garder la balance de clôture du fichier.`);
  const mv = odLines.reduce((t, l) => t + l.debit, 0);
  return { id, lines: odLines.length, total: fromMillimes(mv), notes };
}

export async function deleteYearBalance(companyId, year) {
  const later = await laterTargets(companyId, year);
  await query(
    `DELETE FROM entries WHERE company_id = $1 AND date_part('year', entry_date) = $2 AND opening IN ('exercice', 'reprise')`,
    [companyId, year]
  );
  await syncOpenings(companyId);
  await refreshLater(companyId, later);
}

export async function yearBalanceStatus(companyId, year) {
  const { rows } = await query(
    `SELECT e.id, e.opening, to_char(e.entry_date, 'YYYY-MM-DD') AS date, e.created_at,
            (SELECT count(*)::int FROM entry_lines WHERE entry_id = e.id) AS lines,
            (SELECT sum(debit) FROM entry_lines WHERE entry_id = e.id) AS total
       FROM entries e WHERE e.company_id = $1 AND e.opening = 'exercice' AND date_part('year', e.entry_date) = $2`,
    [companyId, year]
  );
  return rows[0] || null;
}

// Aperçu (sans rien écrire) des à-nouveaux calculés pour un exercice.
export async function previewOpening(companyId, year) {
  const { bilan, resultPrev, resultOlder } = await closingData(companyId, year);
  return { lines: openingLines(bilan, resultPrev, resultOlder), resultPrev, resultOlder };
}
