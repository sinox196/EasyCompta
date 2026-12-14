import express from 'express';
import cookieParser from 'cookie-parser';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate, query } from './db.js';
import { ensureAllPlans } from './accounting/plan.js';
import { accountsRouter } from './routes/accounts.js';
import { membersRouter } from './routes/members.js';
import { cabinetRouter } from './routes/cabinet.js';
import { agentRouter } from './routes/agent.js';
import { openingsRouter } from './routes/openings.js';
import { startWorker, fixForeignWithholding } from './worker.js';
import { aiConfigured, aiDescription, checkAI } from './ai/extract.js';
import { authRouter } from './routes/auth.js';
import { documentsRouter } from './routes/documents.js';
import { entriesRouter } from './routes/entries.js';
import { analyseRouter } from './routes/analyse.js';
import { vendorRouter } from './routes/vendor.js';
import { relayRouter } from './routes/relay.js';
import { localRouter } from './routes/local.js';
import { aiGateway } from './routes/ai-gateway.js';
import { LOCAL, loadLicense, licenseGuard } from './local.js';
import { startRelayClient } from './relay-client.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, '..', 'public');

const app = express();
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

// Version installée au cabinet : sans licence valide, lecture seule.
app.use(licenseGuard);
app.use('/api', localRouter);
// Éditeur : licences et relais des téléphones (avant les routes qui exigent une session).
app.use('/api', vendorRouter);
app.use('/api', relayRouter);
app.use('/api', authRouter);
app.use('/api', membersRouter);
app.use('/api', cabinetRouter);
app.use('/api', agentRouter);
app.use('/api', entriesRouter);
app.use('/api', documentsRouter);
app.use('/api', analyseRouter);
app.use('/api', accountsRouter);
app.use('/api', openingsRouter);
app.use('/api', (req, res) => res.status(404).json({ error: 'Route inconnue' }));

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
app.get('/{*splat}', (req, res) => res.sendFile(path.join(publicDir, 'index.html')));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error('[http]', err);
  res.status(500).json({ error: 'Erreur serveur' });
});

const port = Number(process.env.PORT || 3000);

async function main() {
  await migrate();
  await ensureAllPlans();
  await loadLicense();
  app.listen(port, () => console.log(`EasyCompta en ligne sur le port ${port}${LOCAL ? ' (version installée au cabinet)' : ''}`));
  if (process.env.WORKER_DISABLED !== '1') startWorker();
  startRelayClient();
  checkAI();
  fixForeignWithholding().catch((err) => console.error('[fx] retenues :', err.message));
}

main().catch((err) => {
  console.error('Démarrage impossible :', err);
  process.exit(1);
});
