import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { buildWorkbook, safeFilename } from '../src/xlsx-export.js';

test('export Excel : colonnes séparées, montants en nombres, dates en dates, total en formule', async () => {
  const buffer = await buildWorkbook({
    company: 'Ma Société',
    title: 'Balance',
    subtitle: 'Toutes les dates',
    sheets: [{
      name: 'Balance',
      columns: [{ header: 'Compte', type: 'code' }, 'Intitulé', { header: 'Date', type: 'date' }, { header: 'Débit', type: 'money' }, { header: 'Crédit', type: 'money' }],
      rows: [['10100000', 'Capital; social', '2026-01-02', null, 10000], { style: 'head', cells: ['Section'] }, ['53210000', 'Banque "BIAT"', '2026-01-03', 12000.5, null]],
      totals: 'Total',
    }],
  });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const ws = wb.worksheets[0];
  assert.equal(ws.getCell('A1').value, 'Ma Société');
  assert.equal(ws.getCell('A2').value, 'Balance');
  const header = ws.getRow(5).values.slice(1);
  assert.deepEqual(header, ['Compte', 'Intitulé', 'Date', 'Débit', 'Crédit']);
  assert.equal(ws.getCell('A6').value, '10100000');
  assert.equal(ws.getCell('B6').value, 'Capital; social');
  assert.ok(ws.getCell('C6').value instanceof Date);
  assert.equal(ws.getCell('E6').value, 10000);
  assert.equal(ws.getCell('E6').numFmt, '#,##0.000;-#,##0.000');
  assert.equal(ws.getCell('D8').value, 12000.5);
  const total = ws.getCell('D9').value;
  assert.equal(total.formula, 'SUM(D6:D8)');
  assert.equal(total.result, 12000.5);
  assert.equal(ws.views[0].ySplit, 5);
});

test('nom de fichier Excel sans accents ni caractères spéciaux', () => {
  assert.equal(safeFilename('Balance Société / 2026'), 'Balance-Societe-2026.xlsx');
});

test('grand livre au format Axeane : à plat, trié par compte / date / Mvt, intitulé, Réf., solde cumulé par compte', async () => {
  const { axeaneLedgerRows, axeaneLedgerWorkbook, AXEANE_LEDGER_COLUMNS } = await import('../src/xlsx-export.js');
  const lines = [
    { entry_id: 2, entry_date: '2026-01-31', mvt: 17, account: '60100000', label: 'FACT FOURNISSEUR B', journal: 'AC', piece_ref: '1-17', debit: '150.5', credit: '0', lettrage: null },
    { entry_id: 1, entry_date: '2026-01-01', mvt: 2, account: '40110001', account_title: 'Fournisseur A', label: 'RAN', journal: 'AN', piece_ref: '2', debit: '0', credit: '1000.125', lettrage: 'A' },
    { entry_id: 4, entry_date: '2026-02-28', mvt: 3, account: '40110001', account_title: 'Fournisseur A', label: 'REGLEMENT', journal: 'BQ', piece_ref: '3', debit: '250.75', credit: '0', lettrage: null },
    { entry_id: 3, entry_date: '2026-01-01', mvt: 1, account: '40110001', account_title: 'Fournisseur A', label: 'FACT N°12', journal: 'AC', piece_ref: '12', debit: '0', credit: '250.75', lettrage: null },
  ];
  const rows = axeaneLedgerRows(lines);
  assert.deepEqual(rows.map((r) => [r[0], r[1], r[2]]), [['01/01/2026', '1', 40110001], ['01/01/2026', '2', 40110001], ['28/02/2026', '3', 40110001], ['31/01/2026', '17', 60100000]]);
  assert.deepEqual(rows[1].slice(3), ['Fournisseur A', 'RAN', 'AN', '2', 0, 1000.125, -1250.875, 'A']);
  // Cumul par compte, remis à zéro au compte suivant ; en auxiliaire, par tiers.
  assert.deepEqual(rows.map((r) => r[9]), [-250.75, -1250.875, -1000.125, 150.5]);
  const aux = axeaneLedgerRows(lines.filter((l) => l.account === '40110001').map((l) => ({ ...l, party: l.entry_id === 1 ? 'Alpha' : 'Beta' })));
  assert.deepEqual(aux.map((r) => r[9]), [-1000.125, -250.75, 0]);
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await axeaneLedgerWorkbook(lines, 'Grand_Livre_2026'));
  const ws = wb.getWorksheet('Grand_Livre_2026');
  assert.deepEqual(ws.getRow(1).values.slice(1), AXEANE_LEDGER_COLUMNS);
  assert.equal(ws.rowCount, 5);
});
