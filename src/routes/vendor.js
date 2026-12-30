// Côté éditeur (serveur cloud) : licences de la version installée au cabinet.
// Page /licences, protégée par la clé SUPPORT_KEY du serveur (comme /support).
import { Router } from 'express';
import crypto from 'node:crypto';
import { query } from '../db.js';
import bcrypt from 'bcryptjs';
import { signLicense, verifyLicense, canSign, LicenseError } from '../license.js';
import { costOf } from '../ai/pricing.js';
import { latestInstaller } from '../release.js';
import { createAccount } from './auth.js';
import { planOf, demoPlan } from '../../public/packs.js';

export const vendorRouter = Router();

const fails = new Map();
const digest = (v) => crypto.createHash('sha256').update(String(v)).digest();

function requireSupportKey(req, res, next) {
  const key = process.env.SUPPORT_KEY || '';
  if (key.length < 12) return res.status(404).json({ error: 'Gestion des licences non activée (variable SUPPORT_KEY absente sur le serveur).' });
  const now = Date.now();
  const f = fails.get(req.ip);
  if (f && f.n >= 5 && now - f.at < 15 * 60 * 1000) return res.status(429).json({ error: 'Trop d\'essais : réessayez dans 15 minutes.' });
  if (!crypto.timingSafeEqual(digest(req.get('x-support-key') || ''), digest(key))) {
    fails.set(req.ip, { n: (f && now - f.at < 15 * 60 * 1000 ? f.n : 0) + 1, at: now });
    return res.status(403).json({ error: 'Clé support incorrecte' });
  }
  fails.delete(req.ip);
  next();
}

const isoDay = (d) => d.toISOString().slice(0, 10);
function addMonths(day, months) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + months);
  d.setUTCDate(d.getUTCDate() - 1); // 12 mois à partir du 15/01 : jusqu'au 14/01
  return isoDay(d);
}

// La licence porte le compte administrateur du cabinet (email + empreinte du mot de passe
// initial) : l'installation crée ce compte toute seule. Nombre d'utilisateurs illimité.
function sign(row) {
  return signLicense({
    id: row.id, cabinet: row.cabinet, email: row.email, issued: isoDay(new Date(row.issued)),
    expires: typeof row.expires === 'string' ? row.expires : isoDay(new Date(row.expires)), ai: row.ai, relay: row.relay,
    ...(row.admin_password && row.email ? { admin: { email: row.email, hash: bcrypt.hashSync(row.admin_password, 10) } } : {}),
  });
}

// Mot de passe initial lisible (sans 0/O, 1/l/I), à changer après la première connexion.
function newPassword() {
  const chars = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const b = crypto.randomBytes(12);
  return Array.from(b, (x) => chars[x % chars.length]).join('').replace(/(.{4})(?=.)/g, '$1-');
}

// Pages IA comprises par mois : nombre entier, ou null (vide) = sans limite.
function pagesOf(v) {
  if (v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 1000000) throw Object.assign(new Error('Pages IA par mois : un nombre entier, ou vide pour « sans limite ».'), { status: 400 });
  return n;
}
const planName = (v) => (planOf(v) || v === 'Sur mesure' ? v : '');

// Pages lues ce mois-ci ; compte démo : depuis le début.
const USED_SQL = `(SELECT COALESCE(sum(u.pages), 0)::int FROM license_ai_usage u WHERE u.license_id = l.id AND (l.plan = '${demoPlan.name}' OR u.at >= date_trunc('month', now())))`;
const EXTRA_SQL = `(CASE WHEN l.ai_extra_month = to_char(now(), 'YYYY-MM') THEN l.ai_extra ELSE 0 END)`;

/** Forfait de pages IA d'une licence, ce mois-ci (compte démo : au total) : pages comprises,
 *  ajoutées et déjà lues ; `companies` : nombre de dossiers permis (compte démo). */
export async function licensePages(id) {
  const { rows } = await query(
    `SELECT l.plan, l.ai_pages AS quota, ${EXTRA_SQL} AS extra, ${USED_SQL} AS used, to_char(now(), 'YYYY-MM') AS month FROM licenses l WHERE l.id = $1`, [id]
  );
  const p = rows[0];
  if (!p) return null;
  const limit = p.quota === null ? null : p.quota + p.extra;
  const demo = p.plan === demoPlan.name;
  return { ...p, limit, exhausted: limit !== null && p.used >= limit, total: demo, companies: demo ? demoPlan.companies : null };
}

const LIST_SQL = `
  SELECT l.id, l.cabinet, l.email, l.notes, l.admin_password, to_char(l.issued, 'YYYY-MM-DD') AS issued, to_char(l.expires, 'YYYY-MM-DD') AS expires,
         l.ai, l.relay, l.token, l.revoked_at, l.created_at, l.last_seen_at, l.instance_version,
         l.machine_name, l.activated_at, l.plan, l.ai_pages, ${EXTRA_SQL} AS ai_extra, ${USED_SQL} AS ia_pages_mois,
         jsonb_array_length(l.directory) AS dossiers,
         (SELECT count(*)::int FROM relay_devices d WHERE d.license_id = l.id) AS telephones,
         (SELECT count(*)::int FROM relay_inbox i WHERE i.license_id = l.id AND i.fetched_at IS NULL) AS en_attente,
         (SELECT count(*)::int FROM license_ai_usage u WHERE u.license_id = l.id AND u.at >= date_trunc('month', now())) AS ia_appels_mois,
         (SELECT COALESCE(sum(u.input_tokens), 0)::bigint FROM license_ai_usage u WHERE u.license_id = l.id AND u.at >= date_trunc('month', now())) AS ia_entree_mois,
         (SELECT COALESCE(sum(u.output_tokens), 0)::bigint FROM license_ai_usage u WHERE u.license_id = l.id AND u.at >= date_trunc('month', now())) AS ia_sortie_mois
    FROM licenses l`;

// Coût de la lecture IA (prix public du modèle) : ce mois et le mois dernier, par licence.
async function aiCosts() {
  const { rows } = await query(
    `SELECT license_id, model, input_tokens > 100000 AS big, at >= date_trunc('month', now()) AS current,
            sum(input_tokens)::bigint AS input, sum(output_tokens)::bigint AS output
       FROM license_ai_usage WHERE at >= date_trunc('month', now()) - interval '1 month'
      GROUP BY 1, 2, 3, 4`
  );
  const by = {};
  const total = { month: 0, last_month: 0 };
  for (const r of rows) {
    const c = costOf(r.model, r.input, r.output, { big: r.big }) ?? 0;
    const k = r.current ? 'month' : 'last_month';
    by[r.license_id] ??= { month: 0, last_month: 0 };
    by[r.license_id][k] += c;
    total[k] += c;
  }
  return { by, total };
}

// --- Demandes de licence (formulaire public de /decouvrir) ---------------------------
const PLANS = ['Starter', 'Pro', 'Business', 'Premium', 'Sur devis'];
const POLICY = /^\d{4}-\d{2}-\d{2}$/; // version de la politique affichée (public/decouvrir.html)
const requestHits = new Map();
const clip = (v, n) => String(v ?? '').trim().slice(0, n);
vendorRouter.post('/public/license-requests', async (req, res) => {
  if (process.env.EC_MODE === 'local') return res.status(404).json({ error: 'Route inconnue' });
  const b = req.body || {};
  if (b.website) return res.json({ ok: true }); // champ piège : robots
  const now = Date.now();
  const hits = (requestHits.get(req.ip) || []).filter((t) => now - t < 60 * 60 * 1000);
  if (hits.length >= 5) return res.status(429).json({ error: 'Trop de demandes envoyées : réessayez dans une heure.' });
  const row = {
    cabinet: clip(b.cabinet, 160), name: clip(b.name, 120), email: clip(b.email, 160).toLowerCase(),
    phone: clip(b.phone, 40), city: clip(b.city, 80), plan: PLANS.includes(b.plan) ? b.plan : '',
    users: Number.isInteger(Number(b.users)) && Number(b.users) > 0 && Number(b.users) < 10000 ? Number(b.users) : null,
    message: clip(b.message, 2000),
  };
  if (!row.cabinet) return res.status(400).json({ error: 'Indiquez le nom du cabinet.' });
  if (!/^\S+@\S+\.\S+$/.test(row.email)) return res.status(400).json({ error: 'Adresse e-mail invalide.' });
  if (!/^[+\d][\d\s.-]{6,}$/.test(row.phone)) return res.status(400).json({ error: 'Numéro de téléphone invalide.' });
  if (!POLICY.test(b.consent || '')) return res.status(400).json({ error: 'Acceptez la politique de protection des données pour envoyer la demande.' });
  hits.push(now);
  requestHits.set(req.ip, hits);
  await query(
    `INSERT INTO license_requests (cabinet, name, email, phone, city, plan, users, message, consent_version, consent_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now())`,
    [row.cabinet, row.name, row.email, row.phone, row.city, row.plan, row.users, row.message, b.consent]
  );
  console.log(`[licences] nouvelle demande de licence (${row.plan || 'forfait non précisé'})`);
  res.json({ ok: true });
});
vendorRouter.get('/vendor/license-requests', requireSupportKey, async (req, res) => {
  const { rows } = await query(`SELECT * FROM license_requests ORDER BY (status = 'new') DESC, created_at DESC LIMIT 200`);
  res.json({ requests: rows });
});
vendorRouter.post('/vendor/license-requests/:id', requireSupportKey, async (req, res) => {
  const status = req.body?.status === 'done' ? 'done' : 'new';
  await query(`UPDATE license_requests SET status = $2 WHERE id = $1`, [Number(req.params.id) || 0, status]);
  res.json({ ok: true });
});

vendorRouter.get('/vendor/licenses', requireSupportKey, async (req, res) => {
  const { rows } = await query(`${LIST_SQL} ORDER BY l.created_at DESC`);
  const { by, total } = await aiCosts();
  const licenses = rows.map((l) => ({ ...l, ia_cout_mois: by[l.id]?.month || 0, ia_cout_mois_dernier: by[l.id]?.last_month || 0 }));
  res.json({ can_sign: canSign(), licenses, ia_cout: total, latest_version: latestInstaller()?.version || null });
});

vendorRouter.post('/vendor/licenses', requireSupportKey, async (req, res) => {
  const cabinet = String(req.body?.cabinet || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const email = String(req.body?.email || '').trim().toLowerCase().slice(0, 200);
  const months = Math.round(Number(req.body?.months) || 12);
  if (!cabinet) return res.status(400).json({ error: 'Nom du cabinet obligatoire' });
  if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Email de connexion de l\'administrateur du cabinet obligatoire' });
  if (months < 1 || months > 60) return res.status(400).json({ error: 'Durée : de 1 à 60 mois' });
  const row = {
    id: `LIC-${crypto.randomBytes(4).toString('hex').toUpperCase()}`, cabinet, email, admin_password: newPassword(),
    issued: isoDay(new Date()), ai: req.body?.ai !== false, relay: req.body?.relay !== false,
    plan: planName(req.body?.plan),
  };
  try {
    row.ai_pages = req.body?.ai_pages === undefined ? planOf(row.plan)?.pages ?? null : pagesOf(req.body.ai_pages);
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  row.expires = addMonths(row.issued, months);
  try {
    row.token = sign(row);
  } catch (e) {
    if (e instanceof LicenseError) return res.status(503).json({ error: e.message });
    throw e;
  }
  await query(
    `INSERT INTO licenses (id, cabinet, email, notes, issued, expires, ai, relay, token, admin_password, plan, ai_pages)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [row.id, cabinet, email, String(req.body?.notes || '').slice(0, 1000), row.issued, row.expires, row.ai, row.relay, row.token, row.admin_password, row.plan, row.ai_pages]
  );
  const { rows } = await query(`${LIST_SQL} WHERE l.id = $1`, [row.id]);
  res.json({ license: rows[0] });
});

// Renouvellement : prolongée de N mois à partir de la fin actuelle (ou d'aujourd'hui si
// elle est déjà expirée). Nouveau jeton à envoyer au cabinet.
vendorRouter.post('/vendor/licenses/:id/renew', requireSupportKey, async (req, res) => {
  const months = Math.round(Number(req.body?.months) || 12);
  if (months < 1 || months > 60) return res.status(400).json({ error: 'Durée : de 1 à 60 mois' });
  const { rows: found } = await query(`SELECT *, to_char(expires, 'YYYY-MM-DD') AS exp FROM licenses WHERE id = $1`, [req.params.id]);
  const lic = found[0];
  if (!lic) return res.status(404).json({ error: 'Licence introuvable' });
  const today = isoDay(new Date());
  const from = lic.exp >= today ? isoDay(new Date(new Date(`${lic.exp}T00:00:00Z`).getTime() + 86400000)) : today;
  const row = { ...lic, issued: today, expires: addMonths(from, months), ai: req.body?.ai ?? lic.ai, relay: req.body?.relay ?? lic.relay };
  row.token = sign(row);
  await query(`UPDATE licenses SET expires = $2, token = $3, ai = $4, relay = $5, revoked_at = NULL WHERE id = $1`, [lic.id, row.expires, row.token, row.ai, row.relay]);
  const { rows } = await query(`${LIST_SQL} WHERE l.id = $1`, [lic.id]);
  res.json({ license: rows[0] });
});

vendorRouter.post('/vendor/licenses/:id/revoke', requireSupportKey, async (req, res) => {
  const { rowCount } = await query(`UPDATE licenses SET revoked_at = CASE WHEN $2 THEN now() ELSE NULL END WHERE id = $1`, [req.params.id, req.body?.revoked !== false]);
  if (!rowCount) return res.status(404).json({ error: 'Licence introuvable' });
  res.json({ ok: true });
});

// Suppression définitive : l'installation du cabinet est refusée à sa prochaine vérification
// (consultation seule), ses téléphones et documents en attente sont effacés ici.
vendorRouter.delete('/vendor/licenses/:id', requireSupportKey, async (req, res) => {
  const { rowCount } = await query('DELETE FROM licenses WHERE id = $1', [req.params.id]);
  if (!rowCount) return res.status(404).json({ error: 'Licence introuvable' });
  console.log(`[licences] ${req.params.id} supprimée`);
  res.json({ ok: true });
});

/** Anciennes licences avec un nombre d'utilisateurs : clé refaite sans limite, reprise toute
 *  seule par l'installation du cabinet à sa prochaine vérification. */
export async function liftSeatLimits() {
  if (process.env.EC_MODE === 'local' || !canSign()) return;
  const { rows } = await query(`SELECT *, to_char(issued, 'YYYY-MM-DD') AS iss, to_char(expires, 'YYYY-MM-DD') AS exp FROM licenses WHERE seats > 0`);
  for (const l of rows) {
    await query('UPDATE licenses SET seats = 0, token = $2 WHERE id = $1 AND token = $3', [l.id, sign({ ...l, issued: l.iss, expires: l.exp }), l.token]);
  }
  if (rows.length) console.log(`[licences] ${rows.length} licence(s) sans limite d'utilisateurs`);
}

// Ancienne licence sans compte administrateur : identifiant créé maintenant (nouvelle clé,
// reprise par l'installation à sa prochaine vérification ; compte créé s'il n'y en a aucun).
vendorRouter.post('/vendor/licenses/:id/admin', requireSupportKey, async (req, res) => {
  const { rows: found } = await query(`SELECT *, to_char(issued, 'YYYY-MM-DD') AS iss, to_char(expires, 'YYYY-MM-DD') AS exp FROM licenses WHERE id = $1`, [req.params.id]);
  const lic = found[0];
  if (!lic) return res.status(404).json({ error: 'Licence introuvable' });
  const email = String(req.body?.email || lic.email || '').trim().toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Email de connexion obligatoire' });
  const admin_password = lic.admin_password || newPassword();
  const token = sign({ ...lic, email, issued: lic.iss, expires: lic.exp, admin_password });
  await query(`UPDATE licenses SET email = $2, admin_password = $3, token = $4 WHERE id = $1`, [lic.id, email, admin_password, token]);
  const { rows } = await query(`${LIST_SQL} WHERE l.id = $1`, [lic.id]);
  res.json({ license: rows[0] });
});

// Site en ligne : nouveau cabinet et son compte administrateur (plus d'inscription libre).
vendorRouter.post('/vendor/web-accounts', requireSupportKey, async (req, res) => {
  const password = newPassword();
  try {
    const user = await createAccount({ email: req.body?.email, name: req.body?.name, password, cabinetName: req.body?.cabinet });
    res.json({ user, password });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    throw err;
  }
});

// Changement d'ordinateur (panne, nouveau PC) : la clé pourra être activée une nouvelle fois.
vendorRouter.post('/vendor/licenses/:id/release', requireSupportKey, async (req, res) => {
  const { rowCount } = await query(`UPDATE licenses SET machine_id = NULL, machine_name = NULL, activated_at = NULL WHERE id = $1`, [req.params.id]);
  if (!rowCount) return res.status(404).json({ error: 'Licence introuvable' });
  res.json({ ok: true });
});

// Activation par l'installation du cabinet (installateur ou page Licence) : une seule fois,
// sur un seul ordinateur. Réinstaller sur le même ordinateur reste possible.
const activations = new Map();
vendorRouter.post('/licenses/activate', async (req, res) => {
  const now = Date.now();
  const a = activations.get(req.ip);
  if (a && a.n >= 20 && now - a.at < 15 * 60 * 1000) return res.status(429).json({ error: 'Trop d\'essais : réessayez dans 15 minutes.' });
  activations.set(req.ip, { n: (a && now - a.at < 15 * 60 * 1000 ? a.n : 0) + 1, at: a && now - a.at < 15 * 60 * 1000 ? a.at : now });
  const machine = String(req.body?.machine_id || '').replace(/[^0-9a-f]/gi, '').slice(0, 64);
  if (machine.length < 16) return res.status(400).json({ error: 'Ordinateur non identifié.' });
  const r = await cloudLicense(String(req.body?.token || '').replace(/\s+/g, ''), null, { allowExpired: true });
  if (r.error) return res.status(r.status).json({ error: r.error });
  const { rows } = await query(
    `UPDATE licenses SET machine_id = $2, machine_name = $3, activated_at = COALESCE(activated_at, now())
      WHERE id = $1 AND (machine_id IS NULL OR machine_id = $2) RETURNING id`,
    [r.license.id, machine, String(req.body?.machine_name || '').slice(0, 100)]
  );
  if (!rows[0]) {
    const { rows: cur } = await query(`SELECT machine_name, to_char(activated_at, 'DD/MM/YYYY') AS le FROM licenses WHERE id = $1`, [r.license.id]);
    return res.status(409).json({
      error: `Cette clé de licence a déjà été activée sur un autre ordinateur${cur[0]?.machine_name ? ` (${cur[0].machine_name}, le ${cur[0].le})` : ''}. Une clé ne s'active qu'une seule fois : contactez l'éditeur pour la transférer.`,
    });
  }
  res.json({ ok: true, token: r.license.token, license: { id: r.license.id, cabinet: r.license.cabinet, expires: r.license.expires, ai: r.license.ai, relay: r.license.relay } });
});

// Notes, ou nombre d'utilisateurs : nouvelle clé signée, reprise automatiquement par
// l'installation du cabinet à sa prochaine vérification (toutes les 10 minutes).
vendorRouter.put('/vendor/licenses/:id', requireSupportKey, async (req, res) => {
  const { rows: found } = await query(`SELECT *, to_char(issued, 'YYYY-MM-DD') AS iss, to_char(expires, 'YYYY-MM-DD') AS exp FROM licenses WHERE id = $1`, [req.params.id]);
  const lic = found[0];
  if (!lic) return res.status(404).json({ error: 'Licence introuvable' });
  if (req.body?.notes !== undefined) await query(`UPDATE licenses SET notes = $2 WHERE id = $1`, [lic.id, String(req.body.notes || '').slice(0, 1000)]);
  // Forfait et pages IA : appliqués tout de suite par la passerelle, sans nouvelle clé.
  try {
    if (req.body?.plan !== undefined) await query('UPDATE licenses SET plan = $2 WHERE id = $1', [lic.id, planName(req.body.plan)]);
    if (req.body?.ai_pages !== undefined) await query('UPDATE licenses SET ai_pages = $2 WHERE id = $1', [lic.id, pagesOf(req.body.ai_pages)]);
    if (req.body?.ai_extra !== undefined) {
      await query(`UPDATE licenses SET ai_extra = $2, ai_extra_month = to_char(now(), 'YYYY-MM') WHERE id = $1`, [lic.id, pagesOf(req.body.ai_extra) ?? 0]);
    }
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message });
    throw e;
  }
  const { rows } = await query(`${LIST_SQL} WHERE l.id = $1`, [lic.id]);
  res.json({ ok: true, license: rows[0] });
});

/**
 * Installation d'un cabinet qui appelle le serveur de l'éditeur (passerelle IA, relais) :
 * jeton signé, connu ici, ni révoqué ni expiré, avec l'option demandée.
 * @returns {Promise<{license:object}|{status:number, error:string}>}
 */
// allowExpired : clé expirée mais licence renouvelée depuis → la vérification renvoie la
// nouvelle clé (renouvellement sans recopier la clé au cabinet).
// machine : identifiant envoyé par l'installation (en-tête x-ec-machine) ; undefined pour
// les appels qui ne viennent pas de l'installation (téléphones).
export async function cloudLicense(token, feature = null, { allowExpired = false, machine } = {}) {
  const v = verifyLicense(token);
  if (!v.ok && !(allowExpired && v.status === 'expired')) return { status: v.status === 'expired' ? 402 : 401, error: v.message };
  const { rows } = await query(`SELECT id, cabinet, ai, relay, revoked_at, token, machine_id, to_char(expires, 'YYYY-MM-DD') AS expires FROM licenses WHERE id = $1`, [v.license.id]);
  const lic = rows[0];
  if (!lic) return { status: 401, error: 'Licence inconnue de l\'éditeur.' };
  if (lic.revoked_at) return { status: 403, error: 'Licence suspendue par l\'éditeur : contactez-le.' };
  if (machine !== undefined) {
    if (!lic.machine_id) return { status: 403, error: 'Licence non activée : saisissez la clé dans EasyCompta pour l\'activer sur cet ordinateur.' };
    if (lic.machine_id !== machine) return { status: 403, error: 'Cette licence est activée sur un autre ordinateur.' };
  }
  if (lic.expires < isoDay(new Date())) return { status: 402, error: `Licence expirée le ${lic.expires} : renouvelez-la auprès de l'éditeur.` };
  if (feature && !lic[feature]) {
    return { status: 403, error: feature === 'ai' ? 'Lecture IA non comprise dans la licence.' : 'Relais mobile non compris dans la licence.' };
  }
  return { license: { ...lic, payload: v.license } };
}

export const bearer = (req) => (req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim() || req.get('x-api-key') || '';
