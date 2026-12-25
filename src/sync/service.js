import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PORT, addresses, discover, listen, pair, privateIP, request, uuid } from './transport.js';
import { install } from './schema.js';
import { store } from './store.js';
import { check } from './records.js';

const label = s => String(s || '').trim().slice(0,60);
const roles = (grants,writeOnly=false) => Object.fromEntries(Object.entries(grants).filter(([,r]) => !writeOnly || r==='write'));
const peerInfo = ({id,host,name,port}) => ({id,host,name,port});

export function createService({ db, machine, licensed, port=PORT, interval=15000, ips=addresses }) {
  const file = path.join(db.DATA_DIR,'local-sync.json');
  let state, repo, server, stopDiscovery, timer, invite, syncing, starting;
  const hints = new Map();
  const status = new Map();
  const save = () => {
    fs.writeFileSync(file+'.tmp',JSON.stringify(state),{mode:0o600});
    fs.renameSync(file+'.tmp',file);
  };
  const peers = () => Object.values(state.peers).filter(p=>!p.revoked);
  const lookup = link => {
    if (!licensed() || !state || state.paused || !uuid(link)) return;
    if (invite?.link === link && invite.until > Date.now()) return invite;
    return Object.values(state.peers).find(p => p.link===link);
  };
  async function verify() {
    check(state && licensed() && state.machine===machine);
    const { rows } = await db.query(`SELECT 1 FROM users u JOIN app_settings a ON a.key='sync_device'
      WHERE u.id=$1 AND u.cabinet_id=$2 AND u.kind='cabinet' AND u.cabinet_role='admin' AND a.value=$3`,
      [state.user,state.cabinet,state.id]);
    check(rows.length,'Poste non reconnu. Synchronisation suspendue.');
  }
  function network(p) {
    const mesh = [];
    for (const other of peers()) {
      if (p.id===other.id || other.pending || p.revoked) continue;
      const shared = Object.keys(p.grants).filter(k => other.grants[k]);
      if (!shared.length) continue;
      const id = [p.id,other.id].sort().join('/');
      if (!state.links[id]) { state.links[id] = pair(); save(); }
      const subset = grants => roles(Object.fromEntries(shared.map(k => [k,grants[k]])),true);
      mesh.push({ ...peerInfo(other),...state.links[id],send:subset(p.grants),pull:subset(other.grants) });
    }
    return { grants:p.grants, pending:p.pending, revoked:p.revoked, mesh };
  }

  async function handle(link,msg,ip) {
    await verify();
    const p = lookup(link);
    check(p && msg && uuid(msg.id));
    if (p===invite) {
      check(msg.op==='join' && !state.root && !state.peers[msg.id] && msg.id!==state.id && label(msg.name));
      check(Number.isInteger(msg.port) && msg.port>=1024 && msg.port<=65535);
      invite = null;
      const credentials = pair();
      state.peers[msg.id] = { id:msg.id,name:label(msg.name),host:ip,port:msg.port,...credentials,
        pending:true, grants:{}, send:{}, pull:{} };
      save();
      return { ...credentials, name:state.name, id:state.id };
    }
    check(p.id===msg.id);
    if (p.revoked) { check(msg.op==='network'); return network(p); }
    if (p.host!==ip) { p.host=ip; save(); }
    if (msg.op==='network') {
      check(!state.root);
      return network(p);
    }
    check(msg.op==='pull' && !p.pending && uuid(msg.folder) && p.send[msg.folder]);
    check(Number.isSafeInteger(msg.pos) && msg.pos>=0 && Number.isSafeInteger(msg.metaPos) && msg.metaPos>=0);
    const page = await repo.send(msg.folder,msg.pos,msg.metaPos);
    check(lookup(link)?.send?.[msg.folder]);
    return page;
  }

  async function call(p,msg) {
    const data = { id:state.id,...msg };
    const hint = hints.get(p.id);
    if (hint && hint!==p.host) {
      try {
        const out = await request({...p,host:hint},data);
        if (state.peers[p.id]===p) { p.host=hint; save(); }
        return out;
      } catch { hints.delete(p.id); }
    }
    return request(p,data);
  }

  async function refresh(p) {
    const {grants,mesh,pending,revoked} = await call(p,{op:'network'});
    await verify();
    check(!state.paused && p.id===state.root);
    const next = { [p.id]:{...p,grants,send:roles(grants,true),pull:roles(grants),pending,revoked} };
    for (const m of mesh) {
      check(uuid(m.id) && m.id!==state.id && m.id!==p.id && privateIP(m.host));
      next[m.id] = m;
    }
    if (JSON.stringify(next)!==JSON.stringify(state.peers)) {
      state.peers=next;
      save();
      await repo.restrict(grants);
    }
  }

  async function poll() {
    await verify();
    const ids = Object.keys(state.peers);
    // Le poste administrateur est consulté en premier pour les révocations.
    if (state.root) ids.sort((a,b) => Number(b===state.root)-Number(a===state.root));
    for (const id of ids) {
      if (!server || !state) return;
      let p = state.peers[id];
      if (!p || p.revoked || !server || state.paused || !licensed()) continue;
      try {
        if (id===state.root) {
          await refresh(p);
          p = state.peers[id];
        }
        if (p.pending || p.revoked) continue;
        let contacted = id===state.root;
        for (const [folder,right] of Object.entries(p.pull)) {
          if (id!==state.root && !(await repo.folderOf(folder))) continue;
          let {pos,metaPos} = await repo.position(id,folder);
          for (let i=0;i<10;i++) {
            const page = await call(p,{op:'pull',folder,pos,metaPos});
            await verify();
            check(server && !state.paused && state.peers[id]===p && p.pull[folder]===right);
            await repo.receive(id,folder,right,page);
            contacted = true;
            if (!page.more) break;
            pos = page.pos;
          }
        }
        if (contacted) status.set(id,{ last:Date.now() });
      } catch (err) {
        status.set(id,{last:status.get(id)?.last,error:err.sync ? err.message :
          err.code==='P0001' ? err.message : 'Échange interrompu. Vérifiez le réseau et les autorisations.'});
        if (process.env.RAILWAY_PROJECT_ID) console.warn('poll',p.port,err.code||err.name,err.stack?.split('\n')[1]);
        if (err.severity) console.warn('[sync]',err.code,err.routine);
      }
    }
  }
  function run() {
    if (!syncing) syncing=poll().finally(() => { syncing=null; });
    return syncing;
  }
  async function start() {
    if (server || state.paused) return;
    await verify();
    server = await listen(port,lookup,async (...args) => {
      const out = await handle(...args);
      const p = lookup(args[0]);
      if (p?.id && !Object.keys(p.pull).length) status.set(p.id,{last:Date.now()});
      return out;
    });
    if (port===PORT) stopDiscovery = discover(state.id,(id,host) => {
      if (state.peers[id]) hints.set(id,host);
    });
    if (interval) timer=setInterval(() => {
      if (licensed()) run().catch(() => {});
    },interval);
  }
  function stop() {
    clearInterval(timer);
    stopDiscovery?.();
    stopDiscovery=null;
    server?.close();
    server=null;
    invite=null;
  }
  async function init() {
    if (!fs.existsSync(file)) return;
    state=JSON.parse(fs.readFileSync(file,'utf8'));
    repo=store(db,state);
    await verify();
    await install(await db.liteDb());
    await start();
  }
  async function setup(user,name,code) {
    check(!state && !starting && label(name) && user.cabinet_id,'Poste déjà configuré ou nom manquant.');
    starting=true;
    try {
      let parent;
      if (code) {
        check(typeof code==='string' && code.startsWith('EC2.') && code.length<2048,'Invitation invalide.');
        try { parent=JSON.parse(Buffer.from(code.slice(4),'base64url').toString()); } catch { check(false,'Invitation invalide.'); }
        check(parent && uuid(parent.id) && uuid(parent.link) && privateIP(parent.host) && parent.until>Date.now(),'Invitation invalide ou expirée.');
      }
      await install(await db.liteDb());
      const s = { id:randomUUID(),name:label(name),user:user.id,cabinet:user.cabinet_id,machine,
        peers:{},root:parent?.id || null,links:{} };
      if (parent) {
        const r = await request(parent,{op:'join',id:s.id,name:s.name,port});
        check(r.id===parent.id && uuid(r.link));
        s.peers[r.id]={ ...r,host:parent.host,port:parent.port,send:{},pull:{},pending:true };
      }
      await db.query(`INSERT INTO app_settings(key,value) VALUES('sync_device',$1)
        ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,[s.id]);
      state=s;
      repo=store(db,state);
      save();
      await start();
    } finally { starting=false; }
  }
  function admin(user) {
    check(licensed() && user.kind==='cabinet' && user.cabinet_role==='admin' && user.cabinet_id &&
      (!state || (state.user===user.id && user.cabinet_id===state.cabinet)),'Accès réservé à l’administrateur de ce poste.');
  }
  async function view(user) {
    admin(user);
    const hosts=ips();
    if (!state) return { hosts };
    await verify();
    return { hosts, id:state.id,name:state.name,root:state.root,revoked:state.peers[state.root]?.revoked,paused:!server,
      peers:peers().map(p => ({...peerInfo(p),pending:p.pending,grants:p.grants,...status.get(p.id)})),
      companies:await repo.companies(),conflicts:await repo.conflicts(),history:await repo.history() };
  }
  async function action(user,op,data={}) {
    admin(user);
    if (op==='setup') {
      await setup(user,data.name,data.code?.trim());
      return {};
    }
    await verify();
    if (op==='leave') {
      check(state.root && state.peers[state.root]?.revoked);
      await beforeRestore();
      detach();
    } else if (op==='pause') {
      state.paused=true;
      stop();
      save();
    } else if (op==='resume') {
      state.paused=false;
      await start();
      save();
    } else if (op==='sync') {
      check(server);
      await run();
    } else {
      check(!state.root && server);
      if (op==='invite') {
        check(ips().includes(data.host),'Sélectionnez une adresse du réseau privé.');
        invite={ ...pair(),id:state.id,host:data.host,port,until:Date.now()+600000 };
        return { code:'EC2.'+Buffer.from(JSON.stringify(invite)).toString('base64url'),until:invite.until };
      }
      if (op==='cancel') invite=null;
      else if (op==='resolve') await repo.resolve(data.id,data.seq,data.choice);
      else {
        const p = state.peers[data.id];
        check(uuid(data.id) && p && !p.revoked);
        if (op==='grant') {
          const grants=await repo.grant(data.roles);
          check(state.peers[p.id]===p && Object.keys(grants).length,'Choisissez un dossier ou retirez le poste.');
          state.peers[p.id]={ ...p,pending:false,grants,send:roles(grants),pull:roles(grants,true) };
        } else if (op==='revoke') {
          state.peers[p.id]={...p,revoked:true,grants:{},send:{},pull:{},pending:false};
          for (const k of Object.keys(state.links)) if (k.split('/').includes(p.id)) delete state.links[k];
        } else check(false);
        save();
      }
    }
    return {};
  }
  async function beforeRestore() {
    if (!state) return;
    state.paused=true;
    stop();
    save();
    await syncing?.catch(()=>{});
  }
  function detach() {
    stop();
    state=null;
    repo=null;
    status.clear();
    hints.clear();
    fs.rmSync(file,{force:true});
  }
  return { init,action,view,stop,beforeRestore,detach };
}
