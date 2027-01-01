// Grand livre d'un autre logiciel → écritures au modèle EasyCompta.
//
// Le fichier est déjà en lignes et colonnes (read.js). Ici on trouve ce que contient chaque
// colonne, dans cet ordre :
//  1. ligne d'en-tête (Axeane, Sage, Ciel, FEC, export EasyCompta…), sur une ou deux lignes ;
//  2. sans en-tête, le contenu : dates, numéros de compte, deux colonnes de montants qui
//     s'équilibrent ;
//  3. sinon l'IA donne les colonnes (src/ai/import-layout.js) ou le cabinet les choisit.
// Le compte est dans une colonne, ou sur une ligne de titre au-dessus de ses mouvements.
// Les montants viennent toujours du fichier ; un total débit ≠ crédit est signalé.

import { JOURNALS } from '../accounting/plan-comptable.js';
import { AUX_BASE } from '../accounting/plan-resolve.js';
import { fromMillimes } from '../accounting/money.js';
import { plain, cellText, isBlank, isAmount, amountOf, signedOf, dateOf, yearInTitles, accountOf } from './values.js';

export const FIELDS = ['date', 'journal', 'mvt', 'piece', 'account', 'accountLabel', 'label', 'lettrage', 'third', 'debit', 'credit', 'amount', 'sens', 'solde'];
const COLS = {
  date: /^(date|dates|date (de l.?)?(ecriture|operation|piece|comptable|compta|mvt|mouvement)|ecrituredate)$/,
  journal: /^(journal|jnl|jl|jal|jrn|c\.?\s?j\.?|code (journal|jnl|jal|j\.?)|journalcode)$/,
  mvt: /^(mvt|mouvement|n.?\s*mvt|ecriturenum)$/,
  piece: /^(piece|n.?\s*(de\s*)?piece|(num|numero)\.?\s*(de\s*)?(piece|document)|piece comptable|pieceref|reference|ref\.?( piece)?|ref\.?\s*\/?\s*n.?\s*doc|n.?\s*doc(ument)?|n.?\s*ecriture|n.?\s*facture)$/,
  account: /^(compte|cpt|cpte|n.?\s*(de\s*)?(compte|cpte|cpt)|(num|numero)\.?\s*(de\s*)?compte( general)?|code compte|compte (general|comptable)|comptenum|account)$/,
  accountLabel: /^(intitules?(\s*(du\s*)?compte)?|(libelle|designation|nom)\s*(du\s*)?compte|comptelib)$/,
  label: /^(libelles?|designation|description|libelle\s*(de l.?\s*|d.?\s*|du\s*)?(ecriture|operation|mouvement|mvt)|ecriturelib|nature (de l.?)?operation)$/,
  lettrage: /^(lettrage|lettage|let\.?|lett\.?|l\.?|lettre|code lettrage|ecriturelet)$/,
  third: /^(tiers|partenaire|compte tiers|code tiers|auxiliaire|compauxlib)$/,
  debit: /^((mouvements?|mvts?|montant|total)\s*)?debits?\s*(\(.*\)|dt|tnd|en dinars?)?$/,
  credit: /^((mouvements?|mvts?|montant|total)\s*)?credits?\s*(\(.*\)|dt|tnd|en dinars?)?$/,
  amount: /^montant\s*(\(.*\)|dt|tnd)?$/,
  sens: /^(sens|d\s*\/\s*c|dc|d\.c\.?)$/,
  solde: /^(solde|soldes|solde (progressif|cumule|courant)|cumul|solde\s*\(.*\))$/,
};

const found = (cells) => {
  const cols = {};
  cells.forEach((c, j) => {
    const t = plain(c);
    for (const k of FIELDS) if (cols[k] === undefined && COLS[k].test(t)) { cols[k] = j; break; }
  });
  return cols;
};
const hasMoney = (c) => (c.debit !== undefined && c.credit !== undefined) || (c.amount !== undefined && c.sens !== undefined);

/** Colonnes lues dans la ligne d'en-tête (ou deux lignes superposées). */
export function headerLayout(matrix) {
  const max = Math.min(matrix.length, 60);
  for (let i = 0; i < max; i++) {
    const cols = found(matrix[i]);
    if (cols.date !== undefined && hasMoney(cols)) return { header: i, cols };
  }
  for (let i = 0; i + 1 < max; i++) {
    const cols = { ...found(matrix[i]), ...found(matrix[i + 1]) };
    if (cols.date !== undefined && hasMoney(cols)) return { header: i + 1, cols };
  }
  return null;
}

/** Colonnes devinées à partir du contenu (fichier sans en-tête). */
export function contentLayout(matrix) {
  const year = yearInTitles(matrix);
  const rows = matrix.filter((r) => r.some((c) => dateOf(c, { year })) && r.filter((c) => !isBlank(c)).length >= 3);
  if (rows.length < 2) return null;
  const width = Math.max(...rows.map((r) => r.length));
  const stats = Array.from({ length: width }, (_, j) => {
    const v = rows.map((r) => r[j]).filter((x) => !isBlank(x));
    const texts = v.map(cellText);
    return {
      j, n: v.length,
      dates: v.filter((x) => dateOf(x, { year }) && !(typeof x === 'number')).length,
      accounts: texts.filter((t) => t.length >= 3 && accountOf(t)).length,
      amounts: v.filter(isAmount).length,
      decimals: texts.filter((t) => /[.,]\d{1,3}\)?-?$/.test(t)).length,
      letters: texts.filter((t) => /[a-z]{2}/i.test(t)).length,
      distinct: new Set(texts).size,
      len: texts.reduce((s, t) => s + t.length, 0) / (texts.length || 1),
      digits: texts.reduce((s, t) => s + (/^\d+$/.test(t) ? t.length : 0), 0) / (texts.length || 1),
    };
  });
  const cols = {};
  const free = (s) => !Object.values(cols).includes(s.j) && s.n;
  const date = stats.filter((s) => s.dates >= rows.length * 0.6).sort((a, b) => b.dates - a.dates || a.j - b.j)[0];
  if (!date) return null;
  cols.date = date.j;

  // Montants : deux colonnes jamais remplies ensemble et de même total, ou montant + sens.
  const money = stats.filter((s) => free(s) && s.amounts >= s.n * 0.97 && !s.dates);
  let best = null;
  for (const a of money) for (const b of money) {
    if (b.j <= a.j) continue;
    let both = 0, one = 0, sa = 0, sb = 0;
    for (const r of rows) {
      const x = amountOf(r[a.j]), y = amountOf(r[b.j]);
      sa += x; sb += y;
      if (x && y) both++; else if (x || y) one++;
    }
    if (both > rows.length * 0.01 || one < rows.length * 0.9 || !sa || !sb) continue;
    const score = (sa === sb ? 10 : 0) + one / rows.length - (b.j - a.j) * 0.01;
    if (!best || score > best.score) best = { a, b, score };
  }
  if (best) { cols.debit = best.a.j; cols.credit = best.b.j; } else {
    const sens = stats.find((s) => free(s) && s.n >= rows.length * 0.9 && s.distinct <= 2 && rows.every((r) => isBlank(r[s.j]) || /^(d|c|db|cr|debit|credit)$/.test(plain(r[s.j]))));
    const amount = money.filter((s) => s.n >= rows.length * 0.9).sort((a, b) => b.decimals - a.decimals)[0];
    if (!sens || !amount) return null;
    cols.sens = sens.j; cols.amount = amount.j;
  }
  // Compte : chiffres (≥ 3) répétés d'une ligne à l'autre ; le plus long l'emporte sur une pièce.
  const account = stats.filter((s) => free(s) && s.accounts >= s.n * 0.9 && s.n >= rows.length * 0.8 && s.decimals < s.n * 0.1 && s.distinct < Math.max(3, rows.length * 0.9))
    .sort((a, b) => Math.round(b.digits) - Math.round(a.digits) || a.distinct - b.distinct)[0];
  if (account) cols.account = account.j;
  const solde = money.find((s) => free(s) && s.j > (cols.credit ?? cols.amount) && (s.decimals || s.n >= rows.length * 0.5));
  if (solde) cols.solde = solde.j;
  const label = stats.filter((s) => free(s) && s.letters >= s.n * 0.3 && s.len >= 5).sort((a, b) => b.len * Math.min(b.distinct, 50) - a.len * Math.min(a.distinct, 50))[0];
  if (label) cols.label = label.j;
  // Intitulé : toujours le même texte pour un même compte.
  if (account) {
    const intitule = stats.find((s) => {
      if (!free(s) || s.letters < s.n * 0.8 || s.len < 5 || s.distinct < 2) return false;
      const m = new Map();
      return rows.every((r) => { const k = cellText(r[account.j]); const t = cellText(r[s.j]); if (m.has(k) && m.get(k) !== t) return false; m.set(k, t); return true; });
    });
    if (intitule) cols.accountLabel = intitule.j;
  }
  const journal = stats.filter((s) => free(s) && s.n >= rows.length * 0.8 && s.len <= 10 && s.letters >= s.n * 0.5 && s.distinct <= Math.max(3, Math.min(60, rows.length * 0.2))).sort((a, b) => a.distinct - b.distinct)[0];
  if (journal) cols.journal = journal.j;
  const piece = stats.filter((s) => free(s) && s.n >= rows.length * 0.5 && s.len <= 20 && s.distinct > 1).sort((a, b) => b.n - a.n || a.j - b.j)[0];
  if (piece) cols.piece = piece.j;
  return { header: -1, cols };
}

// Ligne de titre d'un compte : « 43210000 — Libellé », « Compte : 401100 FOURNISSEUR X », « 401100 ».
const HEADING = /^(?:(?:compte|cpte|cpt)\s*(?:general|n.?|numero)?\s*[:.]?\s*)?([1-9]\d{2,11}|[1-7]\d{2,}[A-Z][A-Z0-9_.-]*)(?:\s*[—–:-]\s*|\s+|$)(.*)$/i;
const OPENING = /^(report( a nouveau)?s?|a[ -]?nouveaux?|r\.?\s?a\.?\s?n\.?|solde\s*(initial|precedent|anterieur|reporte|d.?ouverture|au 0?1[/.-]0?1)|ouverture|balance d.?ouverture|cumuls? (anterieurs?|au 0?1))/;
const TOTAL = /^(sous[- ]?total|totaux|total|cumul|solde|a reporter|report)/;

/** Lignes de mouvements du fichier, avec les lignes laissées de côté. */
export function ledgerLines(matrix, { header, cols, order }) {
  const year = yearInTitles(matrix);
  const at = (row, k) => (cols[k] !== undefined ? row[cols[k]] : '');
  const text = (row, k, max) => cellText(at(row, k)).slice(0, max);
  const lines = [];
  const skipped = [];
  let account = cols.account === undefined ? null : undefined;
  let heading = '';
  const opened = new Set();
  for (let i = header + 1; i < matrix.length; i++) {
    const row = matrix[i];
    const filled = [...new Set(row.map(cellText).filter(Boolean))];
    if (!filled.length) continue;
    const date = dateOf(at(row, 'date'), { order, year });
    let debit; let credit;
    if (cols.debit !== undefined && cols.credit !== undefined) {
      debit = amountOf(at(row, 'debit'));
      credit = amountOf(at(row, 'credit'));
    } else {
      const s = /^(c|cr|credit)/.test(plain(at(row, 'sens'))) ? -1 : 1;
      const m = amountOf(at(row, 'amount')) * s;
      debit = m > 0 ? m : 0;
      credit = m < 0 ? -m : 0;
    }
    if (cols.account === undefined && !date) {
      const h = HEADING.exec(filled.join(' '));
      if (h && !filled.some((t) => t !== h[1] && isAmount(t) && /[.,]/.test(t)) && !dateOf(filled[0], { year })) {
        account = h[1].toUpperCase();
        heading = h[2].trim().slice(0, 200);
        continue;
      }
    }
    const first = plain(filled.find((t) => /[a-z]/i.test(t)) || '');
    let day = date;
    let opening = false;
    if (!day && account && year && !opened.has(account) && OPENING.test(first)) {
      // Solde d'ouverture écrit sans date en tête du compte : à-nouveaux au 1er janvier.
      if (!debit && !credit && cols.solde !== undefined) { const s = signedOf(at(row, 'solde')); debit = s > 0 ? s : 0; credit = s < 0 ? -s : 0; }
      if (debit || credit) { day = `${year}-01-01`; opening = true; const net = debit - credit; debit = Math.max(net, 0); credit = Math.max(-net, 0); if (!net) continue; }
    }
    if (!day || (!debit && !credit)) {
      if (!date && !debit && !credit && !TOTAL.test(first) && lines.length && cols.label !== undefined && filled.length === 1 && text(row, 'label', 250) && account !== null && lines[lines.length - 1].row === i) {
        // Suite du libellé à la ligne suivante.
        const l = lines[lines.length - 1];
        l.label = `${l.label} ${filled[0]}`.slice(0, 250);
        l.row = i + 1;
        continue;
      }
      if (!TOTAL.test(first) && (debit || credit || date)) skipped.push({ row: i + 1, text: filled.join(' | ').slice(0, 160), amount: debit - credit });
      continue;
    }
    const raw = cols.account !== undefined ? accountOf(at(row, 'account')) : account;
    if (!raw) { skipped.push({ row: i + 1, text: filled.join(' | ').slice(0, 160), amount: debit - credit, account: true }); continue; }
    if (account) opened.add(account);
    const mvt = Number.parseInt(text(row, 'mvt', 12), 10);
    lines.push({
      row: i + 1, date: day, source: opening ? 'AN' : text(row, 'journal', 20).toUpperCase(), opening,
      mvt: mvt > 0 && mvt < 2147483647 ? mvt : null,
      piece: text(row, 'piece', 100),
      account: raw,
      account_label: cols.account === undefined ? heading : text(row, 'accountLabel', 200),
      label: text(row, 'label', 250) || (cols.account === undefined ? text(row, 'accountLabel', 250) : ''),
      third_party: text(row, 'third', 200),
      lettrage: text(row, 'lettrage', 20),
      // Montant négatif : même valeur de l'autre côté.
      debit: Math.max(debit, 0) + Math.max(-credit, 0),
      credit: Math.max(credit, 0) + Math.max(-debit, 0),
    });
  }
  return { lines, skipped, year };
}

const bal = (ls) => ls.reduce((s, l) => s + l.debit - l.credit, 0);
const push = (map, k, ...v) => (map.get(k) || map.set(k, []).get(k)).push(...v);

// Regroupement en écritures : journal + mois + Mvt quand le fichier a des numéros de
// mouvement ; sinon journal + date + pièce (ou libellé). Un groupe déséquilibré est réuni
// avec les autres du même journal et du même jour, puis avec celui du même mois qui le solde.
function groupLines(lines) {
  const byMvt = lines.length > 0 && lines.every((l) => l.mvt);
  const groups = new Map();
  for (const l of lines) push(groups, byMvt ? `${l.source}|${l.date.slice(0, 7)}|${l.mvt}` : `${l.source}|${l.date}|${l.piece || `#${l.label}`}`, l);
  const entries = [];
  const days = new Map();
  for (const ls of groups.values()) bal(ls) === 0 ? entries.push(ls) : push(days, `${ls[0].source}|${ls[0].date}`, ...ls);
  const months = new Map();
  const joined = (ls) => ls.map((l) => ({ ...l, mvt: null }));
  for (const ls of days.values()) bal(ls) === 0 ? entries.push(joined(ls)) : push(months, `${ls[0].source}|${ls[0].date.slice(0, 7)}`, ls);
  const spread = [];
  const unbalanced = [];
  const spreadOut = (list) => {
    const ls = list.flat();
    const main = list.reduce((a, b) => (b.length > a.length ? b : a))[0].date;
    spread.push({ source: ls[0].source, dates: [...new Set(ls.map((l) => l.date))].sort(), date: main, lignes: ls.length });
    entries.push(joined(ls).map((l) => ({ ...l, date: main })));
  };
  for (const list of months.values()) {
    const left = [...list];
    for (let i = 0; i < left.length; i++) {
      const j = left.findIndex((o, k) => k > i && bal(o) === -bal(left[i]));
      if (j > 0) { spreadOut([left[i], left[j]]); left.splice(j, 1); left.splice(i, 1); i--; }
    }
    if (left.length > 1 && bal(left.flat()) === 0) { spreadOut(left); left.length = 0; }
    for (const ls of left) unbalanced.push({ journal: ls[0].source, date: ls[0].date, mvt: byMvt ? ls[0].mvt : null, piece: ls[0].piece, ecart: fromMillimes(bal(ls)), lignes: ls.length });
  }
  return { entries, unbalanced, spread, byMvt };
}

// Nature d'une écriture d'après ses comptes.
function kindOf(ls) {
  const has = (re, side) => ls.some((l) => re.test(l.account) && (!side || l[side]));
  if (has(/^53/)) return 'BQ';
  if (has(/^54/)) return 'CAI';
  if (has(/^(64|421|425)/) && has(/^(42|43|45)/, 'credit')) return 'PAIE';
  if (has(/^411/) && has(/^70/)) return 'VTE';
  if (has(/^40[14]/) && has(/^(6|2|3)/)) return 'ACH';
  return 'OD';
}

// Journal EasyCompta de chaque code du fichier : même code, sinon nature des écritures du
// journal (70 % au moins), sinon son nom.
function journalMap(entries, overrides = {}) {
  const by = new Map();
  for (const ls of entries) push(by, ls[0].source, ls);
  const map = {};
  for (const [code, list] of by) {
    if (!code) continue;
    const name = plain(code).replace(/[^a-z0-9]/g, '');
    const key = name.toUpperCase();
    const counts = {};
    for (const ls of list) { const k = kindOf(ls); counts[k] = (counts[k] || 0) + 1; }
    const [top, n] = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
    const first = list.every((ls) => ls[0].date.slice(5) === '01-01');
    map[code] = overrides[code] && JOURNALS[overrides[code]] ? overrides[code]
      : JOURNALS[key] ? key
        : /^(an|ran|anouv|report|ouv|bilouv)/.test(name) || (first && list.some((ls) => ls.some((l) => /^(a\.? ?n\.?|a[ -]?nouveau|r\.?a\.?n|report|solde)/.test(plain(l.label))))) ? 'AN'
          : top !== 'OD' && n >= list.length * 0.7 ? top
            : /^(ac|ha)/.test(name) ? 'ACH' : /^v(e|t|$)/.test(name) ? 'VTE' : /^(bq|ba|bn)/.test(name) ? 'BQ' : /^(ca|cs)/.test(name) ? 'CAI' : /^(pa|sal)/.test(name) ? 'PAIE' : 'OD';
  }
  return map;
}

// Comptes du fichier au modèle EasyCompta : 8 chiffres, complétés par des zéros (« 401100 »
// → 40110000). Un code de tiers avec des lettres (« 401STEG ») reçoit un compte 4011xxxx.
export function accountMap(codes, known = new Set()) {
  const map = new Map();
  const used = new Set(known);
  const taken = new Map();
  const numeric = [...codes].filter((c) => /^\d+$/.test(c)).sort((a, b) => b.length - a.length || a.localeCompare(b));
  for (const c of numeric) {
    let to = c.length >= 8 || known.has(c) ? c : c.padEnd(8, '0');
    // « 4011 » et « 401100 » dans le même fichier : deux comptes, on ne les confond pas.
    if (taken.has(to) && taken.get(to) !== c) to = c;
    taken.set(to, c);
    used.add(to);
    map.set(c, to);
  }
  for (const c of [...codes].filter((x) => !/^\d+$/.test(x)).sort()) {
    const root = /^\d+/.exec(c)[0];
    const base = (AUX_BASE[root.slice(0, 3)] || root).slice(0, 7);
    let n = 1;
    while (used.has(base + String(n).padStart(8 - base.length, '0'))) n++;
    const to = base + String(n).padStart(8 - base.length, '0');
    used.add(to);
    map.set(c, to);
  }
  return map;
}

/**
 * @param {any[][]} matrix
 * @param {{layout?:object, journals?:object, known?:Set<string>}} opts
 *   layout : { header, cols, order } choisi par l'IA ou par le cabinet
 */
export function parseLedger(matrix, { layout = null, journals = {}, known } = {}) {
  let chosen = layout;
  let source = layout ? 'given' : 'header';
  if (!chosen) {
    chosen = headerLayout(matrix);
    const ok = (l) => { const r = l && ledgerLines(matrix, l); return r && r.lines.length && bal(r.lines) === 0; };
    if (!ok(chosen)) {
      const guess = contentLayout(matrix);
      if (guess && (ok(guess) || !chosen)) { chosen = guess; source = 'content'; }
    }
  }
  if (!chosen) {
    const seen = matrix.slice(0, 3).map((r) => r.map(cellText).filter(Boolean).slice(0, 10).map((c) => c.slice(0, 25)).join(' | ')).filter(Boolean);
    return { error: `Colonnes non trouvées : il faut au moins « Date », « Débit » et « Crédit » (et « Compte », ou des lignes de groupe « 43210000 — Libellé »). Début du fichier lu : ${seen.join(' / ') || '(vide)'}` };
  }
  const { lines, skipped, year } = ledgerLines(matrix, chosen);
  const { entries, unbalanced, spread, byMvt } = groupLines(lines);
  const jmap = journalMap(entries, journals);
  const targets = new Map();
  for (const j of Object.values(jmap)) targets.set(j, (targets.get(j) || 0) + 1);
  const accounts = accountMap(new Set(lines.map((l) => l.account)), known);
  for (const ls of entries) {
    const journal = ls[0].source ? jmap[ls[0].source] : kindOf(ls);
    for (const l of ls) {
      l.journal = journal;
      l.file_account = l.account;
      l.account = accounts.get(l.account);
      if (/\D/.test(l.file_account) && !l.account_label) l.account_label = l.file_account.replace(/^\d+[_.-]?/, '');
      // Deux journaux du fichier réunis en un seul : leurs numéros de mouvement se croisent.
      if (targets.get(journal) > 1 || !ls[0].source) l.mvt = null;
    }
  }
  for (const u of unbalanced) u.journal = jmap[u.journal] || u.journal || '';
  const debit = lines.reduce((s, l) => s + l.debit, 0);
  const credit = lines.reduce((s, l) => s + l.credit, 0);
  return { entries, lines: lines.length, skipped, unbalanced, spread, byMvt, journals: jmap, accounts, layout: chosen, source, year, debit, credit };
}
