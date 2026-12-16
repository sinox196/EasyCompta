// Dernière version de l'installateur Windows (dossier telechargement/ du serveur de
// l'éditeur) : servie sur /telecharger et annoncée aux installations des cabinets.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DOWNLOAD_DIR = fileURLToPath(new URL('../telechargement', import.meta.url));
const NAME = /^EasyCompta-Setup-(\d+(?:\.\d+)*)\.exe$/;

/** Comparaison de versions « 1.2.10 » > « 1.2.9 ». */
export const newer = (a, b) => String(a || '0').localeCompare(String(b || '0'), undefined, { numeric: true }) > 0;

/** { version, file } de l'installateur le plus récent, ou null. */
export function latestInstaller() {
  let files = [];
  try {
    files = fs.readdirSync(DOWNLOAD_DIR).filter((f) => NAME.test(f));
  } catch {
    return null;
  }
  const versions = files.map((f) => ({ version: f.match(NAME)[1], file: path.join(DOWNLOAD_DIR, f) }));
  return versions.reduce((best, v) => (!best || newer(v.version, best.version) ? v : best), null);
}
