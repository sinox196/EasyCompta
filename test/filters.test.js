import test from 'node:test';
import assert from 'node:assert/strict';
import { amountMatches, filterEntries, filterBalance, filterLedger } from '../public/books.js';
import { entryChanges } from '../public/changes.js';

test('filtre de montant : exact, comparaison, saisie incomplète', () => {
  assert.ok(amountMatches(100.5, '100,500'));
  assert.ok(amountMatches(1500, '1 500'));
  assert.ok(amountMatches(100, '>=100') && !amountMatches(99.999, '>=100'));
  assert.ok(amountMatches(50, '<100') && !amountMatches(100, '<100'));
  assert.ok(amountMatches(12, '>'));
  assert.ok(!amountMatches(12, 'abc'));
});

const entries = [
  { entry_date: '2026-03-05', label: 'Achat électricité', piece_ref: 'F1', lines: [
    { account: '60610000', label: '', debit: '100.000', credit: '0' }, { account: '40110001', label: '', debit: '0', credit: '100.000' }] },
  { entry_date: '2026-04-10', label: 'Loyer', piece_ref: 'F2', lines: [
    { account: '61300000', label: '', debit: '500.000', credit: '0' }, { account: '40110002', label: '', debit: '0', credit: '500.000' }] },
];
test('écritures : chaque colonne filtre, sur la même ligne', () => {
  const ids = (f) => filterEntries(entries, f).map((e) => e.piece_ref).join();
  assert.equal(ids({}), 'F1,F2');
  assert.equal(ids({ date: '04/2026' }), 'F2');
  assert.equal(ids({ code: '401' }), 'F1,F2');
  assert.equal(ids({ text: 'electricite' }), 'F1');
  assert.equal(ids({ debit: '>200' }), 'F2');
  assert.equal(ids({ code: '606', credit: '100' }), ''); // le crédit est sur la ligne 401, pas 606
});

test('balance : compte, intitulé, soldes', () => {
  const rows = [{ account: '40110001', label: 'Fournisseur A', debit: 10, credit: 110 }, { account: '53200000', label: 'Banque', debit: 300, credit: 100 }];
  const ids = (f) => filterBalance(rows, f).map((a) => a.account).join();
  assert.equal(ids({ cls: '4' }), '40110001');
  assert.equal(ids({ label: 'banq' }), '53200000');
  assert.equal(ids({ sd: '200' }), '53200000');
  assert.equal(ids({ sc: '>=100' }), '40110001');
});

test('grand livre : solde progressif des lignes retenues, par compte', () => {
  const l = (account, journal, debit, credit) => ({ account, journal, debit, credit, label: 'x', entry_date: '2026-01-02' });
  const lines = [l('411', 'VT', 100, 0), l('411', 'BQ', 0, 40), l('411', 'VT', 10, 0), l('532', 'BQ', 40, 0)];
  assert.deepEqual(filterLedger(lines).map((x) => x.running), [100, 60, 70, 40]);
  assert.deepEqual(filterLedger(lines, { jnl: 'vt' }).map((x) => x.running), [100, 110]);
  assert.deepEqual(filterLedger(lines, { side: 'c' }).map((x) => x.credit), [40]);
  assert.deepEqual(filterLedger(lines, { net: '60' }).map((x) => x.running), [60]);
});

const L = (account, debit, credit) => ({ account, account_label: '', debit, credit });
const rep = (from, account) => [{ action: 'replace_account', from, account, account_label: '' }];
test('même changement : compte remplacé', () => {
  const old = [L('606', 100, 0), L('401', 0, 100)];
  assert.deepEqual(entryChanges(old, [L('613', 100, 0), L('401', 0, 100)]), rep('606', '613'));
  assert.deepEqual(entryChanges(old, old), []);
  // Montant seul corrigé : rien à proposer.
  assert.deepEqual(entryChanges(old, [L('606', 120, 0), L('401', 0, 120)]), []);
  // Compte et montant corrigés ensemble.
  assert.deepEqual(entryChanges(old, [L('613', 120, 0), L('401', 0, 120)]), rep('606', '613'));
});
test("même changement : l'ancien compte reste, ou le nouveau existe déjà, dans l'écriture", () => {
  const old = [L('606', 100, 0), L('606', 50, 0), L('613', 20, 0), L('401', 0, 170)];
  assert.deepEqual(entryChanges(old, [L('613', 100, 0), L('606', 50, 0), L('613', 20, 0), L('401', 0, 170)]), rep('606', '613'));
});
test('même changement : ligne ajoutée (droit de timbre)', () => {
  const [c, ...more] = entryChanges([L('606', 100, 0), L('4011', 0, 100)], [L('606', 100, 0), L('6654', 1, 0), L('4011', 0, 101)]);
  assert.equal(more.length, 0);
  assert.deepEqual([c.action, c.account, c.amount, c.side, c.balance_prefix], ['add_line', '6654', 1, 'D', '40']);
});
