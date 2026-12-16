// IMPORT DE TEST : grand livre (Excel ou CSV) → écritures. Fonction provisoire pour tester
// la déclaration et les états avec de vraies données ; à retirer après les tests
// (ce fichier, sa ligne dans server.js et le bouton « Importer » du grand livre).
//
// Formats reconnus (ligne d'en-tête cherchée dans les 30 premières lignes) :
// - à plat : Date, Journal, Pièce, Compte, Intitulé compte, Libellé, Tiers, Débit, Crédit ;
// - grand livre d'EasyCompta (export Excel) : pas de colonne Compte, le compte est sur la
//   ligne de groupe « 43210000 — Libellé » ; les lignes « Total … » sont ignorées.
// Les lignes sont regroupées en écritures par journal + date + pièce (ou libellé sans pièce),
// et chaque écriture doit être équilibrée.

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
  piece: /^(piece|n.?\s*piece|n.?\s*de\s*piece|reference|ref|n.?\s*ecriture)$/,
  account: /^(compte|cpt|n.?\s*(de\s*)?compte|numero de compte|numero compte|code compte|compte general|account)$/,
  accountLabel: /^(intitule|libelle|designation)\s*(du\s*)?compte$/,
  label: /^(libelle|intitule|designation|libelle ecriture|libelle operation)$/,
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
    const journalRaw = cols.journal !== undefined ? String(row[cols.journal] ?? '').trim().toUpperCase() : '';
    lines.push({
      date,
      journal: JOURNALS[journalRaw] ? journalRaw : (journalRaw.startsWith('AC') ? 'ACH' : journalRaw.startsWith('V') ? 'VTE' : journalRaw.startsWith('B') ? 'BQ' : journalRaw.startsWith('CA') ? 'CAI' : 'OD'),
      piece: cols.piece !== undefined ? String(row[cols.piece] ?? '').trim().slice(0, 100) : '',
      account,
      account_label: (cols.accountLabel !== undefined ? String(row[cols.accountLabel] ?? '').trim() : '') || (cols.account === undefined ? groupLabel : ''),
      label: cols.label !== undefined ? String(row[cols.label] ?? '').trim().slice(0, 250) : '',
      third_party: cols.third !== undefined ? String(row[cols.third] ?? '').trim().slice(0, 200) : '',
      debit: debit < 0 ? 0 : debit + (credit < 0 ? -credit : 0),
      credit: credit < 0 ? 0 : credit + (debit < 0 ? -debit : 0),
    });
  }
  // Regroupement en écritures ; un groupe déséquilibré est fusionné avec les autres lignes
  // du même journal et du même jour.
  const groups = new Map();
  for (const l of lines) {
    const k = `${l.journal}|${l.date}|${l.piece || `#${l.label}`}`;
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
    if (bal(ls) === 0) entries.push(ls);
    else unbalanced.push({ journal: ls[0].journal, date: ls[0].date, ecart: fromMillimes(bal(ls)), lignes: ls.length });
  }
  return { entries, lines: lines.length, skipped, unbalanced };
}

const settingKey = (companyId) => `test_ledger_import_${companyId}`;

ledgerImportRouter.post('/companies/:companyId/ledger/import', loadCompany, requireCabinet, (req, res, next) => {
  upload.single('file')(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    try {
      if (!req.file) return res.status(400).json({ error: 'Aucun fichier reçu' });
      let matrix;
      try { matrix = await readLedgerFile(req.file.buffer); } catch (e) { return res.status(400).json({ error: e instanceof FormatError ? e.message : 'Fichier illisible : envoyez un fichier Excel (.xlsx) ou CSV.' }); }
      const p = parseLedger(matrix);
      if (p.error) return res.status(400).json({ error: p.error });
      if (!p.entries.length) return res.status(400).json({ error: 'Aucune écriture équilibrée trouvée dans le fichier.', unbalanced: p.unbalanced.slice(0, 20) });
      if (p.unbalanced.length) {
        const u = p.unbalanced.slice(0, 5).map((x) => `${x.journal} du ${x.date} (écart ${x.ecart})`).join(', ');
        return res.status(400).json({ error: `${p.unbalanced.length} écriture(s) déséquilibrée(s) : ${u}${p.unbalanced.length > 5 ? '…' : ''}. Rien n'a été importé.`, unbalanced: p.unbalanced.slice(0, 50) });
      }
      const plan = await loadPlan(req.company.id);
      const companyId = req.company.id;
      const ids = await withTransaction(async (client) => {
        const created = new Set();
        for (const ls of p.entries) for (const l of ls) {
          const acc = plan.get(l.account);
          if (acc && acc.nature === 'R') throw Object.assign(new Error(`Le compte ${l.account} est un compte de regroupement : utilisez des comptes de détail.`), { status: 400 });
          if (!acc && !created.has(l.account)) {
            const label = (l.account_label || accountLabel(l.account) || `Compte ${l.account}`).slice(0, 200);
            await client.query(
              `INSERT INTO accounts (company_id, code, label, nature, sens, auxiliary) VALUES ($1, $2, $3, 'C', '', $4) ON CONFLICT DO NOTHING`,
              [companyId, l.account, label, isAuxiliary(l.account)]
            );
            created.add(l.account);
            plan.set(l.account, { code: l.account, label, nature: 'C' });
          }
          l.account_label = plan.get(l.account).label;
        }
        const out = [];
        for (const ls of p.entries) {
          const { rows } = await client.query(
            `INSERT INTO entries (company_id, journal, entry_date, piece_ref, label, status, validated_by, validated_at)
             VALUES ($1, $2, $3, $4, $5, 'validated', $6, now()) RETURNING id`,
            [companyId, ls[0].journal, ls[0].date, ls[0].piece, (ls.find((l) => l.label)?.label || 'Import grand livre').slice(0, 250), req.user.id]
          );
          let n = 0;
          for (const l of ls) {
            await client.query(
              `INSERT INTO entry_lines (entry_id, line_no, account, account_label, label, third_party, debit, credit)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
              [rows[0].id, n++, l.account, l.account_label, l.label, l.third_party, fromMillimes(l.debit), fromMillimes(l.credit)]
            );
          }
          out.push(rows[0].id);
        }
        return { ids: out, created: created.size };
      });
      const { rows: prev } = await query('SELECT value FROM app_settings WHERE key = $1', [settingKey(companyId)]);
      const all = [...(prev[0] ? JSON.parse(prev[0].value) : []), ...ids.ids];
      await query(
        `INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [settingKey(companyId), JSON.stringify(all)]
      );
      await afterChange(companyId);
      const dates = p.entries.map((ls) => ls[0].date).sort();
      res.json({ entries: ids.ids.length, lines: p.lines, accounts_created: ids.created, skipped_rows: p.skipped.length, from: dates[0], to: dates[dates.length - 1] });
    } catch (e) {
      if (e.status === 400) return res.status(400).json({ error: e.message });
      next(e);
    }
  });
});

// Supprime toutes les écritures importées par ce bouton (pour recommencer un test).
ledgerImportRouter.get('/companies/:companyId/ledger/import', loadCompany, requireCabinet, async (req, res) => {
  const { rows } = await query('SELECT value FROM app_settings WHERE key = $1', [settingKey(req.company.id)]);
  const ids = rows[0] ? JSON.parse(rows[0].value) : [];
  const { rows: n } = await query('SELECT count(*)::int AS n FROM entries WHERE company_id = $1 AND id = ANY($2::int[])', [req.company.id, ids]);
  res.json({ imported: n[0].n });
});

ledgerImportRouter.delete('/companies/:companyId/ledger/import', loadCompany, requireCabinet, async (req, res) => {
  const { rows } = await query('SELECT value FROM app_settings WHERE key = $1', [settingKey(req.company.id)]);
  const ids = rows[0] ? JSON.parse(rows[0].value) : [];
  const { rowCount } = await query('DELETE FROM entries WHERE company_id = $1 AND id = ANY($2::int[])', [req.company.id, ids]);
  await query('DELETE FROM app_settings WHERE key = $1', [settingKey(req.company.id)]);
  await afterChange(req.company.id);
  res.json({ deleted: rowCount });
});
