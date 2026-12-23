import assert from 'node:assert/strict';
import test from 'node:test';
import { monthlyQuote, dinars, mountPricing } from '../public/vitrine/tarifs.js';

test('Le total de chaque forfait inclut l’apprentissage mensuel, même sans pages consommées',()=>{
  for (const [min,max,base,training,included] of [
    [1,50,100,100,1000], [51,100,200,150,2000],
    [101,150,300,200,3000], [151,200,400,250,4000],
  ]) {
    for (const companies of [min,max]) {
      for (const pages of [0,included-1,included]) {
        const result=monthlyQuote(companies,pages);
        assert.equal(result.plan.pages,included);
        assert.equal(result.plan.subscription,base*1000);
        assert.equal(result.plan.training,training*1000);
        assert.equal(result.extra,0);
        assert.equal(result.total,(base+training)*1000);
      }
      const over=monthlyQuote(companies,included+1);
      assert.equal(over.extraPages,1);
      assert.equal(over.extra,100);
      assert.equal(over.total,(base+training)*1000+100);
    }
  }
});

test('Seules les pages au-delà du forfait sont facturées à 100 millimes',()=>{
  const pro=monthlyQuote(100,2300);
  assert.equal(pro.extra,30000);
  assert.equal(dinars(pro.total),'380 DT');
  assert.equal(dinars(monthlyQuote(100,2001).total),'350,100 DT');
  assert.equal(dinars(monthlyQuote(50,1800).total),'280 DT');
  assert.equal(monthlyQuote(200,10000).total,1250000);
});

test('Au-delà de 200 sociétés, une demande de devis remplace le prix',()=>{
  assert.equal(monthlyQuote(201,4000),null);
  assert.equal(monthlyQuote(500,0),null);
});

test('Les volumes vides, négatifs ou fractionnaires ne donnent pas de prix',()=>{
  for(const args of [[0,2],[NaN,2],[1,-5],[4,1.5],[1.3,10],[1,Infinity],[1,Number.MAX_SAFE_INTEGER]]) {
    assert.throws(()=>monthlyQuote(...args),RangeError);
  }
});

test('Les quatre forfaits web affichent les utilisateurs illimités sans sélecteur de budget', () => {
  const cards = {};
  mountPricing({querySelector: selector => {
    assert.equal(selector, '#plans');
    return cards;
  }});
  const offers = cards.innerHTML.match(/<article>[\s\S]*?<\/article>/g);
  assert.equal(offers.length, 4);
  offers.forEach((html, index) => {
    assert.match(html, /Utilisateurs illimités/);
    assert.doesNotMatch(html, /<button|<input|aria-pressed/);
    assert.ok(html.includes([200,350,500,650][index]+' DT'));
  });
});
