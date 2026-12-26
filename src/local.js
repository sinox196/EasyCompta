// Version installée au cabinet (EC_MODE=local) : licence obligatoire.
// Sans licence valide (absente, expirée ou suspendue par l'éditeur), la comptabilité reste
// consultable et exportable, mais rien ne peut être modifié et l'IA ne lit plus les documents.
import os from 'node:os';
import { readFileSync } from 'node:fs';
import { query, withTransaction } from './db.js';
import { verifyLicense } from './license.js';
import { machineId } from './machine.js';
import { setSessionsNotBefore } from './auth.js';

export const LOCAL = process.env.EC_MODE === 'local';
// Serveur de l'éditeur : passerelle IA, relais des téléphones, vérification de la licence.
export const CLOUD_URL = (process.env.EC_CLOUD_URL || 'https://easycompta-production.up.railway.app').replace(/\/+$/, '');
export const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  } catch {
    return '1.0.0';
  }
})();

export async function getSetting(key) {
  const { rows } = await query('SELECT value FROM app_settings WHERE key = $1', [key]);
  return rows[0]?.value ?? null;
}

export async function setSetting(key, value) {
  if (value === null || value === undefined) {
    await query('DELETE FROM app_settings WHERE key = $1', [key]);
    return;
  }
  await query(
    `INSERT INTO app_settings (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, String(value)]
  );
}

// État de la licence, relu au démarrage et à chaque changement (pas de requête par appel).
let token = '';
let suspended = ''; // message de l'éditeur quand il a suspendu la licence
let lastCheck = null; // dernier contact réussi avec le serveur de l'éditeur
let activatedFor = ''; // « numéro de licence:ordinateur » activé auprès de l'éditeur

export async function loadLicense() {
  if (!LOCAL) return;
  token = (await getSetting('license')) || '';
  suspended = (await getSetting('license_suspended')) || '';
  activatedFor = (await getSetting('license_activated')) || '';
  setSessionsNotBefore(await getSetting('sessions_not_before'));
  latest = await getSetting('latest_version');
  release = (await getSetting('release')) || '';
  try { aiPages = JSON.parse(await getSetting('ai_pages')); } catch { aiPages = null; }
  const at = await getSetting('license_checked_at');
  lastCheck = at ? new Date(at) : null;
}

export const licenseToken = () => token;

const activationKey = (v) => `${v.license?.id}:${machineId()}`;
export const licenseActivated = () => {
  const v = verifyLicense(token);
  return Boolean(v.license) && activatedFor === activationKey(v);
};

export function licenseStatus() {
  const v = verifyLicense(token);
  if (v.ok && suspended) return { ...v, ok: false, status: 'suspended', message: suspended };
  if (v.ok && activatedFor !== activationKey(v)) {
    return { ...v, ok: false, status: 'not_activated', message: 'Licence pas encore activée sur cet ordinateur : une connexion internet est nécessaire pour l\'activer (une seule fois).' };
  }
  return v;
}

export const licenseOk = () => !LOCAL || licenseStatus().ok;
export const licenseAllows = (feature) => licenseOk() && (!LOCAL || licenseStatus().license?.[feature] !== false);

export async function saveLicense(newToken, { activated } = {}) {
  token = String(newToken || '').replace(/\s+/g, '');
  suspended = '';
  await setSetting('license', token || null);
  await setSetting('license_suspended', null);
  if (activated) await markActivated();
  await ensureLicenseAdmin();
}

// --- Comptes du cabinet ------------------------------------------------------------------
// La licence donne le compte administrateur (email + empreinte du mot de passe remis dans
// le fichier licence) et le nombre d'utilisateurs. Pas d'inscription libre : l'administrateur
// crée les comptes de ses collaborateurs, dans la limite de la licence.

const licensePayload = () => verifyLicense(token).license || null;
/** Nombre d'utilisateurs permis par la licence (0 : sans limite, anciennes licences). */
export const licenseSeats = () => (LOCAL ? Number(licensePayload()?.users) || 0 : 0);

export async function cabinetUserCount() {
  const { rows } = await query(`SELECT count(*)::int AS n FROM users WHERE kind <> 'client'`);
  return rows[0].n;
}

/** Refuse un compte de plus quand la licence est complète (version installée seulement). */
export async function checkSeat() {
  const seats = licenseSeats();
  if (!seats) return;
  const used = await cabinetUserCount();
  if (used >= seats) {
    throw Object.assign(new Error(`Votre licence comprend ${seats} utilisateur${seats > 1 ? 's' : ''} (${used} déjà créé${used > 1 ? 's' : ''}). Pour en ajouter, contactez l'éditeur.`), { status: 403 });
  }
}

/** Premier démarrage avec la licence : création du compte administrateur qu'elle désigne. */
export async function ensureLicenseAdmin() {
  const admin = LOCAL ? licensePayload()?.admin : null;
  if (!admin?.email || !admin?.hash) return;
  if ((await cabinetUserCount()) > 0) return;
  const { createCabinetFor } = await import('./routes/cabinet.js');
  await withTransaction(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3) ON CONFLICT (email) DO NOTHING RETURNING id`,
      [String(admin.email).toLowerCase(), 'Administrateur', admin.hash]
    );
    if (rows[0]) await createCabinetFor(client, rows[0].id, licensePayload()?.cabinet);
  });
  console.log(`[licence] compte administrateur créé : ${admin.email}`);
}

// Dernière version de l'installateur annoncée par l'éditeur (vérification périodique).
let latest = null;
export async function setLatestVersion(v) {
  if (!v || v === latest) return;
  latest = String(v).slice(0, 20);
  await setSetting('latest_version', latest);
}
export const latestVersion = () => latest;

// Annonce signée de l'installateur (mise à jour en un clic), vérifiée à l'usage (update.js).
let release = '';
export async function setRelease(t) {
  if (!t || t === release) return;
  release = String(t).slice(0, 2000);
  await setSetting('release', release);
}
export const releaseToken = () => release;

// Forfait de pages IA tenu par l'éditeur : { plan, quota, extra, limit, used, month, exhausted }.
let aiPages = null;
export async function setAiPages(p) {
  if (!p) return;
  aiPages = p;
  await setSetting('ai_pages', JSON.stringify(p));
}
export function aiPagesInfo() {
  if (!LOCAL || !aiPages) return null;
  // Mois suivant sans nouvelles de l'éditeur : le compteur repart de zéro.
  if (aiPages.month === new Date().toISOString().slice(0, 7)) return aiPages;
  return { ...aiPages, extra: 0, limit: aiPages.quota, used: 0, exhausted: false, month: new Date().toISOString().slice(0, 7) };
}
export const aiPagesExhausted = () => Boolean(aiPagesInfo()?.exhausted);

/** L'éditeur a accepté l'activation de cette licence sur cet ordinateur. */
export async function markActivated() {
  activatedFor = activationKey(verifyLicense(token));
  await setSetting('license_activated', activatedFor);
}

/** Réponse du serveur de l'éditeur à la vérification périodique. */
export async function recordCheck({ ok, message = '' }) {
  lastCheck = new Date();
  await setSetting('license_checked_at', lastCheck.toISOString());
  suspended = ok ? '' : message || 'Licence suspendue par l\'éditeur.';
  await setSetting('license_suspended', suspended || null);
}

export function publicLicenseInfo() {
  const s = licenseStatus();
  const l = s.license || {};
  return {
    status: s.status, ok: s.ok, message: s.message, days_left: s.days_left ?? null,
    id: l.id || null, cabinet: l.cabinet || null, expires: l.expires || null, ai: l.ai !== false, relay: l.relay !== false,
    users: Number(l.users) || 0, pages: aiPagesInfo(),
    checked_at: lastCheck ? lastCheck.toISOString() : null,
  };
}

// Sans licence valide : lecture seule. Connexion, licence et consultation restent possibles.
const ALWAYS = [/^\/api\/auth\//, /^\/api\/local\//, /^\/api\/health$/, /^\/api\/config$/];
export function licenseGuard(req, res, next) {
  if (!LOCAL || licenseOk()) return next();
  if (req.method === 'GET' || req.method === 'HEAD' || ALWAYS.some((re) => re.test(req.path))) return next();
  // Exports Excel : lecture (envoi du tableau affiché).
  if (/^\/api\/companies\/\d+\/export\/xlsx$/.test(req.path)) return next();
  res.status(402).json({ error: `${licenseStatus().message} En attendant, la comptabilité est en lecture seule.`, license: true });
}

/** Adresse des liens envoyés (invitation, mot de passe, téléphone). Version installée :
 *  « localhost » ne marche que sur l'ordinateur d'EasyCompta ; le lien porte donc le nom
 *  de cet ordinateur (http://NOM-DU-PC:8080), joignable par les autres postes du cabinet. */
export function publicBaseUrl(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
  if (process.env.RAILWAY_PUBLIC_DOMAIN) return `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`;
  let host = req.get('host') || '';
  const m = host.match(/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i);
  if (LOCAL && m) host = `${os.hostname()}${m[2] || ''}`;
  return `${req.protocol}://${host}`;
}
