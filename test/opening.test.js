import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openingLines } from '../src/accounting/opening.js';

const sum = (ls, k) => ls.reduce((s, l) => s + l[k], 0);
const by = (ls) => Object.fromEntries(ls.map((l) => [l.account, l]));

test('à-nouveaux : soldes de bilan repris et bénéfice en 131', () => {
  // Banque 1 500 au débit, fournisseur 300 au crédit, capital 1 000 au crédit, bénéfice 200.
  const ls = openingLines([
    { account: '53210000', solde: 1500000 },
    { account: '40110001', solde: -300000 },
    { account: '10100000', solde: -1000000 },
  ], 200000, 0);
  assert.equal(sum(ls, 'debit'), sum(ls, 'credit'));
  const a = by(ls);
  assert.equal(a['53210000'].debit, 1500000);
  assert.equal(a['40110001'].credit, 300000);
  assert.equal(a['131'].credit, 200000);
});

test('perte en 135 et ancien résultat (13) basculé en 121', () => {
  const ls = openingLines([
    { account: '53210000', solde: 400000 },
    { account: '13100000', solde: -100000 }, // bénéfice d'il y a deux ans, non affecté
    { account: '10100000', solde: -1000000 },
  ], -700000, 0);
  const a = by(ls);
  assert.equal(a['135'].debit, 700000);
  assert.equal(a['121'].credit, 100000);
  assert.ok(!a['13100000']);
  assert.equal(sum(ls, 'debit'), sum(ls, 'credit'));
});

test('import de balance : débit/crédit ou solde, totaux et lignes vides ignorés', async () => {
  const { balanceRowsFromMatrix } = await import('../src/routes/openings.js');
  const r = balanceRowsFromMatrix([
    ['BALANCE AU 31/12/2025'],
    ['N° compte', 'Intitulé', 'Débit', 'Crédit'],
    ['53210000', 'Banque', '1 500,000', ''],
    ['40110001', 'TELECOM', '', '300,000'],
    ['10100000', 'Capital', 0, 1200],
    ['', 'TOTAL', '1500,000', '1500,000'],
  ]);
  assert.equal(r.rows.length, 3);
  assert.equal(r.rows[0].debit, 1500000);
  assert.equal(r.rows[2].credit, 1200000);
  const s = balanceRowsFromMatrix([['Compte', 'Solde'], ['53210000', -50], ['10100000', 50]]);
  assert.equal(s.rows[0].credit, 50000);
  assert.equal(s.rows[1].debit, 50000);
});

test('import de balance au format écriture : tous les comptes, classes 6 et 7 comprises', async () => {
  const { balanceRowsFromMatrix } = await import('../src/routes/openings.js');
  const { prepareOpeningImport } = await import('../src/accounting/opening.js');
  const d = new Date(Date.UTC(2026, 0, 1));
  const r = balanceRowsFromMatrix([
    ['N° pièce  comptable', 'Date pièce comptable', 'Journal', 'Libellé', 'N° compte', 'Libellé trésorerie', 'Débit', 'Crédit'],
    [1, d, 'RAN', 'BALANCE 2025', '10100000', null, null, 1000],
    [1, d, 'RAN', 'BALANCE 2025', '53210000', null, 900, null],
    [1, d, 'RAN', 'BALANCE 2025', '60600000', null, 300, null],
    [1, d, 'RAN', 'BALANCE 2025', '70500000', null, null, 200],
  ]);
  assert.deepEqual(r.years, [2026]);
  const { lines, notes } = prepareOpeningImport(r.rows, { year: 2026, years: r.years });
  assert.equal(lines.length, 4);
  assert.ok(lines.some((l) => l.account === '60600000' && l.debit === 300000));
  assert.ok(lines.every((l) => l.label === '')); // « BALANCE 2025 » n'est pas un intitulé de compte
  assert.match(notes[0], /classes 6 et 7/);
  assert.throws(() => prepareOpeningImport(r.rows, { year: 2025, years: r.years }), /daté de 2026/);
  // Balance générale : soldes débiteur / créditeur préférés aux cumuls, intitulé du compte gardé.
  const g = balanceRowsFromMatrix([
    ['Compte', 'Libellé compte', 'Cumul débit', 'Cumul crédit', 'Solde débiteur', 'Solde créditeur'],
    ['1010000000', 'Capital social', 0, 500, 0, 500],
    ['5411000000', 'Caisse', 800, 300, 500, 0],
  ]);
  assert.equal(g.rows[1].debit, 500000);
  assert.equal(prepareOpeningImport(g.rows, { year: 2025 }).lines[0].label, 'Capital social');
});
