// Balance d'un autre logiciel (Excel, CSV, PDF) → solde de chaque compte, en millimes.
//
// Colonnes reconnues : Compte, Intitulé (facultatif), Débit et Crédit (soldes, ou à défaut
// cumuls), ou un seul Solde. Une balance à 4 ou 6 colonnes de montants (ouverture,
// mouvements, soldes) est lue sur ses soldes de clôture : les deux dernières colonnes.
import { plain, cellText, isBlank, isAmount, amountOf, signedOf, accountOf } from './values.js';

export const BALANCE_FIELDS = ['account', 'label', 'debit', 'credit', 'solde', 'sens'];
const COLS = {
  account: /^(compte|comptes|code|code compte|cpt|cpte|n.?\s*(de\s*)?(compte|cpte)?|(num|numero)( de)?( compte)?|compte (general|comptable)|comptenum|account)$/,
  accountLabel: /^(intitules?|libelles?|designation|nom)\s*((du|des|de)\s*)?comptes?$/,
  label: /^(intitules?|libelles?|designation|nom|comptelib)$/,
  solde: /^(soldes?|balance|montant|solde (final|de cloture|cloture))$/,
  sens: /^(sens|d\s*\/\s*c)$/,
  date: /^date/,
};
const DEBIT = /^(debits?|soldes? debiteurs?|debiteurs?|sd|(soldes?|cumuls?|total|mouvements?|mvts?)\s*((des|au|de)\s*)?debits?|debits? (final|cloture))\s*(\(.*\)|dt|tnd)?$/;
const CREDIT = /^(credits?|soldes? crediteurs?|crediteurs?|sc|(soldes?|cumuls?|total|mouvements?|mvts?)\s*((des|au|de)\s*)?credits?|credits? (final|cloture))\s*(\(.*\)|dt|tnd)?$/;
const CUMUL = /^(cumuls?|total|mouvements?|mvts?)/;

// Année d'une cellule de date (objet Date d'Excel, « 2026-01-01 » ou « 01/01/2026 »).
function yearOfCell(v) {
  if (v instanceof Date) return v.getUTCFullYear();
  const s = String(v ?? '');
  const m = /^(\d{4})-\d{2}-\d{2}/.exec(s) || /^\d{1,2}[/.-]\d{1,2}[/.-](\d{4})/.exec(s);
  return m ? Number(m[1]) : null;
}

function headerCols(cells) {
  const c = {};
  const debits = [];
  const credits = [];
  cells.forEach((v, j) => {
    const t = plain(v);
    if (!t) return;
    if (DEBIT.test(t)) return debits.push([j, t]);
    if (CREDIT.test(t)) return credits.push([j, t]);
    for (const [k, re] of Object.entries(COLS)) if (c[k] === undefined && re.test(t)) { c[k] = j; break; }
  });
  // Plusieurs couples Débit / Crédit : les soldes de clôture sont les derniers.
  const pick = (list) => {
    const soldes = list.filter(([, t]) => !CUMUL.test(t));
    return (soldes.length ? soldes : list).at(-1)?.[0];
  };
  if (debits.length) c.debit = pick(debits);
  if (credits.length) c.credit = pick(credits);
  if (c.accountLabel !== undefined) c.label = c.accountLabel;
  return c;
}
const usable = (c) => c.account !== undefined && (c.solde !== undefined || c.debit !== undefined || c.credit !== undefined);

function headerLayout(matrix) {
  const max = Math.min(matrix.length, 60);
  for (let i = 0; i < max; i++) { const c = headerCols(matrix[i]); if (usable(c)) return { header: i, cols: c }; }
  for (let i = 0; i + 1 < max; i++) {
    const c = { ...headerCols(matrix[i]), ...headerCols(matrix[i + 1]) };
    if (usable(c)) return { header: i + 1, cols: c };
  }
  return null;
}

// Sans en-tête : colonne de comptes, puis le couple de montants le plus à droite qui s'équilibre.
function contentLayout(matrix) {
  const rows = matrix.filter((r) => r.some((c) => accountOf(c)) && r.some((c) => isAmount(c)));
  if (rows.length < 3) return null;
  const width = Math.max(...rows.map((r) => r.length));
  const at = (j) => rows.map((r) => r[j]).filter((v) => !isBlank(v));
  const cols = {};
  for (let j = 0; j < width && cols.account === undefined; j++) {
    const v = at(j);
    if (v.length >= rows.length * 0.8 && v.filter(accountOf).length >= v.length * 0.9 && new Set(v.map(cellText)).size >= v.length * 0.8) cols.account = j;
  }
  if (cols.account === undefined) return null;
  const money = [];
  for (let j = cols.account + 1; j < width; j++) { const v = at(j); if (v.length && v.every(isAmount)) money.push(j); }
  const leaf = leaves(rows.map((r) => ({ account: accountOf(r[cols.account]), r })).filter((x) => x.account), (x) => money.map((j) => amountOf(x.r[j])));
  const sum = (j) => leaf.reduce((s, x) => s + amountOf(x.r[j]), 0);
  for (let k = money.length - 1; k > 0 && cols.debit === undefined; k--) if (sum(money[k]) && sum(money[k]) === sum(money[k - 1])) { cols.debit = money[k - 1]; cols.credit = money[k]; }
  if (cols.debit === undefined) { const s = money.findLast((j) => sum(j) === 0); if (s === undefined) return null; cols.solde = s; }
  for (let j = 0; j < width; j++) if (j !== cols.account && at(j).filter((v) => /[a-z]{2}/i.test(cellText(v))).length >= rows.length * 0.7) { cols.label = j; break; }
  return { header: -1, cols };
}

// Lignes de sous-total (« 40 FOURNISSEURS ») : même montant que la somme des comptes qui
// commencent par ce numéro. Elles sont retirées, sinon le compte serait compté deux fois.
function leaves(rows, values) {
  const list = [...rows].sort((a, b) => b.account.length - a.account.length);
  const keep = new Set(rows);
  for (const r of list) {
    const under = rows.filter((x) => x !== r && keep.has(x) && x.account.length > r.account.length && x.account.startsWith(r.account));
    if (!under.length) continue;
    const own = values(r);
    const sum = under.map(values).reduce((a, b) => a.map((v, i) => v + b[i]));
    const net = (v) => (v.length === 2 ? v[0] - v[1] : null);
    if (own.every((v, i) => v === sum[i]) || (net(own) !== null && net(own) === net(sum))) keep.delete(r);
  }
  return rows.filter((r) => keep.has(r));
}

function readRows(matrix, { header, cols }) {
  const out = [];
  const years = new Set();
  for (let i = header + 1; i < matrix.length; i++) {
    const cells = matrix[i];
    if (cols.date !== undefined) { const y = yearOfCell(cells[cols.date]); if (y) years.add(y); }
    const account = accountOf(cells[cols.account]);
    if (!account) continue; // lignes de total, titres
    let debit = cols.debit !== undefined ? amountOf(cells[cols.debit]) : 0;
    let credit = cols.credit !== undefined ? amountOf(cells[cols.credit]) : 0;
    if (cols.solde !== undefined && cols.debit === undefined && cols.credit === undefined) {
      const s = signedOf(cells[cols.solde], cols.sens !== undefined ? cells[cols.sens] : '');
      debit = s > 0 ? s : 0;
      credit = s < 0 ? -s : 0;
    }
    // Ne garder que le solde du compte.
    const solde = debit - credit;
    if (!solde) continue;
    out.push({ account, label: cols.label !== undefined ? cellText(cells[cols.label]) : '', debit: solde > 0 ? solde : 0, credit: solde < 0 ? -solde : 0 });
  }
  return { rows: leaves(out, (r) => [r.debit, r.credit]), years: [...years] };
}

const gap = (rows) => rows.reduce((s, r) => s + r.debit - r.credit, 0);

/**
 * @param {any[][]} matrix
 * @param {{layout?:object}} opts  layout : { header, cols } choisi par l'IA ou par le cabinet
 */
export function balanceRowsFromMatrix(matrix, { layout = null } = {}) {
  let chosen = layout || headerLayout(matrix);
  let read = chosen && readRows(matrix, chosen);
  let source = layout ? 'given' : 'header';
  if (!layout && (!read || !read.rows.length || gap(read.rows))) {
    const guess = contentLayout(matrix);
    const r = guess && readRows(matrix, guess);
    if (r?.rows.length && (!read || !gap(r.rows))) { chosen = guess; read = r; source = 'content'; }
  }
  return { rows: read?.rows || [], found: Boolean(chosen), years: read?.years || [], layout: chosen, source };
}
