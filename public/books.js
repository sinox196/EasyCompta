// Filtres par colonne des écritures, de la balance et du grand livre : les mêmes à l'écran
// (app.js) et dans les exports Excel et PDF (routes/entries.js). Calculs en millimes.
const norm = (v) => String(v ?? '').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').trim();
const has = (value, q) => !q || norm(value).includes(norm(q));
const starts = (value, q) => String(value ?? '').startsWith(String(q || '').trim());
const mil = (n) => Math.round(Number(n || 0) * 1000);
const day = (s) => String(s).slice(0, 10).split('-').reverse().join('/');

/** Montant cherché : « 100,500 » (exact), « >=100 », « <50 »… Une saisie incomplète (« > ») ne filtre pas encore. */
export function amountMatches(n, q) {
  const s = String(q || '').replace(/\s/g, '').replace(',', '.');
  if (!s || /^(>=|<=|>|<|=)?-?$/.test(s)) return true;
  const m = s.match(/^(>=|<=|>|<|=)?(-?\d+(?:\.\d*)?)$/);
  if (!m) return false;
  const d = mil(n) - mil(m[2]);
  return { '>': d > 0, '<': d < 0, '>=': d >= 0, '<=': d <= 0, '=': d === 0 }[m[1] || '='];
}

/** Une écriture reste entière, même si une seule de ses lignes correspond. */
export function filterEntries(entries, f = {}) {
  return entries.filter((e) => has(day(e.entry_date), f.date)
    && has([e.label, e.piece_ref, ...e.lines.flatMap((l) => [l.account, l.label, l.third_party])].join(' '), f.q)
    && e.lines.some((l) => starts(l.account, f.code)
      && has([e.label, e.piece_ref, l.label, l.account_label, l.third_party].join(' '), f.text)
      && amountMatches(l.debit, f.debit) && amountMatches(l.credit, f.credit)));
}

/** Lignes de la balance : { account, label, debit, credit }. */
export function filterBalance(accounts, f = {}) {
  return accounts.filter((a) => {
    const net = mil(a.debit) - mil(a.credit);
    return starts(a.account, f.cls) && starts(a.account, f.account) && has(a.label, f.label)
      && amountMatches(a.debit, f.debit) && amountMatches(a.credit, f.credit)
      && amountMatches(Math.max(0, net) / 1000, f.sd) && amountMatches(Math.max(0, -net) / 1000, f.sc);
  });
}

const groupKey = (l) => `${l.account}|${l.party || ''}`;

/** Lignes du grand livre (déjà rangées par compte, puis par tiers en auxiliaire), avec le solde progressif `running` des lignes retenues. */
export function filterLedger(lines, f = {}) {
  const net = new Map();
  const out = [];
  for (const l of lines) {
    if (!has([l.label, l.third_party, l.party, l.piece_ref, l.account].join(' '), f.q) || !has(day(l.entry_date), f.date)
      || !has(l.journal, f.jnl) || !has(l.mvt, f.mvt) || !has(l.piece_ref, f.ref)
      || !has([l.label, l.third_party, l.party].join(' '), f.text) || !has(l.lettre || l.lettrage, f.letter) || !has(l.document_id, f.doc)
      || !amountMatches(l.debit, f.debit) || !amountMatches(l.credit, f.credit)
      || (f.side === 'd' && !(Number(l.debit) > 0)) || (f.side === 'c' && !(Number(l.credit) > 0))) continue;
    const key = groupKey(l);
    const sum = (net.get(key) || 0) + mil(l.debit) - mil(l.credit);
    net.set(key, sum);
    // Le filtre de solde porte sur le solde progressif affiché.
    if (amountMatches(sum / 1000, f.net)) out.push({ ...l, running: sum / 1000 });
  }
  return out;
}

/** Grand livre filtré, regroupé par compte (et par tiers en auxiliaire). */
export function ledgerGroups(lines, f = {}) {
  const groups = new Map();
  for (const l of filterLedger(lines, f)) {
    const key = groupKey(l);
    if (!groups.has(key)) groups.set(key, { account: l.account, party: l.party, lines: [] });
    groups.get(key).lines.push(l);
  }
  return [...groups.values()];
}

/** Soldes débiteur et créditeur d'une ligne de balance. */
export function balanceAmounts(a) {
  const net = (mil(a.debit) - mil(a.credit)) / 1000;
  return { ...a, sd: Math.max(0, net), sc: Math.max(0, -net) };
}

export function totals(rows) {
  const sum = (key) => rows.reduce((t, row) => t + mil(row[key]), 0);
  const d = sum('debit'), c = sum('credit');
  return { debit: d / 1000, credit: c / 1000, net: (d - c) / 1000, sd: sum('sd') / 1000, sc: sum('sc') / 1000 };
}
