import { Router } from 'express';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import QRCode from 'qrcode';
import { query, withTransaction } from '../db.js';
import { requireAuth, loadCompany, requireCabinet, setSession } from '../auth.js';
import { loadCabinetInvitation, joinCabinet, createCabinetFor, CABINET_ROLES } from './cabinet.js';
import { checkSeat } from '../local.js';

// Cabinet multi-clients : invitations et accès aux dossiers.
//  - client : le client envoie ses documents (site ou téléphone) et suit leur traitement
//  - staff  : collaborateur du cabinet, accès complet au dossier
export const membersRouter = Router();

const ROLES = { client: 'Client', staff: 'Collaborateur externe (ce dossier seulement)' };
const INVITE_DAYS = 14;
const LINK_DOMAIN = '@acces.easycompta.local'; // compte créé par un lien d'accès client (sans e-mail réel)
const isLinkUser = (email) => String(email || '').endsWith(LINK_DOMAIN);

function publicBaseUrl(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
  if (process.env.RAILWAY_PUBLIC_DOMAIN) return `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`;
  return `${req.protocol}://${req.get('host')}`;
}

membersRouter.get('/companies/:companyId/members', requireAuth, loadCompany, requireCabinet, async (req, res) => {
  const { rows: owner } = await query('SELECT id, name, email FROM users WHERE id = $1', [req.company.user_id]);
  const { rows: members } = await query(
    `SELECT u.id, u.name, u.email, m.role, m.created_at FROM company_members m JOIN users u ON u.id = m.user_id
      WHERE m.company_id = $1 ORDER BY m.role, u.name`,
    [req.company.id]
  );
  const { rows: invites } = await query(
    `SELECT token, role, label, expires_at, created_at, access_link, used_at FROM invitations
      WHERE company_id = $1 AND expires_at > now() AND (access_link OR used_at IS NULL) ORDER BY created_at DESC`,
    [req.company.id]
  );
  const base = publicBaseUrl(req);
  res.json({
    owner: owner[0] ? { ...owner[0], role: 'owner' } : null,
    members: members.map((m) => ({ ...m, link: isLinkUser(m.email), email: isLinkUser(m.email) ? '' : m.email })),
    invitations: invites.map((i) => ({ ...i, url: `${base}/invite?token=${i.token}` })),
  });
});

membersRouter.post('/companies/:companyId/invitations', requireAuth, loadCompany, requireCabinet, async (req, res) => {
  const role = ROLES[req.body?.role] ? req.body.role : 'client';
  const label = String(req.body?.label || '').trim().slice(0, 120);
  const token = crypto.randomBytes(18).toString('base64url');
  // Client : lien d'accès permanent (jusqu'à ce que le cabinet l'annule). Collaborateur : invitation de 14 jours.
  const access = role === 'client';
  const expires = new Date(Date.now() + (access ? 100 * 365 : INVITE_DAYS) * 24 * 3600 * 1000);
  await query(
    'INSERT INTO invitations (token, company_id, created_by, role, label, expires_at, access_link) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [token, req.company.id, req.user.id, role, label, expires, access]
  );
  const url = `${publicBaseUrl(req)}/invite?token=${token}`;
  const qr = await QRCode.toString(url, { type: 'svg', margin: 1, width: 220 });
  res.json({ token, url, qr, role, expires_at: expires, access_link: access });
});

// Annuler un lien d'accès client coupe aussi l'accès du compte qu'il a ouvert.
membersRouter.delete('/companies/:companyId/invitations/:token', requireAuth, loadCompany, requireCabinet, async (req, res) => {
  const { rows } = await query('DELETE FROM invitations WHERE token = $1 AND company_id = $2 RETURNING access_link, used_by', [req.params.token, req.company.id]);
  if (rows[0]?.access_link && rows[0].used_by) {
    await query('DELETE FROM company_members WHERE company_id = $1 AND user_id = $2', [req.company.id, rows[0].used_by]);
  }
  res.json({ ok: true });
});

membersRouter.delete('/companies/:companyId/members/:userId', requireAuth, loadCompany, requireCabinet, async (req, res) => {
  const userId = Number(req.params.userId);
  await query('DELETE FROM company_members WHERE company_id = $1 AND user_id = $2', [req.company.id, userId]);
  await query('DELETE FROM invitations WHERE company_id = $1 AND used_by = $2 AND access_link', [req.company.id, userId]);
  res.json({ ok: true });
});

// --- Côté invité (lien reçu par WhatsApp, e-mail, QR code) ------------------------

async function loadInvitation(token) {
  const { rows } = await query(
    `SELECT i.*, c.name AS company_name, u.name AS inviter_name
       FROM invitations i JOIN companies c ON c.id = i.company_id JOIN users u ON u.id = i.created_by
      WHERE i.token = $1`,
    [String(token || '')]
  );
  const inv = rows[0];
  if (!inv) return { error: 'Lien introuvable ou annulé : demandez un nouveau lien à votre comptable.' };
  if (inv.access_link) return { inv };
  if (inv.used_at) return { error: 'Cette invitation a déjà été utilisée. Connectez-vous avec votre compte.' };
  if (new Date(inv.expires_at) < new Date()) return { error: 'Invitation expirée : demandez un nouveau lien à votre comptable.' };
  return { inv };
}

membersRouter.get('/invitations/:token', async (req, res) => {
  const cab = await loadCabinetInvitation(req.params.token);
  if (cab) {
    if (cab.error) return res.status(400).json({ error: cab.error });
    return res.json({ kind: 'cabinet', cabinet_name: cab.inv.cabinet_name, inviter_name: cab.inv.inviter_name, role: cab.inv.role, role_label: CABINET_ROLES[cab.inv.role] });
  }
  const { inv, error } = await loadInvitation(req.params.token);
  if (error) return res.status(400).json({ error });
  res.json({ company_name: inv.company_name, inviter_name: inv.inviter_name, role: inv.role, role_label: ROLES[inv.role], access: inv.access_link });
});

// Lien d'accès client : ouvre directement le dossier, sans e-mail ni mot de passe. Le compte
// du lien est créé à la première ouverture puis réutilisé ; annuler le lien coupe l'accès.
membersRouter.post('/invitations/:token/open', async (req, res) => {
  const { inv, error } = await loadInvitation(req.params.token);
  if (error) return res.status(400).json({ error });
  if (!inv.access_link) return res.status(400).json({ error: 'Ce lien demande de créer un accès.' });
  let user = null;
  if (inv.used_by) {
    const { rows } = await query(
      `SELECT u.* FROM users u JOIN company_members m ON m.user_id = u.id AND m.company_id = $2 WHERE u.id = $1`,
      [inv.used_by, inv.company_id]
    );
    user = rows[0] || null;
  }
  await withTransaction(async (client) => {
    if (!user) {
      const email = `client-${inv.company_id}-${crypto.randomBytes(6).toString('hex')}${LINK_DOMAIN}`;
      const hash = await bcrypt.hash(crypto.randomBytes(24).toString('base64url'), 10);
      const { rows } = await client.query(
        'INSERT INTO users (email, name, password_hash, kind) VALUES ($1, $2, $3, $4) RETURNING *',
        [email, inv.label || inv.company_name, hash, 'client']
      );
      user = rows[0];
    }
    await addMember(client, inv, user.id);
  });
  setSession(res, user, { days: 365 });
  res.json({ user: { id: user.id, name: user.name, kind: 'client' }, company_id: inv.company_id, year: new Date().getFullYear() });
});

async function addMember(client, inv, userId) {
  await client.query(
    `INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, $3)
     ON CONFLICT (company_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
    [inv.company_id, userId, inv.role]
  );
  await client.query('UPDATE invitations SET used_at = now(), used_by = $2 WHERE token = $1', [inv.token, userId]);
}

// Acceptation : nouveau compte (nom, email, mot de passe) ou compte existant
// (email + mot de passe). Le dossier est ensuite accessible avec ce compte.
membersRouter.post('/invitations/:token/accept', async (req, res) => {
  const cab = await loadCabinetInvitation(req.params.token);
  if (cab?.error) return res.status(400).json({ error: cab.error });
  const { inv, error } = cab ? { inv: null } : await loadInvitation(req.params.token);
  if (error) return res.status(400).json({ error });
  if (inv?.access_link) return res.status(400).json({ error: 'Ce lien ouvre le dossier directement : rechargez la page.' });
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const name = String(req.body?.name || '').trim();
  if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Email invalide' });

  const { rows: existing } = await query('SELECT * FROM users WHERE email = $1', [email]);
  let user = existing[0];
  if (user) {
    if (!(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ error: 'Un compte existe déjà avec cet email : saisissez son mot de passe.' });
    }
  } else {
    if (password.length < 8) return res.status(400).json({ error: 'Mot de passe : 8 caractères minimum' });
    if (cab || inv.role !== 'client') {
      try {
        await checkSeat();
      } catch (err) {
        return res.status(err.status || 403).json({ error: err.message });
      }
    }
    const hash = await bcrypt.hash(password, 10);
    const { rows } = await query(
      'INSERT INTO users (email, name, password_hash, kind) VALUES ($1, $2, $3, $4) RETURNING *',
      [email, name, hash, cab || inv.role !== 'client' ? 'cabinet' : 'client']
    );
    user = rows[0];
  }
  try {
    await withTransaction(async (client) => {
      if (cab) return joinCabinet(client, cab.inv, user);
      // Collaborateur invité sur un seul dossier : il a aussi son propre espace.
      if (user.kind !== 'client' && !user.cabinet_id) await createCabinetFor(client, user.id, user.name || user.email);
      return addMember(client, inv, user.id);
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    throw err;
  }
  setSession(res, user);
  res.json({ user: { id: user.id, email: user.email, name: user.name, kind: cab ? 'cabinet' : user.kind }, company_id: cab ? null : inv.company_id, cabinet: Boolean(cab) });
});
