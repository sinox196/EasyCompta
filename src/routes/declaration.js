// Déclaration mensuelle des impôts : calcul par rubrique du formulaire officiel à partir des
// comptes, paramétrage des comptes par société, validation des rubriques puis de la déclaration.

import { Router } from 'express';
import { query, withTransaction } from '../db.js';
import { requireAuth, loadCompany, requireCabinet, companyRole } from '../auth.js';
import { toMillimes, fromMillimes } from '../accounting/money.js';
import { localCurrencySql } from '../accounting/entries.js';
import { loadPlan } from '../accounting/plan.js';
import { accountLabel } from '../accounting/plan-comptable.js';
import { deadline } from '../accounting/declaration.js';
import { computeForm, needsCheck, SECTIONS, RUBRIQUES, RUBRIQUE_IDS, cleanSpec, cleanWeights, CALCS } from '../accounting/declaration-form.js';
import { declarationPdf } from '../accounting/declaration-pdf.js';

export const declarationRouter = Router();
declarationRouter.use(requireAuth);

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const monthOf = (v) => (MONTH.test(v || '') ? v : new Date().toISOString().slice(0, 7));
const prevMonth = (m) => {
  const [y, mo] = m.split('-').map(Number);
  return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, '0')}`;
};

// Écritures de règlement : paiement à l'Etat, liquidation ou report de TVA, et écriture de
// déclaration mensuelle des logiciels comptables (« DM » : débit 432… / 43651 / 6611 / 6612…,
// crédit 437). Ce sont les écritures qui touchent 437 ou 4365, ou dont toutes les lignes sont
// sur des comptes d'impôts (43…, 4468) ou de trésorerie (5…). On écarte leurs lignes d'impôts
// et de trésorerie (les charges 66… restent, pour le contrôle TFP / FOPROLOS / TCL), sinon le
// paiement de la retenue viendrait l'annuler.
// Exception : une TVA déductible payée (débit 4366…), par ex. la TVA à l'importation réglée en
// banque (débit 4366 / crédit 532), n'est pas un règlement à l'Etat : elle reste déductible.
// Une facture (ligne de produit 7… ou de tiers 40… / 41…) n'est jamais un règlement, même si
// elle a une ligne sur 437 (ex. droit de timbre) : sa TVA reste dans la déclaration.
export const SETTLEMENT = `(NOT EXISTS (SELECT 1 FROM entry_lines w WHERE w.entry_id = e.id
                         AND (w.account LIKE '7%' OR w.account LIKE '40%' OR w.account LIKE '41%'))
                    AND (EXISTS (SELECT 1 FROM entry_lines y WHERE y.entry_id = e.id AND (y.account LIKE '437%' OR y.account LIKE '4365%'))
                    OR (NOT EXISTS (SELECT 1 FROM entry_lines x WHERE x.entry_id = e.id
                         AND NOT (x.account LIKE '43%' OR x.account LIKE '4468%' OR x.account LIKE '5%'))
                        AND NOT EXISTS (SELECT 1 FROM entry_lines z WHERE z.entry_id = e.id AND z.account LIKE '4366%' AND z.debit > 0))))`;
export const TAX_LINE = `(l.account LIKE '43%' OR l.account LIKE '4468%' OR l.account LIKE '5%')`;
// Écritures déclarables : ni à-nouveaux (journal AN), ni écritures d'ouverture ou de reprise.
// La balance d'un exercice importée de l'ancien logiciel est une OD au 31/12 (opening =
// 'exercice') qui porte les mouvements de toute l'année : elle fausserait la déclaration de
// décembre et le crédit de TVA reporté sur les mois suivants.
export const DECLARABLE = `e.journal <> 'AN' AND e.opening IS NULL`;
// Mois d'une écriture : celui de sa date comptable (mois de saisie).
const monthSql = (alias = 'e') => `to_char(${alias}.entry_date, 'YYYY-MM')`;
const DM = monthSql('e');

async function monthBalances(companyId, month) {
  const start = month;
  const [{ rows }, { rows: excl }, { rows: drafts }] = await Promise.all([
    query(
      `SELECT l.account, max(l.account_label) AS label,
              COALESCE(sum(l.debit), 0) AS debit, COALESCE(sum(l.credit), 0) AS credit
         FROM entries e JOIN entry_lines l ON l.entry_id = e.id
        WHERE e.company_id = $1 AND ${DECLARABLE}
          AND ${DM} = $2
          AND NOT (${TAX_LINE} AND ${SETTLEMENT})
        GROUP BY l.account ORDER BY l.account`,
      [companyId, start]
    ),
    // Écritures de règlement écartées, avec leurs lignes d'impôts, pour vérifier.
    query(
      `SELECT e.id, to_char(e.entry_date, 'YYYY-MM-DD') AS date, e.journal, e.piece_ref, e.label,
              json_agg(json_build_object('account', l.account, 'debit', l.debit, 'credit', l.credit) ORDER BY l.line_no) AS lines
         FROM entries e JOIN entry_lines l ON l.entry_id = e.id
        WHERE e.company_id = $1 AND ${DECLARABLE}
          AND ${DM} = $2 AND ${SETTLEMENT}
        GROUP BY e.id ORDER BY e.entry_date, e.id LIMIT 200`,
      [companyId, start]
    ),
    query(
      `SELECT count(*)::int AS n FROM entries
        WHERE company_id = $1 AND status = 'draft' AND ${monthSql('entries')} = $2`,
      [companyId, start]
    ),
  ]);
  const plan = await loadPlan(companyId);
  const balances = rows.map((b) => ({
    account: b.account,
    label: plan.get(b.account)?.label || b.label || accountLabel(b.account) || '',
    debit: toMillimes(b.debit),
    credit: toMillimes(b.credit),
  }));
  const settlementList = excl.map((e) => {
    const lines = e.lines.filter((l) => /^(43|4468|5)/.test(l.account));
    const vatOut = lines.filter((l) => l.account.startsWith('4367')).reduce((t, l) => t + toMillimes(l.credit) - toMillimes(l.debit), 0);
    return { id: e.id, date: e.date, journal: e.journal, piece_ref: e.piece_ref, label: e.label, lines, vat_collected: fromMillimes(vatOut) };
  });
  return { balances, settlements: excl.length, settlementList, drafts: drafts[0].n };
}

async function customMappings(companyId) {
  const { rows } = await query('SELECT rubrique, config FROM declaration_mappings WHERE company_id = $1', [companyId]);
  return Object.fromEntries(rows.map((r) => [r.rubrique, r.config]));
}

async function declRow(companyId, month) {
  const { rows } = await query(
    `SELECT d.*, u.name AS validated_by_name FROM declarations d LEFT JOIN users u ON u.id = d.validated_by
      WHERE d.company_id = $1 AND d.month = $2`,
    [companyId, month]
  );
  return rows[0] || null;
}

// Crédit de TVA au début du mois : celui de la dernière déclaration validée, puis on rejoue
// les mois suivants (collectée − déductible) avec les mêmes comptes que la déclaration.
async function vatCredit(companyId, month, custom) {
  const { rows: last } = await query(
    `SELECT month, snapshot FROM declarations WHERE company_id = $1 AND status = 'validated' AND month < $2
      ORDER BY month DESC LIMIT 1`,
    [companyId, month]
  );
  let credit = 0;
  let from = null;
  if (last[0]) {
    credit = toMillimes(last[0].snapshot?.tva?.creditAReporter || 0);
    from = last[0].month;
  }
  const params = [companyId, month];
  let after = '';
  if (from) { params.push(from); after = `AND ${DM} > $3`; }
  const { rows } = await query(
    `SELECT ${DM} AS month, l.account,
            COALESCE(sum(l.debit), 0) AS debit, COALESCE(sum(l.credit), 0) AS credit
       FROM entries e JOIN entry_lines l ON l.entry_id = e.id
      WHERE e.company_id = $1 AND ${DECLARABLE} AND ${DM} < $2 ${after}
        AND l.account LIKE '4%' AND NOT (${TAX_LINE} AND ${SETTLEMENT})
      GROUP BY 1, 2 ORDER BY 1`,
    params
  );
  // Montants saisis à la main sur les mois rejoués (TVA corrigée, crédit saisi…).
  const { rows: saved } = await query(
    `SELECT month, overrides FROM declarations WHERE company_id = $1 AND month < $2 ${from ? 'AND month > $3' : ''}`,
    from ? [companyId, month, from] : [companyId, month]
  );
  const overridesOf = Object.fromEntries(saved.map((r) => [r.month, r.overrides || {}]));
  const months = new Map();
  for (const row of rows) {
    if (!months.has(row.month)) months.set(row.month, []);
    months.get(row.month).push({ account: row.account, label: '', debit: toMillimes(row.debit), credit: toMillimes(row.credit) });
  }
  for (const m of Object.keys(overridesOf)) if (!months.has(m)) months.set(m, []);
  for (const [m, balances] of [...months].sort(([a], [b]) => a.localeCompare(b))) {
    const f = computeForm({ balances, custom, overrides: overridesOf[m] || {}, creditReporte: credit });
    credit = f.tva.creditAReporter;
  }
  // from : dernière déclaration validée dont le crédit à reporter sert de point de départ.
  return { credit, from };
}

const dt = (v) => (v === null || v === undefined ? null : fromMillimes(v));

function toDinars(form) {
  return {
    rubriques: form.rubriques.map((x) => ({
      ...x,
      base: dt(x.base), amount: dt(x.amount), booked: dt(x.booked),
      detail: {
        amount: x.detail.amount.map((d) => ({ ...d, debit: dt(d.debit), credit: dt(d.credit), amount: dt(d.amount) })),
        base: x.detail.base.map((d) => ({ ...d, debit: dt(d.debit), credit: dt(d.credit), amount: dt(d.amount) })),
      },
    })),
    tva: Object.fromEntries(Object.entries(form.tva).map(([k, v]) => [k, typeof v === 'number' ? dt(v) : v])),
    summary: form.summary.map((s) => ({ ...s, amount: dt(s.amount) })),
    total: dt(form.total),
    unmapped: form.unmapped.map((u) => ({ ...u, debit: dt(u.debit), credit: dt(u.credit) })),
  };
}

// Montants saisis (en dinars dans l'API, en millimes en base).
function parseOverrides(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const [id, o] of Object.entries(input)) {
    if (id === 'tva_credit') {
      if (o !== null && o !== '' && Number.isFinite(Number(o))) out.tva_credit = toMillimes(Number(o));
      continue;
    }
    if (!RUBRIQUE_IDS.has(id) || !o || typeof o !== 'object') continue;
    const v = {};
    for (const k of ['base', 'amount']) {
      if (o[k] !== null && o[k] !== undefined && o[k] !== '' && Number.isFinite(Number(o[k]))) v[k] = toMillimes(Number(o[k]));
    }
    if (Object.keys(v).length) out[id] = v;
  }
  return out;
}
const overridesToDinars = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k, typeof v === 'number' ? dt(v) : Object.fromEntries(Object.entries(v).map(([a, b]) => [a, dt(b)]))]));

// Calcul complet (brouillon) d'un mois.
export async function computeMonth(company, monthArg, { checkFrom = true } = {}) {
  const month = monthOf(monthArg);
  const [custom, row] = await Promise.all([customMappings(company.id), declRow(company.id, month)]);
  const [{ balances, settlements, settlementList, drafts }, { credit, from: creditFrom }] = await Promise.all([
    monthBalances(company.id, month),
    vatCredit(company.id, month, custom),
  ]);
  const overrides = row?.overrides || {};
  const form = computeForm({ balances, custom, overrides, creditReporte: credit });
  // Une rubrique cochée garde le montant vérifié : s'il change ensuite (nouvelle écriture,
  // comptes ou montant modifiés), elle redevient à vérifier.
  const stored = row?.checks || {};
  const checks = {};
  const stale = [];
  for (const x of form.rubriques) {
    if (stored[x.id] === undefined) continue;
    if (stored[x.id] === `${x.base ?? ''}|${x.amount}`) checks[x.id] = true;
    else stale.push(x.id);
  }
  const toCheck = form.rubriques.filter(needsCheck).map((x) => x.id);
  // Crédit repris d'une déclaration validée : son crédit à reporter recalculé aujourd'hui.
  let creditFromNow = null;
  if (checkFrom && creditFrom) {
    const prev = await computeMonth(company, creditFrom, { checkFrom: false });
    const validatedCredit = fromMillimes(toMillimes((await declRow(company.id, creditFrom))?.snapshot?.tva?.creditAReporter || 0));
    if (Number(prev.tva.creditAReporter) !== Number(validatedCredit)) creditFromNow = { validated: validatedCredit, now: prev.tva.creditAReporter };
  }
  return {
    month,
    deadline: deadline(month),
    company: { name: company.name, matricule_fiscal: company.matricule_fiscal, activity: company.activity, address: company.address },
    sections: SECTIONS,
    ...toDinars(form),
    overrides: overridesToDinars(overrides),
    checks,
    stale,
    to_check: toCheck,
    unchecked: toCheck.filter((id) => !checks[id]),
    drafts,
    settlements_excluded: settlements,
    settlements_list: settlementList,
    // Crédit reporté repris d'une déclaration validée (sa photo figée), puis des mois suivants.
    credit_from: creditFrom,
    credit_from_outdated: creditFromNow,
    status: row?.status || 'draft',
  };
}

// Déclaration affichée : la photo figée si elle est validée, sinon le calcul du moment.
export async function declarationOf(company, monthArg) {
  const month = monthOf(monthArg);
  const row = await declRow(company.id, month);
  if (row?.status === 'validated' && row.snapshot) {
    const snap = row.snapshot;
    // Écritures ou calcul changés depuis la validation (ex. déclaration validée avant un
    // correctif) : la photo reste affichée, avec les montants recalculés pour comparer.
    const now = await computeMonth(company, month, { checkFrom: false });
    const num = (v) => Number(v || 0);
    const differs = ['aPayer', 'creditReporte', 'creditAReporter'].some((k) => num(snap.tva?.[k]) !== num(now.tva?.[k])) || num(snap.total) !== num(now.total);
    const outdated = differs ? { total: now.total, tva: now.tva } : null;
    return { ...snap, status: 'validated', validated_at: row.validated_at, validated_by: row.validated_by_name || '', outdated };
  }
  return computeMonth(company, month);
}

// Factures d'achat avec retenue à la source (aide : à reverser quand le fournisseur est payé).
async function withholdingDocs(companyId, month) {
  const { rows } = await query(
    `SELECT d.id, d.extracted->'invoice'->>'supplier_name' AS supplier, d.extracted->'invoice'->>'number' AS number,
            (d.extracted->'invoice'->>'withholding_tax')::numeric AS amount
       FROM documents d
      WHERE d.company_id = $1 AND d.doc_type IN ('facture_achat', 'ticket_caisse')
        AND COALESCE((d.extracted->'invoice'->>'withholding_tax')::numeric, 0) > 0
        AND ${localCurrencySql('d')}
        AND EXISTS (SELECT 1 FROM entries e WHERE e.document_id = d.id
                     AND ${DM} = $2)`,
    [companyId, month]
  );
  return rows.map((r) => ({ document_id: r.id, supplier: r.supplier, number: r.number, amount: r.amount }));
}

// Ventilation de la TVA des factures de vente lues, par taux (aide pour les lignes 7 / 13 / 19 %).
async function salesVatByRate(companyId, month) {
  const { rows } = await query(
    `SELECT d.doc_type, d.extracted->'invoice'->'vat_breakdown' AS vb
       FROM documents d
      WHERE d.company_id = $1 AND d.doc_type IN ('facture_vente', 'avoir_vente') AND d.status IN ('done', 'review')
        AND EXISTS (SELECT 1 FROM entries e WHERE e.document_id = d.id
                     AND ${DM} = $2)`,
    [companyId, month]
  );
  const by = {};
  for (const r of rows) {
    const sign = r.doc_type === 'avoir_vente' ? -1 : 1;
    for (const v of Array.isArray(r.vb) ? r.vb : []) {
      const rate = Number(v?.rate);
      if (!rate) continue;
      by[rate] = by[rate] || { base: 0, vat: 0 };
      by[rate].base += sign * toMillimes(Number(v.base_ht) || 0);
      by[rate].vat += sign * toMillimes(Number(v.vat) || 0);
    }
  }
  return Object.entries(by).map(([rate, v]) => ({ rate: Number(rate), base: dt(v.base), vat: dt(v.vat) })).sort((a, b) => a.rate - b.rate);
}

declarationRouter.get('/companies/:companyId/declaration', loadCompany, async (req, res) => {
  const d = await declarationOf(req.company, req.query.month);
  const [withholding, salesVat] = await Promise.all([withholdingDocs(req.company.id, d.month), salesVatByRate(req.company.id, d.month)]);
  res.json({ ...d, withholding_detected: withholding, sales_vat_by_rate: salesVat, can_edit: req.role !== 'client' && req.company.access !== 'read' });
});

// Mois déjà déclarés (validés) : la saisie propose alors le mois suivant non déclaré.
declarationRouter.get('/companies/:companyId/declaration-months', loadCompany, async (req, res) => {
  const { rows } = await query(
    `SELECT month FROM declarations WHERE company_id = $1 AND status = 'validated' ORDER BY month`,
    [req.company.id]
  );
  res.json({ validated: rows.map((r) => r.month) });
});

// Formulaire officiel de la DGI rempli (PDF de l'administration, sans ajout).
declarationRouter.get('/companies/:companyId/declaration/:month/pdf', loadCompany, async (req, res) => {
  const month = req.params.month;
  if (!MONTH.test(month)) return res.status(400).json({ error: 'Mois invalide' });
  const d = await declarationOf(req.company, month);
  const bytes = await declarationPdf(d);
  const name = `declaration-${month}.pdf`;
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${name}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.end(Buffer.from(bytes));
});

// Paramétrage : comptes repris par une rubrique (pour cette société, tous les mois).
function mappingConfig(body) {
  const config = { amount: cleanSpec(body?.amount), base: cleanSpec(body?.base) };
  if (CALCS.has(body?.calc)) config.calc = body.calc;
  if (config.calc === 'perso') {
    config.weights = { amount: cleanWeights(body?.weights?.amount, config.amount), base: cleanWeights(body?.weights?.base, config.base) };
  }
  const rate = Number(body?.rate);
  if (body?.rate !== undefined && body?.rate !== null && body?.rate !== '' && Number.isFinite(rate) && rate >= 0 && rate <= 100000) config.rate = rate;
  return config;
}

// Une configuration identique au défaut du formulaire n'est pas enregistrée (la rubrique
// suivra les améliorations du défaut).
function isDefault(def, config) {
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  return same(config.amount, def.amount) && same(config.base, def.base)
    && (config.calc ?? def.calc) === def.calc && (config.rate ?? def.rate ?? null) === (def.rate ?? null);
}

declarationRouter.put('/companies/:companyId/declaration-mapping/:rubrique', loadCompany, requireCabinet, async (req, res) => {
  const id = req.params.rubrique;
  if (!RUBRIQUE_IDS.has(id)) return res.status(404).json({ error: 'Rubrique inconnue' });
  const config = mappingConfig(req.body);
  await query(
    `INSERT INTO declaration_mappings (company_id, rubrique, config) VALUES ($1, $2, $3)
     ON CONFLICT (company_id, rubrique) DO UPDATE SET config = EXCLUDED.config, updated_at = now()`,
    [req.company.id, id, JSON.stringify(config)]
  );
  res.json({ ok: true, config });
});

declarationRouter.delete('/companies/:companyId/declaration-mapping/:rubrique', loadCompany, requireCabinet, async (req, res) => {
  await query('DELETE FROM declaration_mappings WHERE company_id = $1 AND rubrique = $2', [req.company.id, req.params.rubrique]);
  res.json({ ok: true });
});

// Configuration DM complète, enregistrée en une fois pour la société (tous les mois).
declarationRouter.get('/companies/:companyId/declaration-config', loadCompany, requireCabinet, async (req, res) => {
  const custom = await customMappings(req.company.id);
  const { rows } = await query('SELECT max(updated_at) AS at FROM declaration_mappings WHERE company_id = $1', [req.company.id]);
  res.json({
    sections: SECTIONS,
    saved_at: rows[0].at,
    rubriques: RUBRIQUES.map((d) => {
      const c = custom[d.id];
      return {
        id: d.id, section: d.section, n: d.n, fr: d.fr, ar: d.ar,
        amount: c?.amount ?? d.amount, base: c?.base ?? d.base, calc: c?.calc ?? d.calc, rate: c?.rate ?? d.rate,
        weights: c?.calc === 'perso' ? { amount: c.weights?.amount || {}, base: c.weights?.base || {} } : null,
        custom: Boolean(c), default: { amount: d.amount, base: d.base, calc: d.calc, rate: d.rate },
      };
    }),
  });
});

declarationRouter.put('/companies/:companyId/declaration-config', loadCompany, requireCabinet, async (req, res) => {
  const input = req.body?.rubriques && typeof req.body.rubriques === 'object' ? req.body.rubriques : {};
  let saved = 0;
  await withTransaction(async (client) => {
    for (const d of RUBRIQUES) {
      if (!input[d.id]) continue;
      const config = mappingConfig(input[d.id]);
      if (isDefault(d, config)) {
        await client.query('DELETE FROM declaration_mappings WHERE company_id = $1 AND rubrique = $2', [req.company.id, d.id]);
      } else {
        await client.query(
          `INSERT INTO declaration_mappings (company_id, rubrique, config) VALUES ($1, $2, $3)
           ON CONFLICT (company_id, rubrique) DO UPDATE SET config = EXCLUDED.config, updated_at = now()`,
          [req.company.id, d.id, JSON.stringify(config)]
        );
        saved++;
      }
    }
  });
  res.json({ ok: true, custom: saved });
});

// Copie la configuration DM de cette société vers d'autres sociétés du cabinet (remplace la leur).
declarationRouter.post('/companies/:companyId/declaration-config/copy', loadCompany, requireCabinet, async (req, res) => {
  const ids = [...new Set((Array.isArray(req.body?.to) ? req.body.to : []).map(Number).filter((n) => Number.isInteger(n) && n > 0 && n !== req.company.id))].slice(0, 500);
  if (!ids.length) return res.status(400).json({ error: 'Choisissez au moins un client.' });
  for (const id of ids) {
    const role = await companyRole(req.user.id, id);
    if (!role || role.role === 'client' || role.access === 'read') return res.status(403).json({ error: `Société ${id} : accès refusé.` });
  }
  const { rows: source } = await query('SELECT rubrique, config FROM declaration_mappings WHERE company_id = $1', [req.company.id]);
  await withTransaction(async (client) => {
    for (const id of ids) {
      await client.query('DELETE FROM declaration_mappings WHERE company_id = $1', [id]);
      for (const r of source) {
        await client.query('INSERT INTO declaration_mappings (company_id, rubrique, config) VALUES ($1, $2, $3)', [id, r.rubrique, JSON.stringify(r.config)]);
      }
    }
  });
  res.json({ ok: true, companies: ids.length, rubriques: source.length });
});

async function assertDraft(companyId, month, res) {
  const row = await declRow(companyId, month);
  if (row?.status === 'validated') {
    res.status(409).json({ error: 'Déclaration déjà validée : rouvrez-la pour la modifier.' });
    return null;
  }
  return row || { overrides: {}, checks: {} };
}

// Brouillon : montants saisis et rubriques cochées (avec le montant vérifié).
declarationRouter.put('/companies/:companyId/declaration/:month', loadCompany, requireCabinet, async (req, res) => {
  const month = req.params.month;
  if (!MONTH.test(month)) return res.status(400).json({ error: 'Mois invalide' });
  const row = await assertDraft(req.company.id, month, res);
  if (!row) return;
  const save = (overrides, checks) => query(
    `INSERT INTO declarations (company_id, month, overrides, checks) VALUES ($1, $2, $3, $4)
     ON CONFLICT (company_id, month) DO UPDATE SET overrides = EXCLUDED.overrides, checks = EXCLUDED.checks, updated_at = now()`,
    [req.company.id, month, JSON.stringify(overrides), JSON.stringify(checks)]
  );
  const overrides = req.body?.overrides !== undefined ? parseOverrides(req.body.overrides) : row.overrides;
  await save(overrides, row.checks || {});
  if (req.body?.checks !== undefined) {
    const d = await computeMonth(req.company, month);
    const wanted = req.body.checks || {};
    const checks = {};
    for (const x of d.rubriques) {
      if (wanted[x.id]) checks[x.id] = `${x.base === null ? '' : toMillimes(x.base)}|${toMillimes(x.amount)}`;
    }
    await save(overrides, checks);
  }
  res.json({ ok: true });
});

// Validation : toutes les rubriques mouvementées doivent avoir été vérifiées ; la déclaration
// est alors figée (les écritures saisies après ne la modifient plus).
declarationRouter.post('/companies/:companyId/declaration/:month/validate', loadCompany, requireCabinet, async (req, res) => {
  const month = req.params.month;
  if (!MONTH.test(month)) return res.status(400).json({ error: 'Mois invalide' });
  if (!(await assertDraft(req.company.id, month, res))) return;
  const d = await computeMonth(req.company, month);
  if (d.unchecked.length) {
    const names = d.rubriques.filter((x) => d.unchecked.includes(x.id)).map((x) => x.fr);
    return res.status(400).json({ error: `Vérifiez d'abord ces rubriques : ${names.join(', ')}.`, unchecked: d.unchecked });
  }
  const snapshot = { ...d, status: 'validated' };
  await query(
    `INSERT INTO declarations (company_id, month, status, snapshot, validated_by, validated_at)
     VALUES ($1, $2, 'validated', $3, $4, now())
     ON CONFLICT (company_id, month) DO UPDATE SET status = 'validated', snapshot = EXCLUDED.snapshot,
       validated_by = EXCLUDED.validated_by, validated_at = now(), updated_at = now()`,
    [req.company.id, month, JSON.stringify(snapshot), req.user.id]
  );
  res.json({ ok: true, total: d.total });
});

declarationRouter.post('/companies/:companyId/declaration/:month/reopen', loadCompany, requireCabinet, async (req, res) => {
  await query(
    `UPDATE declarations SET status = 'draft', snapshot = NULL, validated_by = NULL, validated_at = NULL, updated_at = now()
      WHERE company_id = $1 AND month = $2`,
    [req.company.id, req.params.month]
  );
  res.json({ ok: true });
});
