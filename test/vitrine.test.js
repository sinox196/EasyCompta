import test from 'node:test';
import assert from 'node:assert/strict';
import { cases, modules, dt, total } from '../public/vitrine/features.js';
import { visual } from '../public/vitrine/visuals.js';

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
    const actual = dt(total(item));
    assert.ok(visual('scan',item).includes(dt(item.printed ?? total(item))));
    const fields = visual('extract',item);
    assert.equal(fields.includes('Écart'), !!item.printed);
    if (item.printed) assert.ok(fields.includes(dt(item.printed-total(item))));
    const journal = visual('journal',item);
    assert.ok(journal.includes('<b>' + actual + '</b><b>' + actual + '</b>'));
    assert.ok(visual('match',item).includes(actual));
    assert.ok(journal.includes(item.type==='Vente' ? '41110000' : '40110000'));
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
  assert.doesNotMatch(visual('portfolio',undefined,{pending:true}), /Ateliers Gharbi/);
});

test('Le détail de chaque pièce, le timbre et le virement concordent', () => {
  for (const item of cases) {
    assert.equal(item.lines.reduce((s,[,,qty,price])=>s+qty*price,0),item.ht);
    assert.equal(item.ht*19/100,item.vat);
    assert.equal(total(item),item.vat+item.ht+item.stamp);
    assert.ok(visual('scan',item).includes(item.partner.contact));
    assert.ok(visual('journal',item).includes('Timbre fiscal'));
    assert.ok(visual('match',item).includes(item.ref));
    assert.ok(visual('extract',item).includes(item.partner.name));
  }
  assert.equal(cases[2].printed-total(cases[2]),10000);
});
test('Les extraits DGI reprennent la TVA et distinguent crédit et solde à payer', async () => {
  const {taxPages}=await import('../public/vitrine/documents.js');
  const pages=taxPages();
  assert.equal(pages.length,4);
  for (const [i,page] of [1,5,6,9].entries()) assert.ok(pages[i].html.includes('dgi'+page+'.webp'));
  assert.ok(pages[1].html.includes(dt(1900000)));
  assert.ok(pages[2].html.includes(dt(900000)));
  assert.ok(pages[3].html.includes(dt(960000)));
  const credit=taxPages(400000);
  assert.ok(credit[2].html.includes(dt(600000)));
  assert.ok(!credit[3].html.includes(dt(600000)));
  assert.ok(credit[3].html.includes(dt(60000)));
});

test('Réservation : accord explicite, jamais coché d’avance, avec la politique en arabe', async () => {
  const { readFile } = await import('node:fs/promises');
  const html = await readFile(new URL('../public/decouvrir.html', import.meta.url), 'utf8');
  const box = html.match(/<input[^>]*name="consent"[^>]*>/)[0];
  assert.match(box, /type="checkbox"/);
  assert.match(box, /value="\d{4}-\d{2}-\d{2}"/);
  assert.match(box, /\brequired\b/);
  assert.doesNotMatch(box, /\bchecked\b/);
  assert.match(html, /<dialog id="policy" lang="ar" dir="rtl"/);
});
