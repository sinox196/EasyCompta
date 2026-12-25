// Deux démarrages sur le même dossier de données : le second ne doit jamais ouvrir la base.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const PORT = 18000 + (process.pid % 2000);
function start(dir, port) {
  const env = { ...process.env, EC_MODE: 'local', EC_DATA_DIR: dir, EC_BACKUP_DIR: path.join(dir, 'sauv'), PORT: String(port), JWT_SECRET: 'x'.repeat(40), EC_CLOUD_URL: 'http://127.0.0.1:9', AI_MOCK: '1' };
  delete env.DATABASE_URL;
  const p = spawn(process.execPath, ['src/server.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  p.log = '';
  p.stdout.on('data', (d) => (p.log += d));
  p.stderr.on('data', (d) => (p.log += d));
  p.done = new Promise((r) => p.on('exit', (code) => r(code)));
  return p;
}
async function up(port) {
  for (let i = 0; i < 120; i++) {
    if (await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.ok, () => false)) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

test('double démarrage : un seul EasyCompta ouvre la base', { timeout: 90000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-verrou-'));
  const all = [];
  const run = (port) => { const p = start(dir, port); all.push(p); return p; };
  try {
    // Lancés au même instant, base encore vide (ouverture de Windows + double-clic).
    const [a, b] = [run(PORT), run(PORT)];
    const code = await Promise.race([a.done, b.done]);
    assert.equal(code, 0);
    const [vivant, refuse] = a.exitCode === null ? [a, b] : [b, a];
    assert.match(refuse.log, /déjà ouvert/);
    assert.ok(await up(PORT), vivant.log);
    // Même dossier, autre port : refusé aussi, et la clé d'arrêt n'est pas changée.
    const key = fs.readFileSync(path.join(dir, '.arret'), 'utf8');
    assert.equal(await run(PORT + 1).done, 0);
    assert.equal(fs.readFileSync(path.join(dir, '.arret'), 'utf8'), key);
    // Coupure brutale : le verrou est libéré et la base se rouvre.
    vivant.kill('SIGKILL');
    await vivant.done;
    const c = run(PORT);
    assert.ok(await up(PORT), c.log);
    c.kill('SIGTERM');
    await c.done;
  } finally {
    for (const p of all) if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('port déjà occupé : arrêt avec un message, pas de faux « en ligne »', { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-port-'));
  const { createServer } = await import('node:http');
  const srv = createServer((q, r) => r.end('autre')).listen(PORT + 5);
  try {
    const p = start(dir, PORT + 5);
    assert.equal(await p.done, 1);
    assert.match(p.log, /EADDRINUSE/);
    assert.doesNotMatch(p.log, /en ligne/);
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
