// Version installée au cabinet : un dossier par client à côté des sauvegardes (.tar.gz, qui
// servent à restaurer), à ouvrir sans EasyCompta : balance, grand livre avec lettrage et écritures
// en Excel, états financiers et déclarations en PDF, et les documents. Chaque modification y est
// reportée d'elle-même, quelques secondes après.
//
// Le travail se fait dans un fil séparé (backup-files-worker.js). La base intégrée n'a qu'une
// connexion, dans ce fil-ci : on n'y fait que les petites lectures de READS, une à la fois, et
// quand personne n'attend une réponse de l'application.
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { query, onDataChange } from './db.js';
import { getSetting, setSetting, VERSION } from './local.js';

export const FILES_DIR = 'Clients';
const DELAY = Number(process.env.EC_FILES_DELAY_MS) || 20 * 1000; // après la dernière modification…
const MAX_DELAY = 3 * 60 * 1000; // …et au plus tard, pendant une longue saisie
const RETRY = 10 * 60 * 1000; // fichier ouvert dans Excel, disque externe débranché…

// --- Priorité aux utilisateurs --------------------------------------------------------
const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });
let inFlight = 0;
let lastRequest = 0;
let lastAction = 0; // dernière saisie (tout sauf une simple lecture)
export function trackActivity(req, res, next) {
  inFlight++;
  lastRequest = Date.now();
  if (req.method !== 'GET') lastAction = lastRequest;
  res.once('close', () => { inFlight--; lastRequest = Date.now(); });
  next();
}
/** Attend un creux : aucune demande en cours ni toute récente (2 secondes au plus, pour finir un jour). */
async function quiet() {
  await pause(10);
  for (let i = 0; i < 40 && (inFlight > 0 || Date.now() - lastRequest < 300); i++) await pause(50);
}

/** Attend que personne ne saisisse depuis 3 minutes (2 heures au plus). */
export async function idle() {
  for (const end = Date.now() + 2 * 3600 * 1000; Date.now() < end && Date.now() - lastAction < 3 * 60 * 1000;) await pause(15 * 1000);
}

// --- Lectures faites pour le fil séparé -------------------------------------------------
// Les lignes passent en JSON déjà fait par la base : rien à convertir dans ce fil.
const json = async (sql, params) => (await query(sql, params)).rows[0]?.j || null;
const TABLES = ['accounts', 'declarations', 'declaration_mappings', 'closed_years', 'immobilisations'];
const BATCH = 400;
const READS = {
  companies: async () => (await query('SELECT * FROM companies ORDER BY id')).rows,
  // Change dès qu'une ligne du client est ajoutée, modifiée (xmin) ou supprimée (nombre).
  async print(id) {
    const out = [];
    for (const t of ['companies', 'entries', 'documents', ...TABLES]) {
      const { rows } = await query(`SELECT count(*) || '.' || COALESCE(max(xmin::text::bigint), 0) AS p FROM ${t} WHERE ${t === 'companies' ? 'id' : 'company_id'} = $1`, [id]);
      out.push(rows[0].p);
      await quiet();
    }
    const { rows } = await query(
      `SELECT count(*) || '.' || COALESCE(max(xmin::text::bigint), 0) AS p FROM entry_lines WHERE entry_id IN (SELECT id FROM entries WHERE company_id = $1)`, [id]);
    return [...out, rows[0].p].join('|');
  },
  table: (t, id) => (TABLES.includes(t) ? json(`SELECT json_agg(t)::text AS j FROM ${t} t WHERE company_id = $1`, [id]) : null),
  async entries(id, after) {
    const { rows } = await query(
      `SELECT max(id) AS last, json_agg(t)::text AS entries FROM (SELECT * FROM entries WHERE company_id = $1 AND id > $2 ORDER BY id LIMIT ${BATCH}) t`, [id, after]);
    const { last, entries } = rows[0];
    if (!last) return { last: null };
    return { last, entries, lines: await json(
      `SELECT json_agg(l)::text AS j FROM entry_lines l WHERE entry_id = ANY (ARRAY(SELECT id FROM entries WHERE company_id = $1 AND id > $2 AND id <= $3))`, [id, after, last]) };
  },
  async documents(id, after) {
    const { rows } = await query(
      `SELECT id, doc_type, original_name, to_char(created_at, 'YYYY-MM') AS month, extract(epoch FROM created_at)::text AS at,
              json_build_object('invoice', json_build_object('supplier_name', extracted->'invoice'->>'supplier_name', 'customer_name', extracted->'invoice'->>'customer_name',
                'number', extracted->'invoice'->>'number'), 'bank', json_build_object('bank_name', extracted->'bank'->>'bank_name')) AS extracted
         FROM documents WHERE company_id = $1 AND id > $2 ORDER BY id LIMIT 200`, [id, after]);
    return rows;
  },
  pages: async (doc) => (await query('SELECT id, mime FROM document_pages WHERE document_id = $1 ORDER BY page_no', [doc])).rows,
  page: async (id) => (await query('SELECT data FROM document_pages WHERE id = $1', [id])).rows[0]?.data || null,
};

// --- Export ---------------------------------------------------------------------------
let worker = null;
let running = null;
let halted = false;
let checked = 0; // dernière vérification complète (fichiers effacés à la main)
let analyzed = 0;

/** Met à jour les dossiers des clients dans `root`. Un seul à la fois, l'un après l'autre. */
export function exportFiles(root, { full = Date.now() - checked > 24 * 3600 * 1000 } = {}) {
  const p = (running || Promise.resolve()).catch(() => {}).then(() => run(path.join(root, FILES_DIR), full));
  running = p;
  p.catch(() => {}).then(() => { if (running === p) running = null; });
  return p;
}

async function run(root, full) {
  if (halted) return { stopped: true, errors: 0 };
  let base = await getSetting('files_id');
  if (!base) { base = randomUUID(); await setSetting('files_id', base); }
  const reads = (await getSetting('files_reads')) || '';
  if (Date.now() - analyzed > 6 * 3600 * 1000) {
    // La base intégrée ne met jamais ses statistiques à jour seule : sans elles, certaines
    // lectures d'un gros dossier prennent des secondes au lieu de millisecondes.
    analyzed = Date.now();
    for (const t of ['companies', 'documents', 'entries', 'entry_lines', ...TABLES]) { await quiet(); await query(`ANALYZE ${t}`); }
  }
  const env = { ...process.env, EC_DATA_DIR: 'memory://' };
  delete env.DATABASE_URL;
  const w = new Worker(new URL('./backup-files-worker.js', import.meta.url), { env, workerData: { clients: { root, base, reads, version: VERSION, full } } });
  worker = w;
  try {
    const end = await new Promise((resolve, reject) => {
      w.on('error', reject);
      w.on('exit', () => reject(new Error('interrompu')));
      w.on('message', async (m) => {
        if (m.end) { resolve(m.end); return; }
        try {
          await quiet();
          if (halted) return;
          const data = await READS[m.what](...m.args);
          w.postMessage({ id: m.id, data });
        } catch (err) {
          w.postMessage({ id: m.id, error: err.message });
        }
      });
    });
    if (end.error) throw new Error(end.error);
    if (full && !end.stopped) checked = Date.now();
    if (end.done || end.errors) console.log(`[clients] ${root} : ${end.done || 0} dossier(s) mis à jour${end.errors ? `, ${end.errors} fichier(s) non écrit(s)` : ''}`);
    return end;
  } finally {
    if (worker === w) worker = null;
    w.removeAllListeners('exit');
    w.on('error', () => {});
    await w.terminate();
  }
}

/** Arrêt propre avant une restauration (la base va être remplacée). */
export async function stopFiles() {
  clearTimeout(timer);
  timer = null;
  while (running) {
    const p = running;
    worker?.postMessage({ stop: true });
    await Promise.race([p.catch(() => {}), pause(200)]);
  }
}

/** Fermeture d'EasyCompta : plus aucune lecture (la base se ferme). */
export function haltFiles() {
  halted = true;
  clearTimeout(timer);
  worker?.terminate();
}

// --- Suivi des modifications ------------------------------------------------------------
let folder = null;
let timer = null;
let first = 0;
export function filesChanged() {
  if (!folder || halted) return;
  first ||= Date.now();
  clearTimeout(timer);
  timer = setTimeout(update, Math.max(0, Math.min(DELAY, first + MAX_DELAY - Date.now())));
  timer.unref();
}
async function update() {
  first = 0;
  let again = false;
  try {
    again = (await exportFiles(await folder())).errors > 0;
  } catch (err) {
    again = true;
    if (!halted) console.warn('[clients] mise à jour remise à plus tard :', err.message);
  }
  if (again) setTimeout(filesChanged, RETRY).unref();
}

/** Suit les modifications ; getDir donne le dossier des sauvegardes. */
export function watchFiles(getDir) {
  folder = getDir;
  onDataChange(filesChanged);
  filesChanged();
}
