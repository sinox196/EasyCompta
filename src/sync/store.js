import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { apply, read, check, masterOnly, frozen } from './records.js';
import { uuid } from './transport.js';

const covers = (a,b) => Object.entries(b).every(([k,n]) => (a[k] || 0) >= n);
const union = (a,b) => Object.fromEntries([...new Set([...Object.keys(a),...Object.keys(b)])].map(k => [k,Math.max(a[k] || 0,b[k] || 0)]));
const bump = (v,id) => ({ ...v, [id]:(v[id] || 0)+1 });
const normal = o => JSON.parse(JSON.stringify(o));
const summary = body => body === null ? 'Suppression' : body.entries instanceof Array
  ? [body.document?.original_name,...body.entries.map(e => [e.entry_date,e.journal,e.piece_ref,e.label,...e.lines.map(l => `${l.account}  D ${l.debit}  C ${l.credit}`)].join(' · '))].filter(Boolean).join('\n')
  : JSON.stringify(body,null,2);

export function store(db, device) {
  const q = async (sql,args=[]) => (await db.query(sql,args)).rows;
  const transaction = db.withTransaction;
  const head = async (folder,item) => (await q('SELECT item,version,body,seq FROM ec_heads WHERE folder=$1 AND item=$2',[folder,item]))[0];
  async function log(folder,peer,message) {
    await q('INSERT INTO ec_history(folder,peer,message) VALUES($1,$2,$3)',[folder,peer,message]);
    await q('DELETE FROM ec_history WHERE id <= (SELECT max(id)-1000 FROM ec_history)');
  }
  async function save(folder,item,version,body) {
    await q(`INSERT INTO ec_heads(folder,item,version,body) VALUES($1,$2,$3,$4)
      ON CONFLICT(folder,item) DO UPDATE SET version=EXCLUDED.version,body=EXCLUDED.body,seq=EXCLUDED.seq`,
      [folder,item,JSON.stringify(version),JSON.stringify(body)]);
    const conflicts = await q('SELECT id,version FROM ec_conflicts WHERE folder=$1 AND item=$2',[folder,item]);
    for (const c of conflicts) if (covers(version,c.version)) await q('DELETE FROM ec_conflicts WHERE id=$1',[c.id]);
  }

  // Le journal des changements et les écritures sont dans la même transaction.
  async function capture({folder,company_id:cid}) {
    const keys = await q(`DELETE FROM ec_dirty WHERE folder=$1 RETURNING item`,[folder]);
    for (const {item} of keys) {
      const value = await read(q,cid,item);
      if (value === undefined) continue;
      const body = normal(value);
      const local = await head(folder,item);
      if (equal(local?.body ?? null,body)) continue;
      await save(folder,item,bump(local?.version || {},device.id),body);
    }
  }

  async function share(id) {
    const [c] = await q(`SELECT c.id,f.folder FROM companies c LEFT JOIN ec_folders f ON f.company_id=c.id
      WHERE c.id=$1 AND c.cabinet_id=$2 AND (f.permission IS NULL OR f.permission='owner')`,[id,device.cabinet]);
    check(c,'Dossier indisponible.');
    if (c.folder) return c.folder;
    const folder = randomUUID();
    await q("INSERT INTO ec_folders VALUES($1,$2,'owner')",[folder,id]);
    await q(`INSERT INTO ec_dirty VALUES ($1,'profile'),($1,'plan'),($1,'tax'),($1,'assets')`,[folder]);
    await q(`INSERT INTO ec_dirty SELECT $1::uuid,'e:'||ec_id FROM entries WHERE company_id=$2 AND document_id IS NULL
      UNION ALL SELECT $1::uuid,'d:'||ec_id FROM documents WHERE company_id=$2`,[folder,id]);
    return folder;
  }

  async function folderOf(folder) {
    const [row] = await q(`SELECT f.* FROM ec_folders f JOIN companies c ON c.id=f.company_id
      WHERE folder=$1 AND c.cabinet_id=$2`,[folder,device.cabinet]);
    return row;
  }

  async function send(folder,pos,metaPos) {
    return transaction(async () => {
      const f = await folderOf(folder);
      check(f && ['owner','write'].includes(f.permission));
      await capture(f);
      const owner = f.permission === 'owner';
      // Ne pas charger tout un lot de PDF en mémoire.
      const rows = await q(`SELECT item,seq,pg_column_size(body) AS size FROM ec_heads
        WHERE folder=$1 AND seq>$2 AND item NOT IN ('profile','assets','tax') ORDER BY seq LIMIT 101`,[folder,pos]);
      const changes = [];
      let size = 0;
      for (const r of rows.slice(0,100)) {
        if (size && size + r.size > 7*1024*1024) break;
        const h = await head(folder,r.item);
        const n = Buffer.byteLength(JSON.stringify(h));
        if (size && size+n > 7*1024*1024) break;
        if (n > 30*1024*1024) return { oversized:true };
        changes.push(h);
        size += n;
      }
      const more = changes.length < rows.length;
      const meta = owner ? (await head(folder,'profile')).body : null;
      if (owner && !more) {
        for (const k of ['profile','assets','tax']) {
          const h = await head(folder,k);
          if (Number(h.seq)>metaPos) changes.push(h);
        }
      }
      return { meta, changes, more, pos:Math.max(pos,...changes.map(h => Number(h.seq))) };
    });
  }

  async function merge(f,peer,h) {
    const {folder,company_id:cid} = f;
    const {item,version,body} = h;
    check(typeof item === 'string' && (masterOnly(item) || item==='plan' || (/^[de]:/.test(item) && uuid(item.slice(2)))));
    check(version && Object.keys(version).length && Object.entries(version).every(([k,v]) => uuid(k) && Number.isSafeInteger(v) && v>0));
    const owner = device.root === peer;
    check(owner || !masterOnly(item));
    const local = await head(folder,item);
    if (local && covers(local.version,version)) return;
    // Ne jamais avancer notre propre compteur sur la seule parole d’un collaborateur.
    if (!owner && (version[device.id] || 0) > (local?.version[device.id] || 0)) {
      check(!device.root);
      return;
    }
    const concurrent = local && !covers(version,local.version);
    const protectedEntry = !owner && (frozen(local?.body) || frozen(body));
    const locked = (body?.entries instanceof Array || local?.body?.entries instanceof Array) &&
      (await q('SELECT year FROM closed_years WHERE company_id=$1',[cid])).some(({year}) =>
        [...(body?.entries || []),...(local?.body?.entries || [])].some(e => Number(e.entry_date.slice(0,4))===year));
    if (equal(local?.body ?? null,body)) {
      await save(folder,item,union(local?.version || {},version),body);
    } else if (concurrent || protectedEntry || locked) {
      await q(`INSERT INTO ec_conflicts(folder,item,peer,version,body) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(folder,item,peer) DO UPDATE SET version=EXCLUDED.version,body=EXCLUDED.body,created_at=now(),id=EXCLUDED.id`,
        [folder,item,peer,JSON.stringify(version),JSON.stringify(body)]);
    } else {
      let changed = false;
      // Deux postes hors ligne peuvent proposer le même numéro de mouvement.
      // Le poste administrateur attribue le prochain numéro disponible.
      if (!device.root && Array.isArray(body?.entries)) {
        const used = new Map();
        for (const e of body.entries) {
          const month = e.entry_date.slice(0,7);
          const key = e.journal + '/' + month;
          if (!used.has(key)) {
            const rows = await q(`SELECT mvt FROM entries WHERE company_id=$1 AND journal=$2
              AND to_char(entry_date,'YYYY-MM')=$3 AND mvt IS NOT NULL`,[cid,e.journal,month]);
            used.set(key,new Set(rows.map(r=>r.mvt)));
          }
          const numbers = used.get(key);
          if (local?.body?.entries?.some(a=>a.ec_id===e.ec_id && a.mvt===e.mvt)) continue;
          if (e.mvt==null || numbers.has(e.mvt)) {
            const previous = e.mvt;
            e.mvt = Array.from(numbers).reduce((n,v)=>Math.max(n,v),0)+1;
            const m = Number(month.slice(5));
            if (!e.piece_ref || e.piece_ref===m+'-'+previous) e.piece_ref=m+'-'+e.mvt;
            changed=true;
          }
          numbers.add(e.mvt);
        }
      }
      await apply(q,cid,device.user,item,body,local?.body);
      await save(folder,item,changed ? bump(version,device.id) : version,body);
    }
  }

  async function receive(peer,folder,permission,page) {
    check(!page.oversized,'Pièce trop volumineuse pour Local Sync (30 Mio après encodage).');
    return transaction(async () => {
      await q("SELECT set_config('ec.receiving','on',true)");
      let f = await folderOf(folder);
      if (!f) {
        check(peer === device.root && page.meta?.name);
        const [c] = await q('INSERT INTO companies(user_id,cabinet_id,name,plan_version) VALUES($1,$2,$3,$4) RETURNING id',
          [device.user,device.cabinet,page.meta.name,page.meta.plan_version]);
        await apply(q,c.id,device.user,'profile',page.meta);
        await q("INSERT INTO ec_folders VALUES($1,$2,'read')",[folder,c.id]);
        f = await folderOf(folder);
      }
      await capture(f);
      for (const change of page.changes) await merge(f,peer,change);
      if (page.changes.length) await log(folder,peer,`${page.changes.length} version(s) reçue(s)`);
      if (peer === device.root && !page.more) await q('UPDATE ec_folders SET permission=$2 WHERE folder=$1',[folder,permission]);
      await q(`INSERT INTO ec_positions VALUES($1,$2,$3,$4)
        ON CONFLICT(peer,folder) DO UPDATE SET pos=EXCLUDED.pos,meta_pos=GREATEST(ec_positions.meta_pos,EXCLUDED.meta_pos)`,[peer,folder,page.pos,page.more ? 0 : page.pos]);
    });
  }

  async function conflicts() {
    const rows = await q(`SELECT x.id,x.item,x.peer,x.body,h.body AS ours,h.seq,c.name FROM ec_conflicts x
      JOIN ec_folders f USING(folder) JOIN companies c ON c.id=f.company_id
      LEFT JOIN ec_heads h ON h.folder=x.folder AND h.item=x.item WHERE c.cabinet_id=$1 ORDER BY x.id LIMIT 50`,[device.cabinet]);
    return rows.map(({body,ours,...r}) => ({ ...r, ours:summary(ours), theirs:summary(body) }));
  }

  async function resolve(id,seq,choice) {
    check(!device.root && ['ours','theirs'].includes(choice));
    await transaction(async () => {
      const [x] = await q('SELECT * FROM ec_conflicts WHERE id=$1',[id]);
      check(x,'Conflit déjà traité.');
      const f = await folderOf(x.folder);
      check(f?.permission === 'owner');
      await capture(f);
      const local = await head(f.folder,x.item);
      check(String(local?.seq ?? '')===String(seq ?? ''),'Version modifiée. Actualisez avant de décider.');
      const body = choice === 'ours' ? local?.body ?? null : x.body;
      if (choice === 'theirs') {
        check(!frozen(local?.body) && !frozen(body),'Une écriture validée doit être corrigée sur le poste administrateur.');
        await q("SELECT set_config('ec.receiving','on',true)");
        await apply(q,f.company_id,device.user,x.item,body,local?.body);
      }
      await log(x.folder,x.peer,choice==='ours' ? 'Conflit résolu · version locale' : 'Conflit résolu · version reçue');
      await save(x.folder,x.item,bump(union(local?.version || {},x.version),device.id),body);
    });
  }

  return {
    send,receive,conflicts,resolve,folderOf,
    history: () => q(`SELECT h.at,h.message,h.peer,c.name FROM ec_history h JOIN ec_folders f USING(folder)
      JOIN companies c ON c.id=f.company_id WHERE c.cabinet_id=$1 ORDER BY h.id DESC LIMIT 12`,[device.cabinet]),
    grant: roles => transaction(async () => {
      const grants = {};
      for (const [id,role] of Object.entries(roles)) {
        check(['read','write'].includes(role) && Number.isInteger(Number(id)));
        grants[await share(Number(id))] = role;
      }
      return grants;
    }),
    restrict: grants => transaction(async () => {
      for (const f of await q("SELECT * FROM ec_folders WHERE permission<>'owner'")) {
        const role = grants[f.folder];
        if (role && role === 'write') continue;
        await q('UPDATE ec_folders SET permission=$2 WHERE folder=$1',[f.folder,role || 'blocked']);
      }
    }),
    position: async (peer,folder) => {
      const [r] = await q('SELECT pos,meta_pos FROM ec_positions WHERE peer=$1 AND folder=$2',[peer,folder]);
      return {pos:Number(r?.pos || 0),metaPos:Number(r?.meta_pos || 0)};
    },
    companies: () => q(`SELECT c.id,c.name,f.folder,f.permission FROM companies c LEFT JOIN ec_folders f
      ON f.company_id=c.id WHERE c.cabinet_id=$1 ORDER BY c.name`,[device.cabinet])
  };
}
