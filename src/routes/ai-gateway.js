// Côté éditeur (serveur cloud) : passerelle IA des cabinets qui ont installé EasyCompta.
// L'installation du cabinet appelle Claude ici avec sa licence (au lieu d'une clé API) ;
// la passerelle vérifie la licence, appelle Claude avec la clé de l'éditeur et compte la
// consommation par licence (visible sur /licences). La clé de l'éditeur ne quitte jamais
// ce serveur, et c'est l'éditeur qui choisit le modèle (coût maîtrisé).
import express, { Router } from 'express';
import { query } from '../db.js';
import { cloudLicense, bearer, licensePages } from './vendor.js';
import { requestPages } from '../ai/pages.js';

export const aiGateway = Router();

const UPSTREAM = () => (process.env.AI_GATEWAY_UPSTREAM || 'https://api.anthropic.com').replace(/\/+$/, '');
const VENDOR_MODEL = () => process.env.AI_GATEWAY_MODEL || process.env.AI_MODEL || 'claude-haiku-5-5';
const FORWARD = ['anthropic-version', 'anthropic-beta', 'content-type', 'accept']; // jamais x-ec-machine ni la licence

// Erreurs au format de l'API Claude : le SDK du cabinet les lit comme les vraies.
const fail = (res, status, message) =>
  res.status(status).json({ type: 'error', error: { type: status === 401 ? 'authentication_error' : status === 403 ? 'permission_error' : 'invalid_request_error', message } });

async function license(req, res, next) {
  if (!process.env.ANTHROPIC_API_KEY) return fail(res, 503, 'Passerelle IA non configurée chez l\'éditeur.');
  const r = await cloudLicense(bearer(req), 'ai', { machine: req.get('x-ec-machine') || '' });
  if (r.error) return fail(res, r.status, r.error);
  req.license = r.license;
  next();
}

function upstreamHeaders(req) {
  const h = { 'x-api-key': process.env.ANTHROPIC_API_KEY };
  for (const k of FORWARD) if (req.get(k)) h[k] = req.get(k);
  return h;
}

// Consommation lue dans la réponse (JSON ou flux SSE : message_start puis message_delta).
export function usageOf(text, streamed) {
  let input = 0;
  let output = 0;
  const add = (u) => {
    if (!u) return;
    input = Math.max(input, (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0));
    output = Math.max(output, u.output_tokens || 0);
  };
  if (!streamed) {
    try {
      add(JSON.parse(text).usage);
    } catch {
      /* réponse illisible : rien à compter */
    }
    return { input, output };
  }
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    try {
      const ev = JSON.parse(line.slice(5));
      add(ev.message?.usage);
      add(ev.usage);
    } catch {
      /* ligne partielle */
    }
  }
  return { input, output };
}

// Fiche du modèle (vérification au démarrage de l'installation) : toujours celui de l'éditeur.
aiGateway.get('/v1/models/:id', license, async (req, res) => {
  try {
    const r = await fetch(`${UPSTREAM()}/v1/models/${encodeURIComponent(VENDOR_MODEL())}`, { headers: upstreamHeaders(req), signal: AbortSignal.timeout(20000) });
    res.status(r.status).type(r.headers.get('content-type') || 'application/json').send(Buffer.from(await r.arrayBuffer()));
  } catch {
    fail(res, 502, 'Claude injoignable depuis le serveur de l\'éditeur.');
  }
});

aiGateway.post('/v1/messages', express.raw({ type: () => true, limit: '60mb' }), license, async (req, res) => {
  let body;
  try {
    body = JSON.parse(req.body.toString('utf8'));
  } catch {
    return fail(res, 400, 'Requête illisible.');
  }
  // Forfait de pages IA du mois : une fois atteint, plus aucun document n'est lu.
  const pages = await requestPages(body);
  if (pages) {
    const p = await licensePages(req.license.id);
    if (p?.exhausted) return fail(res, 402, `Forfait de pages IA atteint (${p.used} sur ${p.limit}${p.total ? '' : ' ce mois-ci'}) : contactez l'éditeur pour ajouter des pages.`);
  }
  // Modèle imposé par l'éditeur ; pas de repli serveur sur les modèles Haiku.
  body.model = VENDOR_MODEL();
  let beta = req.get('anthropic-beta') || '';
  if (/haiku/i.test(body.model) && body.fallbacks) {
    delete body.fallbacks;
    beta = beta.split(',').map((s) => s.trim()).filter((b) => b && !b.startsWith('server-side-fallback')).join(',');
  }
  const headers = upstreamHeaders(req);
  if (beta) headers['anthropic-beta'] = beta;
  else delete headers['anthropic-beta'];
  headers['content-type'] = 'application/json';

  let upstream;
  try {
    const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    upstream = await fetch(`${UPSTREAM()}/v1/messages${qs}`, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(15 * 60000) });
  } catch {
    return fail(res, 502, 'Claude injoignable depuis le serveur de l\'éditeur.');
  }
  const type = upstream.headers.get('content-type') || 'application/json';
  const streamed = type.includes('text/event-stream');
  res.status(upstream.status);
  res.setHeader('Content-Type', type);
  for (const k of ['request-id', 'retry-after']) if (upstream.headers.get(k)) res.setHeader(k, upstream.headers.get(k));
  const chunks = [];
  try {
    for await (const chunk of upstream.body) {
      chunks.push(chunk);
      res.write(chunk);
    }
  } catch {
    /* coupure côté Claude ou côté cabinet */
  }
  res.end();
  if (upstream.ok) {
    const { input, output } = usageOf(Buffer.concat(chunks).toString('utf8'), streamed);
    query('INSERT INTO license_ai_usage (license_id, model, input_tokens, output_tokens, pages) VALUES ($1, $2, $3, $4, $5)', [req.license.id, body.model, input, output, pages]).catch(
      (err) => console.error('[passerelle ia] comptage :', err.message)
    );
  }
});

aiGateway.use((req, res) => fail(res, 404, 'Route inconnue de la passerelle IA.'));
