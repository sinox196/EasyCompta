import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { documentPages, requestPages } from '../src/ai/pages.js';
import { docStatusText } from '../public/common.js';
import { plans, planOf, demoPlan } from '../public/packs.js';

async function pdf(n) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < n; i++) doc.addPage([200, 200]);
  return Buffer.from(await doc.save());
}

test('Pages IA : un PDF compte ses pages, une photo ou un tableur compte 1', async () => {
  const data = await pdf(3);
  assert.equal(await documentPages([{ mime: 'application/pdf', data }, { mime: 'image/jpeg', data: Buffer.from('x') }, { mime: 'text/csv', data: Buffer.from('a;b') }]), 5);
  assert.equal(await documentPages([{ mime: 'application/pdf', data: Buffer.from('pas un pdf') }]), 1);
});

test('Pages IA : la passerelle compte les documents envoyés, pas les simples questions', async () => {
  const content = [
    { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: (await pdf(2)).toString('base64') } },
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AA==' } },
    { type: 'text', text: 'Page 3 — tableur (CSV) converti en texte' },
    { type: 'text', text: 'Envoi de 3 page(s)' },
  ];
  assert.equal(await requestPages({ messages: [{ role: 'user', content }] }), 4);
  assert.equal(await requestPages({ messages: [{ role: 'user', content: 'Quel compte ?' }] }), 0);
  assert.equal(await requestPages({}), 0);
});

test('Packs : 2 000 pages IA et 350 DT par mois pour le pack Pro', () => {
  const pro = planOf('Pro');
  assert.equal(pro.pages, 2000);
  assert.equal(pro.subscription + pro.training, 350000);
  assert.equal(planOf('Inconnu'), null);
  assert.equal(plans.length, 4);
});

test('Compte démo : 50 clients et 100 pages IA au total, hors de la page de présentation', () => {
  assert.equal(planOf('Démo'), demoPlan);
  assert.deepEqual([demoPlan.companies, demoPlan.pages, demoPlan.total], [50, 100, true]);
  assert.ok(!plans.includes(demoPlan));
});

test('Statut : comptabilisé par agent ou avec IA', () => {
  assert.equal(docStatusText({ status: 'done', done_by: 'agent' }), 'Comptabilisé par agent');
  assert.equal(docStatusText({ status: 'done', done_by: 'ia' }), 'Comptabilisé avec IA');
  assert.equal(docStatusText({ status: 'review', done_by: null }), 'À vérifier');
});
