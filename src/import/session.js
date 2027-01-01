// Fichier lu, en attente de validation par le cabinet : gardé en mémoire deux heures.
import { randomUUID } from 'node:crypto';
import { readTable } from './read.js';
import { cellText } from './values.js';
import { askLayout, transcribe, transcribePages, importAiReady, aiErrorText, MAX_AI_PAGES } from '../ai/import-ai.js';

const TTL = 2 * 3600 * 1000;
const sessions = new Map();

export function saveSession(data) {
  const now = Date.now();
  for (const [k, s] of sessions) if (now - s.at > TTL) sessions.delete(k);
  while (sessions.size >= 20) sessions.delete(sessions.keys().next().value);
  const token = randomUUID();
  sessions.set(token, { ...data, token, at: now });
  return sessions.get(token);
}
export const dropSession = (token) => sessions.delete(token);

/** Session de ce dossier et de cet utilisateur, ou null. */
export function getSession(token, { kind, companyId, userId }) {
  const s = sessions.get(String(token || ''));
  return s && s.kind === kind && s.companyId === companyId && s.userId === userId && Date.now() - s.at < TTL ? s : null;
}
export const EXPIRED = 'Cet aperçu a expiré : choisissez de nouveau le fichier.';

/**
 * Lit un fichier : par le programme d'abord, par l'IA s'il ne le reconnaît pas.
 * @param {'ledger'|'balance'} kind
 * @param {(matrix:any[][], opts:object) => object} parse
 * @param {(parsed:object) => boolean} good  le résultat est complet et équilibré
 * @param {(parsed:object) => boolean} usable le résultat a au moins des lignes
 * @returns {Promise<object>} { needs_ai, pages, reason } ou la lecture { matrix, parsed, by, … }
 */
export async function readImport(kind, buffer, { allowPages = false, parse, good, usable }) {
  const table = await readTable(buffer);
  const info = { format: table.kind, pages: table.pages || 0, sheet: table.sheet || '', ignored: table.ignored || [] };
  const full = async (reason, ai_error) => {
    const pages = transcribePages({ ...table });
    const base = { needs_ai: true, pages, reason, ai_ready: importAiReady(), ai_error };
    if (!base.ai_ready || pages > MAX_AI_PAGES || !allowPages) return { ...info, ...base, too_long: pages > MAX_AI_PAGES };
    const matrix = await transcribe(kind, { ...table, buffer });
    return { ...info, matrix, parsed: parse(matrix, {}), by: 'ai_read', options: {} };
  };
  if (table.scanned) return full('scan');
  if (!table.matrix.length) return { ...info, empty: true };
  const local = parse(table.matrix, {});
  const result = { ...info, matrix: table.matrix, parsed: local, by: local.source, options: {} };
  if (good(local)) return result;
  if (!importAiReady()) return usable(local) ? result : { ...result, unknown: true };
  // Recopie déjà acceptée par l'utilisateur : inutile de redemander les colonnes.
  if (allowPages) return full('layout');
  let ai;
  try { ai = await askLayout(kind, table.matrix); } catch (e) {
    return { ...result, unknown: !usable(local), ai_error: aiErrorText(e) };
  }
  if (ai.layout) {
    const options = { layout: ai.layout, journals: ai.journals };
    const parsed = parse(table.matrix, options);
    if (good(parsed) || (usable(parsed) && !usable(local))) return { ...result, parsed, by: 'ai_layout', options };
  }
  return usable(local) ? result : full('layout');
}

/** Colonnes du fichier pour l'écran : en-tête et premières valeurs de chacune. */
export function columnsOf(matrix, layout) {
  const width = Math.min(40, Math.max(0, ...matrix.slice(0, 2000).map((r) => r.length)));
  const start = (layout?.header ?? -1) + 1;
  const rows = matrix.slice(start, start + 400);
  return Array.from({ length: width }, (_, j) => ({
    j,
    title: layout && layout.header >= 0 ? cellText(matrix[layout.header]?.[j]).slice(0, 40) : '',
    sample: rows.map((r) => cellText(r[j])).filter(Boolean).slice(0, 3).map((t) => t.slice(0, 32)),
  })).filter((c) => c.title || c.sample.length);
}

/** Colonnes choisies à l'écran : { date: 1, debit: 6, … } vérifiées. */
export function layoutFrom(body, fields, matrix, current) {
  const width = Math.max(...matrix.map((r) => r.length));
  const cols = {};
  for (const f of fields) { const c = body?.[f]; if (Number.isInteger(c) && c >= 0 && c < width) cols[f] = c; }
  return { ...(current || {}), header: current?.header ?? -1, cols };
}
