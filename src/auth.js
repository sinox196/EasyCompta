import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { query } from './db.js';

let secret = process.env.JWT_SECRET;
if (!secret) {
  secret = crypto.randomBytes(32).toString('hex');
  console.warn('[auth] JWT_SECRET absent : clé temporaire générée (les sessions seront perdues au redémarrage).');
}

const COOKIE = 'ec_session';
// Sessions ouvertes avant cet instant (millisecondes) refusées : restauration d'une sauvegarde
// (les comptes de la sauvegarde ne sont pas forcément les mêmes).
let notBefore = 0;
export const setSessionsNotBefore = (t) => { notBefore = Number(t) || 0; };
const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.RAILWAY_ENVIRONMENT);

export function setSession(res, user, { days = 30, device = 'web' } = {}) {
  const token = jwt.sign({ uid: user.id, device, t: Date.now() }, secret, { expiresIn: `${days}d` });
  res.cookie(COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isProd,
    maxAge: days * 24 * 3600 * 1000,
  });
}

export function clearSession(res) {
  res.clearCookie(COOKIE);
}

export async function requireAuth(req, res, next) {
  const token = req.cookies?.[COOKIE];
  if (!token) return res.status(401).json({ error: 'Non connecté' });
  try {
    const payload = jwt.verify(token, secret);
    if ((payload.t || payload.iat * 1000) < notBefore) return res.status(401).json({ error: 'Sauvegarde restaurée : reconnectez-vous' });
    const { rows } = await query(
      `SELECT u.id, u.email, u.name, u.kind, u.cabinet_id, u.cabinet_role, u.cabinet_perms, cb.name AS cabinet_name, u.password_changed_at
         FROM users u LEFT JOIN cabinets cb ON cb.id = u.cabinet_id WHERE u.id = $1`,
      [payload.uid]
    );
    if (!rows[0]) return res.status(401).json({ error: 'Session invalide' });
    // Mot de passe changé depuis l'ouverture de cette session (autre appareil) : reconnexion.
    const changed = rows[0].password_changed_at;
    delete rows[0].password_changed_at;
    if (changed && Math.floor(changed.getTime() / 1000) > payload.iat) return res.status(401).json({ error: 'Mot de passe modifié : reconnectez-vous' });
    rows[0].perms = userPerms(rows[0]);
    delete rows[0].cabinet_perms;
    req.user = rows[0];
    req.device = payload.device;
    next();
  } catch {
    return res.status(401).json({ error: 'Session expirée' });
  }
}

// Accès d'un utilisateur (paramètre SQL `u`) à un dossier (alias SQL `c`) :
//  - les dossiers de son cabinet : tous les utilisateurs du cabinet y ont accès ;
//  - un dossier sans cabinet qu'il a créé (ancien compte) ;
//  - une invitation sur ce dossier (client, ou collaborateur d'un autre cabinet).
// Rôle : owner (créateur ou administrateur du cabinet), staff (collaborateur), client.
export function accessSql(c, u) {
  const cab = `(SELECT cabinet_id FROM users WHERE id = ${u} AND kind <> 'client')`;
  const mine = `((${c}.cabinet_id IS NOT NULL AND ${c}.cabinet_id = ${cab}) OR (${c}.cabinet_id IS NULL AND ${c}.user_id = ${u}))`;
  return {
    where: `(${mine} OR EXISTS (SELECT 1 FROM company_members am WHERE am.company_id = ${c}.id AND am.user_id = ${u}))`,
    role: `CASE WHEN ${mine} THEN (CASE WHEN ${c}.user_id = ${u} OR (SELECT cabinet_role FROM users WHERE id = ${u}) = 'admin' THEN 'owner' ELSE 'staff' END)
                ELSE (SELECT am.role FROM company_members am WHERE am.company_id = ${c}.id AND am.user_id = ${u}) END`,
  };
}

export async function companyRole(userId, companyId) {
  const a = accessSql('c', '$2');
  const { rows } = await query(`SELECT c.*, ${a.role} AS role FROM companies c WHERE c.id = $1 AND ${a.where}`, [companyId, userId]);
  return rows[0] || null;
}

// Ce qu'un client peut faire sur son dossier : envoyer des documents et suivre
// leur traitement. Tout le reste (écritures, plan, états...) est réservé au cabinet.
const CLIENT_ALLOWED = [
  ['GET', /^\/api\/companies\/\d+\/(documents|stats)(\?|$)/],
  ['POST', /^\/api\/companies\/\d+\/documents(\?|$)/],
  ['POST', /^\/api\/companies\/\d+\/export\/xlsx$/],
];
export function clientAllowed(method, url) {
  return CLIENT_ALLOWED.some(([m, re]) => m === method && re.test(url));
}

// Vérifie que l'utilisateur a accès au dossier demandé.
export async function loadCompany(req, res, next) {
  const id = Number(req.params.companyId || req.body?.company_id || req.query.company_id);
  if (!id) return res.status(400).json({ error: 'Société manquante' });
  const company = await companyRole(req.user.id, id);
  if (!company) return res.status(404).json({ error: 'Société introuvable' });
  if (company.role === 'client' && !clientAllowed(req.method, req.originalUrl)) {
    return res.status(403).json({ error: 'Réservé au cabinet comptable' });
  }
  req.role = company.role;
  req.company = company;
  next();
}

// Droits d'un collaborateur du cabinet, donnés par l'administrateur (qui a tous les droits).
//  cabinet : page « Mon cabinet » — 'none', 'read' (équipe et activité) ou 'write'
//            (renommer, réglages de l'agent, créer des comptes et invitations de collaborateurs) ;
//  clients_create / clients_delete : créer / supprimer des dossiers clients ;
//  closure : clôturer et rouvrir les exercices.
export const PERMISSIONS = {
  cabinet: { label: 'Mon cabinet', values: ['none', 'read', 'write'], default: 'none' },
  clients_create: { label: 'Créer des dossiers clients', default: true },
  clients_delete: { label: 'Supprimer des dossiers clients', default: false },
  closure: { label: 'Clôturer / rouvrir les exercices', default: false },
};
export function cleanPerms(raw = {}) {
  const out = {};
  for (const [k, p] of Object.entries(PERMISSIONS)) {
    const v = raw?.[k];
    out[k] = p.values ? (p.values.includes(v) ? v : p.default) : (typeof v === 'boolean' ? v : p.default);
  }
  return out;
}
export function userPerms(user) {
  if (user.kind === 'client') return { cabinet: 'none', clients_create: false, clients_delete: false, closure: false };
  if (user.cabinet_role === 'admin' || !user.cabinet_id) return { cabinet: 'write', clients_create: true, clients_delete: true, closure: true };
  return cleanPerms(user.cabinet_perms);
}
const PERM_ERRORS = {
  cabinet: 'Accès à « Mon cabinet » non autorisé : demandez-le à un administrateur du cabinet.',
  clients_create: 'Création de dossiers clients non autorisée : demandez ce droit à un administrateur du cabinet.',
  clients_delete: 'Suppression de dossiers clients non autorisée : demandez ce droit à un administrateur du cabinet.',
  closure: 'Clôture et réouverture des exercices non autorisées : demandez ce droit à un administrateur du cabinet.',
};
// requirePerm('closure') ; requirePerm('cabinet', 'write') pour une valeur précise.
export function requirePerm(name, level = null) {
  return (req, res, next) => {
    const v = req.user?.perms?.[name];
    const ok = level ? (v === level || (level === 'read' && v === 'write')) : (v === true || (typeof v === 'string' && v !== 'none'));
    if (!ok) return res.status(403).json({ error: level === 'write' ? 'Modification de « Mon cabinet » non autorisée : vous avez un accès en lecture seule.' : PERM_ERRORS[name] });
    next();
  };
}

export function requireCabinet(req, res, next) {
  if (req.role === 'client') return res.status(403).json({ error: 'Réservé au cabinet comptable' });
  next();
}
