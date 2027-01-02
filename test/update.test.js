import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { generateKeyPair, signToken, signLicense } from '../src/license.js';
import { signedRelease, verifyRelease, latestInstaller } from '../src/release.js';
import { prepare } from '../src/update-check.js';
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

test('Mise à jour en arrière-plan : la tâche Windows ne prépare que le fichier signé et plus récent', async () => {
  const k = generateKeyPair();
  process.env.LICENSE_PUBLIC_KEY = k.publicKey;
  process.env.LICENSE_PRIVATE_KEY = k.privateKey;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-test-tache-'));
  const app = path.join(root, 'prog'), from = path.join(root, 'donnees', 'mise-a-jour'), maj = path.join(app, 'maj');
  fs.mkdirSync(path.join(app, 'app'), { recursive: true });
  fs.mkdirSync(from, { recursive: true });
  fs.mkdirSync(maj);
  fs.writeFileSync(path.join(maj, 'auto.txt'), 'oui');
  fs.writeFileSync(path.join(app, 'config.json'), JSON.stringify({ dataDir: path.join(root, 'donnees') }));
  fs.writeFileSync(path.join(app, 'app', 'package.json'), '{"version":"1.0.35"}');
  const setup = crypto.randomBytes(5000), id = 'ab'.repeat(16);
  const ask = (version, { file = setup, ref = id, token = signToken('ECR1', { version, size: setup.length, sha256: sha(setup) }) } = {}) => {
    fs.writeFileSync(path.join(from, 'EasyCompta-Setup.exe'), file);
    fs.writeFileSync(path.join(from, 'demande.txt'), `${ref}\n${token}`);
    return prepare(app);
  };
  const files = () => fs.readdirSync(maj).sort();
  try {
    assert.equal(await ask('1.0.36'), true);
    assert.deepEqual(files(), ['EasyCompta-Setup.exe', `${id}.txt`, 'auto.txt', 'id.txt']);
    assert.equal(fs.readFileSync(path.join(maj, `${id}.txt`), 'utf8'), 'cours');
    const refused = [['1.0.35'], ['1.0.34'], ['1.0.36', { file: crypto.randomBytes(5000) }], ['1.0.36', { file: Buffer.alloc(9000) }], ['1.0.36', { token: 'ECR1.x.y' }]];
    for (const args of refused) {
      assert.equal(await ask(...args), false);
      assert.deepEqual(files(), [`${id}.txt`, 'auto.txt', 'id.txt']);
      assert.equal(fs.readFileSync(path.join(maj, `${id}.txt`), 'utf8'), 'refus');
    }
    assert.equal(await ask('1.0.36', { ref: '..\\\\ailleurs' }), false);
  } finally {
    fs.rmSync(root, { recursive: true });
    delete process.env.LICENSE_PUBLIC_KEY;
    delete process.env.LICENSE_PRIVATE_KEY;
  }
});

test('nouveautés : la version publiée a ses notes, affichées aux clients après la mise à jour', () => {
  const read = (f) => JSON.parse(fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'));
  const { version } = read('package.json');
  const notes = read('public/nouveautes.json');
  assert.ok(notes.find((n) => n.version === version)?.notes.length, `Ajoutez les nouveautés de la version ${version} dans public/nouveautes.json`);
});
