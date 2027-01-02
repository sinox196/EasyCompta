// Version installée au cabinet : liaison avec le serveur de l'éditeur.
//  - vérification régulière de la licence (suspendue ?) et annuaire des dossiers pour les
//    téléphones (nom des dossiers et comptes bancaires, rien d'autre) ;
//  - récupération des documents envoyés par téléphone au relais : ils arrivent dans la
//    file de lecture comme un envoi depuis le téléphone, puis sont effacés du relais.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { query, withTransaction } from './db.js';
import { accessSql } from './auth.js';
import { LOCAL, CLOUD_URL, VERSION, licenseToken, licenseStatus, licenseAllows, recordCheck, saveLicense, licenseActivated, markActivated, cabinetUserCount, setLatestVersion, setRelease, setAiPages, aiPagesExhausted } from './local.js';
import { machineId, activateLicense } from './machine.js';
import { verifyLicense } from './license.js';
import { loadPlan } from './accounting/plan.js';
import { bankAccountsOf } from './accounting/plan-resolve.js';
import { kickWorker, setAfterRead } from './worker.js';

const TYPES = ['facture_achat', 'facture_vente', 'releve_bancaire', 'auto'];

/** Appel au serveur de l'éditeur avec la licence. */
export async function cloud(path, { method = 'GET', body, timeoutMs = 20000, raw = false } = {}) {
  const res = await fetch(`${CLOUD_URL}/api${path}`, {
    method,
    headers: { authorization: `Bearer ${licenseToken()}`, 'x-ec-machine': machineId(), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (raw && res.ok) return res;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Serveur de l'éditeur : erreur ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// Dossiers proposés sur les téléphones : nom, comptes bancaires et utilisateurs qui y ont
// accès (un téléphone ne voit que les dossiers que la personne qui l'a connecté peut modifier).
export async function directory() {
  const { rows: users } = await query('SELECT id FROM users');
  const access = new Map();
  for (const u of users) {
    const a = accessSql('c', '$1');
    const { rows } = await query(`SELECT c.id FROM companies c WHERE ${a.where} AND ${a.level} = 'write'`, [u.id]);
    for (const r of rows) access.set(r.id, [...(access.get(r.id) || []), u.id]);
  }
  const { rows: companies } = await query('SELECT id, name FROM companies ORDER BY name');
  const out = [];
  for (const c of companies) {
    const banks = bankAccountsOf(await loadPlan(c.id)).map((a) => ({ code: a.code, label: a.label }));
    out.push({ id: c.id, name: c.name, banks, users: access.get(c.id) || [] });
  }
  return out;
}

/** Vérification de la licence auprès de l'éditeur + annuaire à jour pour les téléphones. */
export async function checkIn({ timeoutMs = 20000 } = {}) {
  if (!LOCAL || !licenseToken() || licenseStatus().status === 'invalid') return null;
  // Clé pas encore activée (saisie à l'installation, internet absent…) : activation d'abord.
  if (!licenseActivated()) {
    const a = await activateLicense(CLOUD_URL, licenseToken(), { timeoutMs });
    if (!a.ok) {
      if (a.status) await recordCheck({ ok: false, message: a.error });
      const err = new Error(a.error);
      err.status = a.status;
      throw err;
    }
    if (a.token && a.token !== licenseToken() && verifyLicense(a.token).ok) await saveLicense(a.token);
    await markActivated();
  }
  try {
    const r = await cloud('/relay/hello', { method: 'POST', body: { version: VERSION, directory: await directory(), users: await cabinetUserCount() }, timeoutMs });
    await setLatestVersion(r?.latest_version);
    await setRelease(r?.release);
    await setAiPages(r?.pages);
    // Licence renouvelée chez l'éditeur : nouvelle clé enregistrée automatiquement.
    if (r?.token && r.token !== licenseToken() && verifyLicense(r.token).ok) {
      await saveLicense(r.token);
      console.log('[licence] nouvelle clé reçue de l\'éditeur (renouvellement).');
    }
    await recordCheck({ ok: true });
    return r;
  } catch (err) {
    // Refus explicite de l'éditeur (suspendue, inconnue, expirée) ; sans réseau, rien ne change.
    if ([401, 402, 403].includes(err.status)) await recordCheck({ ok: false, message: err.message });
    throw err;
  }
}

/** Compteur de pages IA relu chez l'éditeur ; pages ajoutées : la lecture reprend seule. */
let pagesAt = 0;
export async function refreshAiPages({ maxAgeMs = 0 } = {}) {
  if (!LOCAL || !licenseAllows('ai') || Date.now() - pagesAt < maxAgeMs) return;
  pagesAt = Date.now();
  const blocked = aiPagesExhausted();
  const { pages } = await cloud('/relay/ai-pages', { timeoutMs: 8000 });
  await setAiPages(pages);
  if (blocked && !pages?.exhausted) kickWorker();
}

async function userFor(localUserId) {
  const { rows } = await query(
    `SELECT COALESCE((SELECT id FROM users WHERE id = $1), (SELECT id FROM users WHERE kind <> 'client' ORDER BY id LIMIT 1)) AS id`,
    [localUserId || 0]
  );
  return rows[0]?.id || null;
}

// Un document du relais devient un document « envoyé depuis le téléphone ».
async function importItem(item) {
  const { rows: company } = await query('SELECT id FROM companies WHERE id = $1', [item.company_id]);
  if (!company[0]) return { error: 'Dossier introuvable dans l\'installation du cabinet' };
  const pages = [];
  for (let n = 1; n <= item.page_count; n++) {
    const res = await cloud(`/relay/inbox/${item.id}/pages/${n}`, { raw: true, timeoutMs: 120000 });
    pages.push({ mime: res.headers.get('content-type') || 'application/octet-stream', data: Buffer.from(await res.arrayBuffer()) });
  }
  const h = crypto.createHash('sha256');
  for (const p of pages) h.update(p.data);
  const hash = h.digest('hex');
  const { rows: dup } = await query('SELECT id FROM documents WHERE company_id = $1 AND file_hash = $2 LIMIT 1', [item.company_id, hash]);
  if (dup[0]) return { document_id: dup[0].id, duplicate: true };
  const type = TYPES.includes(item.type_hint) ? item.type_hint : 'auto';
  let bank = null;
  if (type === 'releve_bancaire' && item.bank_account) {
    const banks = bankAccountsOf(await loadPlan(item.company_id));
    bank = banks.some((a) => a.code === item.bank_account) ? item.bank_account : null;
  }
  const userId = await userFor(item.local_user_id);
  const id = await withTransaction(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO documents (company_id, user_id, source, type_hint, original_name, page_count, file_hash, bank_account)
       VALUES ($1, $2, 'mobile', $3, $4, $5, $6, $7) RETURNING id`,
      [item.company_id, userId, type, String(item.original_name || 'Document').slice(0, 200), pages.length, hash, bank]
    );
    let n = 1;
    for (const p of pages) {
      await client.query('INSERT INTO document_pages (document_id, page_no, mime, data) VALUES ($1, $2, $3, $4)', [rows[0].id, n++, p.mime, p.data]);
    }
    return rows[0].id;
  });
  return { document_id: id };
}

let polling = false;
export async function pollInbox() {
  if (!LOCAL || polling || !licenseAllows('relay')) return 0;
  polling = true;
  let count = 0;
  try {
    const { items } = await cloud('/relay/inbox');
    for (const item of items) {
      const r = await importItem(item);
      await cloud(`/relay/inbox/${item.id}/ack`, { method: 'POST', body: r });
      if (r.document_id && !r.duplicate) count++;
    }
    if (count) {
      console.log(`[relais] ${count} document(s) reçu(s) des téléphones`);
      kickWorker();
    }
  } finally {
    polling = false;
  }
  return count;
}

export function startRelayClient() {
  if (!LOCAL) return;
  const quiet = (label) => (err) => console.warn(`[relais] ${label} : ${err.message}`);
  // Un court délai : la passerelle compte la lecture juste après sa réponse.
  setAfterRead(() => setTimeout(() => refreshAiPages().catch(quiet('pages IA')), 1500));
  setTimeout(() => checkIn().catch(quiet('vérification de la licence')), 5000);
  setInterval(() => checkIn().catch(quiet('vérification de la licence')), 10 * 60 * 1000);
  setInterval(() => pollInbox().catch(quiet('réception des documents')), Number(process.env.RELAY_POLL_MS) || 30000);
}

// Clé saisie dans l'installateur (déjà activée sur cet ordinateur) : reprise au premier démarrage.
export async function importInstallerLicense() {
  const dir = process.env.EC_DATA_DIR;
  if (!LOCAL || !dir) return;
  const file = path.join(dir, 'licence.txt');
  if (!fs.existsSync(file)) return;
  const found = fs.readFileSync(file, 'utf8').match(/EC1\.[\w-]+\.[\w-]+/)?.[0];
  if (found && verifyLicense(found).license && found !== licenseToken()) {
    await saveLicense(found);
    await checkIn({ timeoutMs: 10000 }).catch((err) => console.warn(`[licence] activation : ${err.message}`));
  }
  fs.rmSync(file, { force: true });
}
