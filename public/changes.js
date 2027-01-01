// Ce qui a changé dans une écriture entre deux versions de ses lignes : comptes remplacés et
// lignes ajoutées. Sert à proposer le même changement sur les autres écritures (app.js).

export const millimes = (v) => Math.round((Number(String(v ?? '').replace(',', '.')) || 0) * 1000);

const read = (lines) => lines.map((l) => ({
  account: String(l.account || '').trim(), label: l.account_label || '', d: millimes(l.debit), c: millimes(l.credit),
})).filter((l) => l.account);

const sums = (lines) => {
  const m = new Map();
  for (const l of lines) {
    const t = m.get(l.account) || { d: 0, c: 0, label: '' };
    t.d += l.d; t.c += l.c; t.label ||= l.label;
    m.set(l.account, t);
  }
  return m;
};

// Retire des deux listes les lignes qui vont ensemble, et rend les paires.
function pair(before, after, same) {
  const pairs = [];
  for (let i = 0; i < before.length; i += 1) {
    const j = after.findIndex((l) => same(before[i], l));
    if (j < 0) continue;
    pairs.push([before[i], after[j]]);
    before.splice(i, 1);
    after.splice(j, 1);
    i -= 1;
  }
  return pairs;
}

export function entryChanges(before = [], after = []) {
  const old = read(before);
  const now = read(after);
  const b = sums(old);
  const a = sums(now);
  const out = [];
  const sameAmount = (x, y) => x.d === y.d && x.c === y.c;
  const sameSide = (x, y) => Boolean(x.d) === Boolean(y.d) && Boolean(x.c) === Boolean(y.c);
  const replaced = ([x, y]) => {
    if (!out.some((o) => o.from === x.account && o.account === y.account)) {
      out.push({ action: 'replace_account', from: x.account, account: y.account, account_label: y.label });
    }
  };
  // Lignes inchangées, puis remplacement ligne par ligne : même montant, autre compte. Le nouveau
  // compte peut déjà exister dans l'écriture, et l'ancien y rester sur une autre ligne.
  pair(old, now, (x, y) => x.account === y.account && sameAmount(x, y));
  pair(old, now, sameAmount).forEach(replaced);
  // Montant corrigé en même temps que le compte : une seule ligne de chaque côté, même sens.
  pair(old, now, (x, y) => x.account === y.account);
  if (old.length === 1 && now.length === 1 && sameSide(old[0], now[0])) replaced([old[0], now[0]]);
  // Ligne ajoutée : son montant est compensé par la hausse d'un compte déjà présent, côté opposé.
  for (const k of [...a.keys()].filter((x) => !b.has(x))) {
    if (out.some((o) => o.account === k)) continue;
    const t = a.get(k);
    if (!!t.d === !!t.c) continue;
    const side = t.d ? 'D' : 'C';
    const amount = t.d || t.c;
    const bal = [...a.keys()].find((x) => b.has(x) && (side === 'D' ? a.get(x).c - b.get(x).c : a.get(x).d - b.get(x).d) === amount);
    if (!bal) continue;
    const prefix = /^[45]/.test(bal) ? bal.slice(0, 2) : bal;
    out.push({ action: 'add_line', account: k, account_label: t.label, amount: amount / 1000, side, balance_prefix: prefix, balance_account: bal });
  }
  return out;
}
