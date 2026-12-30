// Sauvegarde complète sans arrêter l'application. La base intégrée n'a qu'une connexion : tant
// qu'elle se copie elle-même (dumpDataDir), personne n'a de réponse, des dizaines de secondes avec
// beaucoup de documents. Ici un fil séparé (backup-copy-worker.js) copie les fichiers de la base
// pendant qu'elle travaille ; elle n'est retenue qu'à la fin, le temps de recopier ce qui a été
// écrit entre-temps. La copie est alors l'état exact de la base à cet instant, et l'archive est
// faite à partir d'elle. Même format qu'avant : restaurable par toutes les versions.
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { DATA_DIR, dbFile } from './db.js';

export const CHUNK = 256 * 1024;
const COPY = 'copie-sauvegarde';
const copyDir = () => path.join(DATA_DIR, COPY);
export const cleanCopy = () => fs.promises.rm(copyDir(), { recursive: true, force: true });

// Fichiers écrits par la base : chemin → morceaux touchés, ou 'all' (nouveau, renommé, tronqué…).
// Les dates des fichiers ne suffisent pas : Windows les met à jour en retard sur un fichier ouvert.
const trackers = new WeakMap();
function track(db) {
  let t = trackers.get(db);
  if (t) return t;
  const disk = db.Module.FS.root.mount.mounts.find((m) => m.opts?.root).type;
  t = { changed: null };
  const all = (file) => t.changed?.set(file, 'all');
  const { write } = disk.stream_ops;
  disk.stream_ops.write = (stream, buffer, offset, length, position) => {
    if (t.changed) {
      const file = disk.realPath(stream.node);
      let parts = t.changed.get(file);
      if (!Number.isFinite(position)) all(file);
      else if (parts !== 'all') {
        if (!parts) t.changed.set(file, parts = new Set());
        for (let i = Math.floor(position / CHUNK); i * CHUNK < position + length; i++) parts.add(i);
      }
    }
    return write(stream, buffer, offset, length, position);
  };
  const ops = disk.node_ops;
  const { setattr, mknod, rename, unlink } = ops;
  const child = (parent, name) => path.join(disk.realPath(parent), name);
  ops.setattr = (node, attr) => { if (attr.size !== undefined) all(disk.realPath(node)); return setattr(node, attr); };
  ops.mknod = (parent, name, ...rest) => { all(child(parent, name)); return mknod(parent, name, ...rest); };
  ops.unlink = (parent, name) => { all(child(parent, name)); return unlink(parent, name); };
  ops.rename = (node, dir, name) => { all(disk.realPath(node)); all(child(dir, name)); return rename(node, dir, name); };
  trackers.set(db, t);
  return t;
}

/** Écrit l'archive de la base dans `file`, sans la bloquer. */
export async function copyBackup(db, file) {
  const t = track(db);
  const base = dbFile();
  await cleanCopy();
  await db.query('CHECKPOINT'); // moins de fichiers modifiés pendant la copie
  t.changed = new Map();
  const w = new Worker(new URL('./backup-copy-worker.js', import.meta.url), { workerData: { backupCopy: { base, copy: copyDir(), file, chunk: CHUNK } } });
  try {
    let fail;
    const failed = new Promise((_, reject) => { fail = reject; });
    failed.catch(() => {});
    w.on('error', fail);
    w.on('exit', () => fail(new Error('copie interrompue')));
    const step = (name) => Promise.race([failed, new Promise((resolve) => {
      w.on('message', (m) => { if (m.error) fail(new Error(m.error)); else if (m.step === name) resolve(m); });
    })]);
    const copied = step('copied');
    const ready = step('ready');
    const done = step('done');
    for (const p of [copied, ready, done]) p.catch(() => {});
    await copied;
    let held = 0;
    await db.runExclusive(async () => {
      const from = performance.now();
      const { changed } = t;
      t.changed = null;
      w.postMessage(new Map([...changed].map(([f, parts]) => [path.relative(base, path.resolve(f)), parts])));
      await ready;
      held = Math.round(performance.now() - from);
    });
    return { size: (await done).size, held };
  } finally {
    t.changed = null;
    w.removeAllListeners('exit');
    await w.terminate();
    await cleanCopy().catch(() => {});
  }
}
