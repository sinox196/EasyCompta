// Activation de la licence pendant l'installation (appelé par l'installateur Windows).
// Usage : node activate-cli.js <clé, texte du fichier licence ou @fichier> [serveur de l'éditeur]
// Code de sortie : 0 activée · 2 déjà activée sur un autre ordinateur · 3 pas d'internet
//                  4 clé refusée (invalide, expirée, suspendue) · 5 clé illisible
import fs from 'node:fs';
import { activateLicense } from './machine.js';

// « @fichier » : texte lu dans un fichier (l'installateur y écrit ce que la personne a collé).
const arg = process.argv[2] || '';
const raw = arg.startsWith('@') ? fs.readFileSync(arg.slice(1), 'utf8') : arg;
const cloud = process.argv[3] || 'https://easycompta-production.up.railway.app';
const token = raw.match(/EC1\.[\w-]+\.[\w-]+/)?.[0];
if (!token) {
  console.log('Clé illisible : copiez la clé complète (elle commence par EC1.).');
  process.exit(5);
}
const r = await activateLicense(cloud, token);
if (r.ok) {
  console.log(`Licence ${r.license.id} activée pour ${r.license.cabinet}, valable jusqu'au ${r.license.expires}.`);
  process.exit(0);
}
console.log(r.error);
process.exit(r.status === 409 ? 2 : r.status === 0 ? 3 : 4);
