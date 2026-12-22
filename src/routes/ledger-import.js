// Reprise d'un grand livre (Excel ou CSV) en écritures validées.
//
// Formats reconnus (ligne d'en-tête cherchée dans les 30 premières lignes) :
// - à plat (Axeane, export EasyCompta) : Date, Mvt, Compte, Intitulé, Libellé, Journal,
//   Réf./Pièce, Débit, Crédit, Lettrage ; les colonnes Mvt, Intitulé, Tiers, Lettrage sont facultatives ;
// - grand livre à blocs : pas de colonne Compte, le compte est sur la ligne de groupe
//   « 43210000 — Libellé » ; les lignes « Total … » sont ignorées.
// Avec une colonne Mvt, une écriture = journal + mois + Mvt ; sinon journal + date + pièce
// (ou libellé sans pièce). Chaque écriture doit être équilibrée, sinon rien n'est importé.

import { importedCodes } from '../accounting/lettrage.js';
import { Router } from 'express';
import multer from 'multer';
import { query, withTransaction } from '../db.js';
import { requireAuth, loadCompany, requireCabinet } from '../auth.js';
import { toMillimes, fromMillimes } from '../accounting/money.js';
import { loadPlan } from '../accounting/plan.js';
import { isAuxiliary } from '../accounting/plan-resolve.js';
import { accountLabel, JOURNALS } from '../accounting/plan-comptable.js';
import { afterChange } from '../worker.js';
import { readMatrix } from './openings.js';

export const ledgerImportRouter = Router();
ledgerImportRouter.use(requireAuth);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024, files: 1 } });
const plain = (t) => String(t ?? '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const COLS = {
  date: /^date( (ecriture|operation|piece|comptable))?$/,
  journal: /^(journal|jnl|jl|code journal|cj)$/,
  mvt: /^(mvt|mouvement|n.?\s*mvt)$/,
  piece: /^(piece|n.?\s*piece|n.?\s*de\s*piece|reference|ref\.?|ref\.?\s*\/?\s*n.?\s*doc|n.?\s*doc|n.?\s*ecriture)$/,
  account: /^(compte|cpt|n.?\s*(de\s*)?compte|numero de compte|numero compte|code compte|compte general|account)$/,
  accountLabel: /^(intitule(\s*(du\s*)?compte)?|(libelle|designation)\s*(du\s*)?compte)$/,
  label: /^(libelle|designation|libelle ecriture|libelle operation)$/,
  lettrage: /^(lettrage|lettage|let\.?)$/,
  third: /^(tiers|partenaire)$/,
  debit: /^(mouvements?\s*|montant\s*)?debit\s*(\(.*\))?$/,
  credit: /^(mouvements?\s*|montant\s*)?credit\s*(\(.*\))?$/,
};

// Lecture du fichier : xlsx, CSV (UTF-8 ou Windows-1252, séparateur ; , ou tabulation),
// ou tableau HTML enregistré en .xls par certains logiciels.
class FormatError extends Error {}
export async function readLedgerFile(buffer) {
  if (buffer[0] === 0x50 && buffer[1] === 0x4b) return readMatrix(buffer);
  if (buffer[0] === 0xd0 && buffer[1] === 0xcf && buffer[2] === 0x11 && buffer[3] === 0xe0) {
    throw new FormatError('Fichier Excel ancien format (.xls) : ouvrez-le dans Excel puis « Enregistrer sous » → Classeur Excel (.xlsx), et importez le .xlsx.');
  }
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer); } catch { text = new TextDecoder('windows-1252').decode(buffer); }
  text = text.replace(/^\uFEFF/, '');
  if (/<table[\s>]/i.test(text)) {
    const cell = (h) => h.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).trim();
    return [...text.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map((m) => [...m[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => cell(c[1])));
  }
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  const sample = lines.slice(0, 20).join('\n');
  const count = (ch) => (sample.match(new RegExp(ch, 'g')) || []).length;
  const sep = [['\t', count('\t')], [';', count(';')], [',', count(',')]].sort((a, b) => b[1] - a[1])[0][0];
  return lines.map((l) => splitCsv(l, sep));
}

function splitCsv(line, sep) {
  const out = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === sep) { out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

const num = (v) => {
  if (v === null || v === undefined || v === '') return 0;
  if (typeof v === 'number') return toMillimes(v);
  const s = String(v).replace(/\s/g, '').replace(/[^\d,.-]/g, '');
  const normalized = /,\d{1,3}$/.test(s) ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  return toMillimes(normalized || 0);
};

function dateOf(v) {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'number' && v > 20000 && v < 80000) return new Date(Date.UTC(1899, 11, 30) + v * 86400000).toISOString().slice(0, 10);
  const s = String(v ?? '').trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/.exec(s);
  if (m) return `${m[3].length === 2 ? `20${m[3]}` : m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return null;
}

export function parseLedger(matrix) {
  let header = -1;
  let cols = null;
  for (let i = 0; i < Math.min(matrix.length, 30); i++) {
    const found = {};
    matrix[i].forEach((c, j) => {
      const t = plain(c);
      for (const [k, re] of Object.entries(COLS)) if (found[k] === undefined && re.test(t)) { found[k] = j; break; }
    });
    if (found.date !== undefined && found.debit !== undefined && found.credit !== undefined) { header = i; cols = found; break; }
  }
  if (!cols) {
    const seen = matrix.slice(0, 3).map((r) => r.filter((c) => String(c ?? '').trim()).slice(0, 10).map((c) => String(c).slice(0, 25)).join(' | ')).filter(Boolean);
    return { error: `Colonnes non trouvées : il faut au moins « Date », « Débit » et « Crédit » (et « Compte », ou des lignes de groupe « 43210000 — Libellé »). Début du fichier lu : ${seen.join(' / ') || '(vide)'}` };
  }
  const text = (row, k, max) => (cols[k] !== undefined ? String(row[cols[k]] ?? '').trim().slice(0, max) : '');
  const lines = [];
  const skipped = [];
  let groupAccount = null;
  let groupLabel = '';
  for (let i = header + 1; i < matrix.length; i++) {
    const row = matrix[i];
    const first = String(row[0] ?? '').trim();
    if (/^total/i.test(plain(first))) continue;
    const g = /^(\d{2,10})\s*[—–-]\s*(.*)$/.exec(first);
    if (g && row.slice(1).every((c) => !String(c ?? '').trim() || String(c).trim() === first)) { groupAccount = g[1]; groupLabel = g[2].trim(); continue; }
    const date = dateOf(row[cols.date]);
    const debit = num(row[cols.debit]);
    const credit = num(row[cols.credit]);
    if (!date || (!debit && !credit)) { if (row.some((c) => String(c ?? '').trim())) skipped.push(i + 1); continue; }
    const account = cols.account !== undefined ? String(row[cols.account] ?? '').trim().replace(/\s/g, '') : groupAccount;
    if (!account || !/^\d{2,10}$/.test(account)) { skipped.push(i + 1); continue; }
    const journalRaw = text(row, 'journal', 20).toUpperCase();
    const mvt = Number.parseInt(text(row, 'mvt', 12), 10);
    lines.push({
      date,
      journal: JOURNALS[journalRaw] ? journalRaw : (journalRaw.startsWith('AC') ? 'ACH' : journalRaw.startsWith('V') ? 'VTE' : journalRaw.startsWith('B') ? 'BQ' : journalRaw.startsWith('CA') ? 'CAI' : /^(PA|SAL)/.test(journalRaw) ? 'PAIE' : journalRaw.startsWith('AN') || journalRaw === 'RAN' ? 'AN' : 'OD'),
      mvt: mvt > 0 ? mvt : null,
      piece: text(row, 'piece', 100),
      account,
      account_label: text(row, 'accountLabel', 200) || (cols.account === undefined ? groupLabel : ''),
      label: text(row, 'label', 250),
      third_party: text(row, 'third', 200),
      lettrage: text(row, 'lettrage', 20),
      debit: debit < 0 ? 0 : debit + (credit < 0 ? -credit : 0),
      credit: credit < 0 ? 0 : credit + (debit < 0 ? -debit : 0),
    });
  }
  // Regroupement en écritures : journal + mois + Mvt quand le fichier a des numéros de
  // mouvement ; sinon journal + date + pièce. Un groupe déséquilibré est fusionné avec les
  // autres lignes du même journal et du même jour.
  const byMvt = cols.mvt !== undefined && lines.length > 0 && lines.every((l) => l.mvt);
  const groups = new Map();
  for (const l of lines) {
    const k = byMvt ? `${l.journal}|${l.date.slice(0, 7)}|${l.mvt}` : `${l.journal}|${l.date}|${l.piece || `#${l.label}`}`;
    (groups.get(k) || groups.set(k, []).get(k)).push(l);
  }
  const bal = (ls) => ls.reduce((s, l) => s + l.debit - l.credit, 0);
  const entries = [];
  const pending = new Map();
  for (const ls of groups.values()) {
    if (bal(ls) === 0) entries.push(ls);
    else { const k = `${ls[0].journal}|${ls[0].date}`; (pending.get(k) || pending.set(k, []).get(k)).push(...ls); }
  }
  const unbalanced = [];
  for (const ls of pending.values()) {
    if (bal(ls) === 0) entries.push(ls.map((l) => ({ ...l, mvt: null })));
    else unbalanced.push({ journal: ls[0].journal, date: ls[0].date, mvt: byMvt ? ls[0].mvt : null, ecart: fromMillimes(bal(ls)), lignes: ls.length });
  }
  return { entries, lines: lines.length, skipped, unbalanced, byMvt };
}

const settingKey = (companyId) => `ledger_import_${companyId}`;
const flag = (v) => v === '1' || v === 'true';

ledgerImportRouter.post('/companies/:companyId/ledger/import', loadCompany, requireCabinet, (req, res, next) => {
  upload.single('file')(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    try {
      if (!req.file) return res.status(400).json({ error: 'Aucun fichier reçu' });
      let matrix;
      try { matrix = await readLedgerFile(req.file.buffer); } catch (e) { return res.status(400).json({ error: e instanceof FormatError ? e.message : 'Fichier illisible : envoyez un fichier Excel (.xlsx) ou CSV.' }); }
      const p = parseLedger(matrix);
      if (p.error) return res.status(400).json({ error: p.error });
      if (p.unbalanced.length) {
        const u = p.unbalanced.slice(0, 5).map((x) => `${x.journal}${x.mvt ? ` Mvt ${x.mvt}` : ''} du ${x.date.split('-').reverse().join('/')} (écart ${x.ecart})`).join(', ');
        return res.status(400).json({ error: `${p.unbalanced.length} écriture(s) déséquilibrée(s) : ${u}${p.unbalanced.length > 5 ? '…' : ''}. Rien n'a été importé.`, unbalanced: p.unbalanced.slice(0, 50) });
      }
      if (!p.entries.length) return res.status(400).json({ error: 'Aucune écriture trouvée dans le fichier.' });
      const companyId = req.company.id;
      let entries = p.entries;

      // À-nouveaux déjà présents pour la même année : on ne les double pas sans accord.
      const anYears = [...new Set(entries.filter((ls) => ls[0].journal === 'AN').map((ls) => Number(ls[0].date.slice(0, 4))))];
      if (anYears.length) {
        const { rows } = await query(
          `SELECT DISTINCT date_part('year', entry_date)::int AS y FROM entries
            WHERE company_id = $1 AND journal = 'AN' AND date_part('year', entry_date) = ANY($2::int[])`,
          [companyId, anYears]
        );
        if (rows.length && !flag(req.body.skip_an)) {
          return res.status(409).json({ code: 'an_exists', years: rows.map((r) => r.y), error: `Les à-nouveaux ${rows.map((r) => r.y).join(', ')} existent déjà dans EasyCompta.` });
        }
        if (rows.length) entries = entries.filter((ls) => !(ls[0].journal === 'AN' && rows.some((r) => r.y === Number(ls[0].date.slice(0, 4)))));
      }

      // Écritures déjà saisies sur les mêmes journaux et mois : risque de doublon.
      const keys = [...new Set(entries.map((ls) => `${ls[0].journal}|${ls[0].date.slice(0, 7)}`))];
      const { rows: existing } = await query(
        `SELECT journal || '|' || to_char(entry_date, 'YYYY-MM') AS k, count(*)::int AS n FROM entries
          WHERE company_id = $1 AND journal || '|' || to_char(entry_date, 'YYYY-MM') = ANY($2::text[])
          GROUP BY 1`,
        [companyId, keys]
      );
      const busy = new Map(existing.map((r) => [r.k, r.n]));
      const already = existing.reduce((s, r) => s + r.n, 0);
      if (already && !flag(req.body.confirm_existing)) {
        return res.status(409).json({ code: 'existing', count: already, error: `${already} écriture(s) existent déjà sur les mêmes journaux et mois que le fichier.` });
      }

      const plan = await loadPlan(companyId);
      const result = await withTransaction(async (client) => {
        const created = new Set();
        for (const ls of entries) for (const l of ls) {
          const acc = plan.get(l.account);
          if (acc && acc.nature === 'R') throw Object.assign(new Error(`Le compte ${l.account} est un compte de regroupement : utilisez des comptes de détail.`), { status: 400 });
          if (!acc && !created.has(l.account)) {
            const label = (l.account_label || accountLabel(l.account) || `Compte ${l.account}`).slice(0, 200);
            await client.query(
              `INSERT INTO accounts (company_id, code, label, nature, sens, auxiliary) VALUES ($1, $2, $3, 'C', '', $4) ON CONFLICT DO NOTHING`,
              [companyId, l.account, label, isAuxiliary(l.account)]
            );
            created.add(l.account);
            plan.set(l.account, { code: l.account, label, nature: 'C', auxiliary: isAuxiliary(l.account) });
          }
          const a = plan.get(l.account);
          l.account_label = a.label;
          if (!l.third_party && (a.auxiliary ?? isAuxiliary(l.account))) l.third_party = a.label;
        }
        const ids = [];
        // Lettres du fichier : propres à chaque compte, gardées seulement si le groupe est soldé.
        const all = entries.flat();
        importedCodes(all).forEach((code, i) => { all[i].lettrage = code; });
        for (const ls of entries) {
          const head = ls[0];
          // Le numéro de mouvement du fichier est gardé, sauf si le journal du mois a déjà
          // des écritures : il sera alors renuméroté à la suite.
          const mvt = head.mvt && !busy.has(`${head.journal}|${head.date.slice(0, 7)}`) ? head.mvt : null;
          const { rows } = await client.query(
            `INSERT INTO entries (company_id, journal, entry_date, piece_ref, label, status, validated_by, validated_at, mvt, opening)
             VALUES ($1, $2, $3, $4, $5, 'validated', $6, now(), $7, $8) RETURNING id`,
            [companyId, head.journal, head.date, head.piece, (ls.find((l) => l.label)?.label || 'Reprise grand livre').slice(0, 250), req.user.id, mvt, head.journal === 'AN' ? 'manual' : null]
          );
          let n = 0;
          for (const l of ls) {
            await client.query(
              `INSERT INTO entry_lines (entry_id, line_no, account, account_label, label, third_party, debit, credit, lettrage)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
              [rows[0].id, n++, l.account, l.account_label, l.label, l.third_party, fromMillimes(l.debit), fromMillimes(l.credit), l.lettrage || null]
            );
          }
          ids.push(rows[0].id);
        }
        await client.query(
          `INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
          [settingKey(companyId), JSON.stringify({ ids, at: new Date().toISOString(), file: String(req.file.originalname || '').slice(0, 200) })]
        );
        return { ids, created: created.size };
      });
      await afterChange(companyId);
      const dates = entries.map((ls) => ls[0].date).sort();
      res.json({
        entries: result.ids.length, lines: entries.reduce((s, ls) => s + ls.length, 0), accounts_created: result.created,
        skipped_rows: p.skipped.length, skipped_an: p.entries.length - entries.length, from: dates[0], to: dates[dates.length - 1],
      });
    } catch (e) {
      if (e.status === 400) return res.status(400).json({ error: e.message });
      next(e);
    }
  });
});

// Dernier import : nombre d'écritures encore présentes (pour proposer de l'annuler).
async function lastImport(companyId) {
  const { rows } = await query('SELECT value FROM app_settings WHERE key = $1', [settingKey(companyId)]);
  if (!rows[0]) return { ids: [], at: null, file: '' };
  const v = JSON.parse(rows[0].value);
  return Array.isArray(v) ? { ids: v, at: null, file: '' } : v;
}

ledgerImportRouter.get('/companies/:companyId/ledger/import', loadCompany, requireCabinet, async (req, res) => {
  const last = await lastImport(req.company.id);
  const { rows } = await query('SELECT count(*)::int AS n FROM entries WHERE company_id = $1 AND id = ANY($2::int[])', [req.company.id, last.ids]);
  res.json({ imported: rows[0].n, at: last.at, file: last.file });
});

ledgerImportRouter.delete('/companies/:companyId/ledger/import', loadCompany, requireCabinet, async (req, res) => {
  const last = await lastImport(req.company.id);
  const { rowCount } = await query('DELETE FROM entries WHERE company_id = $1 AND id = ANY($2::int[])', [req.company.id, last.ids]);
  await query('DELETE FROM app_settings WHERE key = $1', [settingKey(req.company.id)]);
  await afterChange(req.company.id);
  res.json({ deleted: rowCount });
});
