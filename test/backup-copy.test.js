import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-copie-'));
delete process.env.DATABASE_URL;
process.env.EC_DATA_DIR = path.join(tmp, 'donnees');
process.env.JWT_SECRET ||= 'test';
const { query, withTransaction, migrate, closeDb, liteDb, dbFile } = await import('../src/db.js');
const { copyBackup } = await import('../src/backup-copy.js');
const { PGlite } = await import('@electric-sql/pglite');

const files = (dir) => fs.readdirSync(dir, { recursive: true }).map(String).sort();

test('Sauvegarde pendant la saisie : copie exacte, restaurable, sans bloquer', async (t) => {
  t.after(async () => { await closeDb(); fs.rmSync(tmp, { recursive: true, force: true }); });
  await migrate();
  await query('CREATE TABLE a (n int, data bytea)');
  await query('CREATE TABLE b (n int)');
  for (let i = 0; i < 40; i++) await query('INSERT INTO a VALUES (0, $1)', [crypto.randomBytes(1e6)]);

  const db = await liteDb();
  // La copie est comparée à la base tant que celle-ci est retenue.
  const { runExclusive } = db;
  let compared = 0;
  db.runExclusive = (fn) => runExclusive.call(db, async () => {
    await fn();
    const copy = path.join(process.env.EC_DATA_DIR, 'copie-sauvegarde');
    assert.deepEqual(files(copy), files(dbFile()));
    for (const f of files(copy)) {
      if (!fs.statSync(path.join(copy, f)).isFile()) continue;
      assert.ok(fs.readFileSync(path.join(copy, f)).equals(fs.readFileSync(path.join(dbFile(), f))), f);
      compared++;
    }
  });

  let going = true;
  let n = 0;
  const writing = (async () => {
    while (going) {
      n++;
      await withTransaction(async (c) => {
        await c.query('INSERT INTO a VALUES ($1, $2)', [n, crypto.randomBytes(50000)]);
        await c.query('INSERT INTO b VALUES ($1)', [n]);
      });
      if (n % 5 === 0) await query('UPDATE a SET data = $1 WHERE n = $2', [crypto.randomBytes(90000), n - 2]);
      if (n % 7 === 0) { await query(`CREATE TABLE t${n} AS SELECT n FROM b`); await query('VACUUM FULL b'); await query('CHECKPOINT'); }
      await new Promise((r) => { setTimeout(r, 1); });
    }
  })();
  const file = path.join(tmp, 'essai.tar.gz');
  const { size } = await copyBackup(db, file);
  going = false;
  await writing;
  assert.ok(n > 10, `${n} écritures pendant la sauvegarde`);
  assert.ok(compared > 100);
  assert.equal(size, fs.statSync(file).size);
  assert.ok(!fs.existsSync(path.join(process.env.EC_DATA_DIR, 'copie-sauvegarde')));

  const back = await PGlite.create({ loadDataDir: new Blob([fs.readFileSync(file)]) });
  const { rows: [r] } = await back.query(`SELECT (SELECT count(*)::int FROM a WHERE n = 0) AS old, (SELECT count(*)::int FROM a WHERE n > 0) AS a,
    (SELECT count(*)::int FROM b) AS b, (SELECT max(n) FROM b) AS last, (SELECT sum(length(data))::int FROM a) AS bytes`);
  assert.equal(r.old, 40);
  assert.equal(r.a, r.b); // jamais une moitié de transaction
  assert.equal(r.b, r.last);
  assert.ok(r.b > 0 && r.bytes > 40e6);
  await back.close();
});
