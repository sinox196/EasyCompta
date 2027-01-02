import { Router } from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import { sheetMimeOf, isSheet, sheetToHtml } from '../ai/sheet.js';
import { query, withTransaction } from '../db.js';
import { requireAuth, loadCompany, accessSql, canWrite, READ_ONLY } from '../auth.js';
import { kickWorker, afterChange, rebuildDocument, rebuildCompanyDocuments } from '../worker.js';
import { isForeignCurrency, partnerKey, bankLabelKey } from '../accounting/entries.js';
import { loadPlan } from '../accounting/plan.js';
import { syncAccounts } from './entries.js';
import { toMillimes, fromMillimes } from '../accounting/money.js';
import { ensurePlan, transferAccount, removeTransfer, addTransfer } from '../accounting/plan.js';
import { aiConfigured } from '../ai/extract.js';
import { LOCAL, aiPagesInfo, companyLimit } from '../local.js';
import { refreshAiPages } from '../relay-client.js';
import { bankAccountsOf, isCashAccountCode, withoutTransfer } from '../accounting/plan-resolve.js';

export const documentsRouter = Router();
documentsRouter.use(requireAuth);

const ALLOWED = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf']);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 50 },
  fileFilter: (req, file, cb) => {
    if (ALLOWED.has(file.mimetype) || sheetMimeOf(file)) cb(null, true);
    else if (/\.xls$/i.test(file.originalname)) cb(new Error(`${file.originalname} : ancien format Excel (.xls). Enregistrez-le en .xlsx dans Excel puis renvoyez-le.`));
    else cb(new Error(`Format non supporté (${file.originalname}). Utilisez JPG, PNG, WEBP, PDF, Excel (.xlsx) ou CSV.`));
  },
});

// --- Sociétés (dossiers) ----------------------------------------------------

// Dossiers accessibles (voir accessSql), avec un résumé pour la vue « Mes clients ».
documentsRouter.get('/companies', async (req, res) => {
  const access = accessSql('c', '$1');
  const { rows } = await query(
    `SELECT c.*, ${access.role} AS role, ${access.level} AS access,
            (SELECT count(*) FROM documents d WHERE d.company_id = c.id)::int AS documents,
            (SELECT count(*) FROM documents d WHERE d.company_id = c.id AND d.status = 'review')::int AS to_review,
            (SELECT count(*) FROM entries e WHERE e.company_id = c.id AND e.status = 'draft' AND e.opening IS NULL)::int AS to_check,
            (SELECT count(*) FROM documents d WHERE d.company_id = c.id AND d.status IN ('pending', 'processing'))::int AS in_progress,
            (SELECT count(*) FROM documents d WHERE d.company_id = c.id AND d.status = 'error')::int AS errors,
            (SELECT max(created_at) FROM documents d WHERE d.company_id = c.id) AS last_document,
            (SELECT count(*) FROM documents d WHERE d.company_id = c.id AND d.created_at > now() - interval '30 days')::int AS last_30_days,
            (SELECT count(*) FROM company_members cm WHERE cm.company_id = c.id AND cm.role = 'client')::int AS client_users,
            COALESCE((SELECT json_agg(cy.year ORDER BY cy.year) FROM closed_years cy WHERE cy.company_id = c.id), '[]'::json) AS closed_years
       FROM companies c
      WHERE ${access.where}
      ORDER BY c.name`,
    [req.user.id]
  );
  if (req.app.locals.sync && (await query("SELECT to_regclass('ec_folders') AS t")).rows[0].t) {
    const rights = await query('SELECT company_id,permission FROM ec_folders');
    const labels = new Map(rights.rows.map(f=>[f.company_id,f.permission]));
    for (const row of rows) row.sync_permission = labels.get(row.id);
  }
  res.json({ companies: rows });
});

function companyFields(body) {
  const sales = ['services', 'marchandises', 'produits'];
  return {
    name: String(body?.name || '').trim(),
    matricule_fiscal: String(body?.matricule_fiscal || '').trim(),
    address: String(body?.address || '').trim().slice(0, 120),
    activity: String(body?.activity || '').trim(),
    sales_type: sales.includes(body?.sales_type) ? body.sales_type : 'services',
  };
}

documentsRouter.post('/companies', async (req, res) => {
  if (req.user.kind === 'client') return res.status(403).json({ error: 'Réservé au cabinet comptable' });
  if (!req.user.perms.clients_create) return res.status(403).json({ error: 'Création de dossiers clients non autorisée : demandez ce droit à un administrateur du cabinet.' });
  const f = companyFields(req.body);
  if (!f.name) return res.status(400).json({ error: 'Nom de la société obligatoire' });
  const max = companyLimit();
  if (max !== null && (await query('SELECT count(*)::int AS n FROM companies')).rows[0].n >= max) {
    return res.status(403).json({ error: `Compte démo limité à ${max} dossiers clients : contactez l'éditeur pour passer à un pack, votre licence et vos données restent les mêmes.` });
  }
  const { rows } = await query(
    `INSERT INTO companies (user_id, name, matricule_fiscal, activity, sales_type, address, cabinet_id)
     VALUES ($1, $2, $3, $4, $5, $6, (SELECT cabinet_id FROM users WHERE id = $1)) RETURNING *`,
    [req.user.id, f.name, f.matricule_fiscal, f.activity, f.sales_type, f.address]
  );
  // Un collaborateur garde l'accès au dossier qu'il crée (l'administrateur peut le changer).
  if (req.user.cabinet_id && req.user.cabinet_role !== 'admin') {
    await query(`INSERT INTO company_access (company_id, user_id, level, updated_by) VALUES ($1, $2, 'write', $2) ON CONFLICT DO NOTHING`, [rows[0].id, req.user.id]);
  }
  await ensurePlan(rows[0].id);
  res.json({ company: rows[0] });
});

documentsRouter.put('/companies/:companyId', loadCompany, async (req, res) => {
  const f = companyFields({ ...req.company, ...req.body });
  if (!f.name) return res.status(400).json({ error: 'Nom de la société obligatoire' });
  const { rows } = await query(
    `UPDATE companies SET name = $2, matricule_fiscal = $3, activity = $4, sales_type = $5, address = $6 WHERE id = $1 RETURNING *`,
    [req.company.id, f.name, f.matricule_fiscal, f.activity, f.sales_type, f.address]
  );
  res.json({ company: rows[0] });
});

documentsRouter.delete('/companies/:companyId', loadCompany, async (req, res) => {
  // Dossier du cabinet : droit donné par l'administrateur ; ancien dossier sans cabinet : son créateur.
  const allowed = req.company.cabinet_id ? req.user.perms.clients_delete && req.company.cabinet_id === req.user.cabinet_id : req.role === 'owner';
  if (!allowed) return res.status(403).json({ error: 'Suppression de dossiers clients non autorisée : demandez ce droit à un administrateur du cabinet.' });
  await query('DELETE FROM companies WHERE id = $1', [req.company.id]);
  res.json({ ok: true });
});

// --- Documents ----------------------------------------------------------------

documentsRouter.post('/companies/:companyId/documents', loadCompany, (req, res, next) => {
  upload.array('files', 50)(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    try {
      const files = req.files || [];
      if (!files.length) return res.status(400).json({ error: 'Aucun fichier reçu' });
      const typeHint = ['facture_achat', 'facture_vente', 'releve_bancaire'].includes(req.body.type_hint)
        ? req.body.type_hint
        : 'auto';
      const source = req.body.source === 'mobile' ? 'mobile' : 'web';
      // Relevés bancaires : compte du plan (532…) sur lequel passent les mouvements.
      let bankAccount = null;
      if (typeHint === 'releve_bancaire') {
        await ensurePlan(req.company.id);
        const banks = bankAccountsOf(await loadPlan(req.company.id));
        bankAccount = String(req.body.bank_account || '').trim() || null;
        if (bankAccount && !banks.some((a) => a.code === bankAccount)) {
          return res.status(400).json({ error: `Le compte ${bankAccount} n'est pas un compte bancaire du plan comptable de ce dossier.` });
        }
        if (!bankAccount && banks.length > 1 && req.role !== 'client') {
          return res.status(400).json({ error: 'Choisissez le compte bancaire du relevé (plan comptable) avant l\'envoi.' });
        }
      }
      // "single" : toutes les photos sont les pages d'un même document (scan mobile).
      // "separate" : chaque fichier est un document différent (glisser-déposer web).
      const groups = req.body.mode === 'single' ? [files] : files.map((f) => [f]);

      // Un fichier identique (même empreinte) déjà importé dans cette société n'est
      // pas importé une deuxième fois.
      const hashOf = (group) => {
        const h = crypto.createHash('sha256');
        for (const f of group) h.update(f.buffer);
        return h.digest('hex');
      };
      const duplicates = [];
      const results = []; // un résultat par document, dans l'ordre d'envoi
      const ids = await withTransaction(async (client) => {
        const created = [];
        const seen = new Set();
        for (const group of groups) {
          const name = group.length > 1 ? `${group[0].originalname} (+${group.length - 1} pages)` : group[0].originalname;
          const hash = hashOf(group);
          const { rows: existing } = await client.query(
            `SELECT id FROM documents WHERE company_id = $1 AND file_hash = $2 ORDER BY id LIMIT 1`,
            [req.company.id, hash]
          );
          if (existing[0] || seen.has(hash)) {
            duplicates.push({ name, existing_id: existing[0]?.id || null });
            results.push({ name, duplicate: true, existing_id: existing[0]?.id || null });
            continue;
          }
          seen.add(hash);
          const { rows } = await client.query(
            `INSERT INTO documents (company_id, user_id, source, type_hint, original_name, page_count, file_hash, bank_account)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
            [req.company.id, req.user.id, source, typeHint, name.slice(0, 200), group.length, hash, bankAccount]
          );
          let pageNo = 1;
          for (const f of group) {
            await client.query('INSERT INTO document_pages (document_id, page_no, mime, data) VALUES ($1, $2, $3, $4)', [
              rows[0].id,
              pageNo++,
              sheetMimeOf(f) || f.mimetype,
              f.buffer,
            ]);
          }
          created.push(rows[0].id);
          results.push({ name, id: rows[0].id });
        }
        return created;
      });
      kickWorker();
      res.json({ ids, duplicates, results, ai_ready: aiConfigured() });
    } catch (e) {
      next(e);
    }
  });
});

// Pages lues par l'IA : ce dossier, tout le cabinet, et le forfait de la licence.
async function aiPages(company) {
  const { rows } = await query(
    `SELECT COALESCE(sum(pages) FILTER (WHERE company_id = $1), 0)::int AS dossier,
            COALESCE(sum(pages) FILTER (WHERE company_id = $1 AND at >= date_trunc('month', now())), 0)::int AS dossier_month,
            COALESCE(sum(pages) FILTER (WHERE at >= date_trunc('month', now())), 0)::int AS cabinet_month
       FROM ai_page_reads WHERE company_id = $1 OR cabinet_id = $2`,
    [company.id, company.cabinet_id]
  );
  if (LOCAL) refreshAiPages({ maxAgeMs: 60000 }).catch(() => {}); // pour le prochain affichage
  return { ...rows[0], forfait: aiPagesInfo() };
}

// Document comptabilisé : par une personne du cabinet (« agent »), ou par l'IA seule (« ia »).
const DONE_BY = `(CASE WHEN documents.status = 'done' THEN CASE WHEN EXISTS (
    SELECT 1 FROM entries e WHERE e.document_id = documents.id AND (e.validated_by IS NOT NULL OR e.validated_at IS NOT NULL)) THEN 'agent' ELSE 'ia' END END)`;
// Filtres de la liste qui ne sont pas un statut simple.
const STATUS_FILTERS = {
  todo: `status IN ('review', 'pending', 'processing', 'error')`,
  done_agent: `${DONE_BY} = 'agent'`,
  done_ia: `${DONE_BY} = 'ia'`,
};

documentsRouter.get('/companies/:companyId/documents', loadCompany, async (req, res) => {
  const params = [req.company.id];
  let where = 'company_id = $1';
  if (req.query.journal) {
    params.push(String(req.query.journal));
    where += ` AND EXISTS (SELECT 1 FROM entries e WHERE e.document_id = documents.id AND e.journal = $${params.length})`;
  }
  if (req.query.type) {
    params.push(String(req.query.type));
    where += ` AND doc_type = $${params.length}`;
  }
  const scope = { where, params: [...params] }; // journal et type choisis, tous statuts
  if (Object.hasOwn(STATUS_FILTERS, String(req.query.status || ''))) where += ` AND ${STATUS_FILTERS[req.query.status]}`;
  else if (req.query.status) {
    params.push(String(req.query.status));
    where += ` AND status = $${params.length}`;
  }
  const limit = Math.min(Number(req.query.limit) || 100, 500);
  const { rows } = await query(
    `SELECT id, source, type_hint, doc_type, status, original_name, page_count, error, warnings, summary, ${DONE_BY} AS done_by,
            (SELECT COALESCE(NULLIF(u.name, ''), u.email) FROM users u WHERE u.id = documents.user_id) AS user_name,
            created_at, processed_at
       FROM documents WHERE ${where} ORDER BY created_at DESC LIMIT ${limit}`,
    params
  );
  // Compteurs de tous les documents importés du dossier (indépendants du filtre).
  const countDocs = async (cond, values) => (await query(
    `SELECT status, ${DONE_BY} AS done_by, coalesce(doc_type, '') AS doc_type, count(*)::int AS n, coalesce(sum(page_count), 0)::int AS pages,
            count(*) FILTER (WHERE created_at >= date_trunc('month', now()))::int AS month
       FROM documents WHERE ${cond} GROUP BY 1, 2, 3`,
    values
  )).rows;
  const counts = await countDocs('company_id = $1', [req.company.id]);
  // Nombres affichés sur les boutons de statut : dans le journal et le type choisis.
  const scoped = scope.params.length > 1 ? await countDocs(scope.where, scope.params) : counts;
  res.json({ documents: rows, counts, scoped, ai_ready: aiConfigured(), ai_pages: req.role === 'client' ? null : await aiPages(req.company) });
});

// Relance d'un coup tous les documents en erreur d'une société.
documentsRouter.post('/companies/:companyId/documents/retry-errors', loadCompany, async (req, res) => {
  const { rowCount } = await query(
    `UPDATE documents SET status = 'pending', attempts = 0, error = NULL, retry_after = NULL
      WHERE company_id = $1 AND status = 'error'`,
    [req.company.id]
  );
  kickWorker();
  res.json({ count: rowCount });
});

// Accès à un document : cabinet (propriétaire ou collaborateur) en lecture et
// écriture ; client en lecture seule (consulter le document et son traitement).
async function loadDocument(req, res, next) {
  const access = accessSql('c', '$2');
  const { rows } = await query(
    `SELECT d.*, ${access.role} AS access_role, ${access.level} AS access_level
       FROM documents d JOIN companies c ON c.id = d.company_id
      WHERE d.id = $1 AND ${access.where}`,
    [Number(req.params.id), req.user.id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Document introuvable' });
  if (rows[0].access_role === 'client' && req.method !== 'GET') return res.status(403).json({ error: 'Réservé au cabinet comptable' });
  if (!canWrite(rows[0].access_level, req.method)) return res.status(403).json({ error: READ_ONLY });
  req.role = rows[0].access_role;
  req.doc = rows[0];
  next();
}

export async function entriesWithLines(whereSql, params) {
  const { rows: entries } = await query(
    `SELECT e.*, to_char(e.entry_date, 'YYYY-MM-DD') AS entry_date,
            (SELECT COALESCE(NULLIF(u.name, ''), u.email) FROM users u WHERE u.id = e.validated_by) AS validated_by_name
       FROM entries e WHERE ${whereSql}
      ORDER BY e.entry_date, e.id`,
    params
  );
  if (!entries.length) return [];
  const { rows: lines } = await query(
    `SELECT * FROM entry_lines WHERE entry_id = ANY($1::int[]) ORDER BY entry_id, line_no, id`,
    [entries.map((e) => e.id)]
  );
  const byEntry = new Map(entries.map((e) => [e.id, { ...e, lines: [] }]));
  for (const l of lines) byEntry.get(l.entry_id).lines.push(l);
  return [...byEntry.values()];
}

documentsRouter.get('/documents/:id', loadDocument, async (req, res) => {
  const { rows: pages } = await query('SELECT page_no, mime FROM document_pages WHERE document_id = $1 ORDER BY page_no', [
    req.doc.id,
  ]);
  const entries = await entriesWithLines('e.document_id = $1', [req.doc.id]);
  if (req.doc.status === 'done') req.doc.done_by = entries.some((e) => e.validated_by || e.validated_at) ? 'agent' : 'ia';
  // Le client suit le traitement de ses documents ; les écritures restent côté cabinet.
  res.json({ document: req.doc, pages, entries: req.role === 'client' ? [] : entries, role: req.role });
});

documentsRouter.get('/documents/:id/pages/:page', loadDocument, async (req, res) => {
  const { rows } = await query('SELECT mime, data FROM document_pages WHERE document_id = $1 AND page_no = $2', [
    req.doc.id,
    Number(req.params.page),
  ]);
  if (!rows[0]) return res.status(404).end();
  // Tableur : aperçu lisible dans le navigateur (tableau), ou le fichier d'origine avec ?download=1.
  if (isSheet(rows[0].mime) && req.query.download !== '1') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
    return res.send(await sheetToHtml(rows[0].data, rows[0].mime).catch(() => '<p>Tableur illisible</p>'));
  }
  if (isSheet(rows[0].mime)) res.setHeader('Content-Disposition', `attachment; filename="document-${req.doc.id}${rows[0].mime.includes('csv') ? '.csv' : '.xlsx'}"`);
  res.setHeader('Content-Type', rows[0].mime);
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.send(rows[0].data);
});

documentsRouter.post('/documents/:id/reprocess', loadDocument, async (req, res) => {
  const hint = ['facture_achat', 'facture_vente', 'releve_bancaire', 'auto'].includes(req.body?.type_hint)
    ? req.body.type_hint
    : req.doc.type_hint;
  await query(`UPDATE documents SET status = 'pending', attempts = 0, error = NULL, retry_after = NULL, type_hint = $2 WHERE id = $1`, [
    req.doc.id,
    hint,
  ]);
  kickWorker();
  res.json({ ok: true });
});

// Compte bancaire d'un relevé, choisi ou corrigé : les écritures sont refaites sur ce
// compte (sans relancer l'IA).
documentsRouter.post('/documents/:id/bank-account', loadDocument, async (req, res) => {
  const code = String(req.body?.account || '').trim();
  const banks = bankAccountsOf(await loadPlan(req.doc.company_id));
  if (!banks.some((a) => a.code === code)) return res.status(400).json({ error: 'Choisissez un compte bancaire du plan comptable (532…).' });
  await query('UPDATE documents SET bank_account = $2 WHERE id = $1', [req.doc.id, code]);
  const extracted = req.doc.extracted;
  if (extracted?.doc_type === 'releve_bancaire' && ['done', 'review'].includes(req.doc.status)) {
    await rebuildDocument({ ...req.doc, bank_account: code }, extracted, { review: false });
  }
  res.json({ ok: true });
});

// « Ce n'est pas un doublon » : on relance la lecture en acceptant le document.
documentsRouter.post('/documents/:id/not-duplicate', loadDocument, async (req, res) => {
  await query(
    `UPDATE documents SET status = 'pending', attempts = 0, error = NULL, retry_after = NULL, allow_duplicate = true, duplicate_of = NULL
      WHERE id = $1`,
    [req.doc.id]
  );
  kickWorker();
  res.json({ ok: true });
});

// Taux de change d'une facture en devise, corrigé par l'utilisateur : les écritures
// sont recalculées en dinars (sans relancer l'IA).
documentsRouter.post('/documents/:id/fx', loadDocument, async (req, res) => {
  const raw = String(req.body?.rate ?? '').trim();
  const rate = Number(raw.replace(',', '.'));
  const extracted = req.doc.extracted;
  if (extracted?.doc_type === 'releve_bancaire') {
    // Relevé : taux unique pour tous les mouvements, ou vide = taux du jour de chaque mouvement.
    const bank = extracted.bank;
    if (!bank || !isForeignCurrency(bank.currency)) return res.status(400).json({ error: 'Ce relevé n\'est pas en devise' });
    if (raw && !(rate > 0 && rate < 100000)) return res.status(400).json({ error: 'Taux invalide' });
    bank.fx = { ...(bank.fx || {}), currency: String(bank.currency).trim().toUpperCase(), rate: raw ? rate : 0 };
    await rebuildDocument(req.doc, extracted);
    return res.json({ ok: true });
  }
  const inv = extracted?.invoice;
  if (!inv || !isForeignCurrency(inv.currency)) return res.status(400).json({ error: 'Ce document n\'est pas une facture en devise' });
  if (!(rate > 0 && rate < 100000)) return res.status(400).json({ error: 'Taux invalide' });
  inv.fx = { ...(inv.fx || {}), currency: String(inv.currency).trim().toUpperCase(), rate, source: 'taux saisi' };
  await rebuildDocument(req.doc, extracted);
  res.json({ ok: true });
});

// Recalcul des écritures avec les règles actuelles, à partir de ce que l'IA a déjà lu
// (aucun nouvel appel à l'IA).
documentsRouter.post('/documents/:id/rebuild', loadDocument, async (req, res) => {
  if (!req.doc.extracted || !['done', 'review'].includes(req.doc.status)) return res.status(400).json({ error: 'Document pas encore lu par l\'IA' });
  await rebuildDocument(req.doc, req.doc.extracted, { review: false });
  res.json({ ok: true });
});

documentsRouter.post('/companies/:companyId/documents/rebuild', loadCompany, async (req, res) => {
  if (req.role === 'client') return res.status(403).json({ error: 'Réservé au cabinet comptable' });
  res.json({ rebuilt: await rebuildCompanyDocuments(req.company.id) });
});

// Relevé bancaire, mode tableau : changement en masse du compte de contrepartie des
// mouvements et validation de plusieurs mouvements d'un coup. Le compte choisi est
// retenu pour le tiers ou pour le libellé (prochains relevés classés tout seuls).
// Tableau des mouvements d'un relevé : compte de contrepartie (créé ou renommé dans
// le plan si besoin), libellé et montant de chaque mouvement modifiés en une fois,
// puis validation. Le compte choisi est retenu (tiers ou libellé) pour les prochains relevés.
const AMOUNT_RE = /^\d[\d\s]*([.,]\d{1,3})?$/;
documentsRouter.post('/documents/:id/bank-lines', loadDocument, async (req, res) => {
  const updates = Array.isArray(req.body?.updates) ? req.body.updates.slice(0, 5000) : [];
  const validateIds = Array.isArray(req.body?.validate) ? req.body.validate.map(Number).filter(Boolean).slice(0, 5000) : [];
  const plan = await loadPlan(req.doc.company_id);
  const { rows: entries } = await query('SELECT id, label, partner FROM entries WHERE document_id = $1', [req.doc.id]);
  const { rows: lines } = await query(
    'SELECT l.id, l.entry_id, l.account, l.debit, l.credit FROM entry_lines l JOIN entries e ON e.id = l.entry_id WHERE e.document_id = $1',
    [req.doc.id]
  );
  const byId = new Map(entries.map((e) => [e.id, { ...e, lines: [] }]));
  for (const l of lines) byId.get(l.entry_id)?.lines.push(l);

  // Comptes nouveaux ou renommés : un intitulé par compte (le dernier saisi).
  const accLabels = new Map();
  for (const u of updates) {
    const code = String(u?.account || '').trim();
    if (code && String(u?.account_label || '').trim()) accLabels.set(code, u.account_label);
  }
  const accounts = await syncAccounts(req.doc.company_id, [...accLabels].map(([account, account_label]) => ({ account, account_label })), plan);

  const plans = [];
  for (const u of updates) {
    const e = byId.get(Number(u?.entry_id));
    if (!e) return res.status(400).json({ error: 'Mouvement introuvable dans ce relevé' });
    const code = String(u?.account || '').trim();
    const acc = plan.get(code);
    if (!acc) return res.status(400).json({ error: `Le compte ${code || '(vide)'} n'existe pas dans le plan comptable : saisissez son intitulé pour le créer` });
    if (acc.nature === 'R') return res.status(400).json({ error: `Le compte ${code} est un compte de regroupement : choisissez un compte de détail` });
    const step = { e, acc };
    if (u.label !== undefined) {
      step.label = String(u.label).replace(/\s+/g, ' ').trim().slice(0, 250);
      if (!step.label) return res.status(400).json({ error: 'Le libellé d\'un mouvement ne peut pas être vide' });
    }
    if (u.amount_in !== undefined || u.amount_out !== undefined) {
      const raw = [String(u.amount_in ?? '').trim(), String(u.amount_out ?? '').trim()];
      if (raw.some((v) => v && !AMOUNT_RE.test(v))) return res.status(400).json({ error: `Montant invalide pour « ${e.label} »` });
      const [inM, outM] = raw.map(toMillimes);
      if ((inM > 0) === (outM > 0)) return res.status(400).json({ error: `« ${e.label} » : saisissez soit une sortie, soit une entrée` });
      if (withoutTransfer(e.lines).length !== 2) return res.status(400).json({ error: `« ${e.label} » a plusieurs lignes : modifiez son montant dans la vue détaillée` });
      step.inM = inM;
      step.outM = outM;
    }
    plans.push(step);
  }

  const transfer = plans.some((p) => isCashAccountCode(p.acc.code)) ? await transferAccount(req.doc.company_id, plan) : null;
  await withTransaction(async (client) => {
    for (const { e, acc, label, inM, outM } of plans) {
      await removeTransfer(client, e.id);
      await client.query(
        `UPDATE entry_lines SET lettrage = NULL WHERE lettrage IN
           (SELECT lettrage FROM entry_lines WHERE entry_id = $1 AND lettrage IS NOT NULL)`,
        [e.id]
      );
      await client.query(
        `UPDATE entry_lines SET account = $2, account_label = $3 WHERE entry_id = $1 AND account !~ '^53[2-9]'`,
        [e.id, acc.code, acc.label]
      );
      if (label !== undefined) {
        await client.query('UPDATE entries SET label = $2 WHERE id = $1', [e.id, label]);
        await client.query('UPDATE entry_lines SET label = $2 WHERE entry_id = $1', [e.id, label]);
      }
      if (inM !== undefined) {
        // Ligne banque (532 à 539) : débit = entrée, crédit = sortie ; contrepartie à l'inverse.
        await client.query(
          `UPDATE entry_lines SET debit = CASE WHEN account ~ '^53[2-9]' THEN $2::numeric ELSE $3::numeric END,
                                  credit = CASE WHEN account ~ '^53[2-9]' THEN $3::numeric ELSE $2::numeric END
           WHERE entry_id = $1`,
          [e.id, fromMillimes(inM), fromMillimes(outM)]
        );
      }
      if (isCashAccountCode(acc.code)) await addTransfer(client, e.id, transfer);
      // Apprentissage sur le libellé lu sur le relevé (celui des prochains relevés).
      const key = e.partner ? partnerKey('banque', e.partner) : bankLabelKey(e.label);
      if (key) {
        await client.query(
          `INSERT INTO partner_rules (company_id, partner_key, account, account_label) VALUES ($1, $2, $3, $4)
           ON CONFLICT (company_id, partner_key) DO UPDATE SET account = EXCLUDED.account, account_label = EXCLUDED.account_label, updated_at = now()`,
          [req.doc.company_id, key, acc.code, acc.label]
        );
      }
    }
    if (validateIds.length) {
      await client.query(
        `UPDATE entries SET status = 'validated', validated_by = $3, validated_at = now() WHERE document_id = $1 AND id = ANY($2::int[])`,
        [req.doc.id, validateIds, req.user.id]
      );
    }
    const { rows } = await client.query(`SELECT count(*)::int AS n FROM entries WHERE document_id = $1 AND status = 'draft'`, [req.doc.id]);
    await client.query(`UPDATE documents SET status = $2 WHERE id = $1 AND status IN ('review', 'done')`, [req.doc.id, rows[0].n ? 'review' : 'done']);
  });
  await afterChange(req.doc.company_id);
  res.json({ updated: plans.length, validated: validateIds.length, accounts });
});

documentsRouter.post('/documents/:id/validate', loadDocument, async (req, res) => {
  await withTransaction(async (client) => {
    await client.query(`UPDATE entries SET status = 'validated', validated_by = $2, validated_at = now() WHERE document_id = $1`, [req.doc.id, req.user.id]);
    await client.query(`UPDATE documents SET status = 'done' WHERE id = $1`, [req.doc.id]);
  });
  res.json({ ok: true });
});

documentsRouter.delete('/documents/:id', loadDocument, async (req, res) => {
  await query('DELETE FROM documents WHERE id = $1', [req.doc.id]);
  await afterChange(req.doc.company_id);
  res.json({ ok: true });
});
