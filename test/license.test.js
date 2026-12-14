import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair, signLicense, verifyLicense, decodeLicense } from '../src/license.js';

test('licence : signée par l\'éditeur, vérifiée hors ligne, dates contrôlées', () => {
  const k = generateKeyPair();
  process.env.LICENSE_PUBLIC_KEY = k.publicKey;
  process.env.LICENSE_PRIVATE_KEY = k.privateKey;
  try {
    const token = signLicense({ id: 'LIC-1', cabinet: 'Cabinet Test', issued: '2026-01-01', expires: '2026-12-31', ai: true, relay: true });
    assert.match(token, /^EC1\.[\w-]+\.[\w-]+$/);
    const ok = verifyLicense(token, new Date('2026-06-01'));
    assert.equal(ok.status, 'valid');
    assert.equal(ok.license.cabinet, 'Cabinet Test');
    assert.equal(verifyLicense(token, new Date('2027-01-02')).status, 'expired');
    // Retouche des données (date prolongée) : la signature ne correspond plus.
    const data = { ...decodeLicense(token), expires: '2099-12-31' };
    const forged = ['EC1', Buffer.from(JSON.stringify(data)).toString('base64url'), token.split('.')[2]].join('.');
    assert.equal(verifyLicense(forged).status, 'invalid');
    // Licence signée par une autre clé : refusée.
    const other = generateKeyPair();
    process.env.LICENSE_PRIVATE_KEY = other.privateKey;
    assert.equal(verifyLicense(signLicense({ id: 'X', cabinet: 'Pirate', issued: '2026-01-01', expires: '2099-01-01' })).status, 'invalid');
    assert.equal(verifyLicense('').status, 'missing');
    assert.equal(verifyLicense(` ${token.slice(0, 40)}\n${token.slice(40)} `, new Date('2026-06-01')).status, 'valid');
  } finally {
    delete process.env.LICENSE_PUBLIC_KEY;
    delete process.env.LICENSE_PRIVATE_KEY;
  }
});
