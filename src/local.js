// Version installée au cabinet (EC_MODE=local) : licence obligatoire.
// Sans licence valide (absente, expirée ou suspendue par l'éditeur), la comptabilité reste
// consultable et exportable, mais rien ne peut être modifié et l'IA ne lit plus les documents.
import { readFileSync } from 'node:fs';
import { query } from './db.js';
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
}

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
