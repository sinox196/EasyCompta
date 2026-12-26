// Mise à jour en un clic (version installée au cabinet, Windows).
// L'administrateur clique « Installer » dans EasyCompta : l'installateur est téléchargé chez
// l'éditeur, comparé à l'empreinte signée par l'éditeur, puis une sauvegarde est faite et
// l'installation se fait en arrière-plan sur cet ordinateur, par la tâche Windows créée par
// l'installateur (maj/auto.txt). Sans cette tâche, Windows demande l'autorisation (« Oui »).
// MiseAJour.exe (deploy/windows/maj.nsi) attend la fin et redémarre EasyCompta : il est copié
// à part, car l'installateur arrête EasyCompta et remplace ses fichiers.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DATA_DIR } from './db.js';
import { LOCAL, CLOUD_URL, VERSION, getSetting, setSetting, releaseToken } from './local.js';
import { newer, verifyRelease } from './release.js';
import { BACKUPS, backupNow } from './backup.js';
import { checkIn } from './relay-client.js';

const INSTALL_DIR = path.dirname(fileURLToPath(new URL('..', import.meta.url)));
const HELPER = path.join(INSTALL_DIR, 'MiseAJour.exe');
const REQUEST = path.join(DATA_DIR || os.tmpdir(), 'mise-a-jour'); // lu par update-check.js
const TMP = 'easycompta-maj-';

/** Version proposée et signée par l'éditeur, plus récente que celle-ci ; sinon null. */
export function signedUpdate() {
  const r = LOCAL ? verifyRelease(releaseToken()) : null;
  return r && newer(r.version, VERSION) ? r : null;
}
export const canInstall = () => process.platform === 'win32' && Boolean(signedUpdate()) && fs.existsSync(HELPER);
/** Installation sans autorisation à donner : la tâche Windows est en place. */
export const canInstallAlone = () => canInstall() && fs.existsSync(path.join(INSTALL_DIR, 'maj', 'auto.txt'));

// step : idle | download | backup | install | confirm (autorisation Windows à donner) | error
let state = { step: 'idle' };
export const updateState = () => ({ ...state, current: VERSION });
export const updateRunning = () => ['download', 'backup', 'install', 'confirm'].includes(state.step);

/** Télécharge l'installateur et vérifie sa taille et son empreinte. Le fichier refusé est effacé. */
export async function downloadInstaller(url, release, file, onProgress = () => {}) {
  const res = await fetch(url, { signal: AbortSignal.timeout(45 * 60 * 1000) }).catch(() => null);
  if (!res?.ok || !res.body) throw new Error('Téléchargement impossible : vérifiez la connexion internet de l\'ordinateur où EasyCompta est installé.');
  const hash = crypto.createHash('sha256');
  const out = await fs.promises.open(file, 'wx');
  let done = 0;
  try {
    for await (const chunk of res.body) {
      done += chunk.length;
      if (done > release.size) break;
      hash.update(chunk);
      await out.writeFile(chunk);
      onProgress(done);
    }
  } catch {
    done = -1;
  } finally {
    await out.close();
  }
  if (done === -1 || done < release.size) {
    fs.rmSync(file, { force: true });
    throw new Error('Téléchargement interrompu. Réessayez.');
  }
  if (done !== release.size || hash.digest('hex') !== release.sha256) {
    fs.rmSync(file, { force: true });
    throw new Error('Le fichier téléchargé n\'est pas celui signé par l\'éditeur : il a été effacé. Réessayez dans quelques minutes.');
  }
}

/** Démarre la mise à jour (une seule à la fois) ; l'avancement se lit avec updateState(). */
export function startUpdate(by = '') {
  if (updateRunning()) return updateState();
  if (!canInstall()) throw Object.assign(new Error('Aucune mise à jour à installer depuis cet ordinateur.'), { status: 409 });
  state = { step: 'download', version: signedUpdate().version, done: 0, total: signedUpdate().size };
  run(by).catch((err) => {
    console.error('[mise à jour]', err.message);
    state = { step: 'error', version: state.version, error: err.message };
  });
  return updateState();
}

async function run(by) {
  await checkIn({ timeoutMs: 8000 }).catch(() => {}); // une version encore plus récente ?
  const release = signedUpdate();
  if (!release) throw new Error('Aucune mise à jour à installer.');
  console.log(`[mise à jour] ${VERSION} → ${release.version}${by ? `, demandée par ${by}` : ''}`);
  state = { step: 'download', version: release.version, done: 0, total: release.size };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), TMP));
  try {
    await downloadInstaller(`${CLOUD_URL}/telecharger`, release, path.join(dir, 'EasyCompta-Setup.exe'), (done) => { state.done = done; });
    state = { step: 'backup', version: release.version };
    if (BACKUPS) {
      await backupNow().catch((err) => {
        throw new Error(`La sauvegarde avant la mise à jour a échoué (${err.message}). Rien n'a été installé : vérifiez le dossier des sauvegardes.`);
      });
    }
    fs.copyFileSync(HELPER, path.join(dir, 'MiseAJour.exe'));
    if (canInstallAlone()) {
      const id = crypto.randomBytes(16).toString('hex');
      fs.rmSync(REQUEST, { recursive: true, force: true });
      fs.mkdirSync(REQUEST, { recursive: true });
      fs.copyFileSync(path.join(dir, 'EasyCompta-Setup.exe'), path.join(REQUEST, 'EasyCompta-Setup.exe'));
      fs.writeFileSync(path.join(REQUEST, 'demande.txt'), `${id}\n${releaseToken()}`);
      fs.writeFileSync(path.join(dir, 'id.txt'), id);
    }
    await setSetting('update_pending', release.version);
    state = { step: canInstallAlone() ? 'install' : 'confirm', version: release.version };
    await new Promise((resolve, reject) => {
      const child = spawn(path.join(dir, 'MiseAJour.exe'), [], { cwd: dir, detached: true, stdio: 'ignore' });
      child.once('error', () => reject(new Error('Windows a refusé de lancer la mise à jour. Téléchargez l\'installateur et lancez-le à la main.')));
      child.once('spawn', () => { child.unref(); resolve(); });
    });
    // L'installateur arrête EasyCompta. S'il répond encore quand MiseAJour.exe a fini, rien n'a été installé.
    const result = await resultOf(dir, release.version);
    throw new Error(result === 'refus'
      ? 'L\'autorisation Windows a été refusée ou fermée. Rien n\'a été changé.'
      : 'L\'installation n\'a pas abouti. Téléchargez l\'installateur et lancez-le à la main.');
  } catch (err) {
    await setSetting('update_pending', null).catch(() => {});
    // MiseAJour.exe se termine : ce qui reste est effacé au prochain démarrage.
    fs.rmSync(REQUEST, { recursive: true, force: true });
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }).catch(() => {});
    throw err;
  }
}

async function resultOf(dir, version) {
  for (;;) {
    await new Promise((r) => setTimeout(r, 1000));
    if (fs.existsSync(path.join(dir, 'oui.txt'))) state = { step: 'confirm', version };
    try {
      const text = fs.readFileSync(path.join(dir, 'resultat.txt'), 'utf8').trim();
      if (text) return text;
    } catch {
      /* pas encore de réponse */
    }
  }
}

/** Au démarrage : la mise à jour lancée avant l'arrêt a-t-elle abouti ? Fichiers temporaires effacés. */
export async function finishUpdate() {
  if (!LOCAL || process.platform !== 'win32') return;
  const version = await getSetting('update_pending');
  if (version) {
    await setSetting('update_pending', null);
    if (newer(version, VERSION)) state = { step: 'error', version, error: 'L\'installation n\'a pas abouti. Téléchargez l\'installateur et lancez-le à la main.' };
    else console.log(`[mise à jour] version ${VERSION} installée`);
  }
  // Un peu plus tard : MiseAJour.exe vient de relancer EasyCompta et se termine.
  setTimeout(() => {
    if (updateRunning()) return;
    fs.rm(REQUEST, { recursive: true, force: true }, () => {});
    for (const name of fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(TMP))) {
      fs.rm(path.join(os.tmpdir(), name), { recursive: true, force: true }, () => {});
    }
  }, 60000).unref();
}
