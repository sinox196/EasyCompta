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
