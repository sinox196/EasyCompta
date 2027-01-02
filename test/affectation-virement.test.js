import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import cookieParser from 'cookie-parser';
import bcrypt from 'bcryptjs';
import { throughTransfer, withoutTransfer } from '../src/accounting/plan-resolve.js';

// Mouvements caisse ↔ banque par le compte 58, et affectation des dossiers aux collaborateurs :
// vraie base (PGlite) et vraies routes, données fictives.

const acc58 = { code: '58000000', label: 'Virements internes' };
const L = (account, debit, credit) => ({ account, debit, credit, label: 'Retrait' });
const short = (lines) => lines.map((l) => [l.account, Number(l.debit), Number(l.credit)]);

test('58 : retrait, versement, frais compris, déjà passé, sans rapport', () => {
  assert.deepEqual(short(throughTransfer([L('54110000', 500, 0), L('53210000', 0, 500)], acc58)),
    [['54110000', 500, 0], ['58000000', 0, 500], ['58000000', 500, 0], ['53210000', 0, 500]]);
  assert.deepEqual(short(throughTransfer([L('53210000', 300, 0), L('54110000', 0, 300)], acc58)),
    [['53210000', 300, 0], ['58000000', 0, 300], ['58000000', 300, 0], ['54110000', 0, 300]]);
  const fee = throughTransfer([L('54110000', 500, 0), L('62780000', 5, 0), L('53210000', 0, 505)], acc58);
  assert.deepEqual(short(fee).filter((l) => l[0] === '58000000'), [['58000000', 0, 500], ['58000000', 500, 0]]);
  assert.equal(throughTransfer(fee, acc58), fee); // une seule fois
  for (const other of [
    [L('40110001', 90, 0), L('53210000', 0, 90)], [L('60610000', 90, 0), L('54110000', 0, 90)],
    [L('58000000', 90, 0), L('53210000', 0, 90)], [L('53210000', 90, 0), L('53220000', 0, 90)],
    [L('60610000', 90, 0), L('54110000', 0, 40), L('53210000', 0, 50)], // achat payé des deux côtés
  ]) assert.equal(throughTransfer(other, acc58), other);
  assert.equal(withoutTransfer(fee).length, 3);
});

const original = { ...process.env };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-aff-'));
let srv, db, base;
const ids = {};
const people = {};
async function as(who, method, url, body) {
  const r = await fetch(base + url, {
    method, headers: { 'content-type': 'application/json', 'x-requested-with': 'fetch', cookie: people[who] || '' }, body: body && JSON.stringify(body),
  });
  return { s: r.status, b: r.headers.get('content-type')?.includes('json') ? await r.json() : null };
}
const login = async (who, email) => {
  const r = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: 'motdepasse' }) });
  assert.equal(r.status, 200);
  people[who] = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
};
const give = (who, level, companies) => as('admin', 'PUT', '/cabinet/access', { user_id: ids[who], company_ids: companies, level });
const linesOf = async (id) => short((await db.query('SELECT account, debit, credit FROM entry_lines WHERE entry_id = $1 ORDER BY line_no', [id])).rows);

before(async () => {
  delete process.env.DATABASE_URL;
  Object.assign(process.env, { EC_DATA_DIR: dir, AI_MOCK: '1', SESSION_SECRET: 'test-local', JWT_SECRET: 'test-local' });
  db = await import('../src/db.js');
  await db.migrate();
  const routers = [];
  for (const [file, name] of [['auth', 'authRouter'], ['workspace', 'workspaceRouter'], ['members', 'membersRouter'], ['cabinet', 'cabinetRouter'], ['agent', 'agentRouter'],
    ['entries', 'entriesRouter'], ['declaration', 'declarationRouter'], ['documents', 'documentsRouter'], ['accounts', 'accountsRouter']]) {
    routers.push((await import(`../src/routes/${file}.js`))[name]);
  }
  const app = express().use(express.json(), cookieParser());
  for (const r of routers) app.use('/api', r);
  srv = app.listen(0);
  await new Promise((r) => srv.once('listening', r));
  base = `http://127.0.0.1:${srv.address().port}/api`;
  const { createCabinetFor } = await import('../src/routes/cabinet.js');
  await db.withTransaction(async (k) => {
    for (const who of ['admin', 'voisin']) {
      const { rows: [u] } = await k.query('INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3) RETURNING id', [`${who}@exemple.tn`, who, await bcrypt.hash('motdepasse', 4)]);
      ids[who] = u.id;
      await createCabinetFor(k, u.id, `Cabinet ${who}`);
    }
  });
  await login('admin', 'admin@exemple.tn');
  await login('voisin', 'voisin@exemple.tn');
  for (const who of ['sami', 'rim']) {
    const r = await as('admin', 'POST', '/cabinet/members', { name: who, email: `${who}@exemple.tn`, password: 'motdepasse', role: 'member' });
    assert.equal(r.s, 200);
    assert.ok(r.b.url.endsWith(`/connexion?email=${who}%40exemple.tn`), r.b.url);
    ids[who] = r.b.user.id;
    await login(who, `${who}@exemple.tn`);
  }
  for (const n of ['A', 'B']) ids[n] = (await as('admin', 'POST', '/companies', { name: `Société ${n}` })).b.company.id;
  ids.V = (await as('voisin', 'POST', '/companies', { name: 'Société voisine' })).b.company.id;
});
after(async () => {
  srv?.close();
  await db?.pool?.end?.().catch?.(() => {});
  process.env = original;
  setTimeout(() => { fs.rmSync(dir, { recursive: true, force: true }); process.exit(); }, 300).unref();
});

test('58 : saisie, modification et relevé bancaire', async () => {
  const entry = { journal: 'OD', entry_date: '2026-03-04', label: 'Retrait', validate: true, lines: [{ account: '54110000', debit: 200 }, { account: '53210000', credit: 200 }] };
  const made = await as('admin', 'POST', `/companies/${ids.A}/entries`, entry);
  assert.equal(made.s, 200, JSON.stringify(made.b));
  const { rows: [e] } = await db.query('SELECT id FROM entries WHERE company_id = $1 ORDER BY id DESC LIMIT 1', [ids.A]);
  const passed = (n) => [['54110000', n, 0], ['58000000', 0, n], ['58000000', n, 0], ['53210000', 0, n]];
  assert.deepEqual(await linesOf(e.id), passed(200));
  // Montant changé à la caisse et à la banque seulement : le 58 suit, sans deuxième passage.
  const put = await as('admin', 'PUT', `/entries/${e.id}`, { ...entry, lines: passed(200).map(([account, d, c]) => ({ account, debit: account === '58000000' ? d : d && 150, credit: account === '58000000' ? c : c && 150 })) });
  assert.equal(put.s, 200, JSON.stringify(put.b));
  assert.deepEqual(await linesOf(e.id), passed(150));
  // Modification en masse : banque remplacée par la caisse.
  await as('admin', 'POST', `/companies/${ids.A}/entries`, { ...entry, lines: [{ account: '46100000', debit: 70 }, { account: '53210000', credit: 70 }] });
  const { rows: [b] } = await db.query('SELECT id FROM entries WHERE company_id = $1 ORDER BY id DESC LIMIT 1', [ids.A]);
  const bulk = await as('admin', 'POST', `/companies/${ids.A}/entries/bulk`, { entry_ids: [b.id], action: 'replace_account', from: '46100000', account: '54110000' });
  assert.equal(bulk.b.changed, 1, JSON.stringify(bulk.b));
  assert.deepEqual(await linesOf(b.id), passed(70));

  // Relevé lu par l'IA (réponse fictive) : retrait d'espèces, paiement inconnu.
  const tx = (label, category, out) => ({ date: '2026-03-10', label, category, counterparty: '', amount_out: out, amount_in: 0 });
  const extracted = { doc_type: 'releve_bancaire', readable: true, confidence: 1, bank: { bank_name: 'Banque Exemple', currency: 'TND', account_code: '53210000', period_start: '2026-03-01', period_end: '2026-03-31', transactions: [tx('RETRAIT DAB CENTRE VILLE', 'especes', 100), tx('OPERATION DIVERSE GUICHET', 'autre', 40)] } };
  const { rows: [doc] } = await db.query(`INSERT INTO documents (company_id, user_id, doc_type, status, original_name, extracted) VALUES ($1, $2, 'releve_bancaire', 'done', 'releve.pdf', $3) RETURNING *`, [ids.A, ids.admin, JSON.stringify(extracted)]);
  const { rebuildDocument } = await import('../src/worker.js');
  await rebuildDocument(doc, extracted, { review: false });
  const { rows: found } = await db.query('SELECT id, label FROM entries WHERE document_id = $1 ORDER BY id', [doc.id]);
  const [cash, other] = found.map((x) => x.id);
  assert.deepEqual(await linesOf(cash), passed(100));
  assert.equal((await linesOf(other)).length, 2);
  // Tableau du relevé : compte → caisse (passe par le 58), montant corrigé, puis retour à un autre compte.
  const edit = (u) => as('admin', 'POST', `/documents/${doc.id}/bank-lines`, { updates: [u] });
  assert.equal((await edit({ entry_id: other, account: '54110000' })).s, 200);
  assert.deepEqual(await linesOf(other), passed(40));
  const am = await edit({ entry_id: other, account: '54110000', amount_out: '45,500', amount_in: '' });
  assert.equal(am.s, 200, JSON.stringify(am.b));
  assert.deepEqual(await linesOf(other), passed(45.5));
  assert.equal((await db.query('SELECT account FROM partner_rules WHERE company_id = $1', [ids.A])).rows[0].account, '54110000');
  assert.equal((await edit({ entry_id: other, account: '46100000' })).s, 200);
  assert.deepEqual(await linesOf(other), [['46100000', 45.5, 0], ['53210000', 0, 45.5]]);
  // File « À vérifier ».
  const res = await as('admin', 'POST', `/companies/${ids.A}/queue/resolve`, { items: [{ entry_id: other, account: '54110000' }] });
  assert.equal(res.s, 200, JSON.stringify(res.b));
  assert.deepEqual(await linesOf(other), passed(45.5));
  await as('admin', 'POST', `/companies/${ids.A}/queue/resolve`, { items: [{ entry_id: other, account: '46100000' }] });
  assert.equal((await linesOf(other)).length, 2);
  const { rows: [s] } = await db.query(`SELECT sum(debit - credit)::float AS n FROM entry_lines l JOIN entries e ON e.id = l.entry_id WHERE e.company_id = $1 AND account LIKE '58%'`, [ids.A]);
  assert.equal(s.n, 0);
  ids.doc = doc.id;
  ids.entry = e.id;
});

test('affectation : invisible, lecture seule, modification, seulement par l\'administrateur', async () => {
  const names = async (who) => (await as(who, 'GET', '/companies')).b.companies.map((c) => `${c.name}:${c.access}`);
  assert.deepEqual(await names('sami'), []);
  for (const [m, u] of [['GET', `/companies/${ids.A}/documents`], ['GET', `/documents/${ids.doc}`], ['GET', `/companies/${ids.A}/entries`]]) assert.equal((await as('sami', m, u)).s, 404, u);
  assert.equal((await as('sami', 'DELETE', `/entries/${ids.entry}`)).s, 404);
  assert.equal((await as('sami', 'GET', '/cabinet/access')).s, 403);
  assert.equal((await as('sami', 'PUT', '/cabinet/access', { user_id: ids.sami, company_ids: [ids.A], level: 'write' })).s, 403);

  assert.equal((await give('sami', 'read', [ids.A])).s, 200);
  assert.deepEqual(await names('sami'), ['Société A:read']);
  assert.equal((await as('sami', 'GET', `/companies/${ids.A}/entries`)).s, 200);
  assert.equal((await as('sami', 'GET', `/documents/${ids.doc}`)).s, 200);
  assert.equal((await as('sami', 'POST', `/companies/${ids.A}/export/xlsx`, { title: 'x', sheets: [] })).s === 403, false);
  for (const [m, u] of [['POST', `/companies/${ids.A}/entries`], ['PUT', `/entries/${ids.entry}`], ['DELETE', `/entries/${ids.entry}`], ['POST', `/documents/${ids.doc}/validate`],
    ['POST', `/documents/${ids.doc}/bank-lines`], ['POST', `/companies/${ids.A}/documents`], ['PUT', `/companies/${ids.A}`], ['POST', `/companies/${ids.A}/accounts`],
    ['PUT', `/companies/${ids.A}/declaration/2026-03`], ['POST', `/companies/${ids.A}/queue/resolve`]]) {
    const r = await as('sami', m, u, {});
    assert.equal(r.s, 403, `${m} ${u}`);
    assert.match(r.b.error, /lecture seule/);
  }
  assert.equal((await as('sami', 'POST', '/pairing', { company_id: ids.A })).s, 403);

  await give('sami', 'write', [ids.A, ids.B]);
  assert.equal((await as('sami', 'POST', `/companies/${ids.B}/accounts`, { code: '60610009', label: 'Fournitures diverses' })).s, 200);
  await give('sami', 'none', [ids.A]);
  assert.deepEqual(await names('sami'), ['Société B:write']);
  const act = (await as('sami', 'GET', '/cabinet/activity')).b?.activity || [];
  assert.ok(act.every((a) => a.company_id !== ids.A));
  // Une ancienne invitation sur le dossier ne contourne pas le choix de l'administrateur.
  await db.query(`INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, 'staff') ON CONFLICT DO NOTHING`, [ids.A, ids.sami]);
  assert.deepEqual(await names('sami'), ['Société B:write']);
  // Un autre cabinet : ni visible, ni affectable.
  assert.equal((await give('sami', 'write', [ids.V])).b.updated, 0);
  assert.equal((await as('voisin', 'PUT', '/cabinet/access', { user_id: ids.sami, company_ids: [ids.V], level: 'write' })).s, 404);
  assert.deepEqual(await names('rim'), []);
  assert.equal((await names('admin')).length, 2);
});

test('mise à jour : les collaborateurs déjà en place gardent leurs dossiers, une seule fois', async () => {
  await db.query('DELETE FROM company_access');
  await db.query(`DELETE FROM app_flags WHERE name = 'company_access'`);
  await db.migrate();
  assert.equal((await as('rim', 'GET', '/companies')).b.companies.length, 2);
  await give('rim', 'none', [ids.A]);
  await db.query('DELETE FROM company_access WHERE user_id = $1', [ids.sami]);
  await db.migrate();
  assert.equal((await as('rim', 'GET', '/companies')).b.companies.length, 1);
  assert.equal((await as('sami', 'GET', '/companies')).b.companies.length, 0);
});

test('invitations de collaborateurs supprimées, compte créé par nom, email et mot de passe', async () => {
  assert.equal((await as('admin', 'POST', '/cabinet/invitations', { role: 'member' })).s, 404);
  const { rows: [c] } = await db.query('SELECT cabinet_id FROM users WHERE id = $1', [ids.admin]);
  await db.query(`INSERT INTO cabinet_invitations (token, cabinet_id, created_by, role, expires_at) VALUES ('ancien-lien', $1, $2, 'member', now() + interval '5 days')`, [c.cabinet_id, ids.admin]);
  assert.equal((await as('', 'GET', '/invitations/ancien-lien')).s, 400);
  assert.equal((await as('', 'POST', '/invitations/ancien-lien/accept', { email: 'x@exemple.tn', password: 'motdepasse', name: 'X' })).s, 400);
  assert.equal((await as('admin', 'GET', '/cabinet')).b.invitations, undefined);
});
