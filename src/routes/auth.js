import { Router } from 'express';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import QRCode from 'qrcode';
import { query, withTransaction } from '../db.js';
import { createCabinetFor } from './cabinet.js';
import { setSession, clearSession, requireAuth, companyRole } from '../auth.js';
import { ensurePlan } from '../accounting/plan.js';
import { sendMail, mailConfigured } from '../mail.js';
import { registerOpen } from '../local.js';

export const authRouter = Router();

authRouter.post('/auth/register', async (req, res) => {
  // Version installée au cabinet : le compte administrateur vient de la licence, les
  // autres comptes sont créés par l'administrateur (menu « Mon cabinet »).
  if (!(await registerOpen())) {
    return res.status(403).json({ error: 'Connectez-vous avec l\'identifiant de votre fichier licence. Les comptes des collaborateurs sont créés par l\'administrateur du cabinet.' });
  }
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const name = String(req.body?.name || '').trim();
  const companyName = String(req.body?.company_name || '').trim();
  if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Email invalide' });
  if (password.length < 8) return res.status(400).json({ error: 'Mot de passe : 8 caractères minimum' });

  const exists = await query('SELECT 1 FROM users WHERE email = $1', [email]);
  if (exists.rows.length) return res.status(409).json({ error: 'Un compte existe déjà avec cet email' });

  const cabinetName = String(req.body?.cabinet_name || '').trim() || companyName || name || email;
  const hash = await bcrypt.hash(password, 10);
  const rows = await withTransaction(async (client) => {
    const { rows: u } = await client.query('INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3) RETURNING id, email, name', [
      email,
      name,
      hash,
    ]);
    // Chaque inscription crée l'espace du cabinet, dont ce compte est administrateur.
    const cabinetId = await createCabinetFor(client, u[0].id, cabinetName);
    if (companyName) {
      const { rows: comp } = await client.query('INSERT INTO companies (user_id, name, cabinet_id) VALUES ($1, $2, $3) RETURNING id', [u[0].id, companyName, cabinetId]);
      u[0].company_id = comp[0].id;
    }
    return u;
  });
  if (rows[0].company_id) await ensurePlan(rows[0].company_id);
  setSession(res, rows[0]);
  res.json({ user: { id: rows[0].id, email: rows[0].email, name: rows[0].name } });
});

authRouter.post('/auth/login', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const { rows } = await query('SELECT * FROM users WHERE email = $1', [email]);
  const user = rows[0];
  if (!user || !(await bcrypt.compare(password, user.password_hash))) {
    return res.status(401).json({ error: 'Email ou mot de passe incorrect' });
  }
  const mobile = req.body?.device === 'mobile';
  setSession(res, user, mobile ? { days: 180, device: 'mobile' } : undefined);
  res.json({ user: { id: user.id, email: user.email, name: user.name, kind: user.kind } });
});

authRouter.post('/auth/logout', (req, res) => {
  clearSession(res);
  res.json({ ok: true });
});

authRouter.get('/auth/me', requireAuth, (req, res) => {
  // kind : « cabinet » (comptable) ou « client » (accès limité à ses dossiers).
  res.json({ user: req.user, device: req.device });
});

// --- Liaison du téléphone (QR code) -----------------------------------------
// Le web génère un QR code contenant un lien à usage unique ; le téléphone qui
// l'ouvre est connecté au même compte sans retaper de mot de passe.

function publicBaseUrl(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
  if (process.env.RAILWAY_PUBLIC_DOMAIN) return `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`;
  return `${req.protocol}://${req.get('host')}`;
}

authRouter.post('/pairing', requireAuth, async (req, res) => {
  const companyId = req.body?.company_id ? Number(req.body.company_id) : null;
  if (companyId) {
    if (!(await companyRole(req.user.id, companyId))) return res.status(404).json({ error: 'Société introuvable' });
  }
  const token = crypto.randomBytes(24).toString('base64url');
  const expires = new Date(Date.now() + 10 * 60 * 1000);
  await query('INSERT INTO pairing_tokens (token, user_id, company_id, expires_at) VALUES ($1, $2, $3, $4)', [
    token,
    req.user.id,
    companyId,
    expires,
  ]);
  const url = `${publicBaseUrl(req)}/scan?pair=${token}`;
  const qr = await QRCode.toString(url, { type: 'svg', margin: 1, width: 240 });
  res.json({ token, url, qr, expires_at: expires });
});

authRouter.get('/pairing/:token', requireAuth, async (req, res) => {
  const { rows } = await query('SELECT used_at, expires_at FROM pairing_tokens WHERE token = $1 AND user_id = $2', [
    req.params.token,
    req.user.id,
  ]);
  if (!rows[0]) return res.status(404).json({ error: 'Lien inconnu' });
  res.json({ used: Boolean(rows[0].used_at), expired: rows[0].expires_at < new Date() });
});

authRouter.post('/pairing/claim', async (req, res) => {
  const token = String(req.body?.token || '');
  const { rows } = await query(
    `UPDATE pairing_tokens SET used_at = now()
      WHERE token = $1 AND used_at IS NULL AND expires_at > now()
      RETURNING user_id, company_id`,
    [token]
  );
  if (!rows[0]) return res.status(400).json({ error: 'QR code expiré ou déjà utilisé. Générez-en un nouveau depuis le site.' });
  const { rows: users } = await query('SELECT id, email, name FROM users WHERE id = $1', [rows[0].user_id]);
  setSession(res, users[0], { days: 180, device: 'mobile' });
  res.json({ user: users[0], company_id: rows[0].company_id });
});

// --- Mot de passe oublié -------------------------------------------------------
// Lien à usage unique : envoyé par e-mail (si un service d'envoi est configuré) ou
// créé par l'administrateur du cabinet depuis « Mon cabinet ».
const RESET_MINUTES = 60;
const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');

export async function createPasswordReset(userId, { createdBy = null, minutes = RESET_MINUTES, req }) {
  const token = crypto.randomBytes(24).toString('base64url');
  const expires = new Date(Date.now() + minutes * 60 * 1000);
  await query('INSERT INTO password_resets (token_hash, user_id, created_by, expires_at) VALUES ($1, $2, $3, $4)', [
    hashToken(token),
    userId,
    createdBy,
    expires,
  ]);
  return { url: `${publicBaseUrl(req)}/reset?token=${token}`, expires_at: expires };
}

authRouter.post('/auth/forgot', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Email invalide' });
  const configured = mailConfigured();
  // Même réponse que le compte existe ou non (on ne révèle pas les adresses inscrites).
  const answer = { ok: true, mail: configured };
  if (!configured) return res.json(answer);
  const { rows } = await query('SELECT id, name FROM users WHERE email = $1', [email]);
  const user = rows[0];
  if (!user) return res.json(answer);
  // Au plus 3 liens par heure et par compte.
  const { rows: recent } = await query(
    `SELECT count(*)::int AS n FROM password_resets WHERE user_id = $1 AND created_by IS NULL AND created_at > now() - interval '1 hour'`,
    [user.id]
  );
  if (recent[0].n >= 3) return res.json(answer);
  const { url } = await createPasswordReset(user.id, { req });
  const hello = user.name ? `Bonjour ${user.name},` : 'Bonjour,';
  const text = `${hello}\n\nPour choisir un nouveau mot de passe EasyCompta, ouvrez ce lien (valable ${RESET_MINUTES} minutes, une seule fois) :\n${url}\n\nSi vous n'avez rien demandé, ignorez ce message : votre mot de passe ne change pas.`;
  const html = `<p>${esc(hello)}</p><p>Pour choisir un nouveau mot de passe EasyCompta, cliquez sur le bouton ci-dessous (lien valable ${RESET_MINUTES} minutes, une seule fois).</p>
<p><a href="${url}" style="display:inline-block;background:#4f46e5;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600">Choisir un nouveau mot de passe</a></p>
<p style="color:#666;font-size:13px">Ou copiez ce lien : ${url}</p>
<p style="color:#666;font-size:13px">Si vous n'avez rien demandé, ignorez ce message : votre mot de passe ne change pas.</p>`;
  try {
    await sendMail({ to: email, subject: 'EasyCompta : réinitialiser votre mot de passe', html, text });
  } catch (err) {
    console.error('[mail] envoi impossible :', err.message);
  }
  res.json(answer);
});

async function findReset(token) {
  const { rows } = await query(
    `SELECT r.user_id, r.expires_at, r.used_at, u.email, u.name FROM password_resets r JOIN users u ON u.id = r.user_id WHERE r.token_hash = $1`,
    [hashToken(String(token || ''))]
  );
  const r = rows[0];
  if (!r) return { error: 'Lien de réinitialisation inconnu. Demandez-en un nouveau.' };
  if (r.used_at) return { error: 'Ce lien a déjà été utilisé. Demandez-en un nouveau si besoin.' };
  if (r.expires_at < new Date()) return { error: 'Ce lien a expiré. Demandez-en un nouveau.' };
  return { reset: r };
}

authRouter.get('/auth/reset/:token', async (req, res) => {
  const { error, reset } = await findReset(req.params.token);
  if (error) return res.status(400).json({ error });
  res.json({ email: reset.email, name: reset.name });
});

authRouter.post('/auth/reset/:token', async (req, res) => {
  const password = String(req.body?.password || '');
  if (password.length < 8) return res.status(400).json({ error: 'Mot de passe : 8 caractères minimum' });
  const hash = await bcrypt.hash(password, 10);
  const user = await withTransaction(async (client) => {
    // Le jeton est consommé dans la même requête : un double envoi ne passe qu'une fois.
    const { rows } = await client.query(
      `UPDATE password_resets SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING user_id`,
      [hashToken(req.params.token)]
    );
    if (!rows[0]) return null;
    const uid = rows[0].user_id;
    await client.query('UPDATE password_resets SET used_at = now() WHERE user_id = $1 AND used_at IS NULL', [uid]);
    // Horodatage arrondi à la seconde : la nouvelle session (iat en secondes) reste valable,
    // les sessions plus anciennes (autres appareils) sont fermées.
    const { rows: u } = await client.query(
      `UPDATE users SET password_hash = $2, password_changed_at = date_trunc('second', now()) WHERE id = $1 RETURNING id, email, name, kind`,
      [uid, hash]
    );
    await client.query('UPDATE pairing_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL', [uid]);
    return u[0];
  });
  if (!user) {
    const { error } = await findReset(req.params.token);
    return res.status(400).json({ error: error || 'Lien invalide' });
  }
  setSession(res, user);
  res.json({ user });
});

// --- Support EasyCompta -------------------------------------------------------
// Pour l'exploitant de la plateforme : créer un lien de réinitialisation pour n'importe
// quel compte (administrateur seul qui a perdu son mot de passe, sans e-mail configuré).
// Actif seulement si la variable SUPPORT_KEY (12 caractères minimum) est définie sur le
// serveur : qui la connaît contrôle déjà l'hébergement. Page : /support
const supportFails = new Map();
authRouter.post('/support/reset-link', async (req, res) => {
  const key = process.env.SUPPORT_KEY || '';
  if (key.length < 12) return res.status(404).json({ error: 'Accès support non activé (variable SUPPORT_KEY absente sur le serveur).' });
  const ip = req.ip;
  const now = Date.now();
  const f = supportFails.get(ip);
  if (f && f.n >= 5 && now - f.at < 15 * 60 * 1000) return res.status(429).json({ error: 'Trop d\'essais : réessayez dans 15 minutes.' });
  const digest = (v) => crypto.createHash('sha256').update(String(v)).digest();
  if (!crypto.timingSafeEqual(digest(req.body?.key || ''), digest(key))) {
    supportFails.set(ip, { n: (f && now - f.at < 15 * 60 * 1000 ? f.n : 0) + 1, at: now });
    return res.status(403).json({ error: 'Clé support incorrecte' });
  }
  supportFails.delete(ip);
  const email = String(req.body?.email || '').trim().toLowerCase();
  const { rows } = await query('SELECT id, name, email FROM users WHERE email = $1', [email]);
  if (!rows[0]) return res.status(404).json({ error: 'Aucun compte avec cet email' });
  const link = await createPasswordReset(rows[0].id, { req });
  console.log(`[support] lien de réinitialisation créé pour ${rows[0].email}`);
  res.json({ ...link, user: rows[0] });
});

// Changer son mot de passe une fois connecté (mot de passe actuel demandé).
authRouter.post('/auth/password', requireAuth, async (req, res) => {
  const current = String(req.body?.current || '');
  const password = String(req.body?.password || '');
  if (password.length < 8) return res.status(400).json({ error: 'Nouveau mot de passe : 8 caractères minimum' });
  const { rows } = await query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
  if (!rows[0] || !(await bcrypt.compare(current, rows[0].password_hash))) {
    return res.status(400).json({ error: 'Mot de passe actuel incorrect' });
  }
  const hash = await bcrypt.hash(password, 10);
  await query(`UPDATE users SET password_hash = $2, password_changed_at = date_trunc('second', now()) WHERE id = $1`, [req.user.id, hash]);
  await query('UPDATE password_resets SET used_at = now() WHERE user_id = $1 AND used_at IS NULL', [req.user.id]);
  // Les autres appareils sont déconnectés ; celui-ci reçoit une nouvelle session.
  setSession(res, req.user, req.device === 'mobile' ? { days: 180, device: 'mobile' } : undefined);
  res.json({ ok: true });
});

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
