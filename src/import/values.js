// Lecture des valeurs d'un fichier comptable : texte comparable, montants (en millimes), dates.
import { toMillimes } from '../accounting/money.js';

export const plain = (t) => String(t ?? '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ');
export const cellText = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v ?? '').replace(/\s+/g, ' ').trim());
export const isBlank = (v) => v === null || v === undefined || (typeof v === 'string' && /^\s*[-–—.]?\s*$/.test(v));

// « 1 234,567 », « 1.234,567 », « 1,234.567 », « (12,500) », « 12,500- », « 120,000 C »
const MONEY = /^[(+-]?\s*\d[\d\s.,'’]*\)?\s*-?\s*(d|c|db|cr|dt|tnd)?$/i;
export function isAmount(v) {
  if (typeof v === 'number') return Number.isFinite(v);
  return typeof v === 'string' && MONEY.test(v.trim());
}

export function amountOf(v) {
  if (v === null || v === undefined || v === '' || v instanceof Date) return 0;
  if (typeof v === 'number') return toMillimes(v);
  const raw = String(v).trim();
  const negative = /^\(.*\)$/.test(raw) || /^[-−]/.test(raw) || /-\s*[a-z]*$/i.test(raw);
  let s = raw.replace(/[^\d,.]/g, '');
  const commas = (s.match(/,/g) || []).length;
  const dots = (s.match(/\./g) || []).length;
  // Le dernier séparateur est la virgule des millimes ; les autres séparent les milliers.
  if (commas && dots) {
    const dec = Math.max(s.lastIndexOf(','), s.lastIndexOf('.'));
    s = `${s.slice(0, dec).replace(/[.,]/g, '')}.${s.slice(dec + 1)}`;
  } else if (commas + dots) {
    const dec = Math.max(s.lastIndexOf(','), s.lastIndexOf('.'));
    const decimals = s.slice(dec + 1);
    s = commas && decimals.length > 3 ? s.replace(/,/g, '') : `${s.slice(0, dec).replace(/[.,]/g, '')}.${decimals}`;
  }
  const m = toMillimes(s || 0);
  return negative && m ? -m : m;
}

/** Solde signé : « 120,000 C », « 120,000 Cr » ou négatif = créditeur. */
export function signedOf(v, sens = '') {
  const m = amountOf(v);
  const mark = /(^|[\s\d])(c|cr|crediteur)$/i.test(plain(v)) || /^(c|cr|crediteur)$/.test(plain(sens));
  return mark ? -Math.abs(m) : m;
}

const MONTHS = ['jan', 'fev', 'mar', 'avr', 'mai', 'juin', 'juil', 'aou', 'sep', 'oct', 'nov', 'dec'];
const iso = (y, m, d) => {
  const t = new Date(Date.UTC(y, m - 1, d));
  return y >= 1990 && y <= 2100 && t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? t.toISOString().slice(0, 10) : null;
};

/**
 * Date d'une cellule au format AAAA-MM-JJ, ou null.
 * @param {{order?: 'dmy'|'mdy', year?: number}} opts  year : exercice, pour les dates « 15/03 » sans année
 */
export function dateOf(v, { order = 'dmy', year = 0 } = {}) {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  if (typeof v === 'number') {
    if (v > 20000 && v < 80000) return new Date(Date.UTC(1899, 11, 30) + Math.floor(v) * 86400000).toISOString().slice(0, 10);
    return v > 19900000 && v < 21010000 ? dateOf(String(v)) : null;
  }
  const s = String(v ?? '').trim().replace(/\s+\d{1,2}:\d{2}(:\d{2})?$/, '');
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(T.*)?$/.exec(s) || /^(19[9]\d|20\d\d)(\d\d)(\d\d)$/.exec(s);
  if (m) return iso(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{1,2})[/.\- ](\d{1,2})[/.\- ](\d{4}|\d{2})$/.exec(s);
  if (m) {
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    return order === 'mdy' ? iso(y, Number(m[1]), Number(m[2])) : iso(y, Number(m[2]), Number(m[1]));
  }
  m = /^(\d{1,2})[/.\- ]([a-z]{3,9})\.?(?:[/.\- ](\d{4}|\d{2}))?$/.exec(plain(s));
  if (m) {
    const k = MONTHS.findIndex((x) => m[2].startsWith(x));
    const y = m[3] ? (m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])) : year;
    return k >= 0 && y ? iso(y, k + 1, Number(m[1])) : null;
  }
  m = /^(\d{1,2})[/-](\d{1,2})$/.exec(s);
  if (m && year) return order === 'mdy' ? iso(year, Number(m[1]), Number(m[2])) : iso(year, Number(m[2]), Number(m[1]));
  return null;
}

/** Exercice écrit dans les titres du fichier (« Du 01/01/2026 au 31/12/2026 », « Exercice 2026 »). */
export function yearInTitles(matrix, rows = 30) {
  const count = new Map();
  for (const r of matrix.slice(0, rows)) {
    for (const c of r) for (const y of cellText(c).match(/\b(?:19|20)\d\d\b/g) || []) count.set(y, (count.get(y) || 0) + 1);
  }
  const best = [...count].sort((a, b) => b[1] - a[1] || Number(b[0]) - Number(a[0]))[0];
  return best ? Number(best[0]) : 0;
}

// Compte écrit dans une cellule : chiffres seuls, ou racine + code du tiers (« 401STEG »).
export function accountOf(v) {
  const s = cellText(v).replace(/\.0+$/, '').replace(/\s/g, '').toUpperCase();
  return /^[1-9]\d{1,11}$/.test(s) || /^[1-7]\d{2,}[A-Z][A-Z0-9_.-]*$/.test(s) ? s : '';
}
