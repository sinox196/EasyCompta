import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLedger } from '../src/routes/ledger-import.js';

const HEAD = ['Date', 'Mvt', 'Compte', 'Intitulé', 'Libellé', 'Journal', 'Réf.', 'Débit', 'Crédit', 'Solde', 'Lettage'];

test('reprise grand livre : une écriture par journal + mois + Mvt, Réf. et intitulé lus', () => {
  const p = parseLedger([
    HEAD,
    ['05/03/2026', '1', '60100000', 'Achats', 'Fact. A n° 1', 'ACH', 'F1', 100, 0, 100, ''],
    ['05/03/2026', '1', '40100001', 'Fournisseur A', 'Fact. A n° 1', 'ACH', 'F1', 0, 100, -100, 'A'],
    // Même jour, même pièce, autre Mvt : deux écritures distinctes.
    ['05/03/2026', '2', '60100000', 'Achats', 'Fact. A n° 1 bis', 'ACH', 'F1', 50, 0, 50, ''],
    ['05/03/2026', '2', '40100001', 'Fournisseur A', 'Fact. A n° 1 bis', 'ACH', 'F1', 0, 50, -50, ''],
    ['01/03/2026', '1', '10100000', 'Capital', 'RAN', 'AN', '2', 0, 1000.125, -1000.125, ''],
    ['01/03/2026', '1', '53200000', 'Banque', 'RAN', 'AN', '2', 1000.125, 0, 1000.125, ''],
  ]);
  assert.equal(p.error, undefined);
  assert.equal(p.byMvt, true);
  assert.equal(p.entries.length, 3);
  assert.deepEqual(p.unbalanced, []);
  const [a] = p.entries;
  assert.equal(a[0].journal, 'ACH');
  assert.equal(a[0].mvt, 1);
  assert.equal(a[0].piece, 'F1');
  assert.equal(a[1].account_label, 'Fournisseur A');
  assert.equal(a[1].label, 'Fact. A n° 1');
  assert.equal(a[1].lettrage, 'A');
  assert.equal(p.entries[2][0].journal, 'AN');
  assert.equal(p.entries[2][1].debit, 1000125);
});

test('reprise grand livre : écriture déséquilibrée signalée', () => {
  const p = parseLedger([
    HEAD,
    ['05/03/2026', '3', '60100000', '', 'X', 'ACH', 'F9', 100, 0],
    ['05/03/2026', '3', '40100001', '', 'X', 'ACH', 'F9', 0, 90],
  ]);
  assert.equal(p.unbalanced.length, 1);
  assert.equal(p.unbalanced[0].mvt, 3);
  assert.equal(Number(p.unbalanced[0].ecart), 10);
});

test('reprise grand livre : sans colonne Mvt, regroupement par journal, date et pièce', () => {
  const p = parseLedger([
    ['Date', 'Journal', 'Pièce', 'Compte', 'Libellé', 'Débit', 'Crédit'],
    ['2026-04-02', 'BQ', 'V1', '53200000', 'Virement', '1 200,500', ''],
    ['2026-04-02', 'BQ', 'V1', '41100001', 'Virement', '', '1 200,500'],
  ]);
  assert.equal(p.byMvt, false);
  assert.equal(p.entries.length, 1);
  assert.equal(p.entries[0][0].mvt, null);
  assert.equal(p.entries[0][0].debit, 1200500);
});
