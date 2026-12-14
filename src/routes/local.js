// Version installée au cabinet : configuration publique et licence.
import { Router } from 'express';
import QRCode from 'qrcode';
import { requireAuth } from '../auth.js';
import { verifyLicense } from '../license.js';
import { LOCAL, CLOUD_URL, VERSION, publicLicenseInfo, saveLicense, licenseAllows } from '../local.js';
import { checkIn, cloud } from '../relay-client.js';

export const localRouter = Router();

// Lu par le site au démarrage : mode (cloud ou installé au cabinet) et état de la licence.
localRouter.get('/config', (req, res) => {
  res.json(LOCAL ? { mode: 'local', version: VERSION, cloud_url: CLOUD_URL, license: publicLicenseInfo() } : { mode: 'cloud' });
});

function requireLocalAdmin(req, res, next) {
  if (!LOCAL) return res.status(404).json({ error: 'Réservé à la version installée au cabinet' });
  if (req.user.kind === 'client') return res.status(403).json({ error: 'Réservé au cabinet comptable' });
  next();
}

localRouter.get('/local/license', requireAuth, requireLocalAdmin, (req, res) => res.json({ license: publicLicenseInfo(), cloud_url: CLOUD_URL, version: VERSION }));

localRouter.put('/local/license', requireAuth, requireLocalAdmin, async (req, res) => {
  const raw = String(req.body?.token || '');
  // Fichier .txt de l'éditeur collé en entier : on garde la clé.
  const found = raw.match(/EC1\.[\w-]+\.[\w-]+/)?.[0] || raw.replace(/\s+/g, '');
  const v = verifyLicense(found);
  if (v.status === 'invalid' || v.status === 'missing') return res.status(400).json({ error: v.message });
  await saveLicense(found);
  // Vérification auprès de l'éditeur (licence suspendue ?) : sans internet, la licence
  // signée suffit et la vérification sera refaite plus tard.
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
