// Tableau d'un PDF (grand livre, balance) remis en lignes et colonnes à partir de la position
// des textes sur la page. Un PDF scanné n'a pas de texte : il est alors lu par l'IA.
import { getDocumentProxy } from 'unpdf';

// Textes d'une page : { x0, x1, y, size, text }. Un texte avec de grands blancs (états
// imprimés en colonnes fixes) est coupé en plusieurs morceaux.
function pieces(items) {
  const out = [];
  for (const it of items) {
    if (!it.str || !it.str.trim()) continue;
    const [a, b, , , x, y] = it.transform;
    const size = Math.hypot(a, b) || it.height || 8;
    const per = it.width / it.str.length;
    for (const m of it.str.matchAll(/\S+(?: \S+)*/g)) {
      out.push({ x0: x + m.index * per, x1: x + (m.index + m[0].length) * per, y, size, text: m[0] });
    }
  }
  return out;
}

function lines(list) {
  const rows = [];
  for (const p of [...list].sort((a, b) => b.y - a.y || a.x0 - b.x0)) {
    const last = rows[rows.length - 1];
    if (last && Math.abs(last.y - p.y) < Math.max(2, p.size * 0.45)) last.cells.push(p);
    else rows.push({ y: p.y, cells: [p] });
  }
  for (const r of rows) {
    r.cells.sort((a, b) => a.x0 - b.x0);
    const merged = [];
    for (const c of r.cells) {
      const prev = merged[merged.length - 1];
      const gap = prev ? c.x0 - prev.x1 : Infinity;
      // Mots d'une même cellule : écart d'une espace au plus.
      if (prev && gap < c.size * 0.45) {
        prev.text += gap > c.size * 0.12 ? ` ${c.text}` : c.text;
        prev.x1 = Math.max(prev.x1, c.x1);
      } else merged.push({ ...c });
    }
    r.cells = merged;
  }
  return rows;
}

const NUMERIC = /^[(+-]?\d[\d\s.,]*[.,]\d{2,3}\)?\s*-?\s*[dc]?$/i;

// Colonnes : bandes verticales occupées par les lignes de détail (au moins 3 cellules dont
// un montant), séparées par des bandes vides sur toutes ces lignes.
function bands(rows) {
  const detail = rows.filter((r) => r.cells.length >= 3 && r.cells.some((c) => NUMERIC.test(c.text)));
  if (!detail.length) return [];
  const width = Math.ceil(Math.max(...detail.flatMap((r) => r.cells.map((c) => c.x1)))) + 2;
  const use = new Uint32Array(width);
  for (const r of detail) for (const c of r.cells) for (let x = Math.max(0, Math.floor(c.x0)); x < c.x1 && x < width; x++) use[x]++;
  const floor = Math.floor(detail.length * 0.004); // quelques lignes qui débordent
  const out = [];
  let start = -1;
  for (let x = 0; x <= width; x++) {
    const on = x < width && use[x] > floor;
    if (on && start < 0) start = x;
    if (!on && start >= 0) { out.push([start, x]); start = -1; }
  }
  return out;
}

/**
 * @returns {Promise<{matrix: string[][], pages: number, scanned: boolean}>}
 */
export async function pdfMatrix(buffer) {
  const pdf = await getDocumentProxy(new Uint8Array(buffer), { verbosity: 0 });
  const perPage = [];
  try {
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const { items } = await page.getTextContent();
      perPage.push(lines(pieces(items)));
      page.cleanup();
    }
  } finally {
    await pdf.loadingTask?.destroy?.();
  }
  const pages = perPage.length;
  const rows = perPage.flat();
  // Page sans vrai texte : image scannée. La moitié des pages suffit pour passer par l'IA.
  const empty = perPage.filter((p) => p.reduce((s, r) => s + r.cells.length, 0) < 8).length;
  if (empty * 2 > pages || !rows.length) return { matrix: [], pages, scanned: true };
  const cols = bands(rows);
  const overlap = (c, [a, b]) => Math.min(c.x1, b) - Math.max(c.x0, a);
  // En-têtes et pieds de page répétés : gardés une seule fois.
  const seen = new Map();
  perPage.forEach((p) => new Set(p.map((r) => r.cells.map((c) => c.text).join('|'))).forEach((k) => seen.set(k, (seen.get(k) || 0) + 1)));
  const done = new Set();
  const matrix = [];
  for (const r of rows) {
    const key = r.cells.map((c) => c.text).join('|');
    if (pages > 2 && seen.get(key) > pages * 0.6) { if (done.has(key)) continue; done.add(key); }
    const row = Array(Math.max(cols.length, 1)).fill('');
    for (const c of r.cells) {
      let best = 0;
      let score = -Infinity;
      cols.forEach((b, i) => { const o = overlap(c, b); if (o > score) { score = o; best = i; } });
      row[best] = row[best] ? `${row[best]} ${c.text}` : c.text;
    }
    matrix.push(row);
  }
  return { matrix, pages, scanned: false };
}
