import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  bilanTN, resultatTN, sigTN, fluxTN, treasury, openingBalances, immobilisationsNote, capitauxNote,
} from '../src/accounting/etats-tn.js';

// Écritures [compte, débit, crédit] -> soldes par compte (millimes).
function balances(entries) {
  const m = new Map();
  for (const lines of entries) {
    assert.equal(lines.reduce((s, l) => s + l[1] - l[2], 0), 0, 'écriture équilibrée');
    for (const [account, debit, credit] of lines) {
      const a = m.get(account) || { account, debit: 0, credit: 0 };
      a.debit += debit;
      a.credit += credit;
      m.set(account, a);
    }
  }
  return [...m.values()];
}
const val = (lines, key) => lines.find((l) => l.key === key).amount;

const YEAR = [
  [['53210000', 10000000, 0], ['10110000', 0, 10000000]], // apport en capital
  [['22340000', 3000000, 0], ['43660000', 570000, 0], ['40400000', 0, 3570000]], // matériel à crédit
  [['40400000', 2000000, 0], ['53210000', 0, 2000000]], // paiement partiel du fournisseur d'immobilisation
  [['41110000', 1190000, 0], ['70600000', 0, 1000000], ['43670000', 0, 190000]], // vente
  [['53210000', 500000, 0], ['41110000', 0, 500000]], // encaissement client
  [['60700000', 400000, 0], ['40110000', 0, 400000]], // achat de marchandises
  [['68110000', 300000, 0], ['28234000', 0, 300000]], // dotation
  [['53210000', 1000000, 0], ['16200000', 0, 1000000]], // emprunt
  [['16200000', 200000, 0], ['53210000', 0, 200000]], // remboursement
];

test('bilan NC 01 équilibré, résultat identique dans les trois états', () => {
  const bal = balances(YEAR);
  const b = bilanTN(bal, bal);
  assert.equal(b.ecart, 0);
  assert.equal(b.totalActif, 9300000 + 3000000 - 300000 + 690000 + 570000);
  assert.equal(val(b.actif, 'corp'), 3000000);
  assert.equal(val(b.actif, 'amort_corp'), -300000);
  assert.equal(val(b.actif, 'liquidites'), 9300000);
  assert.equal(val(b.passif, 'resultat'), 300000);
  assert.equal(val(b.passif, 'emprunts'), 800000);
  assert.equal(val(b.passif, 'fournisseurs'), 1970000);
  assert.equal(val(resultatTN(bal), 'net'), 300000);
  assert.equal(val(resultatTN(bal), 'march'), 400000);
  assert.equal(val(resultatTN(bal), 'rex'), 300000);
  const sig = sigTN(bal);
  assert.equal(val(sig, 'net'), 300000);
  assert.equal(val(sig, 'marge'), -400000);
  assert.equal(val(sig, 'production'), 1000000);
});

test('flux de trésorerie : la variation égale celle de la trésorerie', () => {
  const bal = balances(YEAR);
  const f = fluxTN(bal, 0);
  assert.equal(f.variation, 9300000);
  assert.equal(f.variation, f.treasuryMove);
  assert.equal(val(f.lines, 't_exp'), -70000);
  assert.equal(val(f.lines, 't_inv'), -1430000);
  assert.equal(val(f.lines, 't_fin'), 10800000);
  assert.equal(val(f.lines, 'fin_tresorerie'), treasury(bal));
});

test('exercice suivant : ouverture, report du résultat, notes', () => {
  const prev = balances(YEAR);
  const next = [
    [['53210000', 2380000, 0], ['70600000', 0, 2000000], ['43670000', 0, 380000]],
    [['68110000', 600000, 0], ['28234000', 0, 600000]],
    [['22410000', 5000000, 0], ['53210000', 0, 5000000]],
  ];
  const moves = balances(next);
  const cumul = balances([...YEAR, ...next]);
  const opening = openingBalances(cumul, moves);
  assert.equal(treasury(opening), 9300000);
  const b = bilanTN(cumul, moves);
  assert.equal(b.ecart, 0);
  assert.equal(val(b.passif, 'reportes'), 300000); // résultat N-1 non affecté
  assert.equal(val(b.passif, 'resultat'), 1400000);
  const f = fluxTN(moves, treasury(opening));
  assert.equal(val(f.lines, 'fin_tresorerie'), treasury(cumul));
  const immo = immobilisationsNote(cumul, moves, (g) => ({ 223: 'Installations', 224: 'Transport' })[g]);
  const r223 = immo.rows.find((r) => r.group === '223');
  assert.deepEqual([r223.brutDebut, r223.amortDebut, r223.dotations, r223.amortFin, r223.vnc], [3000000, 300000, 600000, 900000, 2100000]);
  assert.equal(immo.rows.find((r) => r.group === '224').acquisitions, 5000000);
  const cp = capitauxNote(bilanTN(opening, []).equity, b.equity, 300000);
  const row = (k) => cp.find((r) => r.key === k);
  assert.equal(row('debut').resultat, 300000);
  assert.equal(row('debut').reportes, 0);
  assert.equal(row('fin').total, 10000000 + 300000 + 1400000);
  assert.equal(row('autres').total, 0);
});

test('flux de trésorerie, modèle de référence : ventilation par contrepartie', async () => {
  const { fluxDirectTN } = await import('../src/accounting/etats-tn.js');
  const E = (...lines) => ({ lines: lines.map(([account, debit, credit]) => ({ account, debit, credit })) });
  const entries = [
    E(['53210000', 2380, 0], ['41110000', 0, 2380]), // encaissement client
    E(['40110001', 1190, 0], ['53210000', 0, 1190]), // paiement fournisseur
    E(['62700000', 20, 0], ['43660000', 3, 0], ['54100000', 0, 23]), // frais payés en caisse avec TVA
    E(['43670000', 400, 0], ['43660000', 0, 100], ['53210000', 0, 300]), // TVA reversée à l'État
    E(['65160000', 50, 0], ['53210000', 0, 50]), // intérêts
    E(['22800000', 5000, 0], ['53210000', 0, 5000]), // achat d'immobilisation
    E(['53210000', 20000, 0], ['16100000', 0, 20000]), // emprunt
    E(['54100000', 500, 0], ['53210000', 0, 500]), // virement banque → caisse : ignoré
  ];
  const f = fluxDirectTN(entries, 1000);
  const v = Object.fromEntries(f.lines.map((l) => [l.key, l.amount]));
  assert.equal(v.clients, 2380);
  assert.equal(v.fournisseurs, -1213);
  assert.equal(v.impots, -300);
  assert.equal(v.interets, -50);
  assert.equal(v.acq_corp, -5000);
  assert.equal(v.emprunts_in, 20000);
  assert.equal(f.variation, 2380 - 1190 - 23 - 300 - 50 - 5000 + 20000);
  assert.equal(v.fin_tresorerie, 1000 + f.variation);
});

test('notes détaillées : total de chaque note = montant de la rubrique, numéros reportés', async () => {
  const { detailNotes, bilanTN, resultatTN } = await import('../src/accounting/etats-tn.js');
  const B = (account, debit, credit) => ({ account, debit, credit });
  const year = [B('70510000', 0, 5000), B('64000000', 3000, 0), B('68150000', 500, 0), B('65160000', 40, 0)];
  const cumul = [
    B('10100000', 0, 2000), B('15100000', 0, 500), B('22400000', 1500, 0), B('28240000', 0, 300),
    B('41110001', 900, 0), B('41110002', 0, 100), B('40110001', 50, 0), B('40110002', 0, 700),
    B('43860000', 2200, 0), B('43671000', 0, 800), B('53210000', 0, 60), B('54110000', 700, 0), B('50500000', 0, 470),
    ...year,
  ];
  const b = bilanTN(cumul, year);
  const lines = [...b.actif, ...b.passif];
  const r = resultatTN(year);
  const { list, refs } = detailNotes({ cumul, year, labelOf: () => 'x', hasImmo: true });
  for (const nt of list.filter((n) => n.type === 'detail')) {
    const [src, ref] = r.some((l) => l.key === nt.key) && refs.resultat[nt.key] === nt.num ? [r, refs.resultat] : [lines, refs.bilan];
    const sum = src.filter((l) => ref[l.key] === nt.num).reduce((t, l) => t + l.amount, 0);
    assert.equal(nt.total, sum, `note ${nt.title}`);
  }
  assert.equal(list[0].type, 'immo');
  const ac = list.find((n) => n.key === 'autres_ac');
  assert.deepEqual(ac.sections[0].rows.map((x) => x.account), ['40110001', '43860000']);
  assert.ok(refs.bilan.autres_ac && refs.bilan.clients && refs.resultat.personnel);
  assert.ok(!list.some((n) => n.key === 'stocks')); // note vide : pas de numéro
});
