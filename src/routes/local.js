// Version installée au cabinet : configuration publique et licence.
import { Router } from 'express';
import QRCode from 'qrcode';
import { requireAuth } from '../auth.js';
import { query } from '../db.js';
import { verifyLicense } from '../license.js';
import { LOCAL, CLOUD_URL, VERSION, publicLicenseInfo, saveLicense, licenseAllows, latestVersion } from '../local.js';
import { newer } from '../release.js';
import { checkIn, cloud, refreshAiPages } from '../relay-client.js';
import { activateLicense } from '../machine.js';
import { canInstall, canInstallAlone, startUpdate, updateState } from '../update.js';
import { BACKUPS, backupDir, listBackups, backupNow, setBackupDir, restoreBackup, updateFiles } from '../backup.js';
import { FILES_DIR, filesStatus } from '../backup-files.js';
import { getSetting } from '../local.js';
import path from 'node:path';
import os from 'node:os';

export const localRouter = Router();

// Lu par le site au démarrage : mode (cloud ou installé au cabinet) et état de la licence.
localRouter.get('/config', async (req, res) => {
  if (!LOCAL) return res.json({ mode: 'cloud' });
  // Nouvelle version annoncée par l'éditeur : installée depuis EasyCompta (Windows), sinon
  // lien de téléchargement de l'installateur.
  const update = newer(latestVersion(), VERSION) ? { version: latestVersion(), url: `${CLOUD_URL}/telecharger`, install: canInstall(), auto: canInstallAlone() } : null;
  res.json({ mode: 'local', version: VERSION, host: os.hostname(), cloud_url: CLOUD_URL, license: publicLicenseInfo(), backups: BACKUPS, update });
});

function requireLocalAdmin(req, res, next) {
  if (!LOCAL) return res.status(404).json({ error: 'Réservé à la version installée au cabinet' });
  if (req.user.kind === 'client') return res.status(403).json({ error: 'Réservé au cabinet comptable' });
  next();
}

// Mise à jour en un clic : lancée par un administrateur, suivie par la page ouverte.
localRouter.get('/local/update', requireAuth, requireLocalAdmin, (req, res) => res.json(updateState()));
localRouter.post('/local/update', requireAuth, requireLocalAdmin, (req, res) => {
  if (req.user.cabinet_role !== 'admin') return res.status(403).json({ error: 'Réservé aux administrateurs du cabinet' });
  try {
    res.status(202).json(startUpdate(req.user.email));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

localRouter.get('/local/license', requireAuth, requireLocalAdmin, async (req, res) => {
  await refreshAiPages({ maxAgeMs: 10000 }).catch(() => {}); // compteur du jour ; sans internet, le dernier connu
  const { rows } = await query('SELECT count(*)::int AS n FROM companies');
  res.json({ license: publicLicenseInfo(), cloud_url: CLOUD_URL, version: VERSION, companies: rows[0].n });
});

localRouter.put('/local/license', requireAuth, requireLocalAdmin, async (req, res) => {
  const raw = String(req.body?.token || '');
  // Fichier .txt de l'éditeur collé en entier : on garde la clé.
  const found = raw.match(/EC1\.[\w-]+\.[\w-]+/)?.[0] || raw.replace(/\s+/g, '');
  const v = verifyLicense(found);
  if (v.status === 'invalid' || v.status === 'missing') return res.status(400).json({ error: v.message });
  // Activation auprès de l'éditeur : une clé ne s'active que sur un seul ordinateur.
  const a = await activateLicense(CLOUD_URL, found);
  if (!a.ok) return res.status(a.status === 0 ? 503 : a.status === 409 ? 409 : 400).json({ error: a.error });
  await saveLicense(a.token && verifyLicense(a.token).ok ? a.token : found, { activated: true });
  // Vérification complète (suspendue ? annuaire des dossiers) : sans internet, plus tard.
  await checkIn({ timeoutMs: 8000 }).catch(() => {});
  res.json({ license: publicLicenseInfo() });
});

// --- Téléphones (relais de l'éditeur) -------------------------------------------------
// Le téléphone envoie ses scans au serveur de l'éditeur ; cette installation les récupère.
// Ainsi le scan marche partout (bureau, domicile, client), même installation éteinte.
const relayError = (res, err) => res.status(err.status && err.status < 500 ? err.status : 502).json({
  error: err.status ? err.message : 'Serveur de l\'éditeur injoignable : vérifiez la connexion internet de ce poste.',
});

localRouter.post('/local/relay/devices', requireAuth, async (req, res) => {
  if (!LOCAL) return res.status(404).json({ error: 'Réservé à la version installée au cabinet' });
  if (!licenseAllows('relay')) return res.status(402).json({ error: 'Le relais mobile demande une licence valide qui le comprend.' });
  try {
    await checkIn({ timeoutMs: 15000 }); // annuaire des dossiers à jour avant le premier envoi
    const label = String(req.body?.label || '').trim() || `Téléphone de ${req.user.name || req.user.email}`;
    const { url } = await cloud('/relay/devices', { method: 'POST', body: { label, local_user_id: req.user.id } });
    const qr = await QRCode.toString(url, { type: 'svg', margin: 1, width: 240 });
    res.json({ url, qr });
  } catch (err) {
    relayError(res, err);
  }
});

localRouter.get('/local/relay/devices', requireAuth, requireLocalAdmin, async (req, res) => {
  try {
    res.json(await cloud('/relay/devices'));
  } catch (err) {
    relayError(res, err);
  }
});

localRouter.delete('/local/relay/devices/:id', requireAuth, requireLocalAdmin, async (req, res) => {
  try {
    res.json(await cloud(`/relay/devices/${encodeURIComponent(req.params.id)}`, { method: 'DELETE' }));
  } catch (err) {
    relayError(res, err);
  }
});

// --- Sauvegardes (base intégrée) ------------------------------------------------------
const needBackups = (req, res, next) => (BACKUPS ? next() : res.status(404).json({ error: 'Sauvegardes gérées par le serveur de base de données.' }));
const backupError = (res, err) => res.status(err.status || 500).json({ error: err.message || 'Erreur de sauvegarde' });

localRouter.get('/local/backups', requireAuth, requireLocalAdmin, needBackups, async (req, res) => {
  res.json({ ...(await listBackups()), last: await getSetting('backup_last'), files: { name: FILES_DIR, ...(await filesStatus()) } });
});

localRouter.post('/local/backups', requireAuth, requireLocalAdmin, needBackups, async (req, res) => {
  try {
    const backup = await backupNow();
    // Le dossier Excel et PDF suit en arrière-plan (long la première fois).
    updateFiles().catch((err) => console.error('[sauvegarde] Excel et PDF :', err.message));
    res.json({ backup });
  } catch (err) {
    backupError(res, err);
  }
});

localRouter.put('/local/backups/dir', requireAuth, requireLocalAdmin, needBackups, async (req, res) => {
  try {
    res.json({ dir: await setBackupDir(req.body?.dir) });
  } catch (err) {
    backupError(res, err);
  }
});

localRouter.post('/local/backups/restore', requireAuth, requireLocalAdmin, needBackups, async (req, res) => {
  try {
    await restoreBackup(String(req.body?.name || ''));
    res.json({ ok: true });
  } catch (err) {
    backupError(res, err);
  }
});

localRouter.get('/local/backups/:name', requireAuth, requireLocalAdmin, needBackups, async (req, res) => {
  const name = path.basename(String(req.params.name));
  const { backups, dir } = await listBackups();
  if (!backups.some((b) => b.name === name)) return res.status(404).json({ error: 'Sauvegarde introuvable' });
  res.download(path.join(dir, name), name);
});
