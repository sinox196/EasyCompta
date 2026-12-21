import { Router } from 'express';
import { query } from '../db.js';
import { requireAuth, loadCompany, requireCabinet } from '../auth.js';
import { toMillimes, fromMillimes } from '../accounting/money.js';
import { financialStatements } from '../accounting/etats.js';
import {
  bilanTN, resultatTN, sigTN, fluxTN, fluxDirectTN, treasury, openingBalances, immobilisationsNote, capitauxNote, netResult, detailNotes,
} from '../accounting/etats-tn.js';
import {
  runLettrage, clearLettrage, manualLettrage, lettrageLetters, echeancier, immobilisationsWithSchedule, generateDotations, runControls, syncImmobilisations,
} from '../accounting/automation.js';
import { aiConfigured } from '../ai/extract.js';
import { openingFilter } from '../accounting/opening.js';
import { loadPlan } from '../accounting/plan.js';
import { chatWithAgent } from '../chat-agent.js';
import { resolveEntries, ResolveError } from './agent.js';

export const analyseRouter = Router();
analyseRouter.use('/companies/:companyId', requireAuth, loadCompany);

const yearOf = (req) => Number(req.query.year || req.body?.year) || new Date().getFullYear();
const mapMoney = (obj) => Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, typeof v === 'number' ? fromMillimes(v) : v]));

// --- Lettrage et échéancier ----------------------------------------------------

analyseRouter.post('/companies/:companyId/lettrage/auto', async (req, res) => {
  res.json({ matched: await runLettrage(req.company.id) });
});

analyseRouter.post('/companies/:companyId/lettrage', async (req, res) => {
  const r = await manualLettrage(req.company.id, req.body?.line_ids);
  if (r.error) return res.status(400).json({ error: r.error });
  res.json(r);
});

analyseRouter.delete('/companies/:companyId/lettrage/:code', async (req, res) => {
  await clearLettrage(req.company.id, req.params.code);
  res.json({ ok: true });
});

analyseRouter.get('/companies/:companyId/lettrage', async (req, res) => {
  const { rows } = await query(
    `SELECT l.id, l.account, l.third_party, COALESCE(NULLIF(l.label, ''), e.label) AS label, l.debit, l.credit, l.lettrage, e.journal, e.document_id, e.piece_ref,
            to_char(e.entry_date, 'YYYY-MM-DD') AS date
       FROM entry_lines l JOIN entries e ON e.id = l.entry_id
      WHERE e.company_id = $1 AND COALESCE(e.opening, '') NOT IN ('auto', 'exercice', 'reprise') AND (l.account LIKE '401%' OR l.account LIKE '404%' OR l.account LIKE '411%')
      ORDER BY l.lettrage NULLS FIRST, e.entry_date, l.id`,
    [req.company.id]
  );
  const letters = await lettrageLetters(req.company.id);
  for (const r of rows) { const x = letters.get(r.lettrage); r.lettre = r.lettrage ? x?.letter || r.lettrage : ''; r.lettre_partiel = Boolean(x?.partial); }
  res.json({ lines: rows });
});

analyseRouter.get('/companies/:companyId/echeancier', async (req, res) => {
  res.json({ items: await echeancier(req.company.id) });
});

// --- Immobilisations -------------------------------------------------------------

analyseRouter.get('/companies/:companyId/immobilisations', async (req, res) => {
  await syncImmobilisations(req.company.id);
  res.json({ year: yearOf(req), items: await immobilisationsWithSchedule(req.company.id, yearOf(req)) });
});

analyseRouter.put('/companies/:companyId/immobilisations/:id', async (req, res) => {
  const rate = Number(req.body?.rate);
  if (!(rate > 0 && rate <= 100)) return res.status(400).json({ error: 'Taux entre 0 et 100 %' });
  const { rowCount } = await query(`UPDATE immobilisations SET rate = $3, label = COALESCE($4, label) WHERE id = $1 AND company_id = $2`, [
    Number(req.params.id), req.company.id, rate, req.body?.label ?? null,
  ]);
  if (!rowCount) return res.status(404).json({ error: 'Immobilisation introuvable' });
  res.json({ ok: true });
});

analyseRouter.post('/companies/:companyId/immobilisations/dotations', async (req, res) => {
  res.json(await generateDotations(req.company.id, yearOf(req)));
});

// --- États financiers et contrôles -----------------------------------------------

async function balanceUntil(companyId, from, to) {
  const { rows } = await query(
    `SELECT l.account, sum(l.debit) AS debit, sum(l.credit) AS credit
       FROM entries e JOIN entry_lines l ON l.entry_id = e.id
      WHERE e.company_id = $1 AND e.entry_date BETWEEN $2::date AND $3::date AND ${openingFilter('e', '$2::date')}
      GROUP BY l.account`,
    [companyId, from, to]
  );
  return rows.map((r) => ({ account: r.account, debit: toMillimes(r.debit), credit: toMillimes(r.credit) }));
}

analyseRouter.get('/companies/:companyId/etats', async (req, res) => {
  const year = yearOf(req);
  // Bilan : tous les mouvements jusqu'au 31/12 ; résultat : l'année seule.
  const [cumul, annee] = await Promise.all([
    balanceUntil(req.company.id, '1900-01-01', `${year}-12-31`),
    balanceUntil(req.company.id, `${year}-01-01`, `${year}-12-31`),
  ]);
  const { bilan } = financialStatements(cumul);
  const { resultat } = financialStatements(annee);
  // Le résultat des années précédentes non affecté reste dans le bilan comme « report ».
  const resultatCumul = financialStatements(cumul).resultat.net;
  const report = resultatCumul - resultat.net;
  const passif = bilan.passif.map((l) => (l.label === 'Résultat de la période' ? { ...l, amount: resultat.net } : l));
  if (report) passif.splice(1, 0, { label: 'Résultats des années précédentes', amount: report });
  res.json({
    year,
    resultat: {
      lines: resultat.lines.map(mapMoney),
      exploitation: fromMillimes(resultat.exploitation),
      totalProduits: fromMillimes(resultat.totalProduits),
      totalCharges: fromMillimes(resultat.totalCharges),
      net: fromMillimes(resultat.net),
    },
    bilan: {
      actif: bilan.actif.map(mapMoney),
      passif: passif.map(mapMoney),
      totalActif: fromMillimes(bilan.totalActif),
      totalPassif: fromMillimes(passif.reduce((s, l) => s + l.amount, 0)),
    },
  });
});

// États financiers complets (système comptable tunisien, NC 01) : exercice N et N-1.
async function movementsOf(companyId, from, to) {
  const { rows } = await query(
    `SELECT l.account, sum(l.debit) AS debit, sum(l.credit) AS credit
       FROM entries e JOIN entry_lines l ON l.entry_id = e.id
      WHERE e.company_id = $1 AND e.entry_date BETWEEN $2::date AND $3::date AND e.journal <> 'AN'
      GROUP BY l.account`,
    [companyId, from, to]
  );
  return rows.map((r) => ({ account: r.account, debit: toMillimes(r.debit), credit: toMillimes(r.credit) }));
}

// Écritures de l'exercice qui touchent la trésorerie (53 à 58, 506), avec toutes leurs lignes.
async function treasuryEntriesOf(companyId, from, to) {
  const { rows } = await query(
    `SELECT e.id, e.opening, l.account, l.debit, l.credit
       FROM entries e JOIN entry_lines l ON l.entry_id = e.id
      WHERE e.company_id = $1 AND e.entry_date BETWEEN $2::date AND $3::date AND e.journal <> 'AN'
        AND EXISTS (SELECT 1 FROM entry_lines t WHERE t.entry_id = e.id AND t.account ~ '^(5[3-8]|506)')
      ORDER BY e.id`,
    [companyId, from, to]
  );
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.id)) map.set(r.id, { lines: [], synthetic: r.opening === 'exercice' });
    map.get(r.id).lines.push({ account: r.account, debit: toMillimes(r.debit), credit: toMillimes(r.credit) });
  }
  return [...map.values()];
}

async function yearData(companyId, year) {
  const [cumul, annee, moves, cashEntries] = await Promise.all([
    balanceUntil(companyId, '1900-01-01', `${year}-12-31`),
    balanceUntil(companyId, `${year}-01-01`, `${year}-12-31`),
    movementsOf(companyId, `${year}-01-01`, `${year}-12-31`),
    treasuryEntriesOf(companyId, `${year}-01-01`, `${year}-12-31`),
  ]);
  const opening = openingBalances(cumul, moves);
  return { cumul, annee, moves, cashEntries, opening, hasData: annee.length > 0 || cumul.length > 0 };
}

const amounts = (v) => (v === null ? null : fromMillimes(v));
// Fusionne les colonnes N et N-1 d'un état (mêmes rubriques, même ordre).
const twoCols = (cur, prev) => cur.map((l, i) => ({ ...l, amount: amounts(l.amount), prev: prev ? amounts(prev[i].amount) : null }));

analyseRouter.get('/companies/:companyId/etats-financiers', async (req, res) => {
  const year = yearOf(req);
  const id = req.company.id;
  const [n, p, plan, drafts] = await Promise.all([
    yearData(id, year),
    yearData(id, year - 1),
    loadPlan(id),
    query(`SELECT count(*)::int AS n FROM entries WHERE company_id = $1 AND status = 'draft' AND date_part('year', entry_date) = $2`, [id, year]),
  ]);
  const withPrev = p.hasData;
  const bilanN = bilanTN(n.cumul, n.annee);
  const bilanP = withPrev ? bilanTN(p.cumul, p.annee) : null;
  const fluxN = fluxTN(n.moves, treasury(n.opening));
  const fluxP = withPrev ? fluxTN(p.moves, treasury(p.opening)) : null;
  const directN = fluxDirectTN(n.cashEntries, treasury(n.opening));
  const directP = withPrev ? fluxDirectTN(p.cashEntries, treasury(p.opening)) : null;
  const immo = immobilisationsNote(n.cumul, n.moves, (g) => plan.get(g)?.label);
  const startEquity = bilanTN(n.opening, []).equity;
  const cp = capitauxNote(startEquity, bilanN.equity, withPrev ? netResult(p.annee) : 0);
  const dn = detailNotes({
    cumul: n.cumul, year: n.annee, cumulPrev: withPrev ? p.cumul : null, yearPrev: withPrev ? p.annee : null,
    labelOf: (code) => plan.get(code)?.label, hasImmo: immo.rows.length > 0,
  });
  const withNote = (lines, refs) => lines.map((l) => (refs[l.key] ? { ...l, note: refs[l.key] } : l));
  const noteJson = (nt) => (nt.type !== 'detail' ? nt : {
    ...nt,
    total: fromMillimes(nt.total),
    prev: nt.prev === null ? null : fromMillimes(nt.prev),
    sections: nt.sections.map((sec) => ({ ...sec, rows: sec.rows.map((r) => ({ ...r, amount: fromMillimes(r.amount), prev: withPrev ? fromMillimes(r.prev) : null })) })),
  });
  const mapObj = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'number' ? fromMillimes(v) : v]));
  res.json({
    year,
    with_prev: withPrev,
    company: { name: req.company.name, matricule_fiscal: req.company.matricule_fiscal, activity: req.company.activity },
    drafts: drafts.rows[0].n,
    bilan: {
      actif: withNote(twoCols(bilanN.actif, bilanP?.actif), dn.refs.bilan),
      passif: withNote(twoCols(bilanN.passif, bilanP?.passif), dn.refs.bilan),
      ecart: fromMillimes(bilanN.ecart),
    },
    resultat: withNote(twoCols(resultatTN(n.annee), withPrev ? resultatTN(p.annee) : null), dn.refs.resultat),
    flux: {
      lines: twoCols(fluxN.lines, fluxP?.lines),
      ecart: fromMillimes(fluxN.variation - fluxN.treasuryMove),
      direct: twoCols(directN.lines, directP?.lines),
      direct_ecart: fromMillimes(directN.variation - fluxN.treasuryMove),
      attente: fromMillimes(directN.attente),
      imported: n.cashEntries.some((e) => e.synthetic),
    },
    sig: twoCols(sigTN(n.annee), withPrev ? sigTN(p.annee) : null),
    notes: {
      immobilisations: { rows: immo.rows.map(mapObj), total: mapObj(immo.total) },
      capitaux: cp.map(mapObj),
      list: dn.list.map(noteJson),
    },
  });
});

analyseRouter.get('/companies/:companyId/controles', async (req, res) => {
  res.json({ checks: await runControls(req.company.id, yearOf(req)) });
});

analyseRouter.get('/companies/:companyId/evolution', async (req, res) => {
  const { rows } = await query(
    `SELECT to_char(e.entry_date, 'MM') AS month,
            COALESCE(sum(CASE WHEN l.account LIKE '7%' THEN l.credit - l.debit END), 0) AS produits,
            COALESCE(sum(CASE WHEN l.account LIKE '6%' THEN l.debit - l.credit END), 0) AS charges
       FROM entries e JOIN entry_lines l ON l.entry_id = e.id
      WHERE e.company_id = $1 AND e.journal <> 'AN' AND date_part('year', e.entry_date) = $2
      GROUP BY 1 ORDER BY 1`,
    [req.company.id, yearOf(req)]
  );
  const { rows: lettrer } = await query(
    `SELECT count(*)::int AS n FROM entry_lines l JOIN entries e ON e.id = l.entry_id
      WHERE e.company_id = $1 AND l.lettrage IS NULL AND COALESCE(e.opening, '') NOT IN ('auto', 'exercice', 'reprise') AND (l.account LIKE '401%' OR l.account LIKE '404%' OR l.account LIKE '411%')`,
    [req.company.id]
  );
  const { rows: lastBank } = await query(
    `SELECT max(processed_at) AS at FROM documents WHERE company_id = $1 AND doc_type = 'releve_bancaire'`,
    [req.company.id]
  );
  res.json({ months: rows, a_lettrer: lettrer[0].n, dernier_releve: lastBank[0].at });
});

// --- Assistant IA ----------------------------------------------------------------

async function assistantContext(company, year) {
  const [bal, ech, checks] = await Promise.all([
    balanceUntil(company.id, `${year}-01-01`, `${year}-12-31`),
    echeancier(company.id),
    runControls(company.id, year),
  ]);
  const { rows: partners } = await query(
    `SELECT l.third_party, l.account, sum(l.debit) AS debit, sum(l.credit) AS credit, count(*)::int AS n
       FROM entries e JOIN entry_lines l ON l.entry_id = e.id
      WHERE e.company_id = $1 AND e.journal <> 'AN' AND date_part('year', e.entry_date) = $2 AND l.third_party <> ''
        AND (l.account LIKE '40%' OR l.account LIKE '411%' OR l.account LIKE '6%' OR l.account LIKE '7%')
      GROUP BY 1, 2 ORDER BY sum(l.debit + l.credit) DESC LIMIT 40`,
    [company.id, year]
  );
  const { rows: recent } = await query(
    `SELECT to_char(e.entry_date, 'YYYY-MM-DD') AS date, e.journal, e.label,
            (SELECT sum(debit) FROM entry_lines WHERE entry_id = e.id) AS montant
       FROM entries e WHERE e.company_id = $1 ORDER BY e.entry_date DESC, e.id DESC LIMIT 30`,
    [company.id]
  );
  const { resultat, bilan } = financialStatements(bal);
  return {
    societe: { nom: company.name, matricule_fiscal: company.matricule_fiscal, activite: company.activity },
    exercice: year,
    date_du_jour: new Date().toISOString().slice(0, 10),
    resultat: { produits: fromMillimes(resultat.totalProduits), charges: fromMillimes(resultat.totalCharges), net: fromMillimes(resultat.net), detail: resultat.lines.map(mapMoney) },
    tresorerie: bilan.actif.find((l) => l.label.startsWith('Banques')) ? fromMillimes(bilan.actif.find((l) => l.label.startsWith('Banques')).amount) : '0.000',
    balance: bal.map((b) => ({ compte: b.account, debit: fromMillimes(b.debit), credit: fromMillimes(b.credit) })),
    tiers: partners,
    factures_non_reglees: ech.slice(0, 60),
    controles: checks,
    dernieres_ecritures: recent,
  };
}

const ASSISTANT_PROMPT = `Tu es l'assistant comptable d'EasyCompta, une application tunisienne de comptabilité automatique. Ton interlocuteur n'est pas comptable : explique simplement, sans jargon (ou en expliquant le jargon), avec des chiffres précis tirés des données.

Règles :
- Réponds dans la langue de la question (français, arabe ou dialecte tunisien en lettres latines).
- Utilise UNIQUEMENT les données fournies (le JSON ci-dessous et, si tu en as, les résultats de tes outils). Si l'information n'y est pas, dis-le et indique quel document scanner.
- Montants en dinars tunisiens avec 3 décimales.
- Pour une question fiscale ou juridique, donne la réponse générale puis recommande de la faire confirmer par un expert-comptable.
- Réponses courtes : quelques phrases ou une petite liste.

Données comptables de la société (JSON) :
`;

analyseRouter.post('/companies/:companyId/assistant', async (req, res) => {
  if (!aiConfigured()) return res.status(503).json({ error: 'IA non configurée sur le serveur' });
  const history = Array.isArray(req.body?.messages) ? req.body.messages : [];
  const messages = history
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .slice(-12)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));
  if (!messages.length || messages[messages.length - 1].role !== 'user') return res.status(400).json({ error: 'Question manquante' });
  const context = await assistantContext(req.company, yearOf(req));
  try {
    const { answer, actions } = await chatWithAgent({
      company: req.company, canAct: req.role !== 'client', messages, basePrompt: ASSISTANT_PROMPT + JSON.stringify(context),
    });
    res.json({ answer, actions });
  } catch (err) {
    console.warn('[assistant]', err.status || '', err.message);
    res.status(502).json({ error: 'L\'assistant ne répond pas, réessayez.' });
  }
});

// Action proposée par l'agent du chat, appliquée après le clic « Appliquer ». La demande
// est contrôlée à nouveau ici (dossier, brouillons, compte du plan) : le navigateur ne
// fait que transmettre ce que l'utilisateur a accepté. Chaque action est journalisée.
analyseRouter.post('/companies/:companyId/assistant/apply', requireCabinet, async (req, res) => {
  const a = req.body?.action || {};
  const cid = req.company.id;
  const ids = [...new Set((Array.isArray(a.entry_ids) ? a.entry_ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 500);
  if (!ids.length) return res.status(400).json({ error: 'Aucune écriture dans cette proposition' });
  const summary = String(a.resume || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  try {
    let result;
    let payload;
    if (a.type === 'valider') {
      const { rows } = await query(`SELECT id FROM entries WHERE company_id = $1 AND id = ANY($2::int[]) AND status = 'draft'`, [cid, ids]);
      if (!rows.length) return res.status(400).json({ error: 'Ces écritures sont déjà validées' });
      result = await resolveEntries(cid, req.user.id, rows.map((r) => ({ entry_id: r.id })), { validate: true });
      payload = { entry_ids: rows.map((r) => r.id) };
    } else if (a.type === 'compte') {
      const code = String(a.account || '').trim();
      if (!/^\d{2,10}$/.test(code)) return res.status(400).json({ error: 'Compte invalide' });
      // L'intitulé ne sert qu'à créer un compte absent : jamais à renommer un compte existant.
      const plan = await loadPlan(cid);
      const label = plan.has(code) ? '' : String(a.account_label || '').slice(0, 200);
      const validate = a.validate === true;
      // Déjà fait (second clic, autre onglet) : rien à refaire ni à journaliser.
      const { rows } = await query(
        `SELECT id FROM entries e WHERE company_id = $1 AND id = ANY($2::int[])
            AND (NOT EXISTS (SELECT 1 FROM entry_lines l WHERE l.entry_id = e.id AND l.account = $3) OR ($4 AND status = 'draft'))`,
        [cid, ids, code, validate]
      );
      if (!rows.length) return res.status(400).json({ error: 'Déjà appliqué' });
      const todo = rows.map((r) => r.id);
      result = await resolveEntries(cid, req.user.id, todo.map((id) => ({ entry_id: id, account: code, account_label: label })), { validate });
      payload = { entry_ids: todo, account: code, validate, ...(label ? { new_account: label } : {}) };
    } else {
      return res.status(400).json({ error: 'Action inconnue' });
    }
    const kind = a.type;
    const text = summary || (kind === 'valider' ? `Valider ${payload.entry_ids.length} écriture(s)` : `Passer ${payload.entry_ids.length} écriture(s) en ${payload.account}`);
    await query('INSERT INTO agent_actions (company_id, user_id, kind, summary, payload) VALUES ($1, $2, $3, $4, $5)', [
      cid, req.user.id, kind, text, JSON.stringify({ ...payload, updated: result.updated, validated: result.validated }),
    ]);
    res.json({ ok: true, ...result });
  } catch (err) {
    if (err instanceof ResolveError) return res.status(400).json({ error: err.message });
    throw err;
  }
});

// Journal des actions de l'assistant appliquées dans ce dossier.
analyseRouter.get('/companies/:companyId/assistant/actions', requireCabinet, async (req, res) => {
  const { rows } = await query(
    `SELECT a.id, a.kind, a.summary, a.payload, a.created_at, COALESCE(NULLIF(u.name, ''), u.email) AS user_name
       FROM agent_actions a LEFT JOIN users u ON u.id = a.user_id
      WHERE a.company_id = $1 ORDER BY a.created_at DESC, a.id DESC LIMIT 30`,
    [req.company.id]
  );
  res.json({ actions: rows });
});
