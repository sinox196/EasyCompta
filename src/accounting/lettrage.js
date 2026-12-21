// Lettrage automatique : rapproche chaque facture (fournisseur ou client) de son
// règlement (ligne de relevé bancaire, caisse...). Une facture et son paiement
// reçoivent le même code de lettrage ; ce qui reste non lettré est dû.

import { partnerKey } from './entries.js';

// Côté "facture" de chaque compte de tiers : 401/404 au crédit, 411 au débit.
const SIDES = [
  { prefix: '401', invoiceSide: 'credit' },
  { prefix: '404', invoiceSide: 'credit' },
  { prefix: '411', invoiceSide: 'debit' },
];

export function sideFor(account) {
  return SIDES.find((s) => account.startsWith(s.prefix)) || null;
}

function key(name) {
  return partnerKey('t', name).slice(2);
}

// Deux noms désignent le même tiers si l'un contient l'autre une fois normalisés
// ("STEG" et "STEG DISTRICT TUNIS", "ALPHA SARL" et "Alpha").
function samePartner(a, b) {
  if (!a || !b) return false;
  if (a.startsWith('#') || b.startsWith('#')) return a === b;
  return a === b || (a.length >= 3 && b.includes(a)) || (b.length >= 3 && a.includes(b));
}

/**
 * @param {{id:number, account:string, third_party:string, auxiliary?:boolean, debit:number, credit:number, date:string, withholding?:number}[]} lines
 *   lignes non lettrées des comptes 401/404/411 (montants en millimes)
 * @returns {{code:string, lineIds:number[], partial:boolean}[]}
 */
export function matchLines(lines) {
  const matches = [];
  for (const { prefix, invoiceSide } of SIDES) {
    // Tiers : le compte auxiliaire (40110001…) s'il y en a un, sinon le nom du tiers.
    const pool = lines.filter((l) => l.account.startsWith(prefix)).map((l) => ({ ...l, k: l.auxiliary ? `#${l.account}` : key(l.third_party) }));
    const amountOf = (l, side) => (side === 'debit' ? l.debit : l.credit);
    const paySide = invoiceSide === 'debit' ? 'credit' : 'debit';
    const invoices = pool.filter((l) => amountOf(l, invoiceSide) > 0).sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
    const payments = pool.filter((l) => amountOf(l, paySide) > 0).sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
    const used = new Set();

    for (const pay of payments) {
      const amount = amountOf(pay, paySide);
      // Factures du même tiers (ou toutes si le paiement n'a pas de nom de tiers).
      const candidates = invoices.filter((inv) => !used.has(inv.id) && (pay.k ? samePartner(inv.k, pay.k) : true));
      // 1. Une facture du même montant (ou du montant net de la retenue à la source).
      let hit = candidates.find((inv) => amountOf(inv, invoiceSide) === amount);
      let partial = false;
      if (!hit) {
        hit = candidates.find((inv) => inv.withholding > 0 && amountOf(inv, invoiceSide) - inv.withholding === amount);
        partial = Boolean(hit);
      }
      // Sans nom de tiers, un montant identique ne suffit que s'il est unique.
      if (hit && !pay.k && candidates.filter((inv) => amountOf(inv, invoiceSide) === amountOf(hit, invoiceSide)).length > 1) hit = null;
      if (hit) {
        used.add(hit.id);
        matches.push({ code: `L${pay.id}`, lineIds: [hit.id, pay.id], partial });
        continue;
      }
      // 2. Un paiement qui règle plusieurs factures du même tiers (les plus anciennes d'abord).
      if (!pay.k) continue;
      let sum = 0;
      const group = [];
      for (const inv of candidates) {
        sum += amountOf(inv, invoiceSide);
        group.push(inv);
        if (sum >= amount) break;
      }
      if (group.length > 1 && sum === amount) {
        group.forEach((g) => used.add(g.id));
        matches.push({ code: `L${pay.id}`, lineIds: [...group.map((g) => g.id), pay.id], partial: false });
      }
    }
  }
  return matches;
}

// Compte de tiers d'une ligne : le compte auxiliaire lui-même (40110001…), sinon le compte
// collectif + le nom du tiers.
export function tiersKey(account, thirdParty, auxiliary) {
  return auxiliary ? account : `${account.slice(0, 3)}|${key(thirdParty)}`;
}

/**
 * Reste dû de chaque facture : les règlements non lettrés d'un tiers (paiement par banque ou
 * caisse, avoir) soldent ses factures les plus anciennes d'abord ; une facture lettrée
 * partiellement (code « …P ») garde la différence avec les règlements de son groupe.
 * @param {{id:number, account:string, tiers:string, debit:number, credit:number, date:string, lettrage?:string|null}[]} lines
 *   lignes 40x / 411 non lettrées ou lettrées partiellement (montants en millimes)
 * @returns {Map<number, {total:number, paid:number, remaining:number}>} par ligne de facture
 */
export function openItems(lines) {
  const client = (l) => l.account.startsWith('411');
  const invoiceAmount = (l) => (client(l) ? l.debit - l.credit : l.credit - l.debit);
  const sorted = [...lines].sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
  const invoices = sorted.filter((l) => invoiceAmount(l) > 0);
  const payments = sorted.filter((l) => invoiceAmount(l) < 0);
  const out = new Map(invoices.map((l) => [l.id, { total: invoiceAmount(l), paid: 0, remaining: invoiceAmount(l), payments: [] }]));

  // Lettrages partiels : la facture est diminuée des règlements de son groupe.
  const free = [];
  for (const pay of payments) {
    const group = pay.lettrage ? invoices.filter((inv) => inv.lettrage === pay.lettrage) : [];
    if (!group.length) { free.push(pay); continue; }
    let left = -invoiceAmount(pay);
    for (const inv of group) {
      const o = out.get(inv.id);
      const take = Math.min(o.remaining, left);
      o.paid += take; o.remaining -= take; left -= take;
    }
  }
  // Règlements non lettrés : factures du même tiers, les plus anciennes d'abord.
  for (const pay of free) {
    let left = -invoiceAmount(pay);
    for (const inv of invoices) {
      if (left <= 0) break;
      if (inv.tiers !== pay.tiers || (client(inv) !== client(pay))) continue;
      const o = out.get(inv.id);
      if (o.remaining <= 0) continue;
      const take = Math.min(o.remaining, left);
      o.paid += take; o.remaining -= take; left -= take;
      o.payments.push(pay.id);
    }
  }
  return out;
}

// Lettre affichée d'un groupe de lettrage : A, B… Z, AA, AB… numérotées par compte, dans
// l'ordre où les groupes ont été créés.
export function letterOf(n) {
  let s = '';
  for (let k = n; k > 0; k = Math.floor((k - 1) / 26)) s = String.fromCharCode(65 + ((k - 1) % 26)) + s;
  return s;
}

/**
 * Lettrage partiel : chaque règlement non lettré est imputé sur les factures les plus
 * anciennes de son tiers (comme dans l'échéancier) ; une facture et les règlements imputés
 * dessus forment un groupe (relié aux autres factures que ces règlements touchent aussi).
 * @returns {number[][]} groupes d'ids de lignes (au moins une facture et un règlement)
 */
export function partialGroups(lines) {
  const open = openItems(lines.map((l) => ({ ...l, lettrage: null })));
  const parent = new Map();
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const join = (a, b) => {
    for (const x of [a, b]) if (!parent.has(x)) parent.set(x, x);
    parent.set(find(a), find(b));
  };
  for (const [inv, o] of open) for (const pay of o.payments) join(inv, pay);
  const groups = new Map();
  for (const x of parent.keys()) {
    const r = find(x);
    (groups.get(r) || groups.set(r, []).get(r)).push(x);
  }
  return [...groups.values()].filter((g) => g.length > 1).map((g) => g.sort((a, b) => a - b));
}
