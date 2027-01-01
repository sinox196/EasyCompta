import test from 'node:test';
import assert from 'node:assert/strict';
import { amountMatches, balanceAmounts, filterBalance, ledgerGroups, filterEntries, totals } from '../public/books.js';
import { booksPdf } from '../src/accounting/books-pdf.js';
import { PDFDocument } from 'pdf-lib';

const sales = { account: '411', party: 'Étoile', entry_date: '2026-11-01', journal: 'VTE', label: 'Vente', debit: '1280.555', credit: 0 };
const paid = { ...sales, entry_date: '2026-11-03', journal: 'BQ', label: 'Règlement', debit: 0, credit: '1280.554' };

test('filtres composés, solde en millimes et groupes auxiliaires', () => {
  assert.ok(amountMatches(1280.555, '>=1 280,555'));
  assert.ok(!amountMatches(1280.555, '<1280.555'));
  const groups = ledgerGroups([sales, { ...paid, party: 'Y' }, paid], { date: '11/2026' });
  assert.deepEqual(groups.map(g => g.lines.at(-1).running), [0.001, -1280.554]);
  assert.equal(ledgerGroups([sales, paid], { net: '0,001' })[0].lines[0].label, 'Règlement');
  assert.equal(ledgerGroups([sales, paid], { text: 'reglement', jnl: 'BQ', side: 'c' })[0].lines.length, 1);
  const a = balanceAmounts({ account: '411', label: 'Étoile', ...totals([sales, paid]) });
  assert.equal(filterBalance([a], { account: '41', label: 'etoile', sd: '=0,001' }).length, 1);
  assert.equal(filterBalance([a], { sc: '>0' }).length, 0);
});
test('journal : conserve toutes les lignes des seules écritures correspondantes', () => {
  const e = { entry_date: sales.entry_date, lines: [sales, { ...paid, account: '707' }] };
  assert.deepEqual(filterEntries([e], { code: '411', debit: '>100' }), [e]);
  assert.deepEqual(filterEntries([e], { code: '411', credit: '>100' }), []);
});
test('grand livre PDF paginé et balance vide lisible', async () => {
  const company = { name: 'Étoile / صفاقس', matricule_fiscal: '1234' };
  const g = ledgerGroups(Array(54).fill(sales), {});
  const pdf = await PDFDocument.load(await booksPdf('ledger', company, { aux: 'clients' }, g));
  assert.ok(pdf.getPageCount() >= 3);
  const balance = await PDFDocument.load(await booksPdf('balance', company, {}, []));
  assert.equal(balance.getPageCount(), 1);
});
