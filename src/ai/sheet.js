// Tableurs envoyés comme documents (Excel .xlsx, CSV) : l'IA ne lit pas ces fichiers
// directement, on les convertit en texte (une ligne du tableur par ligne de texte).
// Même conversion pour l'aperçu dans le navigateur (tableau HTML).

import ExcelJS from 'exceljs';

export const SHEET_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const CSV_MIME = 'text/csv';
const MAX_ROWS = 3000;
const MAX_CHARS = 150000;

export function isSheet(mime) {
  return mime === SHEET_MIME || mime === CSV_MIME;
}

// Type réel d'un fichier reçu : les navigateurs envoient parfois un type vague pour
// les tableurs (CSV en « application/vnd.ms-excel », xlsx en « application/octet-stream »).
export function sheetMimeOf(file) {
  const name = String(file.originalname || '').toLowerCase();
  if (name.endsWith('.xlsx') || file.mimetype === SHEET_MIME) return SHEET_MIME;
  if (name.endsWith('.csv') || file.mimetype === CSV_MIME) return CSV_MIME;
  return null;
}

const cellText = (v) => {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    if (v.result !== undefined) return cellText(v.result);
    if (v.richText) return v.richText.map((t) => t.text).join('');
    if (v.text !== undefined) return String(v.text);
    return '';
  }
  return String(v).replace(/\s+/g, ' ').trim();
};

/** @returns {Promise<{name:string, rows:string[][]}[]>} */
export async function readSheets(buffer, mime) {
  if (mime === CSV_MIME) {
    const text = buffer.toString('utf8').replace(/^﻿/, '');
    const first = text.split('\n')[0];
    const sep = [';', ',', '\t'].sort((a, b) => first.split(b).length - first.split(a).length)[0];
    const rows = text.split(/\r?\n/).filter((l) => l.trim()).map((l) => l.split(sep).map((c) => c.replace(/^"|"$/g, '').trim()));
    return [{ name: 'CSV', rows }];
  }
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const sheets = [];
  wb.eachSheet((ws) => {
    const rows = [];
    ws.eachRow({ includeEmpty: false }, (row) => {
      const cells = row.values.slice(1).map(cellText);
      if (cells.some((c) => c !== '')) rows.push(cells);
    });
    if (rows.length) sheets.push({ name: ws.name, rows });
  });
  return sheets;
}

export async function sheetToText(buffer, mime) {
  const sheets = await readSheets(buffer, mime);
  let out = '';
  let truncated = false;
  for (const s of sheets) {
    out += `\n### Feuille « ${s.name} » (${s.rows.length} lignes)\n`;
    for (const [i, r] of s.rows.entries()) {
      if (i >= MAX_ROWS || out.length > MAX_CHARS) { truncated = true; break; }
      out += `${r.join(' | ')}\n`;
    }
  }
  if (truncated) out += '\n[… tableau tronqué : trop long, seules les premières lignes sont lues]\n';
  return out.trim() || '(tableur vide)';
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export async function sheetToHtml(buffer, mime) {
  const sheets = await readSheets(buffer, mime);
  const body = sheets.map((s) => `<h3>${esc(s.name)}</h3><table>${s.rows.slice(0, MAX_ROWS).map((r, i) =>
    `<tr>${r.map((c) => (i === 0 ? `<th>${esc(c)}</th>` : `<td>${esc(c)}</td>`)).join('')}</tr>`).join('')}</table>`).join('') || '<p>Tableur vide</p>';
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font:13px/1.4 system-ui,sans-serif;margin:8px;color:#0c2a33;background:#fff}h3{margin:6px 0;color:#063643;font-size:14px}
table{border-collapse:collapse;width:100%;margin-bottom:14px}td,th{border:1px solid #dbe6e8;padding:4px 6px;text-align:left;white-space:nowrap}
th{background:#e3f5f2;position:sticky;top:0}tr:nth-child(even) td{background:#f6fafa}</style></head><body>${body}</body></html>`;
}
