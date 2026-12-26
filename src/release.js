// Dernière version de l'installateur Windows (dossier telechargement/ du serveur de
// l'éditeur) : servie sur /telecharger et annoncée aux installations des cabinets.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { canSign, signToken, readToken } from './license.js';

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

// Annonce signée de l'installateur (version, taille, empreinte) : une installation ne lance
// d'elle-même que le fichier signé par l'éditeur. Calculée une fois par fichier.
const RELEASE = 'ECR1';
let signed = null;
export function signedRelease() {
  const last = latestInstaller();
  if (!last || !canSign()) return null;
  if (signed?.file !== last.file) {
    const token = (async () => {
      const buf = await fs.promises.readFile(last.file);
      return signToken(RELEASE, { version: last.version, size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') });
    })().catch((err) => {
      console.error('[installateur] signature :', err.message);
      signed = null;
      return null;
    });
    signed = { file: last.file, token };
  }
  return signed.token;
}

/** { version, size, sha256 } d'une annonce signée par l'éditeur, ou null. */
export function verifyRelease(token) {
  const r = readToken(RELEASE, token);
  return r && NAME.test(`EasyCompta-Setup-${r.version}.exe`) && Number.isInteger(r.size) && /^[0-9a-f]{64}$/.test(r.sha256) ? r : null;
}

/** Le fichier a-t-il la taille et l'empreinte annoncées ? */
export async function fileMatches(file, release) {
  if (fs.statSync(file).size !== release.size) return false;
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex') === release.sha256;
}
