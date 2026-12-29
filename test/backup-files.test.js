import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-fichiers-'));
delete process.env.DATABASE_URL;
process.env.EC_DATA_DIR = path.join(tmp, 'donnees');
process.env.EC_BACKUP_DIR = path.join(tmp, 'sauvegardes');
process.env.JWT_SECRET ||= 'test';
process.env.WORKER_DISABLED = '1';
const { query, migrate, closeDb } = await import('../src/db.js');
process.env.EC_FILES_DELAY_MS = '300';
const { backupNow, backupDir, restoreBackup, listBackups } = await import('../src/backup.js');
const { exportFiles, watchFiles, haltFiles } = await import('../src/backup-files.js');
const { fileName, documentName } = await import('../src/backup-files-worker.js');
const { withTransaction } = await import('../src/db.js');
const { default: ExcelJS } = await import('exceljs');

const root = path.join(tmp, 'sauvegardes', 'Clients');
const updateFiles = async () => { const r = await exportFiles(await backupDir(), { full: true }); assert.equal(r.errors, 0); return r; };
const until = async (fn, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };
const tree = (dir = root) => fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => fs.statSync(path.join(dir, f)).isFile()).sort();
const mtime = (f) => fs.statSync(path.join(root, f)).mtimeMs;

async function entry(company, date, label, lines, lettrage = null) {
  const { rows } = await query(`INSERT INTO entries (company_id, journal, entry_date, piece_ref, label, status) VALUES ($1, 'ACH', $2, 'F-1', $3, 'validated') RETURNING id`, [company, date, label]);
  let n = 0;
  for (const [account, debit, credit] of lines) await query('INSERT INTO entry_lines (entry_id, line_no, account, account_label, debit, credit, lettrage) VALUES ($1,$2,$3,$4,$5,$6,$7)', [rows[0].id, ++n, account, `Compte ${account}`, debit, credit, account.startsWith('4011') ? lettrage : null]);
  return rows[0].id;
}
const sheet = async (f) => { const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(path.join(root, f)); return wb.worksheets[0].getSheetValues().filter(Boolean).map((r) => r.slice(1)); };

test('Noms acceptés par Windows', () => {
  assert.equal(fileName('Société A/B : "Test" ?. '), 'Société A B Test');
  assert.equal(fileName('CON'), '_CON');
  assert.equal(fileName('..\\..\\x'), '.. .. x');
  assert.equal(documentName({ id: 4, doc_type: 'facture_achat', extracted: { invoice: { supplier_name: 'Papeterie/Démo', number: 'F 12' } } }), "Facture d'achat - Papeterie Démo - F 12 (n° 4)");
  assert.equal(documentName({ id: 5, original_name: 'scan.pdf' }), 'scan (n° 5)');
});

test('Un dossier par client : contenu, mise à jour, suppressions et restauration', async (t) => {
  t.after(async () => { await closeDb(); fs.rmSync(tmp, { recursive: true, force: true }); });
  await migrate();
  const { rows: u } = await query(`INSERT INTO users (email, name, password_hash) VALUES ('a@demo.tn', 'A', 'x') RETURNING id`);
  const add = async (name) => (await query('INSERT INTO companies (user_id, name) VALUES ($1, $2) RETURNING id', [u[0].id, name])).rows[0].id;
  const a = await add('Alpha: Démo');
  const b = await add('alpha démo');
  await entry(a, '2025-03-10', 'Achat', [['60600000', 100, 0], ['43662000', 19, 0], ['40110000', 0, 119]], 'M1');
  await entry(a, '2025-04-10', 'Règlement', [['40110000', 119, 0], ['53210000', 0, 119]], 'M1');
  const e26 = await entry(a, '2026-01-05', 'Achat 2026', [['60600000', 50, 0], ['40110000', 0, 50]]);
  const { rows: d } = await query(`INSERT INTO documents (company_id, user_id, original_name, status, page_count, created_at) VALUES ($1, $2, 'scan.jpg', 'done', 2, '2025-03-11') RETURNING id`, [a, u[0].id]);
  for (const p of [1, 2]) await query(`INSERT INTO document_pages (document_id, page_no, mime, data) VALUES ($1, $2, 'image/jpeg', $3)`, [d[0].id, p, Buffer.from([255, 216, p])]);

  const saved = await backupNow();
  await updateFiles();
  const files = tree();
  for (const f of ['2025/Balance 2025.xlsx', '2025/Grand livre 2025.xlsx', '2025/Ecritures 2025.xlsx', '2025/Etats financiers 2025.pdf', '2025/Declarations/Declaration 2025-03 (non validee).pdf',
    '2026/Balance 2026.xlsx', `Documents/2025-03/scan (n° ${d[0].id}) page 1.jpg`, `Documents/2025-03/scan (n° ${d[0].id}) page 2.jpg`]) assert.ok(files.includes(path.join('Alpha Démo', f)), f);
  assert.ok(!files.some((f) => f.endsWith('.tmp')));
  assert.deepEqual([...fs.readFileSync(path.join(root, 'Alpha Démo', 'Documents', '2025-03', `scan (n° ${d[0].id}) page 2.jpg`))], [255, 216, 2]);
  assert.equal(fs.readFileSync(path.join(root, 'Alpha Démo/2025/Etats financiers 2025.pdf')).subarray(0, 4).toString(), '%PDF');

  const balance = await sheet('Alpha Démo/2025/Balance 2025.xlsx');
  const bank = balance.find((r) => r[0] === '53210000');
  assert.deepEqual([bank[2], bank[3], bank[4] ?? null, bank[5]], [0, 119, null, 119]);
  const ledger = await sheet('Alpha Démo/2025/Grand livre 2025.xlsx');
  assert.deepEqual(ledger.filter((r) => r[2] === 40110000).map((r) => r[10]), ['A', 'A']);

  // Rien n'a changé : aucun fichier refait. Une écriture de 2026 ne touche pas 2025.
  const before = Object.fromEntries(files.filter((f) => !f.startsWith('.') && !f.startsWith('LISEZ')).map((f) => [f, mtime(f)]));
  await updateFiles();
  for (const [f, m] of Object.entries(before)) assert.equal(mtime(f), m, f);
  assert.equal((await updateFiles()).done, 0);
  await query(`UPDATE entries SET label = 'Corrigé' WHERE id = $1`, [e26]);
  await updateFiles();
  assert.equal(mtime('Alpha Démo/2025/Balance 2025.xlsx'), before[path.join('Alpha Démo', '2025', 'Balance 2025.xlsx')]);
  assert.ok((await sheet('Alpha Démo/2026/Ecritures 2026.xlsx')).flat().includes('Corrigé'));

  // Fichier effacé : refait. Fichier de l'utilisateur : gardé. Document et exercice supprimés : retirés.
  fs.rmSync(path.join(root, 'Alpha Démo/2025/Balance 2025.xlsx'));
  fs.writeFileSync(path.join(root, 'Alpha Démo/2026/mes notes.txt'), 'x');
  await query('DELETE FROM documents WHERE id = $1', [d[0].id]);
  await query('DELETE FROM entries WHERE id = $1', [e26]);
  await query(`UPDATE companies SET name = 'Beta' WHERE id = $1`, [b]);
  await entry(b, '2025-01-05', 'Achat', [['60600000', 5, 0], ['40110000', 0, 5]]);
  await updateFiles();
  const after = tree();
  assert.ok(after.includes(path.join('Alpha Démo', '2025', 'Balance 2025.xlsx')));
  assert.deepEqual(after.filter((f) => f.startsWith(path.join('Alpha Démo', '2026'))), [path.join('Alpha Démo', '2026', 'mes notes.txt')]);
  assert.ok(!after.some((f) => f.includes('scan (')));
  assert.ok(after.includes(path.join('Beta', '2025', 'Balance 2025.xlsx')));

  // Dossier client supprimé : ses fichiers sont retirés.
  await query('DELETE FROM companies WHERE id = $1', [b]);
  await updateFiles();
  assert.ok(!fs.existsSync(path.join(root, 'Beta')));

  // Restauration pendant un export : l'export s'arrête, la base revient, le dossier suit.
  const during = updateFiles();
  await restoreBackup(saved.name);
  await during;
  await updateFiles();
  assert.equal((await query('SELECT count(*)::int AS n FROM entries WHERE company_id = $1', [a])).rows[0].n, 3);
  assert.ok(tree().some((f) => f.includes('scan (')));
  assert.ok((await listBackups()).backups.length >= 2);

  // Suivi : une modification validée dans une transaction arrive seule dans le dossier du client.
  watchFiles(backupDir);
  await withTransaction((client) => client.query(`UPDATE entries SET label = 'Suivi auto' WHERE company_id = $1 AND label = 'Achat'`, [a]));
  assert.ok(await until(async () => (await sheet('Alpha Démo/2025/Ecritures 2025.xlsx').catch(() => [])).flat().includes('Suivi auto')), 'mise à jour automatique');
  haltFiles();
});
