// Version installée au cabinet : à côté des sauvegardes (.tar.gz, qui servent à restaurer), un
// dossier « Excel et PDF » qui s'ouvre sans EasyCompta. Par société : balance, grand livre avec
// lettrage et écritures en Excel, états financiers et déclarations en PDF, et les documents.
// Un seul dossier, tenu à jour : seuls les exercices et documents qui ont changé sont refaits.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { query } from './db.js';
import { getSetting, setSetting, VERSION } from './local.js';
import { yearTables } from './routes/entries.js';
import { financialData } from './routes/analyse.js';
import { declarationOf, DECLARABLE } from './routes/declaration.js';
import { DOC_TYPES } from './accounting/plan-comptable.js';

export const FILES_DIR = 'Excel et PDF';
const STATE = '.easycompta.json';
const README = `Ce dossier est rempli par EasyCompta pour consulter la comptabilité sans le logiciel :
balance, grand livre (avec lettrage) et écritures en Excel, états financiers et déclarations en PDF, documents.

Pour restaurer la comptabilité, utilisez les fichiers easycompta-….tar.gz du dossier des sauvegardes
(dans EasyCompta : Sauvegardes → Restaurer). Les fichiers d'ici ne servent pas à restaurer.

Ne modifiez pas ces fichiers : EasyCompta les remplace quand la comptabilité change.
`;
const EXT = {
  'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/heic': 'heic', 'image/heif': 'heif',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx', 'application/vnd.ms-excel': 'xls', 'text/csv': 'csv',
};

/** Nom de fichier ou de dossier accepté par Windows. */
export function fileName(name, max = 80) {
  const s = [...String(name || '').normalize('NFC').replace(/[\\/:*?"<>|\u0000-\u001f\u200e\u200f\u202a-\u202e]/g, ' ').replace(/\s+/g, ' ').trim()]
    .slice(0, max).join('').replace(/[. ]+$/, '');
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s) ? `_${s}` : s;
}

const md5 = (v) => createHash('md5').update(v).digest('hex');
// L'application reste utilisable pendant l'export : on rend la main entre deux fichiers.
const breathe = () => new Promise((r) => { setTimeout(r, 30); });

// Mise en forme Excel et PDF dans un fil séparé : plusieurs secondes de calcul pour un gros
// grand livre, pendant lesquelles l'application ne répondrait plus.
let worker = null;
function render(kind, ...args) {
  if (!worker) {
    worker = new Worker(new URL('./backup-files-worker.js', import.meta.url));
    worker.on('error', () => { worker = null; });
  }
  const w = worker;
  return new Promise((resolve, reject) => {
    const end = (fn, v) => { w.off('message', onMessage); w.off('error', onError); w.off('exit', onExit); fn(v); };
    const onMessage = (m) => (m.error ? end(reject, new Error(m.error)) : end(resolve, m.data));
    const onError = (err) => { worker = null; end(reject, err); };
    const onExit = () => onError(new Error('mise en forme interrompue'));
    w.on('message', onMessage); w.on('error', onError); w.on('exit', onExit);
    w.postMessage({ kind, args });
  });
}
async function endWorker() {
  const w = worker;
  worker = null;
  await w?.terminate();
}

let status = { running: false, done: 0, total: 0, company: '', errors: 0 };
let running = null;
let stop = false;
class Stopped extends Error {}

export async function filesStatus() {
  return { ...status, last: await getSetting('files_last') };
}

/** Arrêt propre avant une restauration (la base va être remplacée). */
export async function stopFiles() {
  stop = true;
  try { await running?.catch(() => {}); } finally { stop = false; }
}

/** Met à jour le dossier « Excel et PDF » de `root`. Un seul export à la fois. */
export function exportFiles(root) {
  running ||= run(root).finally(() => { running = null; });
  return running;
}

async function write(ctx, rel, data) {
  if (stop) throw new Stopped();
  const file = path.join(ctx.dir, rel);
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  try {
    await fs.promises.writeFile(tmp, Buffer.from(data));
    await fs.promises.rename(tmp, file);
  } catch (err) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

// N'efface que des fichiers écrits par EasyCompta (notés dans l'état), jamais hors du dossier.
async function remove(ctx, rel) {
  const file = path.resolve(ctx.dir, rel);
  if (!file.startsWith(path.resolve(ctx.dir) + path.sep)) return;
  await fs.promises.rm(file, { force: true });
  // Dossiers devenus vides (rmdir refuse un dossier qui contient encore quelque chose).
  try {
    for (let d = path.dirname(file); d.startsWith(path.resolve(ctx.dir)); d = path.dirname(d)) await fs.promises.rmdir(d);
  } catch { /* pas vide */ }
}

async function run(root) {
  status = { running: true, done: 0, total: 0, company: '', errors: 0 };
  const dir = path.join(root, FILES_DIR);
  try {
    await fs.promises.mkdir(dir, { recursive: true });
    let base = await getSetting('files_id');
    if (!base) { base = randomUUID(); await setSetting('files_id', base); }
    // État du dossier ; celui d'une autre base (autre installation) n'est pas repris : les
    // numéros de sociétés et de documents n'y désignent pas la même chose.
    let state = null;
    try { state = JSON.parse(await fs.promises.readFile(path.join(dir, STATE), 'utf8')); } catch { /* premier export */ }
    if (state?.base !== base || !state.companies) state = { base, companies: {} };
    const save = async () => write({ dir }, STATE, JSON.stringify(state));
    await write({ dir }, 'LISEZ-MOI.txt', `\ufeff${README.replace(/\n/g, '\r\n')}`);

    // La base intégrée ne met jamais ses statistiques à jour seule : sans elles, les déclarations
    // d'un gros dossier prennent des secondes au lieu de millisecondes, et bloquent l'application.
    for (const t of ['companies', 'accounts', 'documents', 'entries', 'entry_lines']) await query(`ANALYZE ${t}`);

    const { rows: companies } = await query('SELECT * FROM companies ORDER BY id');
    // Dossiers clients supprimés dans EasyCompta : leurs fichiers aussi.
    for (const [id, old] of Object.entries(state.companies)) {
      if (companies.some((c) => String(c.id) === id)) continue;
      const ctx = { dir: path.join(dir, old.folder) };
      const files = [...Object.values(old.years), ...Object.values(old.docs)].flatMap((x) => x.files);
      let ok = true;
      for (const f of files) if (!await attempt(() => remove(ctx, f), `${old.folder} ${f}`)) ok = false;
      if (ok) delete state.companies[id];
    }
    status.total = companies.length;
    const used = new Set();
    for (const c of companies) {
      status.company = c.name;
      let folder = fileName(c.name, 50) || `Société ${c.id}`;
      if (used.has(folder.toLowerCase())) folder = `${folder} (${c.id})`;
      used.add(folder.toLowerCase());
      const st = state.companies[c.id] ||= { folder, years: {}, docs: {} };
      if (st.folder !== folder) {
        // Société renommée : son dossier suit, sauf s'il est ouvert ou si la place est prise.
        try {
          if (fs.existsSync(path.join(dir, folder))) throw new Error('dossier déjà présent');
          await fs.promises.rename(path.join(dir, st.folder), path.join(dir, folder));
          st.folder = folder;
        } catch { state.companies[c.id] = { folder, years: {}, docs: {} }; }
      }
      const ctx = { dir: path.join(dir, folder), st: state.companies[c.id] };
      await exportYears(ctx, c);
      await exportDocuments(ctx, c);
      await save();
      status.done++;
    }
    await setSetting('files_last', new Date().toISOString());
    console.log(`[sauvegarde] ${dir} : ${companies.length} société(s)${status.errors ? `, ${status.errors} fichier(s) non écrit(s)` : ''}`);
  } catch (err) {
    if (!(err instanceof Stopped)) { status.errors++; throw err; }
  } finally {
    await endWorker();
    status = { ...status, running: false, company: '' };
  }
}

// Un fichier ouvert dans Excel ne peut pas être remplacé sous Windows : on continue avec les
// autres, il sera refait à la prochaine sauvegarde.
async function attempt(fn, what) {
  if (stop) throw new Stopped();
  await breathe();
  try {
    await fn();
    return true;
  } catch (err) {
    if (err instanceof Stopped || err.code === 'ENOSPC') throw err;
    status.errors++;
    console.warn(`[sauvegarde] ${what} : ${err.message}`);
    return false;
  }
}

/** Empreinte de chaque exercice : change si une donnée de l'exercice ou d'avant change. */
async function yearSignatures(company) {
  const id = [company.id];
  const [years, common, decl, closed] = await Promise.all([
    query(
      `SELECT date_part('year', e.entry_date)::int AS year, count(*)::int AS n,
              sum(hashtextextended(concat_ws('|', e.id, to_char(e.entry_date, 'YYYYMMDD'), e.journal, e.mvt, e.piece_ref, e.label, e.status, e.opening,
                l.id, l.line_no, l.account, l.account_label, l.label, l.third_party, l.debit, l.credit, l.lettrage), 0))::text AS h
         FROM entries e JOIN entry_lines l ON l.entry_id = e.id
        WHERE e.company_id = $1 GROUP BY 1 ORDER BY 1`, id),
    query(
      `SELECT (SELECT md5(string_agg(concat_ws('|', code, label, nature, sens), ';' ORDER BY code)) FROM accounts WHERE company_id = $1) AS plan,
              (SELECT md5(string_agg(rubrique || config::text, ';' ORDER BY rubrique)) FROM declaration_mappings WHERE company_id = $1) AS mapping`, id),
    query(
      `SELECT left(month, 4)::int AS year, md5(string_agg(concat_ws('|', month, status, overrides, checks, snapshot, validated_at), ';' ORDER BY month)) AS h
         FROM declarations WHERE company_id = $1 GROUP BY 1`, id),
    query('SELECT year FROM closed_years WHERE company_id = $1', id),
  ]);
  const declBy = new Map(decl.rows.map((r) => [r.year, r.h]));
  const closedSet = new Set(closed.rows.map((r) => r.year));
  let h = md5(JSON.stringify([VERSION, company.name, company.matricule_fiscal, company.activity, common.rows[0]]));
  return years.rows.filter((y) => y.year >= 1901 && y.year <= 9999).map((y) => {
    h = md5([h, y.year, y.n, y.h, declBy.get(y.year), closedSet.has(y.year)].join('|'));
    return { year: y.year, sig: h };
  });
}

async function exportYears(ctx, company) {
  const { st } = ctx;
  const list = await yearSignatures(company);
  for (const { year, sig } of list) {
    const old = st.years[year] || { files: [] };
    if (old.sig === sig && old.files.every((f) => fs.existsSync(path.join(ctx.dir, f)))) continue;
    const period = { from: `${year}-01-01`, to: `${year}-12-31` };
    const files = [];
    let ok = true;
    const add = async (name, make) => {
      const rel = path.join(String(year), name);
      files.push(rel);
      if (!await attempt(async () => write(ctx, rel, await make()), `${company.name} ${rel}`)) ok = false;
    };
    await add(`Balance ${year}.xlsx`, async () => render('table', await yearTables.balance(company, period)));
    await add(`Grand livre ${year}.xlsx`, async () => render('ledger', await yearTables.ledger(company, period), `Grand_Livre_${year}`));
    await add(`Ecritures ${year}.xlsx`, async () => render('table', await yearTables.journal(company, period)));
    await add(`Etats financiers ${year}.pdf`, async () => render('etats', await financialData(company, year, true)));
    // Déclarations des mois saisis ou déjà validés ; le nom dit si le mois est validé.
    const { rows: months } = await query(
      `SELECT to_char(e.entry_date, 'YYYY-MM') AS month FROM entries e WHERE e.company_id = $1 AND ${DECLARABLE} AND date_part('year', e.entry_date) = $2
       UNION SELECT month FROM declarations WHERE company_id = $1 AND status = 'validated' AND left(month, 4) = $2::text ORDER BY 1`,
      [company.id, year]
    );
    for (const { month } of months) {
      let d;
      if (!await attempt(async () => { d = await declarationOf(company, month); }, `${company.name} déclaration ${month}`)) { ok = false; continue; }
      await add(path.join('Declarations', `Declaration ${month}${d.status === 'validated' ? '' : ' (non validee)'}.pdf`), () => render('declaration', d));
    }
    for (const f of old.files) if (!files.includes(f)) await attempt(() => remove(ctx, f), f);
    st.years[year] = { sig: ok ? sig : '', files };
  }
  // Exercice vidé de toutes ses écritures.
  for (const y of Object.keys(st.years)) {
    if (list.some((l) => String(l.year) === y)) continue;
    for (const f of st.years[y].files) await attempt(() => remove(ctx, f), f);
    delete st.years[y];
  }
}

/** « Facture d'achat - STEG - F-12 (n° 45) », ou le nom d'origine du fichier. */
export function documentName(d) {
  const x = d.extracted || {};
  const inv = x.invoice || {};
  const partner = /vente/.test(d.doc_type || '') ? inv.customer_name : d.doc_type === 'releve_bancaire' ? x.bank?.bank_name : inv.supplier_name;
  const read = d.doc_type && d.doc_type !== 'autre' && partner ? [DOC_TYPES[d.doc_type], partner, d.doc_type === 'releve_bancaire' ? '' : inv.number].filter(Boolean).join(' - ') : '';
  const name = fileName(read || String(d.original_name || '').replace(/\.(pdf|jpe?g|png|webp|gif|hei[cf]|xlsx?|csv)$/i, ''), 70) || 'Document';
  return `${name} (n° ${d.id})`;
}

async function exportDocuments(ctx, company) {
  const { st } = ctx;
  const { rows: docs } = await query(
    `SELECT id, doc_type, original_name, extracted, created_at, to_char(created_at, 'YYYY-MM') AS month FROM documents WHERE company_id = $1 ORDER BY id`,
    [company.id]
  );
  const present = new Map();
  const has = async (rel) => {
    const d = path.dirname(rel);
    if (!present.has(d)) present.set(d, new Set(await fs.promises.readdir(path.join(ctx.dir, d)).catch(() => [])));
    return present.get(d).has(path.basename(rel));
  };
  const ids = new Set();
  for (const d of docs) {
    ids.add(String(d.id));
    const base = path.join('Documents', d.month, documentName(d));
    // Date d'envoi comprise : après une restauration, un numéro peut être repris par un autre document.
    const at = d.created_at.getTime();
    const old = st.docs[d.id];
    let same = old?.base === base && old.at === at;
    if (same) for (const f of old.files) if (!await has(f)) { same = false; break; }
    if (same) continue;
    const { rows: pages } = await query('SELECT id, mime FROM document_pages WHERE document_id = $1 ORDER BY page_no', [d.id]);
    const files = pages.map((p, i) => `${base}${pages.length > 1 ? ` page ${i + 1}` : ''}.${EXT[p.mime] || 'bin'}`);
    // Une page à la fois : un gros document n'occupe pas toute la mémoire.
    const ok = await attempt(async () => {
      for (const [i, p] of pages.entries()) {
        const { rows } = await query('SELECT data FROM document_pages WHERE id = $1', [p.id]);
        if (rows[0]) await write(ctx, files[i], rows[0].data);
      }
      for (const f of old?.files || []) if (!files.includes(f)) await remove(ctx, f);
    }, `${company.name} ${base}`);
    if (ok) st.docs[d.id] = { base, at, files };
  }
  // Documents supprimés dans EasyCompta.
  for (const id of Object.keys(st.docs)) {
    if (ids.has(id)) continue;
    if (await attempt(async () => { for (const f of st.docs[id].files) await remove(ctx, f); }, `document ${id}`)) delete st.docs[id];
  }
}
