import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { generateKeyPair, signToken, signLicense } from '../src/license.js';
import { signedRelease, verifyRelease, latestInstaller } from '../src/release.js';
import { downloadInstaller, canInstall, startUpdate } from '../src/update.js';

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

test('Mise à jour : l\'installateur est annoncé avec une empreinte signée par l\'éditeur', async () => {
  const k = generateKeyPair();
  process.env.LICENSE_PUBLIC_KEY = k.publicKey;
  process.env.LICENSE_PRIVATE_KEY = k.privateKey;
  try {
    const token = await signedRelease();
    const last = latestInstaller();
    assert.deepEqual(verifyRelease(token), { version: last.version, size: fs.statSync(last.file).size, sha256: sha(fs.readFileSync(last.file)) });
    // Retouchée, signée par une autre clé, ou simple licence : refusée.
    const [p, , sig] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ version: '99.0', size: 1, sha256: '0'.repeat(64) })).toString('base64url');
    assert.equal(verifyRelease(`${p}.${forged}.${sig}`), null);
    assert.equal(verifyRelease(signLicense({ id: 'X', cabinet: 'Y', expires: '2099-01-01' })), null);
    process.env.LICENSE_PRIVATE_KEY = generateKeyPair().privateKey;
    assert.equal(verifyRelease(signToken('ECR1', { version: '99.0', size: 1, sha256: '0'.repeat(64) })), null);
    assert.equal(verifyRelease(''), null);
  } finally {
    delete process.env.LICENSE_PUBLIC_KEY;
    delete process.env.LICENSE_PRIVATE_KEY;
  }
});

test('Mise à jour : un fichier différent, trop long ou coupé est effacé', async () => {
  const good = crypto.randomBytes(300000);
  const files = { '/bon': good, '/autre': crypto.randomBytes(300000), '/long': Buffer.concat([good, good]), '/court': good.subarray(0, 1000) };
  const srv = http.createServer((req, res) => (files[req.url] ? res.end(files[req.url]) : res.writeHead(404).end()));
  await new Promise((r) => srv.listen(0, r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-test-maj-'));
  const get = (name) => downloadInstaller(`http://localhost:${srv.address().port}/${name}`, { size: good.length, sha256: sha(good) }, path.join(dir, name));
  try {
    await get('bon');
    assert.equal(sha(fs.readFileSync(path.join(dir, 'bon'))), sha(good));
    await assert.rejects(get('autre'), /signé par l'éditeur/);
    await assert.rejects(get('long'), /signé par l'éditeur/);
    await assert.rejects(get('court'), /interrompu/);
    await assert.rejects(get('absent'), /connexion internet/);
    assert.deepEqual(fs.readdirSync(dir), ['bon']);
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true });
  }
});

test('Mise à jour en un clic : seulement dans la version installée sous Windows', () => {
  assert.equal(canInstall(), false);
  assert.throws(() => startUpdate(), /Aucune mise à jour/);
});
