import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from '@e965/xlsx';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { readTable } from '../src/import/read.js';
import { parseLedger } from '../src/import/ledger.js';
import { balanceRowsFromMatrix } from '../src/import/balance.js';

// Petite comptabilité fictive : à-nouveau, puis un achat et son règlement chaque jour.
const LINES = [['01/01/2026', 'RAN', '1', '532100', 'A nouveau', 500, 0], ['01/01/2026', 'RAN', '1', '101000', 'A nouveau', 0, 500]];
for (let i = 1; i <= 40; i += 1) {
  const d = `${String((i % 28) + 1).padStart(2, '0')}/0${(i % 9) + 1}/2026`;
  LINES.push([d, 'AC', `F${i}`, '606100', `Facture ${i}`, 1000.5 + i, 0], [d, 'AC', `F${i}`, '401100', `Facture ${i}`, 0, 1000.5 + i]);
  LINES.push([d, 'BNQ', `C${i}`, '401100', `Cheque ${i}`, 1000.5 + i, 0], [d, 'BNQ', `C${i}`, '532100', `Cheque ${i}`, 0, 1000.5 + i]);
}
const DEBIT = LINES.reduce((s, l) => s + Math.round(l[5] * 1000), 0);
const book = (rows, bookType) => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Feuil1');
  return XLSX.write(wb, { type: 'buffer', bookType });
};
const fr = (x) => (x ? x.toFixed(3).replace('.', ',').replace(/\B(?=(\d{3})+,)/g, ' ') : '');

async function pdf(rows, xs, rights) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  let page;
  rows.forEach((r, i) => {
    if (i % 50 === 0) page = doc.addPage([595, 842]);
    r.forEach((t, j) => { if (t) page.drawText(String(t), { x: rights.has(j) ? xs[j] - font.widthOfTextAtSize(String(t), 8) : xs[j], y: 800 - (i % 50) * 14, size: 8, font }); });
  });
  return Buffer.from(await doc.save());
}

function checkLedger(p) {
  assert.equal(p.error, undefined);
  assert.equal(p.lines, LINES.length);
  assert.equal(p.entries.length, 81);
  assert.equal(p.debit, DEBIT);
  assert.equal(p.credit, DEBIT);
  assert.deepEqual(p.unbalanced, []);
  assert.deepEqual(p.skipped, []);
  assert.deepEqual(p.journals, { RAN: 'AN', AC: 'ACH', BNQ: 'BQ' });
}

test('reprise grand livre : fichier sans en-tête, avec une colonne vide et un solde progressif', async () => {
  let s = 0;
  const rows = LINES.map((l) => { s += l[5] - l[6]; return [l[3], l[0], l[1], l[2], l[4], '', l[5] || '', l[6] || '', Math.round(s * 1000) / 1000]; });
  const t = await readTable(book(rows, 'xlsx'));
  const p = parseLedger(t.matrix);
  checkLedger(p);
  assert.equal(p.source, 'content');
});

test('reprise grand livre : ancien Excel (.xls) où le compte est un titre au-dessus de ses lignes', async () => {
  const rows = [['GRAND LIVRE GENERAL'], ['Date', 'C.J', 'N° Pièce', 'Libellé', 'Débit', 'Crédit', 'Solde progressif']];
  for (const a of ['101000', '401100', '532100', '606100']) {
    rows.push([`${a}  COMPTE ${a}`]);
    for (const l of LINES.filter((x) => x[3] === a)) rows.push([l[0], l[1], l[2], l[4], l[5] || '', l[6] || '', 1]);
    rows.push([`Total compte ${a}`, '', '', '', 1, 1, 1]);
  }
  const t = await readTable(book(rows, 'biff8'));
  assert.equal(t.kind, 'xls');
  const p = parseLedger(t.matrix);
  checkLedger(p);
  assert.equal(p.accounts.get('401100'), '40110000');
});

test('reprise grand livre et balance en PDF : colonnes retrouvées par leur position', async () => {
  const rows = [['Date', 'Jl', 'Piece', 'Compte', 'Libelle', 'Debit', 'Credit'], ...LINES.map((l) => [l[0], l[1], l[2], l[3], l[4], fr(l[5]), fr(l[6])])];
  const t = await readTable(await pdf(rows, [30, 90, 125, 170, 220, 450, 540], new Set([5, 6])));
  assert.equal(t.kind, 'pdf');
  assert.equal(t.scanned, false);
  checkLedger(parseLedger(t.matrix));

  const b = await readTable(await pdf([['Compte', 'Intitule', 'Debit', 'Credit', 'Debit', 'Credit'], ['101000', 'Capital', '', fr(500), '', fr(500)], ['532100', 'Banque', fr(1500), fr(1000), fr(500), ''], ['', 'Total general', fr(1500), fr(1500), fr(500), fr(500)]], [30, 90, 320, 390, 460, 530], new Set([2, 3, 4, 5])));
  const { rows: bal } = balanceRowsFromMatrix(b.matrix);
  assert.deepEqual(bal.map((r) => [r.account, r.debit, r.credit]), [['101000', 0, 500000], ['532100', 500000, 0]]);
});

test('PDF scanné : signalé comme image, jamais lu comme un tableau vide', async () => {
  const doc = await PDFDocument.create();
  doc.addPage(); doc.addPage();
  const t = await readTable(Buffer.from(await doc.save()));
  assert.equal(t.scanned, true);
  assert.equal(t.pages, 2);
});
