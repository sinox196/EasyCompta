import { query } from './db.js';
import { loadPlan } from './accounting/plan.js';
import { echeancier } from './accounting/automation.js';
import { toMillimes, fromMillimes } from './accounting/money.js';
import { declarationOf } from './routes/declaration.js';
import { mainLine } from './routes/agent.js';
import { askAI, agentStep, agentToolsAvailable, agentFallbackToText } from './ai/extract.js';
import { askGemini } from './ai/gemini.js';

// Agent du chat : l'assistant cherche lui-même dans la comptabilité (outils de lecture)
// et PROPOSE des actions (valider, changer de compte). Rien n'est modifié ici : chaque
// proposition est affichée avec un bouton « Appliquer », et c'est la route
// /assistant/apply qui l'exécute, après un nouveau contrôle, et la journalise.
// Hors de portée de l'agent : supprimer, changer les accès, clôturer, changer un montant.

const MAX_STEPS = 8;
const MAX_ACTIONS = 5;

// Pages de l'application vers lesquelles l'agent peut proposer un lien.
const PAGES = {
  tableau_de_bord: 'dashboard', documents: 'documents', journal: 'journal', balance: 'balance', tva: 'tva',
  declaration: 'declaration', echeancier: 'echeancier', etats_financiers: 'etats', immobilisations: 'immobilisations',
  controles: 'controles', plan_comptable: 'plan', a_verifier: 'agent',
};

const str = (description) => ({ type: 'string', description });
const ids = { type: 'array', items: { type: 'integer' }, description: 'Identifiants (id) des écritures, tels que renvoyés par chercher_ecritures.' };

const TOOLS = [
  {
    name: 'chercher_ecritures',
    description: 'Cherche des écritures comptables du dossier. Renvoie le nombre total trouvé, le montant total et la liste (id, date, journal, libellé, tiers, compte principal, montant, statut, question de l\'agent). À utiliser avant toute proposition d\'action, pour obtenir les id.',
    input_schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        texte: str('Mots à chercher dans le libellé, le tiers ou les lignes (tous les mots doivent apparaître). Ex. « frais », « STEG ».'),
        compte: str('Préfixe de compte : seules les écritures ayant une ligne sur un compte commençant ainsi. Ex. « 627 », « 401 ».'),
        journal: str('Code journal : ACH, VTE, BQ, CAI, OD…'),
        statut: { type: 'string', enum: ['brouillon', 'validee', 'tous'], description: 'brouillon = à vérifier. Par défaut : tous.' },
        date_debut: str('AAAA-MM-JJ inclus.'),
        date_fin: str('AAAA-MM-JJ inclus.'),
        montant_min: { type: 'number' },
        montant_max: { type: 'number' },
        limite: { type: 'integer', description: 'Nombre maximum d\'écritures listées (50 par défaut, 200 au plus).' },
      },
    },
  },
  {
    name: 'factures_ouvertes',
    description: 'Factures non réglées (échéancier) : à payer aux fournisseurs ou à encaisser des clients, avec échéance et retard.',
    input_schema: {
      type: 'object',
      additionalProperties: false,
      properties: { type: { type: 'string', enum: ['a_payer', 'a_encaisser', 'tous'] } },
    },
  },
  {
    name: 'declaration_mensuelle',
    description: 'Déclaration mensuelle d\'un mois (formulaire officiel) : rubriques avec base, taux, montant et comptes repris (retenues à la source, TFP, FOPROLOS, TVA, FODEC, timbre, TCL), crédit de TVA, total à payer, statut (brouillon ou validée), rubriques restant à vérifier et écritures à vérifier.',
    input_schema: {
      type: 'object',
      additionalProperties: false,
      required: ['mois'],
      properties: { mois: str('AAAA-MM') },
    },
  },
  {
    name: 'chercher_comptes',
    description: 'Cherche des comptes de détail dans le plan comptable du dossier, par numéro (préfixe) ou par mots de l\'intitulé.',
    input_schema: {
      type: 'object',
      additionalProperties: false,
      required: ['texte'],
      properties: { texte: str('Ex. « 606 », « électricité », « loyer ».') },
    },
  },
  {
    name: 'proposer_validation',
    write: true,
    description: 'Propose à l\'utilisateur de valider des écritures en brouillon. N\'exécute rien : un bouton « Appliquer » s\'affiche sous ta réponse.',
    input_schema: {
      type: 'object',
      additionalProperties: false,
      required: ['ecritures', 'resume'],
      properties: { ecritures: ids, resume: str('Une phrase courte, ex. « Valider 4 frais bancaires de novembre ».') },
    },
  },
  {
    name: 'proposer_changement_compte',
    write: true,
    description: 'Propose de passer des écritures sur un autre compte (la contrepartie de la banque, la charge d\'un achat ou le produit d\'une vente), et éventuellement de les valider. L\'agent retient la règle pour ce tiers. N\'exécute rien : un bouton « Appliquer » s\'affiche.',
    input_schema: {
      type: 'object',
      additionalProperties: false,
      required: ['ecritures', 'compte', 'valider', 'resume'],
      properties: {
        ecritures: ids,
        compte: str('Compte de détail cible, ex. « 606 ».'),
        intitule_nouveau_compte: str('Seulement si le compte n\'existe pas encore dans le plan : son intitulé, pour le créer.'),
        valider: { type: 'boolean', description: 'Valider aussi les écritures.' },
        resume: str('Une phrase courte, ex. « Passer 3 factures STEG en 606 et les valider ».'),
      },
    },
  },
  {
    name: 'proposer_lien',
    write: true,
    description: 'Affiche un bouton qui ouvre une page de l\'application (ex. la déclaration du mois).',
    input_schema: {
      type: 'object',
      additionalProperties: false,
      required: ['page', 'libelle'],
      properties: { page: { type: 'string', enum: Object.keys(PAGES) }, libelle: str('Texte du bouton.') },
    },
  },
];

const AGENT_RULES = `
Outils :
- Le JSON plus bas est un résumé. Pour le détail (écritures précises, un mois, un tiers), utilise les outils de recherche.
- Tu ne modifies jamais rien toi-même. Pour valider des écritures ou changer leur compte : cherche d'abord les écritures (chercher_ecritures), puis appelle proposer_validation ou proposer_changement_compte. L'utilisateur voit alors un bouton « Appliquer » et décide. Dans ta réponse, dis ce que tu proposes (nombre d'écritures, montant) et qu'il faut cliquer sur « Appliquer ». N'écris jamais qu'une action est faite.
- Pour un changement de compte, vérifie que le compte existe (chercher_comptes). Choisis un compte de détail, jamais un compte de regroupement.
- Tu ne peux pas supprimer de documents ni de dossiers, changer les accès ou les membres, clôturer l'exercice ni modifier un montant : explique où le faire dans l'application.
- Si la demande est ambiguë (quel mois, quel compte, quelles écritures), pose une question courte plutôt que deviner. Un mois sans année désigne celui de la date du jour ou le plus récent passé.
`;

// --- Lecture --------------------------------------------------------------------------

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const money = (v) => fromMillimes(toMillimes(v));

// Écritures avec leur montant (la banque pour un relevé, sinon le total au débit) et leur
// ligne principale (celle dont l'agent peut changer le compte).
async function fetchEntries(companyId, extraWhere, params, limit = 2000) {
  const { rows } = await query(
    `SELECT * FROM (
       SELECT e.id, e.document_id, e.journal, to_char(e.entry_date, 'YYYY-MM-DD') AS date, e.label, e.partner, e.partner_scope,
              e.status, e.agent_note,
              (SELECT COALESCE(max(CASE WHEN x.account LIKE '532%' AND e.journal = 'BQ' THEN x.debit + x.credit END), sum(x.debit))
                 FROM entry_lines x WHERE x.entry_id = e.id) AS montant,
              (SELECT bool_or(x.account LIKE '532%' AND x.debit > 0) FROM entry_lines x WHERE x.entry_id = e.id) AS entree
         FROM entries e
        WHERE e.company_id = $1 AND e.opening IS NULL ${extraWhere.entries || ''}
     ) t WHERE true ${extraWhere.amount || ''}
     ORDER BY t.date, t.id LIMIT ${limit}`,
    [companyId, ...params]
  );
  if (!rows.length) return rows;
  const { rows: lines } = await query(
    'SELECT entry_id, account, account_label, lettrage FROM entry_lines WHERE entry_id = ANY($1::int[]) ORDER BY entry_id, line_no',
    [rows.map((r) => r.id)]
  );
  const byEntry = new Map();
  for (const l of lines) {
    if (!byEntry.has(l.entry_id)) byEntry.set(l.entry_id, []);
    byEntry.get(l.entry_id).push(l);
  }
  return rows.map((r) => ({ ...r, main: mainLine(r, byEntry.get(r.id) || []) || null }));
}

const asItem = (e) => ({
  id: e.id,
  date: e.date,
  journal: e.journal,
  libelle: e.label,
  tiers: e.partner || '',
  compte: e.main?.account || '',
  intitule_compte: e.main?.account_label || '',
  montant: money(e.montant || 0),
  ...(e.journal === 'BQ' ? { sens: e.entree ? 'entree' : 'sortie' } : {}),
  statut: e.status === 'draft' ? 'brouillon' : 'validee',
  ...(e.status === 'draft' && e.agent_note ? { question: e.agent_note } : {}),
  ...(e.main ? {} : { compte_modifiable: false }),
  ...(e.main?.lettrage ? { rattachee_a_une_facture: true } : {}),
});

async function searchEntries(companyId, input = {}) {
  const params = [];
  const p = (v) => { params.push(v); return `$${params.length + 1}`; };
  let w = '';
  const words = String(input.texte || '').trim().split(/\s+/).filter(Boolean).slice(0, 6);
  for (const word of words) {
    const ref = p(`%${word.replace(/[%_\\]/g, '\\$&')}%`);
    w += ` AND (e.label ILIKE ${ref} OR e.partner ILIKE ${ref} OR EXISTS (SELECT 1 FROM entry_lines y WHERE y.entry_id = e.id
             AND (y.label ILIKE ${ref} OR y.third_party ILIKE ${ref} OR y.account_label ILIKE ${ref})))`;
  }
  const compte = String(input.compte || '').trim();
  if (/^\d{1,10}$/.test(compte)) w += ` AND EXISTS (SELECT 1 FROM entry_lines y WHERE y.entry_id = e.id AND y.account LIKE ${p(`${compte}%`)})`;
  const journal = String(input.journal || '').trim().toUpperCase();
  if (/^[A-Z]{2,4}$/.test(journal)) w += ` AND e.journal = ${p(journal)}`;
  if (input.statut === 'brouillon') w += ` AND e.status = 'draft'`;
  if (input.statut === 'validee') w += ` AND e.status = 'validated'`;
  if (DATE.test(input.date_debut || '')) w += ` AND e.entry_date >= ${p(input.date_debut)}::date`;
  if (DATE.test(input.date_fin || '')) w += ` AND e.entry_date <= ${p(input.date_fin)}::date`;
  let a = '';
  if (Number.isFinite(input.montant_min)) a += ` AND t.montant >= ${p(input.montant_min)}`;
  if (Number.isFinite(input.montant_max)) a += ` AND t.montant <= ${p(input.montant_max)}`;
  const all = await fetchEntries(companyId, { entries: w, amount: a }, params);
  const limit = Math.min(200, Math.max(1, Number(input.limite) || 50));
  const total = all.reduce((s, e) => s + toMillimes(e.montant || 0), 0);
  return {
    total: all.length,
    ...(all.length >= 2000 ? { attention: 'Plus de 2000 écritures : affinez la recherche.' } : {}),
    montant_total: fromMillimes(total),
    brouillons: all.filter((e) => e.status === 'draft').length,
    ecritures: all.slice(0, limit).map(asItem),
    ...(all.length > limit ? { note: `${all.length - limit} écriture(s) non listée(s) : augmentez la limite ou affinez.` } : {}),
  };
}

async function openInvoices(companyId, input = {}) {
  let items = await echeancier(companyId);
  if (input.type === 'a_payer' || input.type === 'a_encaisser') items = items.filter((i) => i.type === input.type);
  const sum = (list) => fromMillimes(list.reduce((s, i) => s + toMillimes(i.amount), 0));
  return {
    nombre: items.length,
    total_a_payer: sum(items.filter((i) => i.type === 'a_payer')),
    total_a_encaisser: sum(items.filter((i) => i.type === 'a_encaisser')),
    en_retard: items.filter((i) => i.late).length,
    factures: items.slice(0, 60).map((i) => ({
      type: i.type, tiers: i.partner, montant: money(i.amount), date: i.date, echeance: i.due_date,
      ...(i.late ? { jours_de_retard: i.days_late } : {}), ...(i.partial ? { partiellement_reglee: true } : {}), piece: i.piece_ref || '',
    })),
  };
}

async function declaration(company, input = {}) {
  if (!/^\d{4}-\d{2}$/.test(input.mois || '')) throw new Error('Mois attendu au format AAAA-MM');
  const d = await declarationOf(company, input.mois);
  return {
    mois: d.month,
    statut: d.status === 'validated' ? 'validée' : 'brouillon',
    date_limite: d.deadline,
    tva: d.tva,
    rubriques: d.rubriques.filter((x) => Number(x.amount) || Number(x.base))
      .map((x) => ({ rubrique: x.fr, taux: x.rate, base: x.base, montant: x.amount, comptes: x.accounts.amount.join(', ') })),
    recapitulatif: d.summary.map((s) => ({ impot: s.fr, montant: s.amount })),
    total_a_payer: d.total,
    rubriques_a_verifier: d.unchecked.length,
    comptes_fiscaux_non_affectes: d.unmapped.map((u) => u.account),
    ecritures_a_verifier_ce_mois: d.drafts,
  };
}

const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

async function searchAccounts(companyId, input = {}) {
  const plan = await loadPlan(companyId);
  const q = norm(input.texte).trim();
  const words = q.split(/\s+/).filter(Boolean);
  const list = [...plan.values()]
    .filter((a) => a.nature !== 'R')
    .filter((a) => (/^\d+$/.test(q) ? a.code.startsWith(q) : words.every((w) => norm(a.label).includes(w) || a.code.startsWith(w))))
    .sort((x, y) => x.code.localeCompare(y.code))
    .slice(0, 30);
  return { comptes: list.map((a) => ({ compte: a.code, intitule: a.label, ...(a.auxiliary ? { auxiliaire: true } : {}) })) };
}

// --- Propositions -----------------------------------------------------------------------

const preview = (list) => list.slice(0, 8).map((e) => ({ date: e.date, libelle: e.label, tiers: e.partner || '', montant: money(e.montant || 0), compte: e.main?.account || '' }));
const totalOf = (list) => fromMillimes(list.reduce((s, e) => s + toMillimes(e.montant || 0), 0));

function entryIds(input) {
  const list = Array.isArray(input.ecritures) ? input.ecritures : [];
  return [...new Set(list.map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 500);
}

function addAction(ctx, action) {
  if (ctx.actions.length >= MAX_ACTIONS) throw new Error(`${MAX_ACTIONS} propositions au plus par réponse`);
  const a = { id: `a${ctx.actions.length + 1}`, ...action };
  ctx.actions.push(a);
  return a;
}

async function proposeValidation(ctx, input = {}) {
  const wanted = entryIds(input);
  if (!wanted.length) throw new Error('Aucune écriture : donnez les id trouvés avec chercher_ecritures');
  const found = await fetchEntries(ctx.company.id, { entries: ' AND e.id = ANY($2::int[])' }, [wanted]);
  const drafts = found.filter((e) => e.status === 'draft');
  if (!drafts.length) throw new Error('Aucune de ces écritures n\'est en brouillon : rien à valider');
  addAction(ctx, {
    type: 'valider', resume: String(input.resume || 'Valider les écritures').slice(0, 200),
    entry_ids: drafts.map((e) => e.id), count: drafts.length, total: totalOf(drafts), items: preview(drafts),
  });
  return {
    proposition_affichee: true,
    ecritures: drafts.length,
    montant_total: totalOf(drafts),
    ...(found.length < wanted.length ? { introuvables: wanted.length - found.length } : {}),
    ...(found.length > drafts.length ? { deja_validees: found.length - drafts.length } : {}),
  };
}

async function proposeAccount(ctx, input = {}) {
  const wanted = entryIds(input);
  if (!wanted.length) throw new Error('Aucune écriture : donnez les id trouvés avec chercher_ecritures');
  const code = String(input.compte || '').trim();
  if (!/^\d{2,10}$/.test(code)) throw new Error('Numéro de compte invalide');
  const plan = await loadPlan(ctx.company.id);
  const acc = plan.get(code);
  const newLabel = String(input.intitule_nouveau_compte || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!acc && !newLabel) throw new Error(`Le compte ${code} n'existe pas dans le plan : cherchez-en un avec chercher_comptes, ou donnez intitule_nouveau_compte pour le créer`);
  if (acc?.nature === 'R') throw new Error(`Le compte ${code} est un compte de regroupement : choisissez un compte de détail (chercher_comptes)`);
  const validate = Boolean(input.valider);
  const found = await fetchEntries(ctx.company.id, { entries: ' AND e.id = ANY($2::int[])' }, [wanted]);
  // Un règlement déjà rattaché à sa facture (lettré) garde son compte de tiers : le passer
  // en charge compterait la dépense deux fois.
  const lettered = found.filter((e) => e.main?.lettrage);
  const editable = found.filter((e) => e.main && !e.main.lettrage);
  const todo = editable.filter((e) => e.main.account !== code || (validate && e.status === 'draft'));
  if (!todo.length) {
    if (editable.length) throw new Error(`Ces écritures sont déjà en ${code}${validate ? ' et validées' : ''}`);
    if (lettered.length) throw new Error('Ces écritures sont des règlements déjà rattachés à leur facture : leur compte ne change pas');
    throw new Error('Ces écritures ont plusieurs lignes : leur compte se modifie dans le document');
  }
  addAction(ctx, {
    type: 'compte', resume: String(input.resume || `Passer en ${code}`).slice(0, 200),
    account: code, account_label: acc ? acc.label : newLabel, new_account: !acc, validate,
    entry_ids: todo.map((e) => e.id), count: todo.length, total: totalOf(todo), items: preview(todo),
  });
  return {
    proposition_affichee: true,
    ecritures: todo.length,
    montant_total: totalOf(todo),
    compte: `${code} — ${acc ? acc.label : `${newLabel} (nouveau compte)`}`,
    ...(found.length < wanted.length ? { introuvables: wanted.length - found.length } : {}),
    ...(lettered.length ? { exclues_reglements_rattaches_a_une_facture: lettered.length } : {}),
    ...(found.length > editable.length + lettered.length ? { non_modifiables: found.length - editable.length - lettered.length } : {}),
  };
}

function proposeLink(ctx, input = {}) {
  const route = PAGES[input.page];
  if (!route) throw new Error('Page inconnue');
  addAction(ctx, { type: 'lien', href: `#/${route}`, resume: String(input.libelle || 'Ouvrir').slice(0, 80) });
  return { bouton_affiche: true };
}

const EXEC = {
  chercher_ecritures: (ctx, i) => searchEntries(ctx.company.id, i),
  factures_ouvertes: (ctx, i) => openInvoices(ctx.company.id, i),
  declaration_mensuelle: (ctx, i) => declaration(ctx.company, i),
  chercher_comptes: (ctx, i) => searchAccounts(ctx.company.id, i),
  proposer_validation: proposeValidation,
  proposer_changement_compte: proposeAccount,
  proposer_lien: proposeLink,
};

async function execTool(ctx, name, input) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool || (tool.write && !ctx.canAct)) throw new Error(`Outil indisponible : ${name}`);
  return EXEC[name](ctx, input && typeof input === 'object' ? input : {});
}

// --- Boucle -----------------------------------------------------------------------------

const textOf = (message) => message.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();

async function claudeLoop(ctx, system, messages) {
  const tools = TOOLS.filter((t) => ctx.canAct || !t.write).map(({ write, ...t }) => t);
  const msgs = [...messages];
  for (let step = 0; step < MAX_STEPS; step++) {
    const res = await agentStep({ system, messages: msgs, tools });
    if (res.stop_reason === 'refusal') throw new Error('L\'assistant a refusé de répondre.');
    if (res.stop_reason !== 'tool_use') return textOf(res) || 'Je n\'ai pas pu formuler de réponse, reformulez la question.';
    msgs.push({ role: 'assistant', content: res.content });
    const results = [];
    for (const block of res.content) {
      if (block.type !== 'tool_use') continue;
      try {
        const out = await execTool(ctx, block.name, block.input);
        results.push({ type: 'tool_result', tool_use_id: block.id, content: JSON.stringify(out) });
      } catch (err) {
        results.push({ type: 'tool_result', tool_use_id: block.id, content: err.message || 'Erreur', is_error: true });
      }
    }
    msgs.push({ role: 'user', content: results });
  }
  return 'La demande demande trop d\'étapes : précisez-la (un mois, un tiers ou un compte).';
}

/**
 * @param {object} p
 * @param {object} p.company
 * @param {boolean} p.canAct     propositions d'actions permises (membre du cabinet)
 * @param {{role:'user'|'assistant', content:string}[]} p.messages
 * @param {string} p.basePrompt  consignes et données JSON du dossier
 * @returns {Promise<{answer:string, actions:object[]}>}
 */
export async function chatWithAgent({ company, canAct, messages, basePrompt }) {
  const ctx = { company, canAct, actions: [] };
  if (process.env.AI_MOCK === '1') return { answer: await mockChat(ctx, messages), actions: ctx.actions };
  if (!agentToolsAvailable()) return { answer: await askAI(basePrompt, messages), actions: [] };
  try {
    const answer = await claudeLoop(ctx, `${AGENT_RULES}\n${basePrompt}`, messages);
    return { answer, actions: ctx.actions };
  } catch (err) {
    if (!agentFallbackToText(err)) throw err;
    console.warn(`[ia] Claude en échec (${err.status || err.name}) : réponse de l'assistant par Gemini, sans actions.`);
    return { answer: await askGemini(basePrompt, messages), actions: [] };
  }
}

// --- Mode démo (AI_MOCK=1) ---------------------------------------------------------------
// Un petit planificateur à règles qui appelle les mêmes outils que Claude : de quoi tester
// tout le parcours (recherche, proposition, « Appliquer ») sans consommer de crédit.

const MONTHS = ['janvier', 'fevrier', 'mars', 'avril', 'mai', 'juin', 'juillet', 'aout', 'septembre', 'octobre', 'novembre', 'decembre'];
const STOP = new Set(('valide valider validi validez moi les des mta3 mte3 kol fel fil dans sur compte comptes mets met 7ott hott hot toutes tous tout '
  + 'ecritures ecriture pour avec une elli eli 3al ala stp svp chhar mois mon ma mes les lel lil passe passer mettre fait faire '
  + 'chnia chnowa chkoun aaml a3mel a3mli ya3tik saha 3aychek merci').split(' '));

function monthRange(q) {
  const i = MONTHS.findIndex((m) => new RegExp(`\\b${m}\\b`).test(q));
  if (i < 0) return null;
  const now = new Date();
  const year = i > now.getMonth() ? now.getFullYear() - 1 : now.getFullYear();
  const mm = String(i + 1).padStart(2, '0');
  const last = new Date(Date.UTC(year, i + 1, 0)).getUTCDate();
  return { mois: `${year}-${mm}`, date_debut: `${year}-${mm}-01`, date_fin: `${year}-${mm}-${last}`, nom: MONTHS[i] };
}

const listText = (r) => r.ecritures.slice(0, 8).map((e) => `- ${e.date} · ${e.libelle} · ${e.montant} DT${e.compte ? ` (${e.compte})` : ''}`).join('\n');

async function mockChat(ctx, messages) {
  const q = norm(messages[messages.length - 1]?.content || '');
  const run = (name, input) => execTool(ctx, name, input);
  const period = monthRange(q);
  const dates = period ? { date_debut: period.date_debut, date_fin: period.date_fin } : {};
  const words = q.replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length >= 3 && !STOP.has(w) && !MONTHS.includes(w) && !/^\d+$/.test(w));

  if (/declaration|tva/.test(q)) {
    const mois = period?.mois || new Date().toISOString().slice(0, 7);
    const d = await run('declaration_mensuelle', { mois });
    if (ctx.canAct) await run('proposer_lien', { page: 'declaration', libelle: 'Ouvrir la déclaration' });
    return `(mode démo) Déclaration de ${mois} : total à payer ${d.total_a_payer} DT (TVA collectée ${d.tva.collectee ?? '0.000'} DT).`
      + (d.ecritures_a_verifier_ce_mois ? ` Attention : ${d.ecritures_a_verifier_ce_mois} écriture(s) de ce mois sont encore à vérifier.` : '');
  }
  if (/factur|impaye|non paye|5allas|khalas|nkhales/.test(q)) {
    const type = /client|encaiss|ma 5allasnich/.test(q) ? 'a_encaisser' : /fournisseur|payer/.test(q) ? 'a_payer' : 'tous';
    const r = await run('factures_ouvertes', { type });
    if (!r.nombre) return '(mode démo) Aucune facture ouverte.';
    return `(mode démo) ${r.nombre} facture(s) ouverte(s) : ${r.total_a_payer} DT à payer, ${r.total_a_encaisser} DT à encaisser`
      + `${r.en_retard ? `, dont ${r.en_retard} en retard` : ''}.\n`
      + r.factures.slice(0, 6).map((f) => `- ${f.tiers || 'Sans tiers'} · ${f.montant} DT · échéance ${f.echeance}`).join('\n');
  }
  const account = q.match(/\b(\d{3,8})\b/)?.[1];
  const search = async (extra) => {
    for (const texte of [words.slice(0, 2).join(' '), words[0]].filter(Boolean)) {
      const r = await run('chercher_ecritures', { texte, ...dates, ...extra });
      if (r.total) return { r, texte };
    }
    return { r: { total: 0, ecritures: [] }, texte: words[0] || '' };
  };
  if (account && words.length && ctx.canAct) {
    const { r, texte } = await search({});
    if (!r.total) return `(mode démo) Aucune écriture ne correspond à « ${words.join(' ')} ».`;
    try {
      const p = await run('proposer_changement_compte', {
        ecritures: r.ecritures.map((e) => e.id), compte: account, valider: true,
        resume: `Passer ${r.total} écriture(s) « ${texte} » en ${account} et les valider`,
      });
      const skipped = p.exclues_reglements_rattaches_a_une_facture;
      return `(mode démo) J'ai trouvé ${r.total} écriture(s) « ${texte} » :\n${listText(r)}\n\nJe propose d'en passer ${p.ecritures} en ${p.compte} et de les valider (${p.montant_total} DT).`
        + `${skipped ? ` ${skipped} règlement(s) déjà rattaché(s) à leur facture ne changent pas.` : ''} Cliquez sur « Appliquer » pour confirmer.`;
    } catch (err) {
      return `(mode démo) ${err.message}.`;
    }
  }
  if (/valid/.test(q) && ctx.canAct) {
    const { r, texte } = await search({ statut: 'brouillon' });
    if (!r.total) return `(mode démo) Aucune écriture à vérifier ne correspond${texte ? ` à « ${texte} »` : ''}${period ? ` en ${period.nom}` : ''}.`;
    const p = await run('proposer_validation', { ecritures: r.ecritures.map((e) => e.id), resume: `Valider ${r.total} écriture(s)${texte ? ` « ${texte} »` : ''}` });
    return `(mode démo) ${r.total} écriture(s) à vérifier trouvée(s) :\n${listText(r)}\n\nJe propose de les valider (${p.ecritures} écriture(s), ${p.montant_total} DT). Cliquez sur « Appliquer » pour confirmer.`;
  }
  if (words.length) {
    const { r, texte } = await search({});
    if (r.total) return `(mode démo) ${r.total} écriture(s) « ${texte} », ${r.montant_total} DT au total :\n${listText(r)}`;
  }
  return '(mode démo) L\'assistant répondra ici à partir des chiffres de votre comptabilité. Essayez : « valide les frais bancaires », « 7ott STEG fel 606 », « chnia l factures non payées », « 7adhar-li la déclaration ».';
}
