// Identifiant de l'ordinateur : une licence ne s'active que sur un seul poste.
// Windows : MachineGuid (stable, garde la même valeur après une réinstallation d'EasyCompta).
// Autres systèmes : /etc/machine-id, sinon un identifiant gardé dans le dossier de données.
// Ce fichier n'importe que des modules Node : l'installateur l'utilise tel quel.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

function rawId(dataDir) {
  if (process.env.EC_MACHINE_ID) return process.env.EC_MACHINE_ID; // tests
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], { encoding: 'utf8', windowsHide: true });
      const m = out.match(/MachineGuid\s+REG_SZ\s+([\w-]+)/i);
      if (m) return m[1];
    } catch {
      /* registre illisible : repli plus bas */
    }
  }
  for (const f of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
    try {
      const v = fs.readFileSync(f, 'utf8').trim();
      if (v) return v;
    } catch {
      /* absent */
    }
  }
  const file = path.join(dataDir || os.homedir(), '.easycompta-machine');
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    const v = crypto.randomUUID();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, v);
    return v;
  }
}

let cached = null;
export function machineId(dataDir = process.env.EC_DATA_DIR) {
  cached ||= crypto.createHash('sha256').update(`easycompta:${rawId(dataDir)}`).digest('hex').slice(0, 32);
  return cached;
}

export const machineName = () => os.hostname().slice(0, 100);

/**
 * Activation de la licence auprès de l'éditeur (une seule fois, sur un seul ordinateur).
 * Réponse : { ok: true, license } ou { ok: false, status, error } ; status 0 = pas de réseau.
 */
export async function activateLicense(cloudUrl, token, { timeoutMs = 20000 } = {}) {
  try {
    const res = await fetch(`${cloudUrl.replace(/\/+$/, '')}/api/licenses/activate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, machine_id: machineId(), machine_name: machineName() }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, status: res.status, error: data.error || `Erreur ${res.status}` };
    return { ok: true, license: data.license, token: data.token || null };
  } catch {
    return { ok: false, status: 0, error: 'Pas de connexion au serveur de l\'éditeur : une connexion internet est nécessaire pour activer la licence (une seule fois).' };
  }
}
