// Fil séparé de backup-files.js : tient à jour un dossier par client à côté des sauvegardes.
// Tout le travail se fait ici, dans une base en mémoire où sont recopiées les données du client :
// l'application, elle, ne fait que de petites lectures entre deux actions des utilisateurs.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';
import { query, migrate } from './db.js';
import { yearTables } from './routes/entries.js';
import { financialData } from './routes/analyse.js';
import { declarationOf, DECLARABLE } from './routes/declaration.js';
import { buildWorkbook, axeaneLedgerWorkbook } from './xlsx-export.js';
import { financialPdf } from './accounting/etats-pdf.js';
import { declarationPdf } from './accounting/declaration-pdf.js';
import { DOC_TYPES } from './accounting/plan-comptable.js';

const STATE = '.easycompta.json';
const SMALL = ['accounts', 'declarations', 'declaration_mappings', 'closed_years', 'immobilisations'];
const MAKERS = { table: buildWorkbook, ledger: axeaneLedgerWorkbook, etats: financialPdf, declaration: declarationPdf };
const README = `Ce dossier est rempli par EasyCompta pour consulter la comptabilité sans le logiciel :
un dossier par client, avec balance, grand livre (avec lettrage) et écritures en Excel, états financiers et déclarations en PDF, documents.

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
const exists = (f) => fs.promises.access(f).then(() => true, () => false);

let errors = 0;
let stop = false;
class Stopped extends Error {}

// Lectures demandées à l'application (voir READS dans backup-files.js).
let seq = 0;
const waiting = new Map();
const ask = (what, ...args) => new Promise((resolve, reject) => {
  if (stop) { reject(new Stopped()); return; }
  waiting.set(++seq, { resolve, reject });
  parentPort.postMessage({ id: seq, what, args });
});

async function write(ctx, rel, data) {
  if (stop) throw new Stopped();
  const file = path.join(ctx.dir, rel);
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  try {
    await fs.promises.writeFile(tmp, typeof data === 'string' ? data : Buffer.from(data));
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

// Un fichier ouvert dans Excel ne peut pas être remplacé sous Windows : on continue avec les
// autres, et on réessaie un peu plus tard.
async function attempt(fn, what) {
  if (stop) throw new Stopped();
  try {
    await fn();
    return true;
  } catch (err) {
    if (err instanceof Stopped || err.code === 'ENOSPC') throw err;
    errors++;
    console.warn(`[clients] ${what} : ${err.message}`);
    return false;
  }
}

const filesOf = (st) => [...Object.values(st.years), ...Object.values(st.docs)].flatMap((x) => x.files);
async function allThere(ctx) {
  for (const f of filesOf(ctx.st)) if (!await exists(path.join(ctx.dir, f))) return false;
  return true;
}

async function run({ root, base, reads, version, full }) {
  await fs.promises.mkdir(root, { recursive: true });
  // État du dossier ; celui d'une autre base (autre installation) n'est pas repris : les
  // numéros de sociétés et de documents n'y désignent pas la même chose.
  let state = null;
  try { state = JSON.parse(await fs.promises.readFile(path.join(root, STATE), 'utf8')); } catch { /* premier export */ }
  if (state?.base !== base || !state.companies) state = { base, companies: {} };
  // reads change après une restauration : tout est relu, une empreinte d'avant ne vaut plus rien.
  if (state.reads !== reads) { state.reads = reads; for (const c of Object.values(state.companies)) c.fp = ''; }
  const save = () => write({ dir: root }, STATE, JSON.stringify(state));
  if (!await exists(path.join(root, 'LISEZ-MOI.txt'))) await write({ dir: root }, 'LISEZ-MOI.txt', `\ufeff${README.replace(/\n/g, '\r\n')}`);

  const companies = await ask('companies');
  // Dossiers clients supprimés dans EasyCompta : leurs fichiers aussi.
  for (const [id, old] of Object.entries(state.companies)) {
    if (companies.some((c) => String(c.id) === id)) continue;
    const ctx = { dir: path.join(root, old.folder) };
    let ok = true;
    for (const f of filesOf(old)) if (!await attempt(() => remove(ctx, f), `${old.folder} ${f}`)) ok = false;
    if (ok) delete state.companies[id];
    await save();
  }
  const used = new Set();
  let done = 0;
  for (const c of companies) {
    let folder = fileName(c.name, 50) || `Client ${c.id}`;
    if (used.has(folder.toLowerCase())) folder = `${folder} (${c.id})`;
    used.add(folder.toLowerCase());
    const st = state.companies[c.id] ||= { folder, years: {}, docs: {} };
    const ctx = { dir: path.join(root, st.folder), st };
    const fp = `${version}|${await ask('print', c.id)}`;
    if (st.fp === fp && st.folder === folder && (!full || await allThere(ctx))) continue;
    if (st.folder !== folder) {
      // Client renommé : son dossier suit, sauf s'il est ouvert ou si la place est prise.
      try {
        if (await exists(path.join(root, folder))) throw new Error('dossier déjà présent');
        if (await exists(ctx.dir)) await fs.promises.rename(ctx.dir, path.join(root, folder));
        st.folder = folder;
        ctx.dir = path.join(root, folder);
      } catch (err) {
        errors++;
        console.warn(`[clients] ${st.folder} → ${folder} : ${err.message}`);
      }
    }
    const before = errors;
    try {
      await load(c);
      await exportYears(ctx, c, version);
      await exportDocuments(ctx, c);
      st.fp = errors === before ? fp : '';
    } finally {
      const s = stop;
      stop = false; // l'état des fichiers déjà écrits est toujours noté
      await save().finally(() => { stop = s; });
    }
    done++;
  }
  return done;
}

let ready = null;
const insert = (table, json) => (json ? query(`INSERT INTO ${table} SELECT * FROM json_populate_recordset(NULL::${table}, $1::json)`, [json]) : null);

/** Recopie les données d'un client dans la base en mémoire (à la place du précédent). */
async function load(company) {
  await (ready ||= (async () => {
    await migrate();
    await query('SET session_replication_role = replica'); // ni clés étrangères ni déclencheurs : simple copie
  })());
  await query(`TRUNCATE companies, entries, entry_lines, ${SMALL.join(', ')} CASCADE`);
  await insert('companies', JSON.stringify([company]));
  for (const t of SMALL) await insert(t, await ask('table', t, company.id));
  for (let after = 0; ;) {
    const part = await ask('entries', company.id, after);
    if (!part.last) break;
    await insert('entries', part.entries);
    await insert('entry_lines', part.lines);
    after = part.last;
  }
  for (const t of ['companies', 'entries', 'entry_lines', ...SMALL]) await query(`ANALYZE ${t}`);
}

/** Empreinte de chaque exercice : change si une donnée de l'exercice ou d'avant change. */
async function yearSignatures(company, version) {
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
  let h = md5(JSON.stringify([version, company.name, company.matricule_fiscal, company.activity, common.rows[0]]));
  return years.rows.filter((y) => y.year >= 1901 && y.year <= 9999).map((y) => {
    h = md5([h, y.year, y.n, y.h, declBy.get(y.year), closedSet.has(y.year)].join('|'));
    return { year: y.year, sig: h };
  });
}

async function exportYears(ctx, company, version) {
  const { st } = ctx;
  const list = await yearSignatures(company, version);
  for (const { year, sig } of list) {
    const old = st.years[year] || { files: [], made: {} };
    let same = old.sig === sig;
    if (same) for (const f of old.files) if (!await exists(path.join(ctx.dir, f))) { same = false; break; }
    if (same) continue;
    const period = { from: `${year}-01-01`, to: `${year}-12-31` };
    const files = [];
    const made = {};
    let ok = true;
    // Un fichier dont le contenu n'a pas changé n'est pas refait.
    const add = async (name, kind, read) => {
      const rel = path.join(String(year), name);
      files.push(rel);
      const good = await attempt(async () => {
        const args = await read();
        const h = md5(`${version}|${JSON.stringify(args)}`);
        if (old.made?.[rel] !== h || !await exists(path.join(ctx.dir, rel))) await write(ctx, rel, await MAKERS[kind](...args));
        made[rel] = h;
      }, `${company.name} ${rel}`);
      if (!good) ok = false;
    };
    await add(`Balance ${year}.xlsx`, 'table', async () => [await yearTables.balance(company, period)]);
    await add(`Grand livre ${year}.xlsx`, 'ledger', async () => [await yearTables.ledger(company, period), `Grand_Livre_${year}`]);
    await add(`Ecritures ${year}.xlsx`, 'table', async () => [await yearTables.journal(company, period)]);
    await add(`Etats financiers ${year}.pdf`, 'etats', async () => [await financialData(company, year, true)]);
    // Déclarations des mois saisis ou déjà validés ; le nom dit si le mois est validé.
    const { rows: months } = await query(
      `SELECT to_char(e.entry_date, 'YYYY-MM') AS month FROM entries e WHERE e.company_id = $1 AND ${DECLARABLE} AND date_part('year', e.entry_date) = $2
       UNION SELECT month FROM declarations WHERE company_id = $1 AND status = 'validated' AND left(month, 4) = $2::text ORDER BY 1`,
      [company.id, year]
    );
    for (const { month } of months) {
      let d;
      if (!await attempt(async () => { d = await declarationOf(company, month); }, `${company.name} déclaration ${month}`)) { ok = false; continue; }
      await add(path.join('Declarations', `Declaration ${month}${d.status === 'validated' ? '' : ' (non validee)'}.pdf`), 'declaration', async () => [d]);
    }
    for (const f of old.files) if (!files.includes(f)) await attempt(() => remove(ctx, f), f);
    st.years[year] = { sig: ok ? sig : '', files, made };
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
  const present = new Map();
  const has = async (rel) => {
    const d = path.dirname(rel);
    if (!present.has(d)) present.set(d, new Set(await fs.promises.readdir(path.join(ctx.dir, d)).catch(() => [])));
    return present.get(d).has(path.basename(rel));
  };
  const ids = new Set();
  for (let after = 0; ;) {
    const docs = await ask('documents', company.id, after);
    if (!docs.length) break;
    after = docs.at(-1).id;
    for (const d of docs) {
      ids.add(String(d.id));
      const base = path.join('Documents', d.month, documentName(d));
      const old = st.docs[d.id];
      // Date d'envoi comprise : après une restauration, un numéro peut être repris par un autre document.
      let same = old?.base === base && old.at === d.at;
      if (same) for (const f of old.files) if (!await has(f)) { same = false; break; }
      if (same) continue;
      const ok = await attempt(async () => {
        const pages = await ask('pages', d.id);
        const files = pages.map((p, i) => `${base}${pages.length > 1 ? ` page ${i + 1}` : ''}.${EXT[p.mime] || 'bin'}`);
        // Une page à la fois : un gros document n'occupe pas toute la mémoire.
        for (const [i, p] of pages.entries()) {
          const data = await ask('page', p.id);
          if (data) await write(ctx, files[i], data);
        }
        for (const f of old?.files || []) if (!files.includes(f)) await remove(ctx, f);
        st.docs[d.id] = { base, at: d.at, files };
      }, `${company.name} ${base}`);
      if (!ok && old) old.base = '';
    }
  }
  // Documents supprimés dans EasyCompta.
  for (const id of Object.keys(st.docs)) {
    if (ids.has(id)) continue;
    if (await attempt(async () => { for (const f of st.docs[id].files) await remove(ctx, f); }, `document ${id}`)) delete st.docs[id];
  }
}

if (parentPort && workerData?.clients) {
  parentPort.on('message', (m) => {
    if (m.stop) {
      stop = true;
      for (const w of waiting.values()) w.reject(new Stopped());
      waiting.clear();
      return;
    }
    const w = waiting.get(m.id);
    waiting.delete(m.id);
    if (m.error) w?.reject(new Error(m.error)); else w?.resolve(m.data);
  });
  run(workerData.clients).then(
    (done) => parentPort.postMessage({ end: { done, errors } }),
    (err) => parentPort.postMessage({ end: err instanceof Stopped ? { stopped: true, errors } : { error: err.message, errors } })
  );
}
