import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeDeclaration, vatCreditBefore, deadline, nextOpenMonth } from '../src/accounting/declaration.js';

test('crédit de TVA reporté de mois en mois', () => {
  assert.equal(vatCreditBefore([
    { month: '2026-01', collectee: 100, deductible: 300 }, // crédit 200
    { month: '2026-02', collectee: 150, deductible: 0 },   // 150 - 200 = crédit 50
  ]), 50);
  assert.equal(vatCreditBefore([{ month: '2026-01', collectee: 500, deductible: 100 }]), 0);
});

test('déclaration : TVA nette du crédit, timbre, FODEC, TCL, RS', () => {
  const d = computeDeclaration({
    month: '2026-10',
    current: { collectee: 190000, deductible: 50000, caHt: 1000000, rs: 15000 },
    history: [{ month: '2026-09', collectee: 0, deductible: 40000 }],
    salesTaxes: { stamp: 1000, fodec: 10000 },
  });
  assert.equal(d.tva.creditReporte, 40000);
  assert.equal(d.tva.aPayer, 100000);
  assert.equal(d.lines.find((l) => l.code === 'TCL').amount, 2380); // 0,2 % de 1 190 DT
  assert.equal(d.total, 100000 + 15000 + 1000 + 10000 + 2380);
  assert.equal(d.deadline, '2026-11-28');
});

test('crédit à reporter quand la TVA déductible dépasse la collectée', () => {
  const d = computeDeclaration({ month: '2026-12', current: { collectee: 0, deductible: 30000, caHt: 0, rs: 0 }, history: [], salesTaxes: { stamp: 0, fodec: 0 } });
  assert.equal(d.tva.aPayer, 0);
  assert.equal(d.tva.creditAReporter, 30000);
  assert.equal(d.deadline, '2027-01-28');
});

import { computeForm, matches, effectiveRubriques } from '../src/accounting/declaration-form.js';

const bal = (account, debit, credit) => ({ account, label: account, debit, credit });

test('formulaire : comptes par défaut → rubriques (RS, TVA, FODEC, timbre, TFP, FOPROLOS, TCL)', () => {
  const f = computeForm({
    balances: [
      bal('70500000', 0, 1000000),   // CA 1 000 DT
      bal('43671000', 0, 190000),    // TVA collectée 190 DT
      bal('43666000', 38000, 0),     // TVA déductible 38 DT
      bal('43662000', 19000, 0),     // TVA sur immobilisations 19 DT
      bal('43241000', 0, 12000),     // RS 1 % achats
      bal('43231000', 0, 3000),      // RS 3 % honoraires
      bal('43210000', 0, 50000),     // RS salaires
      bal('64000000', 2000000, 0),   // salaires 2 000 DT
      bal('44680000', 0, 10000),     // FODEC
      bal('43678000', 0, 1000),      // timbre
    ],
    creditReporte: 20000,
  });
  const g = (id) => f.byId[id];
  assert.equal(g('tva19').amount, 190000);
  assert.equal(g('tva19').base, 1000000);              // 190 / 19 %
  assert.equal(g('ded_autres_local').amount, 38000);
  assert.equal(g('ded_equip_local').amount, 19000);
  assert.equal(f.tva.aPayer, 190000 - 57000 - 20000);
  assert.equal(g('rs17a').amount, 12000);
  assert.equal(g('rs17a').base, 1200000);              // 12 DT / 1 %
  assert.equal(g('rs6').amount, 3000);
  assert.equal(g('rs3').amount, 0);                    // 43231 n'est pas la CSS (43230)
  assert.equal(g('rs1').amount, 50000);
  assert.equal(g('rs1').base, 2000000);
  assert.equal(g('tfp2').amount, 40000);               // 2 % de 2 000 DT
  assert.equal(g('fop').amount, 20000);                // 1 %
  assert.equal(g('tcl_local').base, 1190000);          // CA TTC
  assert.equal(g('tcl_local').amount, 2380);
  assert.equal(g('fodec').amount, 10000);
  assert.equal(g('timbre').amount, 1000);
  const s = Object.fromEntries(f.summary.map((x) => [x.section, x.amount]));
  assert.equal(s.rs, 65000);
  assert.equal(s.tfp, 40000);
  assert.equal(s.tva, 113000);
  assert.equal(f.total, 65000 + 40000 + 20000 + 113000 + 10000 + 1000 + 2380);
  assert.deepEqual(f.unmapped, []);
});

test('TCL : un compte client en base compte pour son total débit, pas pour son solde', () => {
  const balances = [bal('41100001', 1190000, 1000000), bal('41100002', 500000, 700000), bal('70500000', 0, 1000000), bal('43671000', 0, 190000)];
  const f = computeForm({ balances, custom: { tcl_local: { amount: ['6652'], base: ['411'], calc: 'taux' }, tcl_export: { amount: [], base: ['41100002'], calc: 'taux' } } });
  assert.equal(f.byId.tcl_local.base, 1690000);
  assert.equal(f.byId.tcl_local.amount, 3380);
  assert.deepEqual(f.byId.tcl_local.detail.base.map((d) => d.amount), [1190000, 500000]);
  assert.equal(f.byId.tcl_export.base, 500000);
  // Sans configuration : produits et TVA collectée, toujours au crédit.
  assert.equal(computeForm({ balances }).byId.tcl_local.base, 1190000);
  // Les autres rubriques restent sur le solde.
  assert.equal(computeForm({ balances, custom: { hotel: { amount: [], base: ['411'], calc: 'taux' } } }).byId.hotel.base, 10000);
});

test('formulaire : comptes personnalisés, exclusions, montants saisis, comptes non affectés', () => {
  assert.equal(matches('43671100', ['43671', '-436712']), true);
  assert.equal(matches('43671200', ['43671', '-436712']), false);
  const balances = [bal('43671100', 0, 190000), bal('43671200', 0, 70000), bal('43290000', 0, 5000)];
  const f = computeForm({
    balances,
    custom: { tva19: { amount: ['43671', '-436712'] }, tva7: { amount: ['436712'] } },
    overrides: { tva13: { amount: 13000 }, tva_credit: 0 },
  });
  assert.equal(f.byId.tva19.amount, 190000);
  assert.equal(f.byId.tva7.amount, 70000);
  assert.equal(f.byId.tva7.base, 1000000);
  assert.equal(f.byId.tva13.amount, 13000);
  assert.equal(f.byId.tva13.manual.amount, true);
  assert.equal(f.tva.collectee, 273000);
  assert.deepEqual(f.unmapped.map((u) => u.account), ['43290000']);
  assert.equal(effectiveRubriques({ tfp2: { calc: 'comptes' } }).find((x) => x.id === 'tfp2').calc, 'comptes');
});

test('formulaire officiel DGI rempli en PDF', async () => {
  const { declarationPdf, fmtAmount } = await import('../src/accounting/declaration-pdf.js');
  const { PDFDocument } = await import('pdf-lib');
  assert.equal(fmtAmount(1240.369), '1 240,369');
  assert.equal(fmtAmount(0.5), '0,500');
  const bytes = await declarationPdf({
    month: '2026-01',
    company: { name: 'Société تجربة SARL', matricule_fiscal: '1234567A/A/M/000', activity: 'Services' },
    rubriques: [{ id: 'rs1', base: '4461.150', amount: '69.248' }, { id: 'tva19', kind: 'collectee', base: '22193.458', amount: '4216.757' },
      { id: 'ded_autres_local', kind: 'deductible', base: null, amount: '3718.946' }],
    tva: { collectee: '4216.757', deductible: '3718.946', creditReporte: '0.000', aPayer: '497.811', creditAReporter: '0.000' },
    summary: [{ section: 'rs', amount: '69.248' }, { section: 'tva', amount: '497.811' }],
    total: '567.059',
  });
  const doc = await PDFDocument.load(bytes);
  assert.equal(doc.getPageCount(), 12); // le document de l'administration, sans page ajoutée
  assert.equal(doc.getTitle(), 'Déclaration mensuelle 2026-01');
});

test("facture d'un mois déjà déclaré : saisie au premier mois suivant non déclaré", () => {
  const v = new Set(['2025-11', '2025-12']);
  assert.equal(nextOpenMonth('2026-01-15', v), null);
  assert.equal(nextOpenMonth('2025-12-20', v), '2026-01');
  assert.equal(nextOpenMonth('2025-11-03', v), '2026-01');
  assert.equal(nextOpenMonth('2025-10-31', v), null);
  assert.equal(nextOpenMonth('', v), null);
});

test('formulaire : calcul personnalisé (chaque compte × pourcentage)', async () => {
  const { cleanWeights } = await import('../src/accounting/declaration-form.js');
  const balances = [bal('43661000', 40000, 0), bal('43662000', 10000, 0), bal('43662500', 6000, 0), bal('43663000', 2000, 0)];
  const f = computeForm({
    balances,
    custom: { ded_autres_local: { amount: ['4366', '43662', '-43663'], calc: 'perso', weights: { amount: { 4366: 50, 43662: -100 } } } },
  });
  const x = f.byId.ded_autres_local;
  // 43661 × 50 % = 20 ; 43662 et 436625 (préfixe le plus long 43662) × −100 % = −16 ; 43663 exclu.
  assert.equal(x.amount, 20000 - 16000);
  assert.equal(x.calc, 'perso');
  assert.deepEqual(x.detail.amount.map((d) => [d.account, d.pct, d.amount]), [['43661000', 50, 20000], ['43662000', -100, -10000], ['43662500', -100, -6000]]);
  // Sans pourcentage, 100 % : même résultat que « lu sur les comptes ».
  assert.equal(computeForm({ balances, custom: { ded_autres_local: { amount: ['4366'], calc: 'perso' } } }).byId.ded_autres_local.amount, 58000);
  assert.deepEqual(cleanWeights({ 4366: '50,5', 43662: 100, '-43663': 10, 9: 5000, 4367: 20 }, ['4366', '43662', '-43663']), { 4366: 50.5 });
});

test('formulaire : base lue dans le sens du compte (charge au débit) — RS loyers base × taux', () => {
  // Rubrique RS (sens crédit) dont la base est une charge 614 : 1 000 DT de loyer → 10 % = 100 DT.
  const f = computeForm({
    balances: [bal('61400000', 1000000, 0), bal('43280000', 0, 100000)],
    custom: { rs4a: { amount: ['43280000'], base: ['61400000'], calc: 'taux', rate: 10 } },
  });
  assert.equal(f.byId.rs4a.base, 1000000);
  assert.equal(f.byId.rs4a.amount, 100000);
  assert.equal(f.byId.rs4a.booked, 100000);
});

test('TFP : imprimée sur la ligne du taux choisi (1 % ou 2 %)', async () => {
  const { tfpByRate } = await import('../src/accounting/declaration-pdf.js');
  const f = computeForm({ balances: [bal('64000000', 2000000, 0), bal('66110000', 20000, 0)], custom: { tfp2: { rate: 1 } } });
  assert.equal(Number(f.byId.tfp2.rate), 1);
  const one = tfpByRate({ tfp2: { rate: f.byId.tfp2.rate, base: '2000.000', amount: '20.000' } });
  assert.deepEqual([one[1].base, one[1].amount, one[2].amount], [2000, 20, 0]);
  const two = tfpByRate({ tfp2: { rate: 2, base: '2000.000', amount: '40.000' } });
  assert.deepEqual([two[1].amount, two[2].base, two[2].amount], [0, 2000, 40]);
  // Les deux rubriques au même taux : additionnées sur la même ligne.
  const both = tfpByRate({ tfp1: { rate: 1, base: 1000, amount: 10 }, tfp2: { rate: 1, base: 2000, amount: 20 } });
  assert.deepEqual([both[1].base, both[1].amount, both[2].amount], [3000, 30, 0]);
});
