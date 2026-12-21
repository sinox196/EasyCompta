// Traitements automatiques lancés après chaque document lu par l'IA (et à la demande) :
// lettrage, création des immobilisations, contrôles. Accès base de données.

import { query, withTransaction } from '../db.js';
import { toMillimes, fromMillimes } from './money.js';
import { matchLines, openItems, partialGroups, tiersKey, letterOf } from './lettrage.js';
import { isAuxiliary } from './plan-resolve.js';
import { depreciationFor, dotationAccountFor } from './plan-comptable.js';
import { loadPlan, accountFor } from './plan.js';
import { dotationForYear } from './amortissement.js';
import { openingFilter } from './opening.js';
import { localCurrencySql } from './entries.js';

export async function runLettrage(companyId) {
  // Lettrages partiels automatiques (« F… ») : recalculés à chaque fois, un nouveau
  // règlement pouvant compléter le groupe.
  await query(
    `UPDATE entry_lines l SET lettrage = NULL FROM entries e
      WHERE e.id = l.entry_id AND e.company_id = $1 AND l.lettrage LIKE 'F%'`,
    [companyId]
  );
  // Codes orphelins (facture ou paiement supprimé / modifié) : on les libère.
  await query(
    `UPDATE entry_lines SET lettrage = NULL WHERE lettrage IN (
       SELECT l.lettrage FROM entry_lines l JOIN entries e ON e.id = l.entry_id
        WHERE e.company_id = $1 AND l.lettrage IS NOT NULL GROUP BY l.lettrage HAVING count(*) < 2)`,
    [companyId]
  );
  const { rows } = await query(
    `SELECT l.id, l.account, l.third_party, l.debit, l.credit, to_char(e.entry_date, 'YYYY-MM-DD') AS date,
            CASE WHEN ${localCurrencySql('d')} THEN COALESCE((d.extracted->'invoice'->>'withholding_tax')::numeric, 0) ELSE 0 END AS withholding
       FROM entry_lines l
       JOIN entries e ON e.id = l.entry_id
       LEFT JOIN documents d ON d.id = e.document_id
      WHERE e.company_id = $1 AND l.lettrage IS NULL AND COALESCE(e.opening, '') NOT IN ('auto', 'exercice', 'reprise')
        AND (l.account LIKE '401%' OR l.account LIKE '404%' OR l.account LIKE '411%')`,
    [companyId]
  );
  const { rows: aux } = await query('SELECT code FROM accounts WHERE company_id = $1 AND auxiliary', [companyId]);
  const auxSet = new Set(aux.map((a) => a.code));
  const isAux = (account) => auxSet.has(account) || isAuxiliary(account);
  const matches = matchLines(
    rows.map((r) => ({ ...r, auxiliary: isAux(r.account), debit: toMillimes(r.debit), credit: toMillimes(r.credit), withholding: toMillimes(r.withholding) }))
  );
  for (const m of matches) {
    await query(`UPDATE entry_lines SET lettrage = $1 WHERE id = ANY($2::int[])`, [m.partial ? `${m.code}P` : m.code, m.lineIds]);
  }
  // Plusieurs règlements pour plusieurs factures (acomptes, paiements groupés…) : chez un
  // même tiers, les lignes restantes depuis la plus ancienne jusqu'au dernier moment où
  // son solde revient à zéro sont lettrées ensemble.
  const done = new Set(matches.flatMap((m) => m.lineIds));
  const byTiers = new Map();
  for (const r of rows) {
    if (done.has(r.id) || (!Number(r.debit) && !Number(r.credit))) continue;
    const k = tiersKey(r.account, r.third_party, isAux(r.account));
    if (k.endsWith('|')) continue; // compte collectif sans nom de tiers : on ne devine pas
    (byTiers.get(k) || byTiers.set(k, []).get(k)).push(r);
  }
  let settled = 0;
  for (const ls of byTiers.values()) {
    ls.sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
    let sum = 0;
    let end = -1;
    ls.forEach((l, i) => { sum += toMillimes(l.debit) - toMillimes(l.credit); if (sum === 0 && i > 0) end = i; });
    if (end < 1) continue;
    const ids = ls.slice(0, end + 1).map((l) => l.id);
    await query(`UPDATE entry_lines SET lettrage = $1 WHERE id = ANY($2::int[])`, [`T${Math.min(...ids)}`, ids]);
    ids.forEach((id) => done.add(id));
    settled++;
  }
  // Règlements partiels (facture de 930, règlement de 500) : même lettre que la facture.
  const rest = [];
  for (const [k, ls] of byTiers) for (const l of ls) {
    if (!done.has(l.id)) rest.push({ id: l.id, account: l.account, date: l.date, tiers: k, debit: toMillimes(l.debit), credit: toMillimes(l.credit) });
  }
  for (const ids of partialGroups(rest)) {
    await query(`UPDATE entry_lines SET lettrage = $1 WHERE id = ANY($2::int[])`, [`F${ids[0]}`, ids]);
    settled++;
  }
  return matches.length + settled;
}

// Lettres affichées (grand livre, exports, échéancier) : code de lettrage → « A », « B »…
// Toutes les lignes d'un même lettrage portent la même lettre.
export async function lettrageLetters(companyId) {
  const { rows } = await query(
    `WITH g AS (
       SELECT l.lettrage, min(l.account) AS account, min(l.id) AS first, sum(l.debit - l.credit) <> 0 AS partial
         FROM entry_lines l JOIN entries e ON e.id = l.entry_id
        WHERE e.company_id = $1 AND l.lettrage IS NOT NULL
        GROUP BY l.lettrage)
     SELECT lettrage, partial, row_number() OVER (PARTITION BY account ORDER BY first)::int AS n FROM g`,
    [companyId]
  );
  return new Map(rows.map((r) => [r.lettrage, { letter: letterOf(r.n), partial: r.partial }]));
}

// Lettrage manuel : des lignes de tiers non lettrées, d'un même compte, dont le total
// débit = total crédit, reçoivent un même code « M<plus petit id> ».
export async function manualLettrage(companyId, lineIds) {
  const ids = [...new Set((lineIds || []).map(Number).filter(Number.isInteger))];
  if (ids.length < 2) return { error: 'Choisissez au moins deux lignes.' };
  const { rows } = await query(
    `SELECT l.id, l.account, l.debit, l.credit, l.lettrage FROM entry_lines l JOIN entries e ON e.id = l.entry_id
      WHERE e.company_id = $1 AND l.id = ANY($2::int[])`,
    [companyId, ids]
  );
  if (rows.length !== ids.length) return { error: 'Lignes introuvables.' };
  if (rows.some((r) => r.lettrage && !r.lettrage.startsWith('F'))) return { error: 'Une des lignes est déjà lettrée : défaites d\'abord son lettrage.' };
  if (new Set(rows.map((r) => r.account)).size > 1) return { error: 'Les lignes doivent être sur le même compte.' };
  if (!/^(40|41)/.test(rows[0].account)) return { error: 'Le lettrage concerne les comptes de tiers (40…, 41…).' };
  const gap = rows.reduce((t, r) => t + toMillimes(r.debit) - toMillimes(r.credit), 0);
  if (gap !== 0) return { error: `Le débit et le crédit ne sont pas égaux (écart ${fromMillimes(Math.abs(gap))} DT).` };
  const code = `M${Math.min(...ids)}`;
  await query('UPDATE entry_lines SET lettrage = $1 WHERE id = ANY($2::int[])', [code, ids]);
  await runLettrage(companyId); // les lettrages partiels automatiques se recalculent
  return { code };
}

export async function clearLettrage(companyId, code) {
  await query(
    `UPDATE entry_lines l SET lettrage = NULL FROM entries e
      WHERE e.id = l.entry_id AND e.company_id = $1 AND l.lettrage = $2`,
    [companyId, code]
  );
}

// Toute ligne au débit d'un compte d'immobilisation (classe 2, hors amortissements)
// devient une fiche d'immobilisation, avec le taux d'amortissement usuel.
export async function syncImmobilisations(companyId) {
  const { rows } = await query(
    `SELECT l.id, l.account, l.label, l.debit, e.document_id, to_char(e.entry_date, 'YYYY-MM-DD') AS date
       FROM entry_lines l JOIN entries e ON e.id = l.entry_id
      WHERE e.company_id = $1 AND e.journal <> 'AN' AND l.account LIKE '2%' AND l.account NOT LIKE '28%' AND l.debit > 0
        AND NOT EXISTS (SELECT 1 FROM immobilisations i WHERE i.entry_line_id = l.id)`,
    [companyId]
  );
  for (const r of rows) {
    await query(
      `INSERT INTO immobilisations (company_id, document_id, entry_line_id, label, account, acquisition_date, value, rate)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (entry_line_id) DO NOTHING`,
      [companyId, r.document_id, r.id, r.label || 'Immobilisation', r.account, r.date, r.debit, depreciationFor(r.account).rate]
    );
  }
  return rows.length;
}

export async function immobilisationsWithSchedule(companyId, year) {
  const { rows } = await query(
    `SELECT id, document_id, label, account, to_char(acquisition_date, 'YYYY-MM-DD') AS acquisition_date, value, rate
       FROM immobilisations WHERE company_id = $1 ORDER BY acquisition_date, id`,
    [companyId]
  );
  const plan = await loadPlan(companyId);
  const out = [];
  for (const r of rows) {
    const s = dotationForYear({ value: toMillimes(r.value), rate: Number(r.rate), acquisition_date: r.acquisition_date }, year);
    const amort = await accountFor(companyId, plan, depreciationFor(r.account).account, '');
    const dot = await accountFor(companyId, plan, dotationAccountFor(r.account), '');
    out.push({
      ...r,
      account_label: plan.get(r.account)?.label || '',
      amort_account: amort.code,
      amort_label: amort.label,
      dotation_account: dot.code,
      dotation_label: dot.label,
      dotation: fromMillimes(s.dotation),
      cumul_avant: fromMillimes(s.cumulBefore),
      vnc: fromMillimes(s.vnc),
    });
  }
  return out;
}

// Écriture de dotations de l'année (OD au 31/12), recalculée à chaque appel.
export async function generateDotations(companyId, year) {
  const immos = await immobilisationsWithSchedule(companyId, year);
  const lines = [];
  for (const i of immos) {
    const amount = toMillimes(i.dotation);
    if (amount <= 0) continue;
    lines.push({ account: i.dotation_account, account_label: i.dotation_label, label: `Dotation ${year} - ${i.label}`, debit: amount, credit: 0 });
    lines.push({ account: i.amort_account, account_label: i.amort_label, label: `Amortissement ${year} - ${i.label}`, debit: 0, credit: amount });
  }
  const piece = `AMORT-${year}`;
  return withTransaction(async (client) => {
    await client.query(`DELETE FROM entries WHERE company_id = $1 AND piece_ref = $2 AND journal = 'OD'`, [companyId, piece]);
    if (!lines.length) return { lines: 0, total: '0.000' };
    const { rows } = await client.query(
      `INSERT INTO entries (company_id, journal, entry_date, piece_ref, label, status)
       VALUES ($1, 'OD', $2, $3, $4, 'validated') RETURNING id`,
      [companyId, `${year}-12-31`, piece, `Dotations aux amortissements ${year}`]
    );
    let n = 0;
    for (const l of lines) {
      await client.query(
        `INSERT INTO entry_lines (entry_id, line_no, account, account_label, label, debit, credit) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [rows[0].id, n++, l.account, l.account_label, l.label, fromMillimes(l.debit), fromMillimes(l.credit)]
      );
    }
    const total = lines.reduce((s, l) => s + l.debit, 0);
    return { lines: lines.length / 2, total: fromMillimes(total) };
  });
}

// Échéancier : factures non lettrées (donc non réglées), avec leur date d'échéance.
export async function echeancier(companyId) {
  const { rows } = await query(
    `SELECT l.id, l.account, l.third_party, l.debit, l.credit, l.lettrage, e.document_id, e.piece_ref,
            to_char(e.entry_date, 'YYYY-MM-DD') AS date, a.label AS account_label, COALESCE(a.auxiliary, false) AS auxiliary,
            NULLIF(d.extracted->'invoice'->>'due_date', '') AS due_date
       FROM entry_lines l JOIN entries e ON e.id = l.entry_id
       LEFT JOIN documents d ON d.id = e.document_id
       LEFT JOIN accounts a ON a.company_id = e.company_id AND a.code = l.account
      WHERE e.company_id = $1 AND (l.lettrage IS NULL OR l.lettrage LIKE '%P' OR l.lettrage LIKE 'F%') AND COALESCE(e.opening, '') NOT IN ('auto', 'exercice', 'reprise')
        AND (l.account LIKE '40%' OR l.account LIKE '411%')
      ORDER BY e.entry_date, l.id`,
    [companyId]
  );
  const open = openItems(rows.map((r) => ({
    id: r.id, account: r.account, date: r.date, lettrage: r.lettrage?.endsWith('P') ? r.lettrage : null,
    tiers: tiersKey(r.account, r.third_party, r.auxiliary || isAuxiliary(r.account)),
    debit: toMillimes(r.debit), credit: toMillimes(r.credit),
  })));
  const today = new Date().toISOString().slice(0, 10);
  const items = [];
  for (const r of rows) {
    const o = open.get(r.id);
    if (!o || o.remaining <= 0) continue;
    let due = /^\d{4}-\d{2}-\d{2}$/.test(r.due_date || '') ? r.due_date : null;
    if (!due) {
      const d = new Date(`${r.date}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + 30); // échéance par défaut : 30 jours
      due = d.toISOString().slice(0, 10);
    }
    const isClient = r.account.startsWith('411');
    items.push({
      line_id: r.id,
      type: isClient ? 'a_encaisser' : 'a_payer',
      partner: r.third_party || r.account_label || r.account,
      account: r.account,
      amount: fromMillimes(o.remaining),
      total: fromMillimes(o.total),
      paid: fromMillimes(o.paid),
      date: r.date,
      due_date: due,
      late: due < today,
      days_late: due < today ? Math.round((Date.parse(today) - Date.parse(due)) / 86400000) : 0,
      document_id: r.document_id,
      piece_ref: r.piece_ref,
      partial: o.paid > 0,
      withholding: Boolean(r.lettrage?.endsWith('P')),
    });
  }
  return items;
}

// Contrôles automatiques du dossier : chaque point renvoie un niveau, une explication
// simple et un lien vers l'écran où corriger.
export async function runControls(companyId, year) {
  const checks = [];
  const add = (level, title, detail, link) => checks.push({ level, title, detail, link });

  const { rows: dup } = await query(
    `SELECT d.extracted->'invoice'->>'number' AS number,
            CASE WHEN d.doc_type IN ('facture_vente', 'avoir_vente') THEN d.extracted->'invoice'->>'customer_name'
                 ELSE d.extracted->'invoice'->>'supplier_name' END AS partner,
            array_agg(d.id ORDER BY d.id) AS ids
       FROM documents d
      WHERE d.company_id = $1 AND d.status IN ('done', 'review') AND d.doc_type <> 'releve_bancaire'
        AND COALESCE(d.extracted->'invoice'->>'number', '') <> ''
      GROUP BY 1, 2, d.extracted->'invoice'->>'total_ttc' HAVING count(*) > 1`,
    [companyId]
  );
  for (const d of dup) {
    add('error', `Facture en double : ${d.partner} n° ${d.number}`, `Scannée ${d.ids.length} fois : supprimez le doublon pour ne pas compter la dépense deux fois.`, `#/documents/${d.ids[1]}`);
  }

  const { rows: bal } = await query(
    `SELECT l.account, sum(l.debit - l.credit) AS solde
       FROM entries e JOIN entry_lines l ON l.entry_id = e.id
      WHERE e.company_id = $1 AND date_part('year', e.entry_date) <= $2 AND ${openingFilter('e')}
      GROUP BY l.account`,
    [companyId, year]
  );
  const soldeOf = (pred) => bal.filter((b) => pred(b.account)).reduce((s, b) => s + Number(b.solde), 0);
  const attente = soldeOf((a) => a.startsWith('461'));
  if (Math.abs(attente) > 0.0005) {
    add('warn', 'Compte d\'attente 461 non soldé', `${fromMillimes(toMillimes(Math.abs(attente)))} DT de mouvements bancaires n'ont pas pu être classés. Ouvrez le relevé et choisissez le bon compte.`, '#/ledger/461');
  }
  const caisse = soldeOf((a) => a.startsWith('54'));
  if (caisse < -0.0005) {
    add('error', 'Caisse négative', 'La caisse ne peut pas avoir un solde négatif : une recette en espèces manque probablement.', '#/ledger/541');
  }
  const fournisseurs = soldeOf((a) => a.startsWith('401'));
  if (fournisseurs > 0.0005) {
    add('warn', 'Fournisseurs débiteurs', 'Vous avez payé plus que les factures fournisseurs enregistrées : une facture d\'achat n\'a sans doute pas été scannée.', '#/ledger/401');
  }
  const clients = soldeOf((a) => a.startsWith('411'));
  if (clients < -0.0005) {
    add('warn', 'Clients créditeurs', 'Vous avez reçu plus que les factures de vente enregistrées : une facture de vente manque sans doute.', '#/ledger/411');
  }

  const { rows: review } = await query(`SELECT count(*)::int AS n FROM documents WHERE company_id = $1 AND status IN ('review', 'error')`, [companyId]);
  if (review[0].n) add('warn', `${review[0].n} document(s) à vérifier ou en erreur`, 'Leurs écritures ne sont pas encore validées.', '#/documents');

  // Mois de l'année sans relevé bancaire alors qu'il y a des opérations.
  const { rows: months } = await query(
    `SELECT to_char(e.entry_date, 'MM') AS m, bool_or(e.journal = 'BQ') AS bank
       FROM entries e WHERE e.company_id = $1 AND e.journal <> 'AN' AND date_part('year', e.entry_date) = $2 GROUP BY 1 ORDER BY 1`,
    [companyId, year]
  );
  const missing = months.filter((m) => !m.bank).map((m) => m.m);
  if (missing.length) {
    add('info', 'Relevés bancaires manquants', `Aucun relevé bancaire pour le(s) mois ${missing.join(', ')}/${year} alors que des factures existent. Scannez-les pour que les paiements soient rapprochés.`, '#/documents');
  }

  const items = await echeancier(companyId);
  const late = items.filter((i) => i.late);
  const lateClients = late.filter((i) => i.type === 'a_encaisser');
  const lateSuppliers = late.filter((i) => i.type === 'a_payer');
  if (lateClients.length) add('warn', `${lateClients.length} facture(s) client en retard de paiement`, 'Relancez ces clients.', '#/echeancier');
  if (lateSuppliers.length) add('info', `${lateSuppliers.length} facture(s) fournisseur échue(s) non réglée(s)`, 'Ou leur paiement n\'apparaît pas encore dans un relevé scanné.', '#/echeancier');

  const { rows: unbalanced } = await query(
    `SELECT e.id FROM entries e JOIN entry_lines l ON l.entry_id = e.id WHERE e.company_id = $1
      GROUP BY e.id HAVING sum(l.debit) <> sum(l.credit) LIMIT 5`,
    [companyId]
  );
  if (unbalanced.length) add('error', 'Écritures déséquilibrées', `${unbalanced.length} écriture(s) ont un débit différent du crédit.`, '#/journal');

  if (!checks.length) add('ok', 'Tout est en ordre', 'Aucune anomalie détectée.', null);
  return checks;
}

// Doublon d'une facture au moment de sa lecture.
export async function findDuplicate(doc, extracted) {
  if (extracted?.doc_type === 'releve_bancaire') {
    // Même relevé : même compte bancaire, même période et mêmes soldes.
    const b = extracted.bank || {};
    if (!b.period_start && !b.period_end) return null;
    const { rows } = await query(
      `SELECT id FROM documents
        WHERE company_id = $1 AND id <> $2 AND status IN ('done', 'review') AND doc_type = 'releve_bancaire'
          AND COALESCE(extracted->'bank'->>'account_number', '') = $3
          AND COALESCE(extracted->'bank'->>'period_start', '') = $4
          AND COALESCE(extracted->'bank'->>'period_end', '') = $5
          AND COALESCE((extracted->'bank'->>'closing_balance')::numeric, 0) = $6::numeric
        ORDER BY id LIMIT 1`,
      [doc.company_id, doc.id, b.account_number || '', b.period_start || '', b.period_end || '', Number(b.closing_balance) || 0]
    );
    return rows[0]?.id || null;
  }
  const inv = extracted?.invoice;
  if (!inv?.number) return null;
  const { rows } = await query(
    `SELECT id FROM documents
      WHERE company_id = $1 AND id <> $2 AND status IN ('done', 'review')
        AND extracted->'invoice'->>'number' = $3
        AND (extracted->'invoice'->>'total_ttc')::numeric = $4::numeric
      ORDER BY id LIMIT 1`,
    [doc.company_id, doc.id, inv.number, Number(inv.total_ttc) || 0]
  );
  return rows[0]?.id || null;
}
