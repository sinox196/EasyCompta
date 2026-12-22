import { fromMillimes } from './money.js';

// Ventilation du plan EasyCompta avant regroupement à trois chiffres :
// 2281, 2282 et 2283 doivent rester dans des lignes distinctes.
const families = [
  ['Immobilisations incorporelles', [
    ['Logiciels', ['213']],
    ['Autres immobilisations incorporelles', ['21', '231'], true],
  ]],
  ['Immobilisations corporelles', [
    ['Agencements et aménagements', ['2216', '2225', '2237', '2281']],
    ['Terrains', ['221']],
    ['Mobilier et équipements de bureau', ['2282','2228']],
    ['Constructions', ['222']],
    ['Matériel et outillage industriels', ['223']],
    ['Matériel informatique', ['2283']],
    ['Matériel de transport', ['224']],
    ['Immobilisations en cours', ['23'], true],
    ['Autres immobilisations corporelles', ['20', '22', '24'], true],
  ]],
];
const columns = ['brutDebut','acquisitions','cessions','brutFin','amortDebut','dotations','regul','amortFin','vcn'];
const sum = (rows) => Object.fromEntries(columns.map((key) => [key, rows.reduce((s,r) => s+r[key], 0)]));

export function depreciationTable(opening, moves) {
  const groups = families.map(([title, items]) => ({
    title, rows: items.map(([label, prefixes, optional]) => ({ label, prefixes, optional, ...sum([]) })),
  }));
  const all = groups.flatMap((g) => g.rows);
  for (const [balances, start] of [[opening,true], [moves,false]]) {
    for (const { account, debit, credit } of balances) {
      const amort = account.startsWith('28');
      const code = amort ? '2'+account.slice(2) : account;
      const row = all.find((r) => r.prefixes.some((p) => code.startsWith(p)));
      if (!row) continue; // Immobilisations financières, provisions (29) et autres classes.
      if (amort) {
        if (start) row.amortDebut += credit - debit;
        else { row.dotations += credit; row.regul += debit; }
      } else if (start) row.brutDebut += debit - credit;
      else { row.acquisitions += debit; row.cessions += credit; }
    }
  }
  for (const r of all) {
    r.brutFin = r.brutDebut + r.acquisitions - r.cessions;
    r.amortFin = r.amortDebut + r.dotations - r.regul;
    r.vcn = r.brutFin - r.amortFin;
  }
  const order = ['221','222','223','2216','2282','2283','224','23','20'];
  groups[1].rows.sort((a,b) => order.indexOf(a.prefixes[0]) - order.indexOf(b.prefixes[0]));
  for (const g of groups) {
    g.rows = g.rows.filter((r) => !r.optional || columns.some((k) => r[k]));
    g.total = sum(g.rows);
  }
  return { groups, total: sum(all) };
}

// Même source et mêmes signes que les lignes du tableau des flux indirects.
export function reportNotes(n, previous, labelOf, report, contributions) {
  const balances = (items) => new Map(items.map((a) => [a.account,a.debit-a.credit]));
  const end = balances(n.cumul), start = balances(n.opening);
  const notes = report.notes.list;
  const immo = notes.find((nt) => nt.type === 'immo');
  if (immo) {
    const before = balances(previous.cumul);
    const rows = [...new Set([...end.keys(), ...before.keys()])].sort()
      .filter((a) => /^2[0-689]/.test(a) && (end.get(a) || before.get(a)))
      .map((account) => ({ account, label: labelOf(account), amount: fromMillimes(end.get(account)||0),
        prev: report.with_prev ? fromMillimes(before.get(account)||0) : null }));
    immo.sections = [{ rows }];
  }
  const parts = new Map();
  for (const {key, account, effect} of contributions) {
    if (!effect || key === 'resultat' || key === 'tresorerie') continue;
    if (!parts.has(key)) parts.set(key, []);
    parts.get(key).push({ account, label: labelOf(account), amount: fromMillimes(end.get(account)||0),
      prev: fromMillimes(start.get(account)||0), effect: fromMillimes(effect) });
  }
  for (const line of report.flux.lines) {
    const rows = parts.get(line.key);
    if (!rows) continue;
    rows.sort((a,b) => a.account.localeCompare(b.account));
    line.note = notes.length + 1;
    notes.push({ type: 'flow', title: line.label, num: line.note, sections: [{rows}], total: line.amount });
  }
}
