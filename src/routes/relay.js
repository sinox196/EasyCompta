// Côté éditeur (serveur cloud) : relais des documents scannés par téléphone pour les
// cabinets qui ont installé EasyCompta chez eux.
//  - l'installation du cabinet (licence) : vérification, annuaire des dossiers, connexion
//    des téléphones, récupération des documents reçus ;
//  - le téléphone (jeton d'appareil, cookie) : liste de ses dossiers, envoi, suivi.
// Les documents ne restent ici que jusqu'à leur récupération par le cabinet (au plus 30 jours).
import { Router } from 'express';
import { latestInstaller, signedRelease } from '../release.js';
import multer from 'multer';
import crypto from 'node:crypto';
import { query, withTransaction } from '../db.js';
import { sheetMimeOf } from '../ai/sheet.js';
import { tokenHash } from '../license.js';
import { cloudLicense, bearer, licensePages } from './vendor.js';

export const relayRouter = Router();

const ALLOWED = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf']);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 50 },
  fileFilter: (req, file, cb) => {
    if (ALLOWED.has(file.mimetype) || sheetMimeOf(file)) cb(null, true);
    else cb(new Error(`Format non supporté (${file.originalname}). Utilisez JPG, PNG, WEBP, PDF, Excel (.xlsx) ou CSV.`));
  },
});
const TYPES = ['facture_achat', 'facture_vente', 'releve_bancaire', 'auto'];
const COOKIE = 'ec_relay';
const secure = process.env.NODE_ENV === 'production' || Boolean(process.env.RAILWAY_ENVIRONMENT);

function baseUrl(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
  if (process.env.RAILWAY_PUBLIC_DOMAIN) return `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`;
  return `${req.protocol}://${req.get('host')}`;
}

// --- Installation du cabinet (licence) -------------------------------------------------

function instance(feature, opts) {
  return async (req, res, next) => {
    const r = await cloudLicense(bearer(req), feature, { ...opts, machine: req.get('x-ec-machine') || '' });
    if (r.error) return res.status(r.status).json({ error: r.error });
    req.license = r.license;
    next();
  };
}

// Vérification régulière : licence valable ? + annuaire des dossiers pour les téléphones.
relayRouter.post('/relay/hello', instance(null, { allowExpired: true }), async (req, res) => {
  const dir = Array.isArray(req.body?.directory) ? req.body.directory.slice(0, 2000) : [];
  const directory = dir.map((c) => ({
    id: Number(c.id), name: String(c.name || '').slice(0, 200),
    banks: (Array.isArray(c.banks) ? c.banks : []).slice(0, 50).map((b) => ({ code: String(b.code || '').slice(0, 20), label: String(b.label || '').slice(0, 200) })),
    users: (Array.isArray(c.users) ? c.users : []).map(Number).filter(Boolean).slice(0, 500),
  })).filter((c) => c.id && c.name);
  const users = Number.isInteger(req.body?.users) ? req.body.users : null;
  await query(`UPDATE licenses SET last_seen_at = now(), instance_version = $2, directory = $3, users_count = COALESCE($4, users_count) WHERE id = $1`, [
    req.license.id, String(req.body?.version || '').slice(0, 40), JSON.stringify(directory), users,
  ]);
  // Documents jamais récupérés : effacés au bout de 30 jours.
  await query(`DELETE FROM relay_inbox WHERE created_at < now() - interval '30 days'`);
  // QR codes affichés mais jamais scannés : retirés au bout de 7 jours.
  await query(`DELETE FROM relay_devices WHERE license_id = $1 AND last_used_at IS NULL AND created_at < now() - interval '7 days'`, [req.license.id]);
  // Licence renouvelée ou modifiée par l'éditeur : la nouvelle clé remplace l'ancienne.
  const renewed = req.license.token && req.license.token !== bearer(req) ? req.license.token : null;
  res.json({ ok: true, token: renewed, latest_version: latestInstaller()?.version || null, release: await signedRelease(), license: { id: req.license.id, cabinet: req.license.cabinet, expires: req.license.expires, ai: req.license.ai, relay: req.license.relay }, pages: await licensePages(req.license.id) });
});

// Pages IA du mois (forfait, pages ajoutées par l'éditeur, pages lues), après chaque lecture.
relayRouter.get('/relay/ai-pages', instance(null), async (req, res) => {
  res.json({ pages: await licensePages(req.license.id) });
});

// Nouveau téléphone : lien à usage durable (QR code affiché par l'installation du cabinet).
relayRouter.post('/relay/devices', instance('relay'), async (req, res) => {
  const token = crypto.randomBytes(32).toString('base64url');
  const label = String(req.body?.label || 'Téléphone').slice(0, 100);
  await query(`INSERT INTO relay_devices (token_hash, license_id, label, local_user_id) VALUES ($1, $2, $3, $4)`, [
    tokenHash(token), req.license.id, label, Number(req.body?.local_user_id) || null,
  ]);
  res.json({ url: `${baseUrl(req)}/relais#d=${token}` });
});

relayRouter.get('/relay/devices', instance('relay'), async (req, res) => {
  const { rows } = await query(
    `SELECT left(token_hash, 12) AS id, label, local_user_id, created_at, last_used_at FROM relay_devices WHERE license_id = $1 ORDER BY created_at DESC`,
    [req.license.id]
  );
  res.json({ devices: rows });
});

relayRouter.delete('/relay/devices/:id', instance(null), async (req, res) => {
  const id = String(req.params.id).replace(/[^0-9a-f]/g, '');
  if (id.length !== 12) return res.status(400).json({ error: 'Téléphone inconnu' });
  await query(`DELETE FROM relay_devices WHERE license_id = $1 AND left(token_hash, 12) = $2`, [req.license.id, id]);
  res.json({ ok: true });
});

relayRouter.get('/relay/inbox', instance('relay'), async (req, res) => {
  const { rows } = await query(
    `SELECT id, company_id, type_hint, bank_account, original_name, page_count, local_user_id, created_at
       FROM relay_inbox WHERE license_id = $1 AND fetched_at IS NULL ORDER BY id LIMIT 20`,
    [req.license.id]
  );
  res.json({ items: rows });
});

relayRouter.get('/relay/inbox/:id/pages/:n', instance('relay'), async (req, res) => {
  const { rows } = await query(
    `SELECT p.mime, p.data FROM relay_pages p JOIN relay_inbox i ON i.id = p.inbox_id
      WHERE i.id = $1 AND i.license_id = $2 AND p.page_no = $3`,
    [Number(req.params.id), req.license.id, Number(req.params.n)]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Page introuvable' });
  res.setHeader('Content-Type', rows[0].mime);
  res.send(rows[0].data);
});

// Reçu par le cabinet : le document est effacé du relais (seul le suivi reste).
relayRouter.post('/relay/inbox/:id/ack', instance(null), async (req, res) => {
  const id = Number(req.params.id);
  await withTransaction(async (client) => {
    const { rowCount } = await client.query(`UPDATE relay_inbox SET fetched_at = now() WHERE id = $1 AND license_id = $2`, [id, req.license.id]);
    if (rowCount) await client.query('DELETE FROM relay_pages WHERE inbox_id = $1', [id]);
  });
  res.json({ ok: true });
});

// --- Téléphone -----------------------------------------------------------------------

// Le lien du QR code (#d=jeton) devient un cookie : le jeton n'apparaît plus dans l'adresse.
relayRouter.post('/relay/session', async (req, res) => {
  const token = String(req.body?.token || '');
  const { rows } = await query('SELECT token_hash FROM relay_devices WHERE token_hash = $1', [tokenHash(token)]);
  if (!rows[0]) return res.status(401).json({ error: 'Lien de connexion invalide ou retiré : affichez un nouveau QR code dans EasyCompta.' });
  await query('UPDATE relay_devices SET last_used_at = now() WHERE token_hash = $1', [rows[0].token_hash]);
  res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'lax', secure, maxAge: 400 * 86400000, path: '/api/relay' });
  res.json({ ok: true });
});

relayRouter.post('/relay/logout', (req, res) => {
  res.clearCookie(COOKIE, { path: '/api/relay' });
  res.json({ ok: true });
});

async function device(req, res, next) {
  const token = req.cookies?.[COOKIE];
  if (!token) return res.status(401).json({ error: 'Téléphone non connecté' });
  const { rows } = await query(
    `SELECT d.token_hash, d.label, d.local_user_id, l.token AS license_token, l.cabinet, l.directory
       FROM relay_devices d JOIN licenses l ON l.id = d.license_id WHERE d.token_hash = $1`,
    [tokenHash(token)]
  );
  if (!rows[0]) return res.status(401).json({ error: 'Téléphone déconnecté par le cabinet : affichez un nouveau QR code dans EasyCompta.' });
  const lic = await cloudLicense(rows[0].license_token, 'relay');
  if (lic.error) return res.status(lic.status).json({ error: lic.error });
  req.device = rows[0];
  req.license = lic.license;
  // Dossiers de la personne qui a connecté ce téléphone.
  req.companies = (rows[0].directory || []).filter((c) => !rows[0].local_user_id || !c.users?.length || c.users.includes(rows[0].local_user_id));
  query('UPDATE relay_devices SET last_used_at = now() WHERE token_hash = $1', [rows[0].token_hash]).catch(() => {});
  next();
}

relayRouter.get('/relay/me', device, (req, res) => {
  res.json({
    cabinet: req.device.cabinet, label: req.device.label,
    companies: req.companies.map((c) => ({ id: c.id, name: c.name, banks: c.banks })),
  });
});

relayRouter.post('/relay/upload', device, (req, res, next) => {
  upload.array('files', 50)(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    try {
      const files = req.files || [];
      if (!files.length) return res.status(400).json({ error: 'Aucun fichier reçu' });
      const company = req.companies.find((c) => c.id === Number(req.body.company_id));
      if (!company) return res.status(400).json({ error: 'Dossier inconnu : rechargez la page.' });
      const type = TYPES.includes(req.body.type_hint) ? req.body.type_hint : 'auto';
      let bank = null;
      if (type === 'releve_bancaire') {
        bank = String(req.body.bank_account || '').trim() || null;
        if (bank && !company.banks.some((b) => b.code === bank)) return res.status(400).json({ error: 'Compte bancaire inconnu pour ce dossier.' });
        if (!bank && company.banks.length > 1) return res.status(400).json({ error: 'Choisissez le compte bancaire du relevé.' });
      }
      const groups = req.body.mode === 'separate' ? files.map((f) => [f]) : [files];
      const ids = await withTransaction(async (client) => {
        const out = [];
        for (const group of groups) {
          const name = group.length > 1 ? `${group[0].originalname} (+${group.length - 1} pages)` : group[0].originalname;
          const { rows } = await client.query(
            `INSERT INTO relay_inbox (license_id, device_hash, local_user_id, company_id, type_hint, bank_account, original_name, page_count)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
            [req.license.id, req.device.token_hash, req.device.local_user_id, company.id, type, bank, name.slice(0, 200), group.length]
          );
          let n = 1;
          for (const f of group) {
            await client.query('INSERT INTO relay_pages (inbox_id, page_no, mime, data) VALUES ($1, $2, $3, $4)', [rows[0].id, n++, sheetMimeOf(f) || f.mimetype, f.buffer]);
          }
          out.push(rows[0].id);
        }
        return out;
      });
      res.json({ ids });
    } catch (e) {
      next(e);
    }
  });
});

relayRouter.get('/relay/sent', device, async (req, res) => {
  const { rows } = await query(
    `SELECT id, company_id, original_name, type_hint, created_at, fetched_at FROM relay_inbox
      WHERE device_hash = $1 ORDER BY id DESC LIMIT 15`,
    [req.device.token_hash]
  );
  const names = new Map(req.companies.map((c) => [c.id, c.name]));
  res.json({ items: rows.map((r) => ({ ...r, company: names.get(r.company_id) || '' })) });
});
