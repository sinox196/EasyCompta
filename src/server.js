import express from 'express';
import cookieParser from 'cookie-parser';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { migrate, query, closeDb, DATA_DIR } from './db.js';
import { ensureAllPlans } from './accounting/plan.js';
import { accountsRouter } from './routes/accounts.js';
import { workspaceRouter } from './routes/workspace.js';
import { membersRouter } from './routes/members.js';
import { cabinetRouter } from './routes/cabinet.js';
import { agentRouter } from './routes/agent.js';
import { openingsRouter } from './routes/openings.js';
import { ledgerImportRouter } from './routes/ledger-import.js';
import { startWorker, fixForeignWithholding, relettrerTout } from './worker.js';
import { aiConfigured, aiDescription, checkAI } from './ai/extract.js';
import { authRouter, createPasswordReset } from './routes/auth.js';
import { documentsRouter } from './routes/documents.js';
import { entriesRouter } from './routes/entries.js';
import { declarationRouter } from './routes/declaration.js';
import { analyseRouter } from './routes/analyse.js';
import { vendorRouter, liftSeatLimits } from './routes/vendor.js';
import { relayRouter } from './routes/relay.js';
import { localRouter } from './routes/local.js';
import { aiGateway } from './routes/ai-gateway.js';
import { latestInstaller } from './release.js';
import { finishUpdate } from './update.js';
import { lockDataDir } from './lock.js';
import { LOCAL, loadLicense, licenseGuard, licenseOk, ensureLicenseAdmin } from './local.js';
import { startRelayClient, importInstallerLicense } from './relay-client.js';
import * as syncDb from './db.js';
import { machineId } from './machine.js';
import { createService } from './sync/service.js';
import { syncRouter } from './sync/routes.js';
import { startBackups } from './backup.js';
import { haltFiles, trackActivity } from './backup-files.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, '..', 'public');

const app = express();
if (DATA_DIR) app.use(trackActivity);
app.set('trust proxy', 1);
app.disable('x-powered-by');
// Passerelle IA des installations au cabinet : corps relayé tel quel (avant le JSON).
app.use('/ai-gateway', aiGateway);
// Les exports Excel envoient le tableau affiché (grand livre complet) : limite plus large.
const jsonSmall = express.json({ limit: '2mb' });
const jsonLarge = express.json({ limit: '30mb' });
app.use((req, res, next) => (/^\/api\/companies\/\d+\/export\/xlsx$/.test(req.path) ? jsonLarge : jsonSmall)(req, res, next));
app.use(cookieParser());

app.get('/api/health', async (req, res) => {
  try {
    await query('SELECT 1');
    res.json({ ok: true, ai: aiConfigured(), provider: aiDescription(), mode: LOCAL ? 'local' : 'cloud' });
  } catch (err) {
    res.status(503).json({ ok: false, error: 'database' });
  }
});

// Arrêt propre demandé par le lanceur (même ordinateur, clé du dossier de données).
let shutdownKey = null;
if (DATA_DIR) {
  // Avant toute écriture dans le dossier : un double démarrage s'arrête ici, sans toucher à la
  // base ni à la clé d'arrêt de l'EasyCompta déjà ouvert.
  try {
    await lockDataDir(DATA_DIR);
  } catch (err) {
    if (err.code !== 'DEJA_OUVERT') throw err;
    console.log(`${err.message}. Ce second démarrage est ignoré.`);
    process.exit(0);
  }
  shutdownKey = crypto.randomBytes(24).toString('hex');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(`${DATA_DIR}/.arret`, shutdownKey);
  fs.writeFileSync(`${DATA_DIR}/server.pid`, String(process.pid));
}
app.post('/api/local/shutdown', (req, res) => {
  const ok = shutdownKey && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) && req.get('x-ec-arret') === shutdownKey;
  if (!ok) return res.status(403).json({ error: 'Interdit' });
  res.json({ ok: true });
  setTimeout(() => stop('lanceur'), 100);
});
// Mot de passe administrateur oublié (version installée) : le raccourci « Mot de passe
// administrateur oublié » du menu Démarrer prouve qu'il tourne sur cet ordinateur (clé du
// dossier de données) et reçoit un ticket de 15 minutes, à usage unique, pour la page
// /recuperation : elle crée le lien de réinitialisation d'un compte du cabinet.
const recoveryTickets = new Map();
const ticketOf = (t) => {
  const exp = recoveryTickets.get(String(t || ''));
  if (exp && exp > Date.now()) return true;
  recoveryTickets.delete(String(t || ''));
  return false;
};
app.post('/api/local/recovery', (req, res) => {
  const ok = shutdownKey && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) && req.get('x-ec-arret') === shutdownKey;
  if (!ok) return res.status(403).json({ error: 'Interdit' });
  const ticket = crypto.randomBytes(24).toString('base64url');
  recoveryTickets.set(ticket, Date.now() + 15 * 60 * 1000);
  console.log('[recuperation] ticket créé depuis le raccourci du menu Démarrer');
  res.json({ ticket });
});
app.get('/api/local/recovery/:ticket', async (req, res) => {
  if (!ticketOf(req.params.ticket)) return res.status(403).json({ error: 'Lien expiré : relancez « Mot de passe administrateur oublié » depuis le menu Démarrer de l\'ordinateur où EasyCompta est installé.' });
  const { rows } = await query(
    `SELECT id, email, name, cabinet_role FROM users WHERE kind IS DISTINCT FROM 'client' AND cabinet_id IS NOT NULL
      ORDER BY cabinet_role = 'admin' DESC, created_at`
  );
  res.json({ users: rows });
});
app.post('/api/local/recovery/:ticket', express.json(), async (req, res) => {
  if (!ticketOf(req.params.ticket)) return res.status(403).json({ error: 'Lien expiré : relancez « Mot de passe administrateur oublié » depuis le menu Démarrer de l\'ordinateur où EasyCompta est installé.' });
  const { rows } = await query(
    `SELECT id, email, name FROM users WHERE id = $1 AND kind IS DISTINCT FROM 'client' AND cabinet_id IS NOT NULL`,
    [Number(req.body?.user_id) || 0]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Compte introuvable' });
  recoveryTickets.delete(req.params.ticket);
  const link = await createPasswordReset(rows[0].id, { req });
  console.log(`[recuperation] lien de réinitialisation créé pour ${rows[0].email}`);
  res.json({ ...link, user: rows[0] });
});
// Version installée au cabinet : sans licence valide, lecture seule.
app.use(licenseGuard);
const sync = LOCAL && DATA_DIR ? createService({db:syncDb, machine:machineId(), licensed:licenseOk}) : null;
app.locals.sync = sync;
if (sync) app.use('/api/sync',syncRouter(sync));
app.use('/api', localRouter);
// Éditeur : licences et relais des téléphones (avant les routes qui exigent une session).
app.use('/api', vendorRouter);
app.use('/api', relayRouter);
app.use('/api', authRouter);
app.use('/api', workspaceRouter);
app.use('/api', membersRouter);
app.use('/api', cabinetRouter);
app.use('/api', agentRouter);
app.use('/api', entriesRouter);
app.use('/api', declarationRouter);
app.use('/api', documentsRouter);
app.use('/api', analyseRouter);
app.use('/api', accountsRouter);
app.use('/api', openingsRouter);
app.use('/api', ledgerImportRouter);
app.use('/api', (req, res) => res.status(404).json({ error: 'Route inconnue' }));

// Domaine public (PUBLIC_URL, ex. easycompta.org) : l'accueil montre la page de présentation aux
// visiteurs. Une personne connectée ouvre l'application ; la connexion est sur /connexion.
const siteHost = !LOCAL && URL.canParse(process.env.PUBLIC_URL || '') ? new URL(process.env.PUBLIC_URL).hostname : '';
app.get('/', (req, res, next) => {
  if (!siteHost || req.hostname !== siteHost || req.cookies?.ec_session || Object.keys(req.query).some((k) => ['embed', 'company'].includes(k))) return next();
  res.set('Cache-Control', 'no-store').sendFile(path.join(publicDir, 'decouvrir.html'));
});

app.use(
  express.static(publicDir, {
    extensions: ['html'],
    setHeaders: (res, file) => {
      if (file.endsWith('sw.js')) res.setHeader('Cache-Control', 'no-cache');
    },
  })
);
app.get('/scan', (req, res) => res.sendFile(path.join(publicDir, 'scan.html')));
app.get('/relais', (req, res) => res.sendFile(path.join(publicDir, 'relais.html')));
// Installateur Windows à télécharger (serveur de l'éditeur) : /telecharger
if (!LOCAL) {
  app.get('/telecharger', (req, res) => {
    const last = latestInstaller();
    return last ? res.download(last.file) : res.status(404).send('Installateur indisponible');
  });
}
app.get('/{*splat}', (req, res) => res.sendFile(path.join(publicDir, 'index.html')));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  // Exercice clôturé (refus de la base) : message clair, pas une erreur serveur.
  if (err?.code === 'P0001' && /^Local Sync/.test(err.message)) return res.status(409).json({error:err.message});
  if (err?.code === 'P0001' && /^Exercice \d{4} clôturé/.test(err.message || '')) return res.status(409).json({ error: err.message });
  console.error('[http]', err);
  res.status(500).json({ error: 'Erreur serveur' });
});

const port = Number(process.env.PORT || 3000);

async function main() {
  await migrate();
  await ensureAllPlans();
  await loadLicense();
  await liftSeatLimits().catch((err) => console.warn('[licences] limite d\'utilisateurs :', err.message));
  await importInstallerLicense().catch((err) => console.warn('[licence] clé de l\'installateur :', err.message));
  await ensureLicenseAdmin().catch((err) => console.warn('[licence] compte administrateur :', err.message));
  if (sync) await sync.init().catch(err => console.warn('[sync] démarrage suspendu',err.code || err.name));
  // Express transmet aussi l'échec (port occupé) à cette fonction.
  await new Promise((resolve, reject) => app.listen(port, (err) => (err ? reject(err) : resolve())));
  console.log(`EasyCompta en ligne sur le port ${port}${LOCAL ? ' (version installée au cabinet)' : ''}`);
  if (process.env.WORKER_DISABLED !== '1') startWorker();
  startRelayClient();
  startBackups();
  finishUpdate().catch((err) => console.error('[mise à jour] :', err.message));
  checkAI();
  fixForeignWithholding().catch((err) => console.error('[fx] retenues :', err.message));
  relettrerTout().catch((err) => console.error('[lettrage] :', err.message));
}

// Base intégrée : fermeture propre avant de quitter (aucune écriture perdue).
let stopping = false;
async function stop(reason) {
  if (stopping) return;
  stopping = true;
  console.log(`Arrêt d'EasyCompta (${reason})`);
  const t = setTimeout(() => process.exit(0), 10000);
  haltFiles();
  try {
    sync?.stop();
    await closeDb();
  } finally {
    clearTimeout(t);
    if (DATA_DIR) fs.rmSync(`${DATA_DIR}/server.pid`, { force: true });
    process.exit(0);
  }
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) process.on(sig, () => stop(sig));

main().catch(async (err) => {
  console.error('Démarrage impossible :', err);
  await closeDb().catch(() => {});
  process.exit(1);
});
