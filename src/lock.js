// Un seul EasyCompta par dossier de données.
// La base intégrée (PGlite) n'a aucune protection contre une double ouverture : deux
// programmes sur le même dossier écrivent l'un sur l'autre et la base devient illisible.
// Windows : fichier « .verrou » ouvert sans partage ; Linux : socket abstraite. Le système
// libère le verrou dès que le programme s'arrête, même brutalement : il ne reste jamais bloqué.
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const O_EXLOCK = 0x10000000; // UV_FS_O_EXLOCK (libuv, Windows) : aucun partage du fichier
let held = null;
let fd = null; // gardé ouvert jusqu'à la fin du programme

const busy = (dir) => Object.assign(new Error(`EasyCompta est déjà ouvert sur ce dossier : ${dir}`), { code: 'DEJA_OUVERT' });
// Verrou impossible pour une autre raison : EasyCompta doit pouvoir démarrer quand même.
const unavailable = (err) => console.warn('[verrou] indisponible :', err.message);

async function lockWindows(dir) {
  // Quelques essais : un antivirus peut tenir le fichier un court instant.
  for (let i = 0; ; i++) {
    try {
      fd = fs.openSync(path.join(dir, '.verrou'), fs.constants.O_RDWR | fs.constants.O_CREAT | O_EXLOCK);
      return;
    } catch (err) {
      if (err.code !== 'EBUSY') return unavailable(err);
      if (i >= 6) throw busy(dir);
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}

function lockLinux(dir) {
  const id = crypto.createHash('sha256').update(fs.realpathSync(dir)).digest('hex').slice(0, 32);
  return new Promise((resolve, reject) => {
    const srv = net.createServer((s) => s.destroy());
    srv.once('error', (err) => {
      if (err.code === 'EADDRINUSE') return reject(busy(dir));
      // Certains conteneurs interdisent les sockets abstraites. flock pose le
      // verrou sur la description de fichier héritée, gardée ouverte par Node.
      if (err.code === 'EPERM' || err.code === 'EACCES') {
        try {
          fd = fs.openSync(path.join(dir, '.verrou'), 'a+', 0o600);
          const lock = spawnSync('flock', ['-n', '-E', '77', '3'], {
            stdio: ['ignore', 'ignore', 'ignore', fd]
          });
          if (lock.status === 0) return resolve();
          fs.closeSync(fd);
          fd = null;
          if (lock.status === 77) return reject(busy(dir));
        } catch (cause) { unavailable(cause); }
      }
      unavailable(err);
      resolve();
    });
    srv.listen(`\0easycompta-${id}`, () => {
      srv.unref();
      resolve();
    });
  });
}

/** Réserve le dossier pour ce programme. Erreur DEJA_OUVERT si un autre EasyCompta l'utilise. */
export function lockDataDir(dir) {
  held ||= (async () => {
    fs.mkdirSync(dir, { recursive: true });
    if (process.platform === 'win32') await lockWindows(dir);
    else if (process.platform === 'linux') await lockLinux(dir);
  })();
  return held;
}
