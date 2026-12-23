import test from 'node:test';
import assert from 'node:assert/strict';
import { cases, modules } from '../public/vitrine/features.js';
import { dt, visual } from '../public/vitrine/visuals.js';

test('Chaque étape de la visite dispose de son illustration', () => {
  assert.equal(modules.length, 7);
  const keys = modules.flatMap(m => {
    assert.equal(m.steps.length, 3);
    return m.steps.map(step => step[2]);
  });
  assert.equal(new Set(keys).size, 21);
  for (const key of [...keys,'phone']) {
    const html = visual(key);
    assert.ok(html.includes('data-view="' + key + '"'));
    assert.doesNotMatch(html, /undefined|NaN/);
  }
});

test('La simulation distingue un total erroné du montant à comptabiliser', () => {
  for (const item of cases) {
    const actual = dt(item.ht + item.vat);
    assert.ok(visual('scan',item).includes(dt(item.printed ?? item.ht + item.vat)));
    const fields = visual('extract',item);
    assert.equal(fields.includes('Écart'), !!item.printed);
    if (item.printed) assert.ok(fields.includes(dt(item.printed-item.ht-item.vat)));
    const journal = visual('journal',item);
    assert.ok(journal.includes('<b>' + actual + '</b><b>' + actual + '</b>'));
    assert.ok(visual('match',item).includes(actual));
    assert.ok(journal.includes(item.type==='Vente' ? '411 · Client' : '401 · Fournisseur'));
  }
});

test('Les réglages actualisent les exemples sans modifier le scénario initial', () => {
  assert.match(visual('bank',undefined,{missing:true}), /Écart/);
  assert.doesNotMatch(visual('bank'), /Écart/);
  assert.match(visual('tax',undefined,{vat:400000}), /Crédit simulé.*600,000/);
  assert.match(visual('tax'), /Solde simulé.*900,000/);
  assert.ok(visual('depreciate',undefined,{cost:8000000}).includes(dt(2000000)));
  assert.ok(visual('net',undefined,{cost:8000000}).includes(dt(6000000)));
  assert.match(visual('chart',undefined,{month:0}), /Juillet/);
  assert.doesNotMatch(visual('portfolio',undefined,{pending:true}), /Atelier Jasmin/);
});
