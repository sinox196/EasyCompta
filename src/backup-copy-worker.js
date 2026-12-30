// Fil séparé de backup-copy.js : copie les fichiers de la base, puis en fait l'archive .tar.gz.
import fs from 'node:fs';
import path from 'node:path';
import { createGzip } from 'node:zlib';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { parentPort, workerData } from 'node:worker_threads';

const { base, copy, file, chunk } = workerData.backupCopy;
const buf = Buffer.allocUnsafe(chunk);

/** Contenu d'un dossier et de ses sous-dossiers : chemin relatif → infos du fichier. */
function list(root, dir = '', out = new Map()) {
  for (const name of fs.readdirSync(path.join(root, dir))) {
    const rel = path.join(dir, name);
    let st;
    try { st = fs.statSync(path.join(root, rel)); } catch (err) { if (err.code === 'ENOENT') continue; throw err; }
    out.set(rel, st);
    if (st.isDirectory()) list(root, rel, out);
  }
  return out;
}

// Lecture et écriture à la main : copyFile empêcherait, sous Windows, la base d'effacer le fichier.
function copyParts(rel, parts) {
  let from;
  try { from = fs.openSync(path.join(base, rel), 'r'); } catch (err) { if (err.code === 'ENOENT') return; throw err; }
  let to;
  try {
    to = fs.openSync(path.join(copy, rel), parts ? 'r+' : 'w');
    const one = (i) => {
      const n = fs.readSync(from, buf, 0, chunk, i * chunk);
      for (let done = 0; done < n;) done += fs.writeSync(to, buf, done, n - done, i * chunk + done);
      return n;
    };
    if (parts) for (const i of parts) one(i);
    else for (let i = 0; one(i) > 0; i++);
    fs.ftruncateSync(to, fs.fstatSync(from).size);
  } finally {
    fs.closeSync(from);
    if (to !== undefined) fs.closeSync(to);
  }
}

function copyAll() {
  fs.mkdirSync(copy, { recursive: true });
  const files = list(base);
  // Jamais au point de remplir le disque de la base : la copie, puis l'archive.
  const size = [...files.values()].reduce((n, st) => n + st.size, 0);
  const disk = fs.statfsSync(copy);
  if (disk.bavail * disk.bsize < size * 2 + 200e6) throw new Error('pas assez de place sur le disque');
  for (const [rel, st] of files) {
    if (st.isDirectory()) fs.mkdirSync(path.join(copy, rel), { recursive: true });
    else copyParts(rel);
  }
}

/** Base retenue : la copie devient identique à la base. */
function finish(changed) {
  const live = list(base);
  const old = list(copy);
  for (const [rel, st] of old) {
    if (live.get(rel)?.isDirectory() !== st.isDirectory()) { fs.rmSync(path.join(copy, rel), { recursive: true, force: true }); }
  }
  for (const [rel, st] of live) {
    if (st.isDirectory()) { fs.mkdirSync(path.join(copy, rel), { recursive: true }); continue; }
    const parts = changed.get(rel);
    const had = old.get(rel);
    if (!had?.isFile() || parts === 'all' || (!parts && had.size !== st.size)) copyParts(rel);
    else if (parts) copyParts(rel, parts);
  }
}

// --- Archive (tar « ustar », comme dumpDataDir) -------------------------------------------
function header(name, st) {
  const h = Buffer.alloc(512);
  if (Buffer.byteLength(name) > 100) throw new Error(`nom trop long : ${name}`);
  const octal = (n, at, len) => h.write(`${Math.floor(n).toString(8).padStart(len - 1, '0')}\0`, at, 'latin1');
  h.write(name, 0);
  octal(st.mode & 0o777, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(st.isDirectory() ? 0 : st.size, 124, 12);
  octal(st.mtimeMs / 1000, 136, 12);
  h.write('        ', 148, 'latin1');
  h.write(st.isDirectory() ? '5' : '0', 156, 'latin1');
  h.write('ustar\u000000', 257, 'latin1');
  h.write(`${h.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return h;
}

function* tar() {
  for (const [rel, st] of list(copy)) {
    yield header(`/${rel.split(path.sep).join('/')}`, st);
    if (st.isDirectory()) continue;
    const fd = fs.openSync(path.join(copy, rel), 'r');
    try {
      for (let at = 0; at < st.size;) {
        const part = Buffer.allocUnsafe(Math.min(chunk, st.size - at));
        const n = fs.readSync(fd, part, 0, part.length, at);
        if (!n) throw new Error(`fichier incomplet : ${rel}`);
        at += n;
        yield part.subarray(0, n);
      }
    } finally {
      fs.closeSync(fd);
    }
    if (st.size % 512) yield Buffer.alloc(512 - (st.size % 512));
  }
  yield Buffer.alloc(1024);
}

try {
  copyAll();
  const next = once(parentPort, 'message');
  parentPort.postMessage({ step: 'copied' });
  finish((await next)[0]);
  parentPort.postMessage({ step: 'ready' });
  await pipeline(Readable.from(tar(), { objectMode: false }), createGzip(), fs.createWriteStream(file, { flush: true }));
  parentPort.postMessage({ step: 'done', size: fs.statSync(file).size });
} catch (err) {
  parentPort.postMessage({ error: err.message });
}
