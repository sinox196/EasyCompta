// Lanceur de la version installée au cabinet (raccourci « EasyCompta »).
//   (sans option)   démarre EasyCompta en arrière-plan si besoin, puis ouvre le navigateur
//   --arriere-plan  démarre EasyCompta sans ouvrir le navigateur (ouverture de session Windows)
//   --arret         arrête EasyCompta proprement (désinstallation, mise à jour)
//   --recuperation  mot de passe oublié : ouvre la page de réinitialisation (cet ordinateur seulement)
// La configuration (dossiers, port) est écrite par l'installateur dans config.json, à côté
// du dossier « app ».
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const installDir = path.dirname(appDir);
const args = new Set(process.argv.slice(2));

function readConfig() {
  const file = process.env.EC_CONFIG || path.join(installDir, 'config.json');
  let cfg = {};
  try {
    cfg = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    /* pas de configuration : valeurs par défaut */
  }
  const base = process.platform === 'win32' ? 'C:\\EasyCompta' : path.join(process.env.HOME || '.', 'EasyCompta');
  return {
    dataDir: cfg.dataDir || path.join(base, 'Donnees'),
    backupDir: cfg.backupDir || path.join(base, 'Sauvegardes'),
    port: Number(cfg.port) || 8080,
    cloudUrl: cfg.cloudUrl || 'https://easycompta-production.up.railway.app',
  };
}

function alertUser(message) {
  console.error(message);
  if (process.platform !== 'win32') return;
  try {
    const ps = `Add-Type -AssemblyName PresentationFramework; [System.Windows.MessageBox]::Show('${message.replace(/'/g, "''")}', 'EasyCompta') | Out-Null`;
    execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true, stdio: 'ignore' });
  } catch {
    /* sans fenêtre de message */
  }
}

async function health(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) });
    const data = await res.json();
    return data.mode === 'local' ? 'easycompta' : 'autre';
  } catch {
    return null;
  }
}

function secret(dataDir) {
  const file = path.join(dataDir, 'secret.key');
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    const v = crypto.randomBytes(48).toString('base64url');
    fs.writeFileSync(file, v);
    return v;
  }
}

function startServer(cfg) {
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const logs = path.join(cfg.dataDir, 'journaux');
  fs.mkdirSync(logs, { recursive: true });
  const log = path.join(logs, 'easycompta.log');
  try {
    if (fs.statSync(log).size > 5 * 1024 * 1024) fs.renameSync(log, path.join(logs, 'easycompta.ancien.log'));
  } catch {
    /* premier démarrage */
  }
  const out = fs.openSync(log, 'a');
  const env = {
    ...process.env,
    EC_MODE: 'local',
    EC_DATA_DIR: cfg.dataDir,
    EC_BACKUP_DIR: cfg.backupDir,
    EC_CLOUD_URL: cfg.cloudUrl,
    PORT: String(cfg.port),
    JWT_SECRET: secret(cfg.dataDir),
    AI_PROVIDER: 'claude',
    TZ: 'UTC', // mêmes calculs de dates que le serveur cloud
  };
  delete env.DATABASE_URL;
  delete env.NODE_ENV; // site en http sur le réseau du cabinet : cookies non « secure »
  const child = spawn(process.execPath, [path.join(appDir, 'src', 'server.js')], {
    cwd: appDir, env, detached: true, windowsHide: true, stdio: ['ignore', out, out],
  });
  child.unref();
}

async function stopServer(cfg) {
  let key = '';
  try {
    key = fs.readFileSync(path.join(cfg.dataDir, '.arret'), 'utf8').trim();
  } catch {
    /* jamais démarré */
  }
  if (key) {
    await fetch(`http://127.0.0.1:${cfg.port}/api/local/shutdown`, { method: 'POST', headers: { 'x-ec-arret': key }, signal: AbortSignal.timeout(3000) }).catch(() => {});
    for (let i = 0; i < 30 && (await health(cfg.port)); i++) await new Promise((r) => setTimeout(r, 500));
  }
  // Dernier recours : le processus noté au démarrage.
  if (await health(cfg.port)) {
    try {
      const pid = Number(fs.readFileSync(path.join(cfg.dataDir, 'server.pid'), 'utf8'));
      if (pid) process.kill(pid);
    } catch {
      /* déjà arrêté */
    }
  }
  killLeftovers();
}

// EasyCompta resté ouvert sans répondre (double démarrage des versions 1.0.31 et avant) :
// il garderait la base ouverte. Seul le serveur de cette installation est visé.
function killLeftovers() {
  if (process.platform !== 'win32') return;
  const exe = process.execPath.replace(/'/g, "''");
  const ps = `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.ExecutablePath -eq '${exe}' -and $_.CommandLine -like '*server.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`;
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true, stdio: 'ignore', timeout: 20000 });
  } catch {
    /* rien à arrêter */
  }
}

function openBrowser(url) {
  if (process.platform === 'win32') spawn('cmd.exe', ['/c', 'start', '""', url], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
  else if (process.platform === 'darwin') spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
  else spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
}

async function main() {
  const cfg = readConfig();
  if (args.has('--arret')) return stopServer(cfg);
  const url = `http://localhost:${cfg.port}`;
  let state = await health(cfg.port);
  if (state === 'autre') {
    return alertUser(`Le port ${cfg.port} est déjà utilisé par un autre programme. Changez le port dans ${path.join(installDir, 'config.json')} puis relancez EasyCompta.`);
  }
  if (!state) {
    startServer(cfg);
    for (let i = 0; i < 120 && !state; i++) {
      await new Promise((r) => setTimeout(r, 500));
      state = await health(cfg.port);
    }
    if (!state) {
      return alertUser(`EasyCompta n'a pas pu démarrer. Détails dans ${path.join(cfg.dataDir, 'journaux', 'easycompta.log')}`);
    }
  }
  if (args.has('--recuperation')) {
    const key = fs.readFileSync(path.join(cfg.dataDir, '.arret'), 'utf8').trim();
    const r = await fetch(`http://127.0.0.1:${cfg.port}/api/local/recovery`, { method: 'POST', headers: { 'x-ec-arret': key }, signal: AbortSignal.timeout(5000) });
    if (!r.ok) return alertUser('EasyCompta : impossible de préparer la réinitialisation du mot de passe. Fermez EasyCompta (« Arrêter EasyCompta ») puis réessayez.');
    const { ticket } = await r.json();
    return openBrowser(`${url}/recuperation?t=${encodeURIComponent(ticket)}`);
  }
  if (!args.has('--arriere-plan')) openBrowser(url);
}

main().catch((err) => alertUser(`EasyCompta : ${err.message}`));
