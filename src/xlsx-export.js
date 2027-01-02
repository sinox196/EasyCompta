// Exports Excel (.xlsx) mis en forme comme à l'écran : en-tête de document, colonnes séparées,
// montants en vrais nombres (format 0,000), dates en dates, totaux, volets figés et mise en page.
import ExcelJS from 'exceljs';

const BRAND = 'FF04665F';
const BRAND_DARK = 'FF063643';
const SOFT = 'FFE6F4F2';
const ZEBRA = 'FFF5F8F8';
const GREY = 'FF6B7280';
const BORDER = { style: 'thin', color: { argb: 'FFD5DEDD' } };

const FORMATS = {
  money: '#,##0.000;-#,##0.000',
  paren: '#,##0.000;(#,##0.000);"–"',
  int: '0',
  number: '#,##0.##',
  date: 'dd/mm/yyyy',
  datetime: 'dd/mm/yyyy hh:mm',
};
const NUMERIC = new Set(['money', 'paren', 'int', 'number']);
const MAX_ROWS = 100000;

function toDate(v, withTime) {
  if (v instanceof Date) return v;
  const s = String(v ?? '').trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return new Date(`${s}T00:00:00Z`);
  if (/^\d{4}-\d{2}$/.test(s)) return new Date(`${s}-01T00:00:00Z`);
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  // Excel n'a pas de fuseau : on écrit l'heure de Tunis telle qu'on la lit à l'écran.
  return withTime ? new Date(d.getTime() + 60 * 60 * 1000) : d;
}

function cellValue(v, type) {
  if (v === null || v === undefined || v === '') return null;
  if (NUMERIC.has(type) || type === 'percent') {
    const n = typeof v === 'number' ? v : Number(String(v).replace(/\s/g, '').replace(',', '.'));
    return Number.isFinite(n) ? n : String(v);
  }
  if (type === 'date' || type === 'datetime') return toDate(v, type === 'datetime') || String(v);
  if (type === 'month') return toDate(v) || String(v);
  return String(v);
}

function displayLength(v, type) {
  if (v === null || v === undefined) return 0;
  if (v instanceof Date) return type === 'datetime' ? 16 : type === 'month' ? 14 : 10;
  if (typeof v === 'number') return new Intl.NumberFormat('fr-FR', { minimumFractionDigits: type === 'int' ? 0 : 3 }).format(v).length + 2;
  return Math.max(...String(v).split('\n').map((s) => s.length));
}

const colLetter = (n) => {
  let s = '';
  for (let x = n; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(65 + ((x - 1) % 26)) + s;
  return s;
};

function normalizeColumns(columns) {
  return (columns || []).map((c) => (typeof c === 'string' ? { header: c, type: 'text' } : { type: 'text', ...c, header: String(c.header ?? '') }));
}

function styleHeader(row, count) {
  row.height = 22;
  for (let i = 1; i <= count; i++) {
    const cell = row.getCell(i);
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: BRAND } };
    cell.alignment = { vertical: 'middle', wrapText: true };
    cell.border = { top: BORDER, bottom: BORDER, left: BORDER, right: BORDER };
  }
}

// sheet = { name, title, subtitle, columns: [{header, type, width}], rows: [[...] | {cells, style, level}],
//           totals: true | false, filter: true | false, zebra: 'row' | 'group' | false, negative: 'minus' | 'paren' }
function addSheet(wb, sheet, doc) {
  const columns = normalizeColumns(sheet.columns);
  const n = Math.max(1, columns.length);
  const ws = wb.addWorksheet(String(sheet.name || 'Feuille').replace(/[\\/?*[\]:]/g, ' ').slice(0, 31) || 'Feuille', {
    views: [{ showGridLines: false }],
  });
  const typeOf = (i) => {
    const t = columns[i]?.type || 'text';
    return t === 'money' && sheet.negative === 'paren' ? 'paren' : t;
  };
  const widths = columns.map((c) => Math.max(NUMERIC.has(c.type) && c.type !== 'int' ? 14 : 8, Math.min(16, c.header.length + 2)));
  const track = (i, v) => {
    if (i < widths.length) widths[i] = Math.max(widths[i], Math.min(60, displayLength(v, typeOf(i)) + 2));
  };

  // En-tête du document : société, titre, sous-titre.
  const lines = [
    [doc.company, { bold: true, size: 13, color: { argb: BRAND_DARK } }],
    [sheet.title || doc.title, { bold: true, size: 15 }],
    [[sheet.subtitle ?? doc.subtitle, `Exporté le ${doc.exportedAt}`].filter(Boolean).join(' · '), { italic: true, size: 9, color: { argb: GREY } }],
  ].filter(([t]) => t);
  for (const [text, font] of lines) {
    const r = ws.addRow([text]);
    r.getCell(1).font = font;
    if (n > 1) ws.mergeCells(r.number, 1, r.number, n);
  }
  ws.addRow([]);

  const header = ws.addRow(columns.map((c) => c.header));
  styleHeader(header, n);
  const headerRow = header.number;
  const firstData = headerRow + 1;

  let group = 0;
  let count = 0;
  for (const raw of sheet.rows || []) {
    if (++count > MAX_ROWS) break;
    const spec = Array.isArray(raw) ? { cells: raw } : raw || {};
    const style = spec.style || 'line';
    if (style === 'blank') { ws.addRow([]); continue; }
    if (style === 'colhead') {
      const r = ws.addRow((spec.cells || []).map((v) => (v == null ? '' : String(v))));
      styleHeader(r, n);
      continue;
    }
    const cells = (spec.cells || []).map((v, i) => cellValue(v, typeOf(i)));
    const row = ws.addRow(cells);
    if (style === 'group' || style === 'entry') group++;
    cells.forEach((v, i) => {
      const cell = row.getCell(i + 1);
      const t = typeOf(i);
      if (FORMATS[t] && (typeof v === 'number' || v instanceof Date)) cell.numFmt = FORMATS[t];
      if (t === 'month' && v instanceof Date) cell.numFmt = 'mmmm yyyy';
      if (t === 'percent' && typeof v === 'number') cell.numFmt = '0.00';
      if (t === 'code') cell.font = { name: 'Consolas' };
      if (style !== 'head' && style !== 'group') track(i, v);
    });
    for (let i = 1; i <= n; i++) {
      const cell = row.getCell(i);
      cell.border = { bottom: BORDER };
      const t = typeOf(i - 1);
      const date = t === 'date' || t === 'datetime';
      cell.alignment = { vertical: 'top', wrapText: !NUMERIC.has(t) && !date, horizontal: NUMERIC.has(t) ? 'right' : date ? 'center' : undefined };
    }
    if (spec.level > 1) row.getCell(1).alignment = { ...row.getCell(1).alignment, indent: Math.min(4, spec.level - 1) };

    if (style === 'head' || style === 'group') {
      if (n > 1 && cells.slice(1).every((v) => v === null)) ws.mergeCells(row.number, 1, row.number, n);
      for (let i = 1; i <= n; i++) {
        const cell = row.getCell(i);
        cell.font = { bold: true, color: { argb: BRAND_DARK } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: SOFT } };
      }
    } else if (style === 'entry') {
      for (let i = 1; i <= n; i++) {
        const cell = row.getCell(i);
        cell.font = { ...(cell.font || {}), bold: true };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: SOFT } };
      }
    } else if (style === 'sub' || style === 'total' || style === 'grand') {
      for (let i = 1; i <= n; i++) {
        const cell = row.getCell(i);
        cell.font = { ...(cell.font || {}), bold: true };
        cell.border = { top: { style: 'thin', color: { argb: 'FF9CA3AF' } }, bottom: style === 'grand' ? { style: 'double' } : BORDER };
        if (style === 'grand') cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: SOFT } };
      }
    } else if (sheet.zebra === 'row' ? count % 2 === 0 : sheet.zebra === 'group' ? group % 2 === 0 : false) {
      for (let i = 1; i <= n; i++) row.getCell(i).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: ZEBRA } };
    }
  }
  const lastData = ws.rowCount;

  // Ligne de total avec de vraies formules SOMME sur les colonnes de montants.
  if (sheet.totals && lastData >= firstData) {
    const label = typeof sheet.totals === 'string' ? sheet.totals : `Total (${lastData - firstData + 1} lignes)`;
    const values = columns.map((c, i) => {
      if (i === 0) return label;
      if (c.type !== 'money' || c.total === false) return null;
      const L = colLetter(i + 1);
      let sum = 0;
      for (let r = firstData; r <= lastData; r++) {
        const v = ws.getCell(`${L}${r}`).value;
        if (typeof v === 'number') sum += v;
      }
      return { formula: `SUM(${L}${firstData}:${L}${lastData})`, result: Math.round(sum * 1000) / 1000 };
    });
    const row = ws.addRow(values);
    for (let i = 1; i <= n; i++) {
      const cell = row.getCell(i);
      cell.font = { bold: true };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: SOFT } };
      cell.border = { top: { style: 'thin', color: { argb: 'FF9CA3AF' } }, bottom: { style: 'double' } };
      if (columns[i - 1]?.type === 'money') { cell.numFmt = FORMATS[typeOf(i - 1)]; cell.alignment = { horizontal: 'right' }; }
    }
  }

  columns.forEach((c, i) => { ws.getColumn(i + 1).width = c.width || widths[i]; });
  ws.views = [{ state: 'frozen', ySplit: headerRow, showGridLines: false }];
  if (sheet.filter !== false && lastData >= firstData && columns.length > 1) {
    ws.autoFilter = { from: { row: headerRow, column: 1 }, to: { row: lastData, column: n } };
  }
  ws.pageSetup = {
    paperSize: 9,
    orientation: n > 6 ? 'landscape' : 'portrait',
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
    printTitlesRow: `${headerRow}:${headerRow}`,
    margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.6, header: 0.3, footer: 0.3 },
  };
  ws.headerFooter.oddFooter = `&L${(doc.company || '').replace(/&/g, '&&')}&RPage &P / &N`;
  return ws;
}

export async function buildWorkbook({ company = '', title = '', subtitle = '', sheets = [] }) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'EasyCompta';
  wb.created = new Date();
  const exportedAt = new Date().toLocaleString('fr-FR', { timeZone: 'Africa/Tunis', dateStyle: 'short', timeStyle: 'short' });
  const doc = { company, title, subtitle, exportedAt };
  for (const sheet of sheets.length ? sheets : [{ name: title, columns: [], rows: [] }]) addSheet(wb, sheet, doc);
  return wb.xlsx.writeBuffer();
}

export function safeFilename(name) {
  const s = String(name || 'export').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9_-]+/gi, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return `${s || 'export'}.xlsx`;
}

export async function sendWorkbook(res, filename, spec) {
  const buffer = await buildWorkbook(spec);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${safeFilename(filename)}"`);
  res.send(Buffer.from(buffer));
}

// Grand livre au format d'export d'Axeane Kompta : une seule feuille à plat, une ligne par
// mouvement, dans l'ordre du plan comptable (compte), puis par date et Mvt. Mêmes colonnes qu'Axeane (y compris l'en-tête
// « Lettage »), avec en plus l'intitulé du compte, et « Réf. » à la place de « Pièce ».
// Solde cumulé ligne après ligne, remis à zéro à chaque compte (à chaque tiers en auxiliaire).
export const AXEANE_LEDGER_COLUMNS = ['Date', 'Mvt', 'Compte', 'Intitulé', 'Libellé', 'Journal', 'Réf.', 'Débit', 'Crédit', 'Solde', 'Lettage'];

export function axeaneLedgerRows(lines) {
  const r3 = (x) => Math.round(x * 1000) / 1000;
  let group = null;
  let solde = 0; // en millimes
  return [...lines]
    .sort((a, b) => a.account.localeCompare(b.account) || (a.party || '').localeCompare(b.party || '') || a.entry_date.localeCompare(b.entry_date)
      || (Number(a.mvt) || 0) - (Number(b.mvt) || 0) || (a.entry_id - b.entry_id) || ((a.line_no || 0) - (b.line_no || 0)))
    .map((l) => {
      const d = r3(Number(l.debit) || 0);
      const c = r3(Number(l.credit) || 0);
      const key = `${l.account}|${l.party || ''}`;
      if (key !== group) { group = key; solde = 0; }
      solde += Math.round(d * 1000) - Math.round(c * 1000);
      return [
        l.entry_date.split('-').reverse().join('/'),
        l.mvt === null || l.mvt === undefined ? '' : String(l.mvt),
        /^\d{1,15}$/.test(l.account) ? Number(l.account) : l.account,
        l.account_title || l.account_label || '',
        l.label || '',
        l.journal,
        l.piece_ref || '',
        d,
        c,
        solde / 1000,
        l.lettre || l.lettrage || null,
      ];
    });
}

export async function axeaneLedgerWorkbook(lines, sheetName) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(String(sheetName).slice(0, 31));
  const widths = [10.6, 8, 9, 34, 44.6, 7.1, 19.8, 10.9, 10.9, 11.6, 7.2];
  ws.columns = AXEANE_LEDGER_COLUMNS.map((header, i) => ({ header, width: widths[i] }));
  ws.getRow(1).font = { bold: true };
  for (const row of axeaneLedgerRows(lines)) ws.addRow(row);
  ws.getColumn(3).numFmt = '0';
  for (const c of [8, 9, 10]) ws.getColumn(c).numFmt = '#,##0.000';
  ws.getRow(1).eachCell((cell) => { cell.numFmt = 'General'; });
  return wb.xlsx.writeBuffer();
}
