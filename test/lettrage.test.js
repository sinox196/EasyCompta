import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchLines } from '../src/accounting/lettrage.js';
const sum = ({ total, paid, remaining }) => ({ total, paid, remaining });

const L = (id, account, third_party, debit, credit, date, withholding = 0) => ({ id, account, third_party, debit, credit, date, withholding });

test('facture fournisseur lettrée avec son paiement (nom approchant)', () => {
  const m = matchLines([L(1, '401', 'STEG', 0, 214500, '2026-10-01'), L(2, '401', 'STEG DISTRICT TUNIS', 214500, 0, '2026-10-10')]);
  assert.deepEqual(m.map((x) => x.lineIds), [[1, 2]]);
});

test('client : un virement règle deux factures', () => {
  const m = matchLines([
    L(1, '411', 'Alpha SARL', 1000000, 0, '2026-09-01'),
    L(2, '411', 'Alpha', 500000, 0, '2026-09-15'),
    L(3, '411', 'ALPHA', 0, 1500000, '2026-10-03'),
  ]);
  assert.deepEqual(m[0].lineIds, [1, 2, 3]);
});

test('paiement net de retenue à la source : lettrage partiel', () => {
  const m = matchLines([L(1, '401', 'Cabinet X', 0, 1000000, '2026-10-01', 15000), L(2, '401', 'Cabinet X', 985000, 0, '2026-10-20')]);
  assert.equal(m.length, 1);
  assert.equal(m[0].partial, true);
});

test('pas de lettrage entre tiers différents ou montants différents', () => {
  const m = matchLines([L(1, '401', 'STEG', 0, 100000, '2026-10-01'), L(2, '401', 'SONEDE', 100000, 0, '2026-10-02'), L(3, '401', 'STEG', 90000, 0, '2026-10-03')]);
  assert.equal(m.length, 0);
});

test('paiement sans nom : seulement si le montant est unique', () => {
  assert.equal(matchLines([L(1, '401', 'A', 0, 50000, '2026-10-01'), L(2, '401', '', 50000, 0, '2026-10-02')]).length, 1);
  assert.equal(matchLines([L(1, '401', 'A', 0, 50000, '2026-10-01'), L(3, '401', 'B', 0, 50000, '2026-10-01'), L(2, '401', '', 50000, 0, '2026-10-02')]).length, 0);
});

test('échéancier : un règlement partiel diminue le reste, les plus anciennes factures d\'abord', async () => {
  const { openItems } = await import('../src/accounting/lettrage.js');
  const l = (id, account, tiers, debit, credit, date, lettrage = null) => ({ id, account, tiers, debit, credit, date, lettrage });
  const open = openItems([
    l(1, '40110001', '40110001', 0, 1190000, '2026-11-02'),
    l(2, '40110001', '40110001', 0, 300000, '2026-11-05'),
    l(3, '40110001', '40110001', 1300000, 0, '2026-11-20'), // règlement banque
    l(4, '40110002', '40110002', 0, 100000, '2026-11-03'), // autre fournisseur, non réglé
    l(5, '41110001', '41110001', 500000, 0, '2026-11-04'), // client
    l(6, '41110001', '41110001', 0, 200000, '2026-11-10'), // encaissement caisse
  ]);
  assert.deepEqual(sum(open.get(1)), { total: 1190000, paid: 1190000, remaining: 0 });
  assert.deepEqual(sum(open.get(2)), { total: 300000, paid: 110000, remaining: 190000 });
  assert.deepEqual(sum(open.get(4)), { total: 100000, paid: 0, remaining: 100000 });
  assert.deepEqual(sum(open.get(5)), { total: 500000, paid: 200000, remaining: 300000 });
  assert.equal(open.has(3), false);
});

test('échéancier : lettrage partiel (retenue à la source) — reste la différence', async () => {
  const { openItems } = await import('../src/accounting/lettrage.js');
  const open = openItems([
    { id: 1, account: '40110001', tiers: '40110001', debit: 0, credit: 1190000, date: '2026-11-02', lettrage: 'L2P' },
    { id: 2, account: '40110001', tiers: '40110001', debit: 1178100, credit: 0, date: '2026-11-20', lettrage: 'L2P' },
  ]);
  assert.deepEqual(sum(open.get(1)), { total: 1190000, paid: 1178100, remaining: 11900 });
});

test('comptes auxiliaires sans nom de tiers : lettrage par compte', () => {
  const l = (id, account, debit, credit, date) => ({ id, account, third_party: '', auxiliary: true, debit, credit, date });
  const m = matchLines([
    l(1, '40110001', 0, 500000, '2026-01-05'),
    l(2, '40110002', 0, 500000, '2026-01-06'),
    l(3, '40110002', 500000, 0, '2026-01-20'),
    l(4, '40110001', 0, 300000, '2026-01-07'),
    l(5, '40110001', 800000, 0, '2026-01-25'),
  ]);
  assert.deepEqual(m.map((x) => x.lineIds.sort()), [[2, 3], [1, 4, 5]]);
});

test('lettrage partiel : facture 930, règlement 500 → même groupe', async () => {
  const { partialGroups } = await import('../src/accounting/lettrage.js');
  const l = (id, account, debit, credit, date) => ({ id, account, tiers: account, debit, credit, date });
  const g = partialGroups([
    l(1, '40110001', 0, 930000, '2026-03-02'),
    l(2, '40110001', 500000, 0, '2026-04-10'),
    l(3, '40110002', 0, 200000, '2026-03-05'),
  ]);
  assert.deepEqual(g, [[1, 2]]);
});

test('comptes 40… / 41… autres que 401, 404, 411 (ex. 403, 413) : lettrés', () => {
  const m = matchLines([
    L(1, '41300001', '', 300000, 0, '2026-02-01'), L(2, '41300001', '', 0, 300000, '2026-03-01'),
    L(3, '40300001', '', 0, 120000, '2026-02-01'), L(4, '40300001', '', 120000, 0, '2026-02-20'),
  ].map((l) => ({ ...l, auxiliary: true })));
  assert.deepEqual(m.map((x) => x.lineIds).sort(), [[1, 2], [3, 4]]);
});

test('paiement sans nom de tiers : jamais sur un autre compte collectif', () => {
  const m = matchLines([L(1, '41100000', '', 500000, 0, '2026-01-10'), L(2, '41110000', '', 0, 500000, '2026-02-10')]);
  assert.equal(m.length, 0);
});

test('compte collectif sans nom de tiers : le compte sert de tiers (solde d\'ouverture puis règlements)', async () => {
  const { tiersKey, partialGroups } = await import('../src/accounting/lettrage.js');
  assert.equal(tiersKey('41110000', '', false), '41110000');
  assert.equal(tiersKey('41110000', 'Alpha', false), '411|alpha');
  const k = tiersKey('41110000', '', false);
  const g = partialGroups([
    { id: 1, account: '41110000', tiers: k, debit: 900000, credit: 0, date: '2025-12-31' },
    { id: 2, account: '41110000', tiers: k, debit: 0, credit: 400000, date: '2026-01-15' },
  ]);
  assert.deepEqual(g, [[1, 2]]);
});

test('lettres reprises d\'un fichier : propres à chaque compte, gardées si le groupe est soldé', async () => {
  const { importedCodes } = await import('../src/accounting/lettrage.js');
  const codes = importedCodes([
    { account: '40110001', lettrage: 'A', debit: 0, credit: 100000 },
    { account: '40110001', lettrage: 'A', debit: 100000, credit: 0 },
    { account: '41110002', lettrage: 'A', debit: 70000, credit: 0 }, // même lettre, autre compte, non soldé
    { account: '40110003', lettrage: 'L12', debit: 0, credit: 5000 }, // code EasyCompta : inchangé
    { account: '40110003', lettrage: '', debit: 0, credit: 5000 },
  ]);
  assert.deepEqual(codes, ['I40110001:A', 'I40110001:A', null, 'L12', null]);
});
