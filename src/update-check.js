// Mise à jour en arrière-plan : lancé par la tâche Windows (compte système) avant d'installer.
// Le dossier des données est modifiable par tous les comptes de l'ordinateur : l'installateur
// déposé là par EasyCompta est d'abord copié dans « maj », à côté du programme (dossier
// protégé), et c'est cette copie qui est comparée à l'empreinte signée par l'éditeur.
// Code de sortie 0 : maj/EasyCompta-Setup.exe peut être lancé.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { newer, verifyRelease, fileMatches } from './release.js';

export async function prepare(installDir) {
  const { dataDir } = JSON.parse(fs.readFileSync(path.join(installDir, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
  const { version } = JSON.parse(fs.readFileSync(path.join(installDir, 'app', 'package.json'), 'utf8'));
  const from = path.join(dataDir, 'mise-a-jour');
  const [id, token] = fs.readFileSync(path.join(from, 'demande.txt'), 'utf8').split('\n');
  if (!/^[0-9a-f]{32}$/.test(id)) return false;
  const dir = path.join(installDir, 'maj');
  fs.mkdirSync(dir, { recursive: true });
  for (const f of fs.readdirSync(dir)) if (f !== 'auto.txt') fs.rmSync(path.join(dir, f), { recursive: true, force: true });
  const file = path.join(dir, 'EasyCompta-Setup.exe');
  const release = verifyRelease(token);
  let ok = Boolean(release) && newer(release.version, version);
  if (ok) {
    const src = path.join(from, 'EasyCompta-Setup.exe');
    const st = fs.lstatSync(src);
    ok = st.isFile() && st.size === release.size;
    if (ok) {
      fs.copyFileSync(src, file);
      ok = await fileMatches(file, release);
    }
  }
  if (!ok) fs.rmSync(file, { force: true });
  fs.writeFileSync(path.join(dir, 'id.txt'), id);
  fs.writeFileSync(path.join(dir, `${id}.txt`), ok ? 'cours' : 'refus');
  return ok;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const installDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  process.exitCode = (await prepare(installDir).catch(() => false)) ? 0 : 1;
}
