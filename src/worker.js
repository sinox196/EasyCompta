import { query, withTransaction, numberEntries } from './db.js';
import { extractDocument, isRetryable, aiConfigured } from './ai/extract.js';
import { buildEntries, isForeignCurrency, localCurrencySql } from './accounting/entries.js';
import { attachFx } from './accounting/fx.js';
import { fromMillimes, toMillimes } from './accounting/money.js';
import { importedCodes } from './accounting/lettrage.js';
import { runLettrage, syncImmobilisations, findDuplicate } from './accounting/automation.js';
import { ensurePlan, mapEntriesToPlan, loadPlan, passByTransfer } from './accounting/plan.js';
import { guessBankAccount } from './accounting/plan-resolve.js';
import { syncOpenings } from './accounting/opening.js';
import { runAgent } from './agent.js';
import { nextOpenMonth } from './accounting/declaration.js';
import { documentPages } from './ai/pages.js';
import { aiPagesExhausted, aiPagesInfo, setAiPages } from './local.js';

// File de traitement en arrière-plan, stockée dans PostgreSQL : chaque document
// envoyé (web ou téléphone) est pris par le worker, lu par l'IA, puis transformé
// en écritures. Plusieurs instances peuvent tourner en parallèle (SKIP LOCKED).

const CONCURRENCY = Number(process.env.WORKER_CONCURRENCY || 2);
const POLL_MS = Number(process.env.WORKER_POLL_MS || 3000);
// Un quota dépassé (429) est réessayé plus longtemps : le quota gratuit Gemini se
// recharge à la minute ou au jour.
const MAX_ATTEMPTS = 6;

// Forfait de pages IA (version installée) : compteur relu après chaque lecture.
let afterRead = () => {};
export const setAfterRead = (fn) => { afterRead = fn; };
const isQuotaError = (err) => err?.status === 402 && /pages IA/.test(err.message || '');

let running = 0;
let timer = null;

async function claimNext() {
  const { rows } = await query(
    `UPDATE documents SET status = 'processing', attempts = attempts + 1, started_at = now(), error = NULL
      WHERE id = (
        SELECT id FROM documents WHERE status = 'pending' AND (retry_after IS NULL OR retry_after <= now())
         ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING *`
  );
  return rows[0] || null;
}

async function loadRules(companyId) {
  const { rows } = await query('SELECT partner_key, account, account_label FROM partner_rules WHERE company_id = $1', [companyId]);
  return new Map(rows.map((r) => [r.partner_key, { account: r.account, account_label: r.account_label }]));
}

// Statut de chaque écriture décidé par l'agent (e.status), sinon `status`.
const MONTHS_FR = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
const monthLabel = (m) => `${MONTHS_FR[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;

export async function saveEntries(client, doc, entries, status) {
  await client.query('DELETE FROM entries WHERE document_id = $1', [doc.id]);
  const { rows: decl } = await client.query(
    `SELECT month FROM declarations WHERE company_id = $1 AND status = 'validated'`,
    [doc.company_id]
  );
  const validated = new Set(decl.map((r) => r.month));
  for (const e of entries) {
    // Facture d'un mois déjà déclaré (reçue en retard) : saisie au 1er du premier mois suivant non
    // déclaré, comme le ferait le comptable dans Axeane. Pas pour la banque (rapprochement par date).
    let date = e.date;
    let note = e.agent_note || null;
    const open = e.journal !== 'BQ' ? nextOpenMonth(e.date, validated) : null;
    if (open) {
      date = `${open}-01`;
      note = [`Pièce du ${String(e.date).split('-').reverse().join('/')} : ${monthLabel(String(e.date).slice(0, 7))} déjà déclaré, saisie en ${monthLabel(open)}.`, note].filter(Boolean).join(' ');
    }
    const { rows } = await client.query(
      `INSERT INTO entries (company_id, document_id, journal, entry_date, piece_ref, label, partner, partner_scope, status, agent_note, agent_suggestions)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [doc.company_id, doc.id, e.journal, date, e.piece_ref, e.label, e.partner || '', e.partner_scope || '', e.status || status,
        note, e.suggestions?.length ? JSON.stringify(e.suggestions) : null]
    );
    let n = 0;
    for (const l of e.lines) {
      await client.query(
        `INSERT INTO entry_lines (entry_id, line_no, account, account_label, label, third_party, debit, credit)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [rows[0].id, n++, l.account, l.account_label, l.label, l.third_party, fromMillimes(l.debit), fromMillimes(l.credit)]
      );
    }
  }
}

export async function processDocument(doc) {
  const { rows: companies } = await query('SELECT * FROM companies WHERE id = $1', [doc.company_id]);
  const company = companies[0];
  const { rows: pages } = await query('SELECT mime, data FROM document_pages WHERE document_id = $1 ORDER BY page_no', [doc.id]);
  if (!company || pages.length === 0) throw new Error('Document ou société introuvable');

  let parts = await extractDocument(company, pages, doc.type_hint);
  await query('INSERT INTO ai_page_reads (company_id, cabinet_id, document_id, pages) VALUES ($1, $2, $3, $4)',
    [company.id, company.cabinet_id, doc.id, await documentPages(pages)]);
  afterRead();
  if (!parts.length) parts = [{ doc_type: 'autre', readable: false, confidence: 0, notes: 'Aucun document reconnu', pages: [] }];
  await ensurePlan(company.id);
  const rules = await loadRules(doc.company_id);

  // Un nouvel essai remplace les documents séparés lors d'une lecture précédente.
  await query('DELETE FROM documents WHERE parent_id = $1', [doc.id]);

  // Plusieurs documents dans un même envoi : le premier reste sur ce document, les
  // suivants deviennent des documents à part, chacun avec ses pages et ses écritures.
  const children = [];
  for (let i = 1; i < parts.length; i++) {
    children.push(await createSplitDocument(doc, parts[i], i, parts.length, pages.length));
  }
  const splitNote = parts.length > 1
    ? `Cet envoi contenait ${parts.length} documents : ils ont été séparés automatiquement (documents n° ${[doc.id, ...children.map((c) => c.id)].join(', ')}).`
    : null;
  await saveExtraction(doc, company, parts[0], rules, splitNote);
  for (let i = 0; i < children.length; i++) {
    await saveExtraction(children[i], company, parts[i + 1], rules, splitNote);
  }
  await afterChange(doc.company_id);
}

// Nouveau document issu d'un envoi qui en contenait plusieurs : il reprend les pages
// indiquées par l'IA (toutes si elle ne les précise pas).
async function createSplitDocument(parent, part, index, total, pageCount) {
  const wanted = (Array.isArray(part.pages) ? part.pages : []).map(Number).filter((n) => n >= 1 && n <= pageCount);
  const pageNos = wanted.length ? [...new Set(wanted)].sort((a, b) => a - b) : Array.from({ length: pageCount }, (_, i) => i + 1);
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO documents (company_id, user_id, source, type_hint, original_name, page_count, status, parent_id, allow_duplicate, started_at, bank_account)
       VALUES ($1, $2, $3, $4, $5, $6, 'processing', $7, $8, now(), $9) RETURNING *`,
      [parent.company_id, parent.user_id, parent.source, parent.type_hint,
        `${parent.original_name} — document ${index + 1}/${total}`.slice(0, 200), pageNos.length, parent.id, parent.allow_duplicate, parent.bank_account || null]
    );
    await client.query(
      `INSERT INTO document_pages (document_id, page_no, mime, data)
       SELECT $1, row_number() OVER (ORDER BY page_no), mime, data FROM document_pages
        WHERE document_id = $2 AND page_no = ANY($3::int[])`,
      [rows[0].id, parent.id, pageNos]
    );
    return rows[0];
  });
}

// Relevé bancaire : compte du plan sur lequel passent les mouvements. Celui choisi à
// l'envoi ; sinon le seul compte bancaire du dossier (ou celui qui porte le nom de la
// banque) ; sinon le relevé passe « à vérifier » en attendant le choix.
export async function applyBankAccount(doc, extracted) {
  const bank = extracted?.doc_type === 'releve_bancaire' ? extracted.bank : null;
  if (!bank) return;
  delete bank.account_code; delete bank.account_guess; delete bank.account_missing;
  const plan = await loadPlan(doc.company_id);
  if (doc.bank_account && plan.has(doc.bank_account)) {
    bank.account_code = doc.bank_account;
    return;
  }
  const guess = guessBankAccount(plan, bank, isForeignCurrency(bank.currency));
  if (guess) {
    bank.account_code = guess.code;
    if (guess.how === 'nom') bank.account_guess = `banque ${bank.bank_name || bank.account_number || ''}`.trim();
  } else {
    bank.account_missing = true;
  }
}

async function saveExtraction(doc, company, extracted, rules, splitNote) {
  await attachFx(extracted, isForeignCurrency);
  await applyBankAccount(doc, extracted);
  const built = buildEntries(extracted, company, rules);
  const { entries, summary } = built;
  const warnings = splitNote ? [splitNote, ...built.warnings] : built.warnings;
  // Document déjà importé (même facture ou même relevé) : aucune écriture n'est
  // passée, sauf si l'utilisateur a confirmé que ce n'est pas un doublon.
  const duplicateOf = doc.allow_duplicate ? null : await findDuplicate(doc, extracted);
  if (duplicateOf) {
    await withTransaction(async (client) => {
      await client.query('DELETE FROM entries WHERE document_id = $1', [doc.id]);
      await client.query(
        `UPDATE documents SET status = 'duplicate', duplicate_of = $2, doc_type = $3, extracted = $4, summary = $5,
                warnings = $6, processed_at = now(), error = NULL
          WHERE id = $1`,
        [doc.id, duplicateOf, extracted.doc_type, JSON.stringify(extracted), summary,
          JSON.stringify([`Ce document a déjà été importé (document n° ${duplicateOf}) : il n'a pas été comptabilisé une deuxième fois.`])]
      );
    });
    return;
  }
  // Comptes du plan de la société : racines -> comptes à 8 chiffres, fournisseurs et
  // clients -> leur compte auxiliaire (créé à la première facture). Pas de création
  // de tiers depuis un libellé de relevé bancaire.
  await mapEntriesToPlan(company.id, entries, { createAuxiliaries: extracted.doc_type !== 'releve_bancaire' });
  // L'agent décide écriture par écriture : validée seule ou « À vérifier » avec sa question.
  const agent = await runAgent(company.id, company, built, { ai: true, documentId: doc.id });
  await passByTransfer(company.id, entries);
  const docStatus = agent.drafts || !entries.length ? 'review' : 'done';

  await withTransaction(async (client) => {
    await saveEntries(client, doc, entries, 'draft');
    await client.query(
      `UPDATE documents SET status = $2, doc_type = $3, extracted = $4, warnings = $5, summary = $6,
              processed_at = now(), error = NULL
        WHERE id = $1`,
      [doc.id, docStatus, extracted.doc_type, JSON.stringify(extracted), JSON.stringify(warnings), summary]
    );
  });
}

// Recalcule les écritures d'un document à partir de ce que l'IA a lu, sans la rappeler
// (nouveau taux de change par exemple). Les écritures repassent « à vérifier ».
// review : forcer « à vérifier » (taux modifié à la main) ; sinon même règle qu'à la lecture.
export async function rebuildDocument(doc, extracted, { review = true, after = true } = {}) {
  const { rows } = await query('SELECT * FROM companies WHERE id = $1', [doc.company_id]);
  await ensurePlan(doc.company_id);
  await attachFx(extracted, isForeignCurrency);
  await applyBankAccount(doc, extracted);
  const built = buildEntries(extracted, rows[0], await loadRules(doc.company_id));
  await mapEntriesToPlan(doc.company_id, built.entries, { createAuxiliaries: extracted.doc_type !== 'releve_bancaire' });
  // Recalcul : pas de nouvel appel à l'IA (suggestions par l'historique et les factures seulement).
  const agent = await runAgent(doc.company_id, rows[0], built, {
    documentId: doc.id,
    forceReason: review ? 'Écritures recalculées après modification du taux de change : vérifiez-les.' : '',
  });
  await passByTransfer(doc.company_id, built.entries);
  const toReview = agent.drafts > 0 || !built.entries.length;
  await withTransaction(async (client) => {
    await saveEntries(client, doc, built.entries, 'draft');
    await client.query(
      `UPDATE documents SET status = $5, extracted = $2, warnings = $3, summary = $4, error = NULL WHERE id = $1`,
      [doc.id, JSON.stringify(extracted), JSON.stringify(built.warnings), built.summary, toReview ? 'review' : 'done']
    );
  });
  if (after) await afterChange(doc.company_id);
}

// Documents déjà comptabilisés dont aucune écriture n'a été validée par une personne :
// leurs écritures sont recalculées avec les règles actuelles (sans rappeler l'IA).
export async function rebuildCompanyDocuments(companyId) {
  const { rows } = await query(
    `SELECT d.* FROM documents d
      WHERE d.company_id = $1 AND d.status IN ('done', 'review') AND d.extracted IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.document_id = d.id AND e.validated_by IS NOT NULL)
        -- Exercice clôturé : ses écritures restent telles quelles.
        AND NOT EXISTS (SELECT 1 FROM entries e JOIN closed_years cy ON cy.company_id = e.company_id AND cy.year = date_part('year', e.entry_date)::int
                         WHERE e.document_id = d.id)
      ORDER BY d.id`,
    [companyId]
  );
  let n = 0;
  for (const doc of rows) {
    try {
      await rebuildDocument(doc, doc.extracted, { review: false, after: false });
      n++;
    } catch (err) {
      if (err.code !== 'P0001') throw err; // nouvelle date dans un exercice clôturé : document laissé tel quel
    }
  }
  if (rows.length) await afterChange(companyId);
  return n;
}

// Après chaque changement d'écritures : lettrage et immobilisations automatiques.
export async function afterChange(companyId) {
  try {
    await numberEntries(companyId);
    await syncImmobilisations(companyId);
    await runLettrage(companyId);
    await syncOpenings(companyId);
  } catch (err) {
    console.error('[auto] lettrage/immobilisations/à-nouveaux :', err.message);
  }
}

async function runOne(doc) {
  try {
    await processDocument(doc);
    console.log(`[worker] document ${doc.id} traité`);
  } catch (err) {
    if (isQuotaError(err)) {
      // Forfait atteint : le document garde sa place et sera lu dès que des pages sont ajoutées.
      await query(`UPDATE documents SET status = 'pending', attempts = GREATEST(attempts - 1, 0), error = NULL, retry_after = now() + interval '1 minute' WHERE id = $1`, [doc.id]);
      await setAiPages({ ...(aiPagesInfo() || { plan: '', quota: null, extra: 0, limit: null, used: 0 }), month: new Date().toISOString().slice(0, 7), exhausted: true });
      afterRead();
      return;
    }
    const retry = isRetryable(err) && doc.attempts < MAX_ATTEMPTS;
    // Attente croissante : 1, 2, 4, 8, 16 minutes.
    const waitMin = 2 ** (doc.attempts - 1);
    console.error(`[worker] document ${doc.id} : ${err.message}${retry ? ` (nouvel essai dans ${waitMin} min)` : ''}`);
    await query(
      `UPDATE documents SET status = $2, error = $3, retry_after = CASE WHEN $2 = 'pending' THEN now() + make_interval(mins => $4::int) END
        WHERE id = $1`,
      [doc.id, retry ? 'pending' : 'error', String(err.message || err).slice(0, 500), waitMin]
    );
  }
}

async function tick() {
  if (!aiConfigured() || aiPagesExhausted()) return;
  try {
    while (running < CONCURRENCY && !aiPagesExhausted()) {
      const doc = await claimNext();
      if (!doc) break;
      running++;
      runOne(doc).finally(() => {
        running--;
        setImmediate(tick);
      });
    }
  } catch (err) {
    console.error('[worker] erreur de file :', err.message);
  }
}

// Une seule fois : les factures d'achat en devise comptabilisées avec une retenue à la
// source sont recalculées sans retenue (si aucune personne n'a validé leurs écritures).
export async function fixForeignWithholding() {
  const { rows: done } = await query(`SELECT 1 FROM app_flags WHERE name = 'fx_no_withholding'`);
  if (done.length) return;
  const { rows } = await query(
    `SELECT d.* FROM documents d
      WHERE d.doc_type = 'facture_achat' AND d.status IN ('done', 'review') AND d.extracted IS NOT NULL
        AND NOT (${localCurrencySql('d')})
        AND EXISTS (SELECT 1 FROM entries e JOIN entry_lines l ON l.entry_id = e.id WHERE e.document_id = d.id AND l.account LIKE '432%')
        AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.document_id = d.id AND e.validated_by IS NOT NULL)
      ORDER BY d.id`
  );
  const companies = new Set();
  for (const doc of rows) {
    try {
      await rebuildDocument(doc, doc.extracted, { review: false, after: false });
      companies.add(doc.company_id);
    } catch (err) {
      console.error(`[fx] document ${doc.id} :`, err.message);
    }
  }
  for (const id of companies) await afterChange(id);
  await query(`INSERT INTO app_flags (name) VALUES ('fx_no_withholding') ON CONFLICT DO NOTHING`);
  if (rows.length) console.log(`[fx] ${rows.length} facture(s) en devise recalculée(s) sans retenue à la source.`);
}

export function startWorker() {
  if (!aiConfigured()) {
    console.warn(process.env.EC_MODE === 'local'
      ? '[worker] Lecture IA en attente d\'une licence valide : les documents restent en attente.'
      : '[worker] Aucune clé d\'IA (GEMINI_API_KEY ou ANTHROPIC_API_KEY) : les documents resteront en attente.');
  }
  timer = setInterval(tick, POLL_MS);
  tick();
}

export function kickWorker() {
  setImmediate(tick);
}

export function stopWorker() {
  if (timer) clearInterval(timer);
}

// Une fois : le lettrage automatique compare désormais les comptes auxiliaires (40110001…)
// même sans nom de tiers ; on le relance sur tous les dossiers.
// Version 3 : lettres reprises d'un fichier rendues propres à leur compte (gardées si le
// groupe est soldé), comptes 40… / 41… tous lettrés, solde des tiers de la balance importée
// et comptes collectifs sans nom de tiers pris en compte.
export async function relettrerTout() {
  const { rows: done } = await query(`SELECT 1 FROM app_flags WHERE name = 'lettrage_v3'`);
  if (done.length) return;
  const { rows: imported } = await query(
    `SELECT l.id, e.company_id, l.account, l.lettrage, l.debit, l.credit FROM entry_lines l JOIN entries e ON e.id = l.entry_id
      WHERE l.lettrage IS NOT NULL AND l.lettrage !~ '^(L[0-9]+P?|T[0-9]+|M[0-9]+|F[0-9]+|I[0-9]+:.+)$'`
  );
  const byCompany = new Map();
  for (const r of imported) (byCompany.get(r.company_id) || byCompany.set(r.company_id, []).get(r.company_id)).push(r);
  for (const ls of byCompany.values()) {
    const codes = importedCodes(ls.map((r) => ({ ...r, debit: toMillimes(r.debit), credit: toMillimes(r.credit) })));
    for (let i = 0; i < ls.length; i++) await query('UPDATE entry_lines SET lettrage = $2 WHERE id = $1', [ls[i].id, codes[i]]);
  }
  const { rows } = await query('SELECT id FROM companies ORDER BY id');
  let n = 0;
  for (const { id } of rows) {
    try { n += await runLettrage(id); } catch (err) { console.error(`[lettrage] dossier ${id} :`, err.message); }
  }
  await query(`INSERT INTO app_flags (name) VALUES ('lettrage_v3') ON CONFLICT DO NOTHING`);
  if (n) console.log(`[lettrage] ${n} rapprochement(s) ajouté(s).`);
}
