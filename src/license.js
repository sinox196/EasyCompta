// Licences d'utilisation de la version installée au cabinet (mode local).
//
// Une licence est un jeton « EC1.<données>.<signature> » : les données (cabinet, dates,
// options) sont signées en Ed25519 par l'éditeur. La clé privée n'existe que sur le
// serveur de l'éditeur (variable LICENSE_PRIVATE_KEY) ; chaque installation vérifie la
// signature avec la clé publique ci-dessous, sans connexion internet. Le serveur de
// l'éditeur peut en plus révoquer une licence (passerelle IA et relais mobile refusés).
import crypto from 'node:crypto';

// Clé publique de l'éditeur (SPKI DER en base64). LICENSE_PUBLIC_KEY la remplace (tests).
const EDITOR_PUBLIC_KEY = 'MCowBQYDK2VwAyEAUGG5nhVubIqp/vBiVgkylppOrFKYSu5/G/CnL1vj1N4=';

const PREFIX = 'EC1';
const b64url = (buf) => Buffer.from(buf).toString('base64url');

export class LicenseError extends Error {}

function publicKey() {
  const der = process.env.LICENSE_PUBLIC_KEY || EDITOR_PUBLIC_KEY;
  return crypto.createPublicKey({ key: Buffer.from(der, 'base64'), format: 'der', type: 'spki' });
}

function privateKey() {
  const der = process.env.LICENSE_PRIVATE_KEY;
  if (!der) throw new LicenseError('Signature des licences non configurée (variable LICENSE_PRIVATE_KEY absente).');
  return crypto.createPrivateKey({ key: Buffer.from(der, 'base64'), format: 'der', type: 'pkcs8' });
}

export const canSign = () => Boolean(process.env.LICENSE_PRIVATE_KEY);

/** Nouvelle paire de clés (base64 DER) : { publicKey, privateKey }. */
export function generateKeyPair() {
  const { publicKey: pub, privateKey: priv } = crypto.generateKeyPairSync('ed25519');
  return {
    publicKey: pub.export({ format: 'der', type: 'spki' }).toString('base64'),
    privateKey: priv.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
  };
}

/**
 * Signe une licence.
 * @param {{id:string, cabinet:string, email?:string, issued:string, expires:string, ai?:boolean, relay?:boolean}} payload
 */
export function signLicense(payload) {
  return signToken(PREFIX, { v: 1, ...payload });
}

/** Jeton « <préfixe>.<données>.<signature> » signé par l'éditeur (licence, installateur…). */
export function signToken(prefix, payload) {
  const data = b64url(JSON.stringify(payload));
  const sig = crypto.sign(null, Buffer.from(`${prefix}.${data}`), privateKey());
  return `${prefix}.${data}.${b64url(sig)}`;
}

/** Données d'un jeton signé par l'éditeur avec ce préfixe, ou null. */
export function readToken(prefix, token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3 || parts[0] !== prefix) return null;
  try {
    if (!crypto.verify(null, Buffer.from(`${parts[0]}.${parts[1]}`), publicKey(), Buffer.from(parts[2], 'base64url'))) return null;
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

/** Lit un jeton sans vérifier la signature (affichage d'un jeton refusé). */
export function decodeLicense(token) {
  const parts = String(token || '').trim().split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

/**
 * Vérifie un jeton : signature de l'éditeur et dates.
 * @returns {{ok:boolean, status:'valid'|'expired'|'invalid'|'missing', license:object|null, message:string, days_left?:number}}
 */
export function verifyLicense(token, now = new Date()) {
  const raw = String(token || '').replace(/\s+/g, '');
  if (!raw) return { ok: false, status: 'missing', license: null, message: 'Aucune licence enregistrée.' };
  const parts = raw.split('.');
  const license = decodeLicense(raw);
  let valid = false;
  if (license && parts.length === 3) {
    try {
      valid = crypto.verify(null, Buffer.from(`${parts[0]}.${parts[1]}`), publicKey(), Buffer.from(parts[2], 'base64url'));
    } catch {
      valid = false;
    }
  }
  if (!valid || !license?.id || !license?.expires) {
    return { ok: false, status: 'invalid', license: null, message: 'Licence invalide : copiez la clé complète reçue de l\'éditeur.' };
  }
  const end = new Date(`${license.expires}T23:59:59`);
  const daysLeft = Math.ceil((end - now) / 86400000);
  if (Number.isNaN(end.getTime()) || daysLeft < 0) {
    return { ok: false, status: 'expired', license, message: `Licence expirée le ${license.expires} : renouvelez-la auprès de l'éditeur.`, days_left: daysLeft };
  }
  return { ok: true, status: 'valid', license, message: `Licence valable jusqu'au ${license.expires}.`, days_left: daysLeft };
}

/** Empreinte d'un jeton (stockage des jetons d'appareils et comparaison sans le jeton). */
export const tokenHash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
