import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEntries, isBalanced, partnerKey, bankLabelKey } from '../src/accounting/entries.js';

const baseInvoice = {
  number: 'F1', date: '2026-10-15', due_date: '', supplier_name: 'Tunisie Telecom', supplier_tax_id: '',
  customer_name: 'Ma Société', customer_tax_id: '', currency: 'TND',
  vat_breakdown: [{ rate: 19, base_ht: 1000, vat: 190 }], fodec: 0, stamp_duty: 1,
  total_ht: 1000, total_vat: 190, total_ttc: 1191, withholding_tax: 0, paid_in_cash: false,
  expense_category: 'telecom_internet', description: 'Internet',
};
const emptyBank = { bank_name: '', account_number: '', period_start: '', period_end: '', opening_balance: 0, closing_balance: 0, currency: '', transactions: [] };
const doc = (doc_type, invoice = baseInvoice, bank = emptyBank) => ({ doc_type, confidence: 0.95, readable: true, notes: '', invoice, bank });
const byAccount = (lines) => Object.fromEntries(lines.map((l) => [l.account, l]));

test('facture d\'achat : charge + TVA déductible + timbre / fournisseur', () => {
  const r = buildEntries(doc('facture_achat'), { sales_type: 'services' });
  assert.equal(r.entries.length, 1);
  const e = r.entries[0];
  assert.equal(e.journal, 'ACH');
  assert.ok(isBalanced(e.lines));
  const a = byAccount(e.lines);
  assert.equal(a['626'].debit, 1000000);
  assert.equal(a['43666'].debit, 190000);
  assert.equal(a['6654'].debit, 1000);
  // TTC ≥ 1 000 DT : retenue à la source de 1 % (43241), le fournisseur reçoit le reste.
  assert.equal(a['43241'].credit, 11910);
  assert.equal(a['401'].credit, 1179090);
  assert.equal(r.needsReview, false);
  // Même libellé sur toutes les lignes.
  assert.ok(e.lines.every((l) => l.label === e.label));
});

test('achat sous 1 000 DT TTC : pas de retenue', () => {
  const inv = { ...baseInvoice, vat_breakdown: [{ rate: 19, base_ht: 500, vat: 95 }], total_ht: 500, total_vat: 95, total_ttc: 596 };
  const a = byAccount(buildEntries(doc('facture_achat', inv), {}).entries[0].lines);
  assert.equal(a['43241'], undefined);
  assert.equal(a['401'].credit, 596000);
});

test('honoraires : retenue de 3 % quel que soit le montant (43231)', () => {
  const inv = { ...baseInvoice, expense_category: 'honoraires', vat_breakdown: [{ rate: 19, base_ht: 200, vat: 38 }], total_ht: 200, total_vat: 38, total_ttc: 239 };
  const e = buildEntries(doc('facture_achat', inv), {}).entries[0];
  const a = byAccount(e.lines);
  assert.equal(a['43231'].credit, 7170);
  assert.equal(a['401'].credit, 231830);
  assert.ok(isBalanced(e.lines));
});

test('avoir d\'achat et ticket de caisse : pas de retenue', () => {
  assert.equal(byAccount(buildEntries(doc('avoir_achat'), {}).entries[0].lines)['43241'], undefined);
  const t = buildEntries(doc('ticket_caisse', { ...baseInvoice, total_ttc: 1191 }), {}).entries[0];
  assert.equal(byAccount(t.lines)['43241'], undefined);
});

test('facture en devise : convertie en dinars avec le taux du document', () => {
  const inv = { ...baseInvoice, currency: 'EUR', vat_breakdown: [], total_ht: 100, total_vat: 0, stamp_duty: 0, total_ttc: 100, fx: { rate: 3.4, date: '2026-10-15', source: 'test' } };
  const r = buildEntries(doc('facture_achat', inv), {});
  const a = byAccount(r.entries[0].lines);
  assert.equal(a['626'].debit, 340000);
  assert.equal(a['401'].credit, 340000);
  assert.ok(r.warnings.some((w) => w.includes('3.4')));
});

test('facture en devise sans taux : signalée', () => {
  const r = buildEntries(doc('facture_achat', { ...baseInvoice, currency: 'USD' }), {});
  assert.equal(r.needsReview, true);
  assert.ok(r.warnings.some((w) => w.includes('taux de change introuvable')));
});

test('facture de vente : client / produit + TVA collectée + timbre', () => {
  const r = buildEntries(doc('facture_vente', { ...baseInvoice, customer_name: 'Alpha' }), { sales_type: 'marchandises' });
  const a = byAccount(r.entries[0].lines);
  assert.equal(r.entries[0].journal, 'VTE');
  assert.equal(a['411'].debit, 1191000);
  assert.equal(a['707'].credit, 1000000);
  assert.equal(a['43671'].credit, 190000);
  assert.equal(a['43678'].credit, 1000);
  assert.ok(isBalanced(r.entries[0].lines));
});

test('facture de vente avec retenue imprimée : client au net + 4341', () => {
  const inv = { ...baseInvoice, customer_name: 'Alpha', vat_breakdown: [{ rate: 19, base_ht: 200, vat: 38 }], total_ht: 200, total_vat: 38, stamp_duty: 1, total_ttc: 239, withholding_tax: 7.17, net_to_pay: 232.83 };
  const r = buildEntries(doc('facture_vente', inv), { sales_type: 'services' });
  const a = byAccount(r.entries[0].lines);
  // 239 − 7,170 = 231,830 : le net imprimé (232,830) est faux, l'écriture est à vérifier.
  assert.equal(a['411'].debit, 231830);
  assert.equal(r.needsReview, true);
  assert.ok(r.warnings.some((w) => w.includes('Net à payer imprimé 232.830')));
  assert.equal(a['4341'].debit, 7170);
  assert.ok(isBalanced(r.entries[0].lines));
});

test('avoir fournisseur : sens inversé', () => {
  const r = buildEntries(doc('avoir_achat'), {});
  const a = byAccount(r.entries[0].lines);
  assert.equal(a['401'].debit, 1191000);
  assert.equal(a['626'].credit, 1000000);
});

test('immobilisation : fournisseur d\'immobilisations 404', () => {
  const r = buildEntries(doc('facture_achat', { ...baseInvoice, expense_category: 'immo_informatique' }), {});
  const a = byAccount(r.entries[0].lines);
  assert.ok(a['2283']);
  assert.ok(a['43662']); // TVA sur immobilisations
  assert.equal(a['404'].credit, 1179090);
  assert.equal(a['43241'].credit, 11910);
});

test('ticket de caisse : journal caisse, crédit 541', () => {
  const r = buildEntries(doc('ticket_caisse', { ...baseInvoice, expense_category: 'carburant', vat_breakdown: [], total_ht: 0, total_vat: 0, stamp_duty: 0, total_ttc: 80 }), {});
  const e = r.entries[0];
  assert.equal(e.journal, 'CAI');
  assert.equal(byAccount(e.lines)['5411'].credit, 80000);
  assert.ok(isBalanced(e.lines));
});

test('écart de total : équilibré et signalé', () => {
  const r = buildEntries(doc('facture_achat', { ...baseInvoice, total_ttc: 1250 }), {});
  assert.ok(isBalanced(r.entries[0].lines));
  assert.equal(r.needsReview, true);
});

test('règle apprise : le compte du fournisseur est réutilisé', () => {
  const rules = new Map([[partnerKey('achat', 'Tunisie Telecom'), { account: '60600000', account_label: 'X' }]]);
  const r = buildEntries(doc('facture_achat'), {}, rules);
  assert.ok(byAccount(r.entries[0].lines)['60600000']);
});

test('relevé bancaire : une écriture par mouvement et contrôle des soldes', () => {
  const bank = {
    ...emptyBank, bank_name: 'BIAT', opening_balance: 1000, closing_balance: 1500,
    transactions: [
      { date: '2026-10-02', label: 'VIR CLIENT', amount_out: 0, amount_in: 600, category: 'encaissement_client', counterparty: 'Alpha' },
      { date: '2026-10-05', label: 'FRAIS', amount_out: 100, amount_in: 0, category: 'frais_bancaires', counterparty: '' },
    ],
  };
  const r = buildEntries(doc('releve_bancaire', baseInvoice, bank), {});
  assert.equal(r.entries.length, 2);
  r.entries.forEach((e) => assert.ok(isBalanced(e.lines)));
  assert.equal(byAccount(r.entries[0].lines)['5321'].debit, 600000);
  assert.equal(byAccount(r.entries[0].lines)['411'].credit, 600000);
  assert.equal(byAccount(r.entries[1].lines)['6278'].debit, 100000);
  assert.equal(r.needsReview, false);

  const bad = buildEntries(doc('releve_bancaire', baseInvoice, { ...bank, closing_balance: 9999 }), {});
  assert.equal(bad.needsReview, true);
});

test('faible confiance : à vérifier', () => {
  const r = buildEntries({ ...doc('facture_achat'), confidence: 0.4 }, {});
  assert.equal(r.needsReview, true);
});

test('relevé en devise : chaque mouvement converti au taux de sa date, compte en devises', () => {
  const bank = { ...emptyBank, bank_name: 'BIAT', currency: 'EUR', opening_balance: 1000, closing_balance: 1050,
    transactions: [
      { date: '2026-10-01', label: 'VIR CLIENT', amount_in: 100, amount_out: 0, category: 'encaissement_client', counterparty: 'ALPHA' },
      { date: '2026-10-02', label: 'FRAIS', amount_in: 0, amount_out: 50, category: 'frais_bancaires', counterparty: '' },
    ],
    fx: { currency: 'EUR', rates: { '2026-10-01': 3.4, '2026-10-02': 3.5 }, default: 3.5, rate: 0 } };
  const r = buildEntries(doc('releve_bancaire', baseInvoice, bank), {});
  assert.equal(r.entries.length, 2);
  assert.equal(byAccount(r.entries[0].lines)['5324'].debit, 340000);
  assert.equal(byAccount(r.entries[1].lines)['5324'].credit, 175000);
  assert.ok(r.entries.every((e) => isBalanced(e.lines)));
  assert.ok(!r.warnings.some((w) => w.includes('Contrôle du relevé')));
  // Taux unique saisi : appliqué à tous les mouvements.
  const r2 = buildEntries(doc('releve_bancaire', baseInvoice, { ...bank, fx: { ...bank.fx, rate: 3 } }), {});
  assert.equal(byAccount(r2.entries[1].lines)['5324'].credit, 150000);
});

test('relevé en devise sans taux : signalé', () => {
  const bank = { ...emptyBank, currency: 'USD', transactions: [{ date: '2026-10-01', label: 'X', amount_in: 10, amount_out: 0, category: 'autre', counterparty: '' }] };
  const r = buildEntries(doc('releve_bancaire', baseInvoice, bank), {});
  assert.equal(r.needsReview, true);
  assert.ok(r.warnings.some((w) => w.includes('taux de change introuvable')));
});

test('relevé en dinars : compte 5321 inchangé', () => {
  const bank = { ...emptyBank, currency: 'TND', transactions: [{ date: '2026-10-01', label: 'X', amount_in: 10, amount_out: 0, category: 'autre', counterparty: '' }] };
  assert.ok(byAccount(buildEntries(doc('releve_bancaire', baseInvoice, bank), {}).entries[0].lines)['5321']);
});

test('relevé bancaire : compte appris par libellé (sans les numéros) et 461 regroupé', () => {
  assert.equal(bankLabelKey('PRLV STEG FACT 1012'), bankLabelKey('Prlv Steg Fact 2044'));
  assert.equal(bankLabelKey('FRAIS'), '');
  const rules = new Map([[bankLabelKey('PRLV STEG FACT 1'), { account: '40110000', account_label: 'Fournisseurs' }]]);
  const bank = {
    ...emptyBank, bank_name: 'BIAT',
    transactions: [
      { date: '2026-11-02', label: 'PRLV STEG FACT 1012', amount_out: 120, amount_in: 0, category: '', counterparty: '' },
      { date: '2026-11-03', label: 'RETRAIT DAB 55', amount_out: 50, amount_in: 0, category: '', counterparty: '' },
      { date: '2026-11-04', label: 'RETRAIT DAB 56', amount_out: 70, amount_in: 0, category: '', counterparty: '' },
    ],
  };
  const r = buildEntries(doc('releve_bancaire', baseInvoice, bank), {}, rules);
  assert.ok(byAccount(r.entries[0].lines)['40110000']);
  assert.ok(r.entries[1].lines.some((l) => l.account.startsWith('461')));
  assert.equal(r.warnings.filter((w) => w.includes('461')).length, 1);
});

test('agent : le doute d\'un mouvement inconnu reste sur sa ligne, le relevé n\'est pas bloqué', () => {
  const bank = {
    ...emptyBank, bank_name: 'BIAT',
    transactions: [
      { date: '2026-11-02', label: 'FRAIS TENUE COMPTE', amount_out: 10, amount_in: 0, category: 'frais_bancaires', counterparty: '' },
      { date: '2026-11-03', label: 'VIR RECU REF 99812', amount_out: 0, amount_in: 50, category: 'autre', counterparty: '' },
      { date: 'illisible', label: 'PRLV STEG FACT 1', amount_out: 20, amount_in: 0, category: 'autre', counterparty: '' },
    ],
  };
  const rules = new Map([[bankLabelKey('PRLV STEG FACT 9'), { account: '60610000', account_label: 'Électricité' }]]);
  const r = buildEntries(doc('releve_bancaire', baseInvoice, bank), {}, rules);
  assert.equal(r.needsReview, false);
  assert.deepEqual(r.entries.map((e) => e.source), ['categorie', 'inconnu', 'regle']);
  assert.equal(r.entries[0].review.length, 0);
  assert.ok(r.entries[1].review[0].includes('461'));
  assert.ok(r.entries[2].review[0].includes('Date illisible'));
  // Doute sur tout le relevé (solde) : remonté au niveau du document.
  const bad = buildEntries(doc('releve_bancaire', baseInvoice, { ...bank, opening_balance: 1, closing_balance: 999 }), {}, rules);
  assert.equal(bad.needsReview, true);
  assert.ok(bad.reviewReasons[0].includes('Contrôle du relevé'));
});

test('agent : facture d\'un fournisseur déjà classé = règle', () => {
  const rules = new Map([[partnerKey('achat', 'Tunisie Telecom'), { account: '62620000', account_label: 'Télécom' }]]);
  const known = buildEntries(doc('facture_achat'), {}, rules);
  assert.equal(known.entries[0].source, 'regle');
  assert.equal(buildEntries(doc('facture_achat'), {}).entries[0].source, 'categorie');
});

test('facture d\'achat en devise : pas de retenue à la source', () => {
  const inv = { ...baseInvoice, currency: 'EUR', fx: { currency: 'EUR', rate: 3.4, source: 'test' }, withholding_tax: 11.91 };
  const r = buildEntries(doc('facture_achat', inv), {});
  const a = byAccount(r.entries[0].lines);
  assert.equal(a['43241'], undefined);
  assert.equal(a['401'].credit, Math.round(1191 * 3.4 * 1000));
  assert.ok(isBalanced(r.entries[0].lines));
  assert.ok(r.warnings.some((w) => /pas de retenue/.test(w)));
});

test('relevé bancaire : mouvements passés sur le compte bancaire choisi', async () => {
  const { buildEntries } = await import('../src/accounting/entries.js');
  const data = { doc_type: 'releve_bancaire', confidence: 0.95, bank: { bank_name: 'BIAT', account_code: '53210002', currency: 'TND',
    transactions: [{ date: '2026-10-03', label: 'VIR RECU', amount_in: 100, amount_out: 0, category: 'encaissement_client' }] } };
  const r = buildEntries(data, {});
  assert.equal(r.entries[0].lines.find((l) => l.debit > 0).account, '53210002');
  const missing = buildEntries({ ...data, bank: { ...data.bank, account_code: undefined, account_missing: true } }, {});
  assert.equal(missing.needsReview, true);
  assert.ok(missing.warnings.some((w) => /plusieurs comptes bancaires/.test(w)));
});
