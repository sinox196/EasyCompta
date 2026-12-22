import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { depreciationTable, reportNotes } from '../src/accounting/etats-annexes.js';
import { financialPdf, reportName } from '../src/accounting/etats-pdf.js';
import { bilanTN, resultatTN, fluxTN, capitauxNote } from '../src/accounting/etats-tn.js';
import { fromMillimes, toMillimes } from '../src/accounting/money.js';

const line = (account, debit = 0, credit = 0) => ({ account, debit, credit });

test('Annexe des immobilisations : amortissement cumulé, sorties et régularisations en millimes', () => {
  const tab = depreciationTable(
    [line('21300000',51551000),line('28130000',0,16429000)],
    [line('28130000',0,3153000),line('22830000',12750750,500000),line('28283000',130000,4130000)]
  );
  assert.equal(tab.groups[0].total.vcn,31969000);
  assert.deepEqual(tab.groups[1].total,{
    brutDebut:0,acquisitions:12750750,cessions:500000,brutFin:12250750,
    amortDebut:0,dotations:4130000,regul:130000,amortFin:4000000,vcn:8250750,
  });
  assert.equal(tab.total.vcn,40219750);
  assert.equal(tab.total.vcn,tab.total.brutFin-tab.total.amortFin);
});

test('La ventilation préserve les sous-comptes 228 et exclut provisions et titres', () => {
  const tab = depreciationTable([],[
    line('22810000',100000),line('22820000',200000),line('22830000',300000),
    line('28283000',0,25000),line('22160000',60000),line('22250000',50000),
    line('25100000',400000),line('29283000',0,10000),line('53200000',0,1100000),
  ]);
  const values = Object.fromEntries(tab.groups[1].rows.map((r)=>[r.label,r.vcn]));
  assert.equal(values['Agencements et aménagements'],210000);
  assert.equal(values['Mobilier et équipements de bureau'],200000);
  assert.equal(values['Matériel informatique'],275000);
  assert.equal(tab.total.vcn,685000);
});

test('Le détail des flux se rapproche des montants de chaque rubrique, achats et cessions séparés', () => {
  const moves = [line('224',16000,2500),line('404',0,2500),line('411',444),line('16',9500,1800)];
  const parts = [];
  const flux = fluxTN(moves,0,(key,account,effect)=>parts.push({key,account,effect}));
  const report = {notes:{list:[]},flux:{lines:flux.lines.map((r)=>({...r,amount:fromMillimes(r.amount)}))}};
  reportNotes({cumul:moves,opening:[]},{cumul:[]},(a)=>a,report,parts);
  assert.equal(report.notes.list.length,5);
  for (const nt of report.notes.list) {
    const total = nt.sections[0].rows.reduce((sum,r)=>sum+toMillimes(r.effect),0);
    assert.equal(total,toMillimes(nt.total));
    assert.equal(report.flux.lines.find((r)=>r.note===nt.num).amount,nt.total);
  }
});

test('Nom de fichier avec client, exercice, accents et caractères réservés', () => {
  assert.equal(reportName('Société A/B',2026),'ETATS FINANCIERS - Société A-B - 2026.pdf');
});

test('PDF sur plusieurs pages de notes, avec une dernière page A4 paysage', async () => {
  const b = bilanTN([],[]);
  const rows = Array.from({length:100},(_,i)=>({account:String(41100000+i),label:'Client de démonstration',amount:'2.000',prev:null}));
  const bytes = await financialPdf({
    company:{name:'Société de démonstration',matricule_fiscal:'1234567A'},year:2026,
    bilan:b,resultat:resultatTN([]),flux:fluxTN([],0),depreciation:depreciationTable([],[]),
    notes:{list:[{num:1,title:'Clients',type:'detail',sections:[{rows}]},{num:2,title:'Variation',type:'cp_var'}],
      capitaux:capitauxNote(b.equity,b.equity,0)},
  });
  const pdf = await PDFDocument.load(bytes);
  assert.equal(pdf.getTitle(),'États financiers - Société de démonstration - 2026');
  assert.ok(pdf.getPageCount()>=9);
  const pages = pdf.getPages();
  assert.ok(pages.slice(0,-1).every((p)=>p.getWidth()<p.getHeight()));
  assert.ok(pages.at(-1).getWidth()>pages.at(-1).getHeight());
});
