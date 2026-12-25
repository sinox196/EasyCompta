// Fonctions partagées par les tableaux et leurs exports. Calculs en millimes.
const norm = v => String(v ?? '').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').trim();
const includes = (value, query) => !query || norm(value).includes(norm(query));
const mil = n => Math.round(Number(n || 0) * 1000);
const date = s => String(s).slice(0, 10).split('-').reverse().join('/');
export function amountMatches(n, query) {
  if (!query) return true;
  const m = String(query).replace(/\s/g, '').replace(',', '.').match(/^(>=|<=|>|<|=)?(-?\d+(?:\.\d{0,3})?)$/);
  if (!m) return false;
  const d = mil(n) - mil(m[2]);
  return ({ '>': d > 0, '<': d < 0, '>=': d >= 0, '<=': d <= 0, '=': d === 0 })[m[1] || '='];
}

export function journalRows(entries, f) {
  // Une écriture reste entière, même si une seule de ses lignes correspond.
  return entries.filter(e => includes(date(e.entry_date), f.date)
    && includes([e.label, e.piece_ref, e.mvt, ...e.lines.flatMap(l => [l.account, l.label, l.third_party, l.account_label])].join(' '), f.q)
    && e.lines.some(l => includes(l.account, f.code)
      && includes([e.label, e.piece_ref, l.label, l.account_label, l.third_party].join(' '), f.text)
      && amountMatches(l.debit, f.debit) && amountMatches(l.credit, f.credit)));
}

export function balanceRows(accounts, f) {
  return accounts.filter(a => a.account.startsWith(String(f.cls || ''))
    && a.account.startsWith(String(f.account || '').trim()) && includes(a.label, f.label)
    && amountMatches(a.debit, f.debit) && amountMatches(a.credit, f.credit)
    && amountMatches(a.sd, f.sd) && amountMatches(a.sc, f.sc));
}

export function balanceAmounts(a) {
  const net = (mil(a.debit) - mil(a.credit)) / 1000;
  return { ...a, sd: Math.max(0, net), sc: Math.max(0, -net) };
}

export function ledgerGroups(lines, f) {
  const groups = new Map();
  for (const l of lines) {
    if (!includes([l.label, l.third_party, l.piece_ref, l.account, l.party].join(' '), f.q)
      || !includes(date(l.entry_date), f.date) || !includes(l.journal, f.jnl)
      || !includes(l.mvt, f.mvt) || !includes(l.piece_ref, f.ref)
      || !includes([l.label, l.third_party, l.party].join(' '), f.text)
      || !includes(l.lettre || l.lettrage, f.letter)
      || !includes(l.document_id, f.doc)
      || !amountMatches(l.debit, f.debit) || !amountMatches(l.credit, f.credit)
      || (f.side === 'd' && !Number(l.debit)) || (f.side === 'c' && !Number(l.credit))) continue;
    const key = JSON.stringify([l.account, l.party]);
    if (!groups.has(key)) groups.set(key, { account: l.account, party: l.party, lines: [], net: 0 });
    const g = groups.get(key);
    g.net += mil(l.debit) - mil(l.credit);
    // Le filtre de solde porte sur le cumul affiché avant ce dernier filtre.
    if (amountMatches(g.net / 1000, f.net)) g.lines.push({ ...l, running: g.net / 1000 });
  }
  return [...groups.values()].filter(g => g.lines.length);
}

export function totals(rows) {
  const sum = key => rows.reduce((s, row) => s + mil(row[key]), 0);
  const d = sum('debit'), c = sum('credit');
  return { debit: d / 1000, credit: c / 1000, net: (d - c) / 1000, sd: sum('sd') / 1000, sc: sum('sc') / 1000 };
}
