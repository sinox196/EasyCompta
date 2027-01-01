// Lecture d'un grand livre ou d'une balance exporté d'un autre logiciel, quel que soit le
// format : Excel (.xlsx, ancien .xls, XML), CSV / texte, tableau HTML, PDF.
// Le résultat est toujours une liste de lignes (tableau de cellules).
import ExcelJS from 'exceljs';
import XLSX from '@e965/xlsx';
import { pdfMatrix } from './pdf.js';
import { plain } from './values.js';

export class FormatError extends Error {}

const cellValue = (v) => {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v;
  if (typeof v === 'object') return v.result ?? v.text ?? (v.richText ? v.richText.map((t) => t.text).join('') : '');
  return v;
};

async function xlsxSheets(buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  return wb.worksheets.map((ws) => {
    const rows = [];
    ws.eachRow({ includeEmpty: false }, (row) => rows.push(Array.from(row.values.slice(1), cellValue)));
    return { name: ws.name, rows };
  });
}

// Ancien Excel (.xls), Excel XML… : dates lues en nombre de jours, sans fuseau horaire.
function oldSheets(buffer) {
  const wb = XLSX.read(buffer, { type: 'buffer', cellNF: true, cellHTML: false, cellFormula: false });
  const shift = wb.Workbook?.WBProps?.date1904 ? 1462 : 0;
  return wb.SheetNames.map((name) => {
    const ws = wb.Sheets[name];
    const rows = [];
    if (ws['!ref']) {
      const range = XLSX.utils.decode_range(ws['!ref']);
      for (let r = range.s.r; r <= range.e.r; r++) {
        const row = [];
        for (let c = range.s.c; c <= range.e.c; c++) {
          const cell = ws[XLSX.utils.encode_cell({ r, c })];
          if (!cell || cell.v === undefined || cell.t === 'e') row.push('');
          else if (cell.t === 'n' && cell.z && XLSX.SSF.is_date(cell.z)) row.push(new Date(Date.UTC(1899, 11, 30) + Math.floor(cell.v + shift) * 86400000));
          else row.push(cell.v);
        }
        if (row.some((v) => v !== '')) rows.push(row);
      }
    }
    return { name, rows };
  });
}

// Plusieurs feuilles : la plus longue, suivie de celles qui ont les mêmes colonnes.
function joinSheets(sheets) {
  const full = sheets.filter((s) => s.rows.length);
  if (!full.length) return { matrix: [], sheet: '', ignored: [] };
  const main = full.reduce((a, b) => (b.rows.length > a.rows.length ? b : a));
  const head = (s) => s.rows.slice(0, 30).map((r) => r.map(plain).join('|')).find((t) => /debit/.test(t) && /credit/.test(t));
  const ref = head(main);
  const same = full.filter((s) => s === main || (ref && head(s) === ref));
  return { matrix: same.flatMap((s) => s.rows), sheet: same.map((s) => s.name).join(', '), ignored: full.filter((s) => !same.includes(s)).map((s) => s.name) };
}

function splitCsv(line, sep) {
  const out = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch;
    } else if (ch === '"' && !cur.trim()) { q = true; cur = ''; } else if (ch === sep) { out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

const ENTITY = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', eacute: 'é', egrave: 'è', agrave: 'à', ecirc: 'ê', deg: '°', ccedil: 'ç' };
function htmlRows(text) {
  const cell = (h) => h.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, '').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&(\w+);/g, (m, n) => ENTITY[n] ?? m).replace(/\s+/g, ' ').trim();
  return [...text.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map((m) => [...m[1].matchAll(/<t[dh]([^>]*)>([\s\S]*?)<\/t[dh]>/gi)]
    .flatMap((c) => [cell(c[2]), ...Array(Math.min(50, Math.max(0, Number(/colspan\s*=\s*["']?(\d+)/i.exec(c[1])?.[1] || 1) - 1))).fill('')]));
}

function textRows(text) {
  const lines = text.split(/\r\n|\r|\n|\f/).filter((l) => l.trim());
  const sample = lines.slice(0, 40);
  const count = (ch) => sample.reduce((s, l) => s + l.split(ch).length - 1, 0);
  const [sep, n] = [['\t', count('\t')], [';', count(';')], ['|', count('|')], [',', count(',')]].sort((a, b) => b[1] - a[1])[0];
  return n ? lines.map((l) => splitCsv(l, sep)) : lines.map((l) => [l]);
}

/**
 * @returns {Promise<{kind:string, matrix:any[][], sheet?:string, ignored?:string[], pages?:number, scanned?:boolean}>}
 */
export async function readTable(buffer) {
  const head = buffer.subarray(0, 1024).toString('latin1');
  if (head.includes('%PDF-')) {
    try {
      return { kind: 'pdf', ...(await pdfMatrix(buffer)) };
    } catch (e) {
      throw new FormatError(/password/i.test(`${e?.name} ${e?.message}`) ? 'PDF protégé par un mot de passe : enregistrez-le sans mot de passe, puis importez-le.' : 'PDF illisible : le fichier est peut-être abîmé.');
    }
  }
  try {
    if (buffer[0] === 0x50 && buffer[1] === 0x4b) {
      let sheets;
      try { sheets = await xlsxSheets(buffer); } catch { sheets = oldSheets(buffer); }
      return { kind: 'xlsx', ...joinSheets(sheets) };
    }
    if ((buffer[0] === 0xd0 && buffer[1] === 0xcf) || /urn:schemas-microsoft-com:office:spreadsheet/i.test(head) || (buffer[0] === 0x09 && buffer[1] <= 0x08 && buffer[1] % 2 === 0)) {
      return { kind: 'xls', ...joinSheets(oldSheets(buffer)) };
    }
  } catch {
    throw new FormatError('Fichier Excel illisible : ouvrez-le dans Excel, enregistrez-le en .xlsx, puis importez-le.');
  }
  let text;
  if (buffer[0] === 0xff && buffer[1] === 0xfe) text = buffer.subarray(2).toString('utf16le');
  else try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer); } catch { text = new TextDecoder('windows-1252').decode(buffer); }
  text = text.replace(/^\uFEFF/, '');
  if (text.includes('\0')) throw new FormatError('Format de fichier non reconnu : envoyez un fichier Excel, CSV ou PDF.');
  if (/<table[\s>]/i.test(text)) return { kind: 'html', matrix: htmlRows(text) };
  return { kind: 'csv', matrix: textRows(text) };
}
