import test from 'node:test';
import assert from 'node:assert/strict';
import { amountText, parseRange } from '../public/grid.js';
import { progress } from '../public/portfolio.js';

test('Collage Excel avec en-têtes, séparateurs de milliers et millimes', () => {
  const text = 'Compte\tLibellé\tDebit\tCredit\r\n4011\tAchat\t1\u202f250,750\t\r\n5321\tBanque\t\t1250.75\r\n';
  assert.deepEqual(parseRange(text), [['4011','Achat','1250.750',''], ['5321','Banque','','1250.75']]);
  assert.equal(amountText(' 1\u00a0000,010 '), '1000.010');
  assert.equal(amountText(',125'), '.125');
});

test('Collage partiel à partir de la colonne Débit', () => {
  assert.deepEqual(parseRange('Débit\tCrédit\n2,5\t\n\t2,5', 2), [['2.5',''],['','2.5']]);
  assert.throws(() => parseRange('0\t1', 3));
});

test('Rejet de la plage complète en cas d’erreur, y compris sur la dernière ligne', () => {
  for (const last of ['4011\tX\t\t2,0001','4011\tX\t\t=1+1','X\tX\t\t2','4011\tX\t1']) {
    assert.throws(() => parseRange('5321\tX\t2\t\n' + last));
  }
  assert.throws(() => parseRange('4011\n'.repeat(501)));
  assert.throws(() => parseRange('Compte\tLibellé\tDébit\tCrédit'));
});

test('Sans activité ou avec des brouillons, le suivi distingue le démarrage de la validation', () => {
  assert.equal(progress().stage, 0);
  assert.equal(progress({saisie:0,saisie_ok:0}).percent, 0);
  const current = progress({saisie:2,saisie_ok:1, declaration:'draft'});
  assert.equal(current.stage, 1);
  assert.equal(current.percent, 0);
  assert.equal(current.tasks[0].text, '1/2 validées');
});

test('Trois indicateurs mensuels de même poids', () => {
  const row = {saisie:2,saisie_ok:2,banque:3,banque_ok:2};
  assert.equal(progress(row).percent, 33);
  row.banque_ok++;
  assert.equal(progress(row).percent, 67);
  row.declaration = 'validated';
  assert.equal(progress(row).percent, 100);
  assert.equal(progress(row).stage, 2);
});
