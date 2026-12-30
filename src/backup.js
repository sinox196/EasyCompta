// Version installée au cabinet (base intégrée) : sauvegardes complètes de la base dans le
// dossier choisi à l'installation (modifiable dans EasyCompta → Sauvegardes).
// Une sauvegarde par jour (plus « Sauvegarder maintenant »), gardées 60 jours.
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, liteDb, replaceDb, migrate } from './db.js';
import { getSetting, setSetting, loadLicense } from './local.js';
import { setSessionsNotBefore } from './auth.js';
import { randomUUID } from 'node:crypto';
import { cleanCopy, copyBackup } from './backup-copy.js';
import { filesChanged, idle, stopFiles, watchFiles } from './backup-files.js';

export const BACKUPS = Boolean(DATA_DIR);
const KEEP_DAYS = 60;
const NAME = /^easycompta-(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})(-\d{2})?\.tar\.gz$/;

export async function backupDir() {
  return (await getSetting('backup_dir')) || process.env.EC_BACKUP_DIR || path.join(path.dirname(DATA_DIR), 'Sauvegardes');
}

export async function setBackupDir(dir) {
  const d = path.resolve(String(dir || '').trim());
  if (!String(dir || '').trim()) throw Object.assign(new Error('Dossier de sauvegarde obligatoire'), { status: 400 });
  try {
    fs.mkdirSync(d, { recursive: true });
    fs.accessSync(d, fs.constants.W_OK);
  } catch {
    throw Object.assign(new Error(`Dossier inaccessible en écriture : ${d}`), { status: 400 });
  }
  await setSetting('backup_dir', d);
  filesChanged();
  return d;
}

export async function listBackups() {
  const dir = await backupDir();
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => NAME.test(n));
  } catch {
    /* dossier pas encore créé */
  }
  return {
    dir,
    backups: names.sort().reverse().map((name) => {
      const st = fs.statSync(path.join(dir, name));
      return { name, size: st.size, at: st.mtime.toISOString() };
    }),
  };
}

let running = null;
export function backupNow() {
  running ||= (async () => {
    const dir = await backupDir();
    fs.mkdirSync(dir, { recursive: true });
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const name = `easycompta-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}.tar.gz`;
    const tmp = path.join(dir, `${name}.tmp`);
    const db = await liteDb();
    let size;
    let held = null;
    try {
      ({ size, held } = await copyBackup(db, tmp));
    } catch (err) {
      // Plus de place pour la copie, par exemple : la base fait l'archive elle-même (plus lent).
      console.warn('[sauvegarde] sans copie :', err.message);
      fs.rmSync(tmp, { force: true });
      const blob = await db.dumpDataDir('gzip');
      await fs.promises.writeFile(tmp, Buffer.from(await blob.arrayBuffer()));
      size = blob.size;
    }
    fs.renameSync(tmp, path.join(dir, name));
    await setSetting('backup_last', d.toISOString());
    prune(dir);
    console.log(`[sauvegarde] ${path.join(dir, name)}${held === null ? '' : ` (application retenue ${held} ms)`}`);
    return { name, size };
  })().finally(() => {
    running = null;
  });
  return running;
}

function prune(dir) {
  const limit = Date.now() - KEEP_DAYS * 86400000;
  const all = fs.readdirSync(dir).filter((n) => NAME.test(n)).sort().reverse();
  all.slice(10).forEach((n) => { // toujours au moins les 10 dernières
    const day = n.match(NAME)[1];
    if (new Date(`${day}T00:00:00`).getTime() < limit) fs.rmSync(path.join(dir, n), { force: true });
  });
}

/** Restauration : la base actuelle est gardée à côté (base-avant-restauration-…). */
export async function restoreBackup(name) {
  if (!NAME.test(String(name))) throw Object.assign(new Error('Sauvegarde inconnue'), { status: 400 });
  const file = path.join(await backupDir(), name);
  if (!fs.existsSync(file)) throw Object.assign(new Error('Sauvegarde introuvable'), { status: 404 });
  const buf = fs.readFileSync(file);
  const keep = {};
  for (const k of ['license', 'license_activated', 'backup_dir']) keep[k] = await getSetting(k);
  // Sauvegarde de sécurité de l'état actuel avant de le remplacer.
  await backupNow().catch((err) => console.warn('[sauvegarde] avant restauration :', err.message));
  await stopFiles();
  const { PGlite } = await import('@electric-sql/pglite');
  await replaceDb(async (dbDir) => {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const aside = `${dbDir}-avant-restauration-${stamp}`;
    fs.renameSync(dbDir, aside);
    try {
      fs.mkdirSync(dbDir, { recursive: true });
      const db = await PGlite.create({ dataDir: dbDir, loadDataDir: new Blob([buf]) });
      await db.close();
    } catch (err) {
      fs.rmSync(dbDir, { recursive: true, force: true });
      fs.renameSync(aside, dbDir);
      throw Object.assign(new Error(`Sauvegarde illisible : ${err.message}`), { status: 400 });
    }
    // Anciennes copies « avant restauration » : on garde les 2 dernières.
    const parent = path.dirname(dbDir);
    fs.readdirSync(parent).filter((n) => n.startsWith(`${path.basename(dbDir)}-avant-restauration-`)).sort().reverse().slice(2)
      .forEach((n) => fs.rmSync(path.join(parent, n), { recursive: true, force: true }));
  });
  await migrate(); // sauvegarde d'une version plus ancienne
  // Licence, activation et dossier de sauvegarde : ceux de cette installation, pas ceux
  // de la sauvegarde (restauration sur un nouvel ordinateur, licence renouvelée depuis…).
  for (const [k, v] of Object.entries(keep)) await setSetting(k, v);
  await setSetting('files_reads', randomUUID()); // dossiers des clients : tout relire
  filesChanged();
  const now = Date.now();
  await setSetting('sessions_not_before', now);
  setSessionsNotBefore(now);
  await loadLicense();
}

// Une sauvegarde par jour : vérification toutes les heures (et 2 minutes après le démarrage). La
// copie se fait à côté (backup-copy.js), mais occupe le disque : on attend une pause dans la saisie.
export function startBackups() {
  if (!BACKUPS) return;
  cleanCopy().catch(() => {}); // arrêt pendant une sauvegarde
  const check = async () => {
    const last = await getSetting('backup_last');
    if (last && new Date(last).toDateString() === new Date().toDateString()) return;
    await idle();
    await backupNow();
  };
  let busy = null;
  const run = () => { busy ||= check().catch((err) => console.error('[sauvegarde] échec :', err.message)).finally(() => { busy = null; }); };
  setTimeout(() => { run(); watchFiles(backupDir); }, Number(process.env.BACKUP_FIRST_MS) || 2 * 60 * 1000);
  setInterval(run, 60 * 60 * 1000);
}
