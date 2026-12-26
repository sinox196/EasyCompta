import { publicBaseUrl } from '../local.js';
import { Router } from 'express';
import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { query, withTransaction } from '../db.js';
import { requireAuth, requirePerm, cleanPerms, PERMISSIONS } from '../auth.js';
import { createPasswordReset } from './auth.js';
import bcrypt from 'bcryptjs';
import { AGENT_LEVELS } from '../agent.js';
import { sendWorkbook } from '../xlsx-export.js';
import { LOCAL, checkSeat, licenseSeats, cabinetUserCount } from '../local.js';

// Espace du cabinet : chaque cabinet est séparé des autres. Ses utilisateurs
// (administrateurs et collaborateurs) voient tous les dossiers du cabinet et le
// travail des uns et des autres (documents importés, écritures validées).
export const cabinetRouter = Router();

export const CABINET_ROLES = { admin: 'Administrateur', member: 'Collaborateur' };
const INVITE_DAYS = 14;

// Nouveau cabinet pour un utilisateur (inscription, ou utilisateur retiré d'un cabinet).
export async function createCabinetFor(db, userId, name) {
  const { rows } = await db.query('INSERT INTO cabinets (name) VALUES ($1) RETURNING id', [String(name || '').trim().slice(0, 120) || 'Mon cabinet']);
  await db.query(`UPDATE users SET cabinet_id = $2, cabinet_role = 'admin' WHERE id = $1`, [userId, rows[0].id]);
  return rows[0].id;
}

function requireCabinetUser(req, res, next) {
  if (req.user.kind === 'client' || !req.user.cabinet_id) return res.status(403).json({ error: 'Réservé aux utilisateurs d\'un cabinet' });
  next();
}
function requireAdmin(req, res, next) {
  if (req.user.cabinet_role !== 'admin') return res.status(403).json({ error: 'Réservé aux administrateurs du cabinet' });
  next();
}

cabinetRouter.use('/cabinet', requireAuth, requireCabinetUser, requirePerm('cabinet', 'read'));
const requireWrite = requirePerm('cabinet', 'write');

cabinetRouter.get('/cabinet', async (req, res) => {
  const cab = req.user.cabinet_id;
  const { rows: cabinet } = await query(
    `SELECT cb.id, cb.name, cb.created_at, cb.agent_level, cb.agent_ai,
            (SELECT count(*) FROM companies WHERE cabinet_id = cb.id)::int AS dossiers
       FROM cabinets cb WHERE cb.id = $1`,
    [cab]
  );
  // Travail de chacun ce mois-ci, sur les dossiers du cabinet.
  const { rows: members } = await query(
    `SELECT u.id, u.name, u.email, u.cabinet_role AS role, u.cabinet_perms, u.created_at,
            (SELECT count(*) FROM documents d JOIN companies c ON c.id = d.company_id
              WHERE d.user_id = u.id AND c.cabinet_id = $1 AND d.parent_id IS NULL
                AND d.created_at >= date_trunc('month', now()))::int AS documents_month,
            (SELECT coalesce(sum(d.page_count), 0) FROM documents d JOIN companies c ON c.id = d.company_id
              WHERE d.user_id = u.id AND c.cabinet_id = $1 AND d.parent_id IS NULL
                AND d.created_at >= date_trunc('month', now()))::int AS pages_month,
            (SELECT count(*) FROM entries e JOIN companies c ON c.id = e.company_id
              WHERE e.validated_by = u.id AND c.cabinet_id = $1
                AND e.validated_at >= date_trunc('month', now()))::int AS validated_month,
            GREATEST(
              (SELECT max(d.created_at) FROM documents d JOIN companies c ON c.id = d.company_id WHERE d.user_id = u.id AND c.cabinet_id = $1),
              (SELECT max(e.validated_at) FROM entries e JOIN companies c ON c.id = e.company_id WHERE e.validated_by = u.id AND c.cabinet_id = $1)
            ) AS last_activity
       FROM users u WHERE u.cabinet_id = $1
      ORDER BY u.cabinet_role, u.name, u.email`,
    [cab]
  );
  for (const m of members) {
    m.perms = m.role === 'admin' ? null : cleanPerms(m.cabinet_perms);
    delete m.cabinet_perms;
  }
  let invitations = [];
  if (req.user.perms.cabinet === 'write') {
    const { rows } = await query(
      `SELECT token, role, label, expires_at, created_at FROM cabinet_invitations
        WHERE cabinet_id = $1 AND used_at IS NULL AND expires_at > now() ORDER BY created_at DESC`,
      [cab]
    );
    const base = publicBaseUrl(req);
    invitations = rows.map((i) => ({ ...i, url: `${base}/invite?token=${i.token}` }));
  }
  // Version installée : nombre d'utilisateurs permis par la licence.
  const seats = LOCAL ? { limit: licenseSeats(), used: await cabinetUserCount() } : null;
  const permissions = Object.fromEntries(Object.entries(PERMISSIONS).map(([k, p]) => [k, { label: p.label, values: p.values || null }]));
  res.json({ cabinet: cabinet[0], me: { id: req.user.id, role: req.user.cabinet_role, perms: req.user.perms }, members, invitations, seats, permissions });
});

cabinetRouter.put('/cabinet', requireWrite, async (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 120);
  if (!name) return res.status(400).json({ error: 'Nom du cabinet obligatoire' });
  await query('UPDATE cabinets SET name = $2 WHERE id = $1', [req.user.cabinet_id, name]);
  res.json({ ok: true, name });
});

// Activité de l'équipe : documents importés et écritures validées (regroupées par
// document et par minute : valider 300 mouvements d'un relevé = une seule ligne).
async function activityRows(cabinetId, { user = null, days = 90, limit }) {
  const { rows } = await query(
    `SELECT a.*, COALESCE(NULLIF(u.name, ''), u.email, 'Ancien utilisateur') AS who_name, u.email AS who_email FROM (
       SELECT 'document' AS kind, d.created_at AS at, d.user_id AS who, c.id AS company_id, c.name AS company_name,
              d.id AS document_id, COALESCE(NULLIF(d.summary, ''), d.original_name) AS label, d.page_count AS n
         FROM documents d JOIN companies c ON c.id = d.company_id
        WHERE c.cabinet_id = $1 AND d.parent_id IS NULL AND ($3::int IS NULL OR d.created_at > now() - make_interval(days => $3::int))
       UNION ALL
       SELECT 'validation', max(e.validated_at), e.validated_by, c.id, c.name,
              e.document_id, COALESCE(max(NULLIF(d.summary, '')), max(d.original_name), 'Écritures manuelles'), count(*)::int
         FROM entries e JOIN companies c ON c.id = e.company_id LEFT JOIN documents d ON d.id = e.document_id
        WHERE c.cabinet_id = $1 AND e.validated_by IS NOT NULL AND ($3::int IS NULL OR e.validated_at > now() - make_interval(days => $3::int))
        GROUP BY e.validated_by, c.id, c.name, e.document_id, date_trunc('minute', e.validated_at)
     ) a LEFT JOIN users u ON u.id = a.who
     WHERE $2::int IS NULL OR a.who = $2
     ORDER BY a.at DESC LIMIT $4`,
    [cabinetId, user, days, limit]
  );
  return rows;
}

cabinetRouter.get('/cabinet/activity', async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 60, 200);
  const activity = await activityRows(req.user.cabinet_id, { user: Number(req.query.user) || null, limit });
  res.json({ activity: activity.map(({ who_email, ...r }) => r) });
});

// Journal des activités en Excel : période (en jours, 0 = tout) et utilisateur choisis.
const PERIODS = { 30: '30 derniers jours', 90: '90 derniers jours', 365: '12 derniers mois', 0: 'Toutes les dates' };
cabinetRouter.get('/cabinet/activity/export.xlsx', async (req, res) => {
  const days = Object.hasOwn(PERIODS, String(req.query.days)) ? Number(req.query.days) : 90;
  const user = Number(req.query.user) || null;
  const [rows, { rows: [cabinet] }] = await Promise.all([
    activityRows(req.user.cabinet_id, { user, days: days || null, limit: 50000 }),
    query('SELECT name FROM cabinets WHERE id = $1', [req.user.cabinet_id]),
  ]);
  await sendWorkbook(res, `journal-activites-${cabinet.name}`, {
    company: cabinet.name,
    title: 'Journal des activités',
    subtitle: [PERIODS[days], user && rows[0]?.who_name].filter(Boolean).join(' · '),
    sheets: [{
      name: 'Activités',
      columns: [{ header: 'Date et heure', type: 'datetime' }, { header: 'Utilisateur', width: 24 }, { header: 'Email', width: 28 }, { header: 'Action', width: 22 },
        { header: 'Détail', width: 48 }, { header: 'Nombre', type: 'int' }, { header: 'Unité', width: 12 }, { header: 'Dossier', width: 30 }],
      rows: rows.map((a) => [new Date(a.at).toISOString(), a.who_name, a.who_email || '', a.kind === 'document' ? 'Document importé' : 'Écritures validées', a.label, a.n,
        a.kind === 'document' ? 'page(s)' : 'écriture(s)', a.company_name]),
    }],
  });
});

// Compte créé directement par l'administrateur (nom, email, mot de passe à transmettre au
// collaborateur, qui pourra le changer). Version installée : limite de la licence.
cabinetRouter.post('/cabinet/members', requireWrite, async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const name = String(req.body?.name || '').trim().slice(0, 120);
  const password = String(req.body?.password || '');
  // Seul un administrateur peut créer un autre administrateur.
  const role = CABINET_ROLES[req.body?.role] && (req.body.role !== 'admin' || req.user.cabinet_role === 'admin') ? req.body.role : 'member';
  if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Email invalide' });
  if (password.length < 8) return res.status(400).json({ error: 'Mot de passe : 8 caractères minimum' });
  const { rows: exists } = await query('SELECT 1 FROM users WHERE email = $1', [email]);
  if (exists[0]) return res.status(409).json({ error: 'Un compte existe déjà avec cet email' });
  try {
    await checkSeat();
  } catch (err) {
    return res.status(err.status || 403).json({ error: err.message });
  }
  const hash = await bcrypt.hash(password, 10);
  const { rows } = await query(
    `INSERT INTO users (email, name, password_hash, cabinet_id, cabinet_role) VALUES ($1, $2, $3, $4, $5) RETURNING id, email, name`,
    [email, name, hash, req.user.cabinet_id, role]
  );
  res.json({ user: rows[0] });
});

cabinetRouter.post('/cabinet/invitations', requireWrite, async (req, res) => {
  try {
    await checkSeat();
  } catch (err) {
    return res.status(err.status || 403).json({ error: err.message });
  }
  const role = CABINET_ROLES[req.body?.role] && (req.body.role !== 'admin' || req.user.cabinet_role === 'admin') ? req.body.role : 'member';
  const label = String(req.body?.label || '').trim().slice(0, 120);
  const token = crypto.randomBytes(18).toString('base64url');
  const expires = new Date(Date.now() + INVITE_DAYS * 24 * 3600 * 1000);
  await query(
    'INSERT INTO cabinet_invitations (token, cabinet_id, created_by, role, label, expires_at) VALUES ($1, $2, $3, $4, $5, $6)',
    [token, req.user.cabinet_id, req.user.id, role, label, expires]
  );
  const url = `${publicBaseUrl(req)}/invite?token=${token}`;
  const qr = await QRCode.toString(url, { type: 'svg', margin: 1, width: 220 });
  res.json({ token, url, qr, role, expires_at: expires });
});

cabinetRouter.delete('/cabinet/invitations/:token', requireWrite, async (req, res) => {
  await query('DELETE FROM cabinet_invitations WHERE token = $1 AND cabinet_id = $2', [req.params.token, req.user.cabinet_id]);
  res.json({ ok: true });
});

cabinetRouter.put('/cabinet/members/:userId', requireAdmin, async (req, res) => {
  const role = CABINET_ROLES[req.body?.role] ? req.body.role : null;
  if (!role) return res.status(400).json({ error: 'Rôle inconnu' });
  const id = Number(req.params.userId);
  const { rows } = await query('SELECT id FROM users WHERE id = $1 AND cabinet_id = $2', [id, req.user.cabinet_id]);
  if (!rows[0]) return res.status(404).json({ error: 'Utilisateur introuvable dans ce cabinet' });
  if (role !== 'admin') {
    const { rows: admins } = await query(`SELECT count(*)::int AS n FROM users WHERE cabinet_id = $1 AND cabinet_role = 'admin' AND id <> $2`, [req.user.cabinet_id, id]);
    if (!admins[0].n) return res.status(400).json({ error: 'Le cabinet doit garder au moins un administrateur' });
  }
  await query('UPDATE users SET cabinet_role = $2 WHERE id = $1', [id, role]);
  res.json({ ok: true });
});

// Droits d'un collaborateur (les administrateurs ont tous les droits).
cabinetRouter.put('/cabinet/members/:userId/permissions', requireAdmin, async (req, res) => {
  const id = Number(req.params.userId);
  const { rows } = await query('SELECT id, cabinet_role FROM users WHERE id = $1 AND cabinet_id = $2', [id, req.user.cabinet_id]);
  if (!rows[0]) return res.status(404).json({ error: 'Utilisateur introuvable dans ce cabinet' });
  if (rows[0].cabinet_role === 'admin') return res.status(400).json({ error: 'Un administrateur a tous les droits.' });
  const perms = cleanPerms(req.body?.perms);
  await query('UPDATE users SET cabinet_perms = $2 WHERE id = $1', [id, JSON.stringify(perms)]);
  res.json({ ok: true, perms });
});

// Agent de traitement : niveau d'autonomie et suggestions par l'IA, pour tout le cabinet.
cabinetRouter.put('/cabinet/agent', requireWrite, async (req, res) => {
  const level = AGENT_LEVELS[req.body?.level] ? req.body.level : null;
  if (!level) return res.status(400).json({ error: 'Niveau inconnu' });
  await query('UPDATE cabinets SET agent_level = $2, agent_ai = $3 WHERE id = $1', [req.user.cabinet_id, level, req.body?.ai !== false]);
  res.json({ ok: true });
});

// Mot de passe oublié d'un collaborateur : l'administrateur crée un lien à usage
// unique (24 h) qu'il lui transmet (WhatsApp, e-mail...).
cabinetRouter.post('/cabinet/members/:userId/reset-link', requireAdmin, async (req, res) => {
  const id = Number(req.params.userId);
  const { rows } = await query('SELECT id, name, email FROM users WHERE id = $1 AND cabinet_id = $2', [id, req.user.cabinet_id]);
  if (!rows[0]) return res.status(404).json({ error: 'Utilisateur introuvable dans ce cabinet' });
  const link = await createPasswordReset(id, { createdBy: req.user.id, minutes: 24 * 60, req });
  res.json({ ...link, user: rows[0] });
});

// Retirer un utilisateur : il perd l'accès à tous les dossiers du cabinet (y compris
// ceux qu'il a créés) et repart avec un espace vide à son nom.
cabinetRouter.delete('/cabinet/members/:userId', requireAdmin, async (req, res) => {
  const id = Number(req.params.userId);
  if (id === req.user.id) return res.status(400).json({ error: 'Vous ne pouvez pas vous retirer vous-même : nommez un autre administrateur, qui pourra le faire.' });
  const { rows } = await query('SELECT id, name, email FROM users WHERE id = $1 AND cabinet_id = $2', [id, req.user.cabinet_id]);
  if (!rows[0]) return res.status(404).json({ error: 'Utilisateur introuvable dans ce cabinet' });
  await withTransaction(async (client) => {
    await client.query(
      'DELETE FROM company_members WHERE user_id = $1 AND company_id IN (SELECT id FROM companies WHERE cabinet_id = $2)',
      [id, req.user.cabinet_id]
    );
    await createCabinetFor(client, id, rows[0].name || rows[0].email);
  });
  res.json({ ok: true });
});

// --- Invitation à rejoindre un cabinet (utilisée par /invitations/:token) ------------

export async function loadCabinetInvitation(token) {
  const { rows } = await query(
    `SELECT i.*, cb.name AS cabinet_name, u.name AS inviter_name
       FROM cabinet_invitations i JOIN cabinets cb ON cb.id = i.cabinet_id JOIN users u ON u.id = i.created_by
      WHERE i.token = $1`,
    [String(token || '')]
  );
  const inv = rows[0];
  if (!inv) return null;
  if (inv.used_at) return { error: 'Cette invitation a déjà été utilisée. Connectez-vous avec votre compte.' };
  if (new Date(inv.expires_at) < new Date()) return { error: 'Invitation expirée : demandez un nouveau lien à l\'administrateur du cabinet.' };
  return { inv };
}

// Un compte rejoint le cabinet. Un compte qui gère déjà ses propres dossiers (ou
// une équipe) dans un autre cabinet ne peut pas changer de cabinet : ses dossiers
// ne doivent pas passer chez quelqu'un d'autre.
export async function joinCabinet(client, inv, user) {
  if (user.kind === 'client') throw Object.assign(new Error('Ce compte est un accès client : utilisez une autre adresse email pour rejoindre le cabinet.'), { status: 400 });
  const old = user.cabinet_id;
  if (old && old !== inv.cabinet_id) {
    const { rows } = await client.query(
      `SELECT (SELECT count(*) FROM companies WHERE cabinet_id = $1)::int AS dossiers,
              (SELECT count(*) FROM users WHERE cabinet_id = $1 AND id <> $2)::int AS others,
              (SELECT name FROM cabinets WHERE id = $1) AS name`,
      [old, user.id]
    );
    if (rows[0].dossiers || rows[0].others) {
      throw Object.assign(new Error(`Ce compte appartient déjà au cabinet « ${rows[0].name} » (avec ses dossiers) : utilisez une autre adresse email pour rejoindre ce cabinet.`), { status: 400 });
    }
  }
  await client.query('UPDATE users SET cabinet_id = $2, cabinet_role = $3, kind = $4 WHERE id = $1', [user.id, inv.cabinet_id, inv.role, 'cabinet']);
  if (old && old !== inv.cabinet_id) await client.query('DELETE FROM cabinets WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM users WHERE cabinet_id = $1)', [old]);
  await client.query('UPDATE cabinet_invitations SET used_at = now(), used_by = $2 WHERE token = $1', [inv.token, user.id]);
}
