// Une connexion par échange. L'identifiant TLS est public, la clé de 256 bits
// est propre à une paire de postes. Aucun repli vers une suite sans PSK.
import tls from 'node:tls';
import { constants, randomBytes, randomUUID } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';
import os from 'node:os';
import dgram from 'node:dgram';

export const PORT = 47832;
export const pair = () => ({ link: randomUUID(), secret: randomBytes(32).toString('base64url') });
export const uuid = s => typeof s === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(s);
// Test branch only. Permit private Railway addresses and use a fixed DNS allowlist.
const cloud = process.env.RAILWAY_PROJECT_ID==='debc40a1-ee87-490d-8b6d-da109d42ce6b';
export const privateIP = address => {
  const ip=cloud?address?.replace(/^::ffff:/,''):address;
  if(cloud && ((isIPv6(ip)&&/^f[cd]/i.test(ip)) || (isIPv4(ip)&&/^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./.test(ip))))return true;
  return isIPv4(ip) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.)/.test(ip);
};
export const addresses = () => Object.values(os.networkInterfaces()).flat()
  .filter(n => !n.internal && privateIP(n.address)).map(n => n.address);

const options = {
  minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', ciphers: 'DHE-PSK-AES256-GCM-SHA384',
  secureOptions: constants.SSL_OP_NO_TICKET
};
const key = p => Buffer.from(p.secret, 'base64url');
const MAX = 32 * 1024 * 1024;
function receive(socket, limit, consume) {
  const chunks = [];
  let length = 0;
  socket.setTimeout(20000, () => socket.destroy());
  socket.on('data', chunk => {
    length += chunk.length;
    if (length > limit) return socket.destroy();
    chunks.push(chunk);
    if (chunk.at(-1) !== 10) return;
    socket.pause();
    try { consume(JSON.parse(Buffer.concat(chunks).toString())); }
    catch { socket.destroy(); }
  });
}

export function request(peer, data) {
  return new Promise((resolve, reject) => {
    if (!privateIP(peer.host) || !Number.isInteger(peer.port) || peer.port < 1024 || peer.port > 65535)
      return reject(new Error('Adresse locale invalide.'));
    if(cloud && ![32801,32802,32803].includes(peer.port)) return reject(new Error('Poste de test inconnu'));
    const socket = tls.connect({
      ...options, host: cloud ? "ec-test-"+(peer.port-32800)+".railway.internal" : peer.host, port: peer.port,
      // Authentification mutuelle par PSK uniquement, aucun certificat X.509.
      rejectUnauthorized: false, pskCallback: () => ({ identity: peer.link, psk: key(peer) })
    }, () => socket.write(JSON.stringify(data) + '\n'));
    socket.on('error', reject);
    socket.on('close', () => reject(new Error('Connexion interrompue.')));
    receive(socket, MAX, result => {
      socket.destroy();
      if (result.error) reject(new Error('Échange refusé par le poste distant.'));
      else resolve(result);
    });
  });
}

export async function listen(port, lookup, handle) {
  const sessions = new WeakMap();
  const server = tls.createServer({
    ...options, dhparam: 'auto', handshakeTimeout: 6000, sessionTimeout: 1,
    pskCallback(socket, identity) {
      const peer = lookup(identity);
      if (!peer || !privateIP(socket.remoteAddress)) return null;
      sessions.set(socket, identity);
      return key(peer);
    }
  }, socket => {
    socket.on('error', () => {});
    const link = sessions.get(socket);
    if (!link) return socket.destroy();
    receive(socket, 65536, async msg => {
      try {
        const result = JSON.stringify(await handle(link, msg, socket.remoteAddress));
        if (Buffer.byteLength(result) >= MAX) throw new Error('Taille dépassée');
        socket.end(result + '\n');
      } catch(e) { if(cloud)console.warn('inbound',msg.op,e.code||e.name,e.stack?.split('\n')[1]); socket.end('{"error":true}\n'); }
    });
  });
  if(cloud)server.on('tlsClientError',err=>console.warn('TLS',err.code));
  server.maxConnections = 24;
  await new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, cloud ? '::' : '0.0.0.0', resolve);
  });
  return server;
}

// L'annonce ne transporte ni droits ni nom du cabinet. Une adresse découverte
// n'est qu'une piste, à confirmer par la connexion TLS authentifiée.
export function discover(id, found) {
  const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  let timer;
  udp.on('error', () => {});
  udp.on('message', (buf, from) => {
    if (buf.length !== 40 || !privateIP(from.address)) return;
    const text = buf.toString();
    if (text.startsWith('EC2:') && uuid(text.slice(4))) found(text.slice(4), from.address);
  });
  udp.bind(PORT, () => {
    udp.setBroadcast(true);
    const announce = () => udp.send('EC2:' + id, PORT, '255.255.255.255', () => {});
    announce();
    timer = setInterval(announce, 30000);
  });
  return () => { clearInterval(timer); udp.close(); };
}
