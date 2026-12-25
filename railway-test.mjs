// Dedicated three-station test only. Never connect this fixture to an existing DB.
import express from 'express';
import cookieParser from 'cookie-parser';
import net from 'node:net';
import fs from 'node:fs';
import crypto from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
const env = process.env, i=Number(env.STATION), web=3100+i, peer=32800+i;
const local = !env.RAILWAY_PROJECT_ID && env.TEST_LOCAL==='1';
if ((!local && (env.RAILWAY_PROJECT_ID!=='debc40a1-ee87-490d-8b6d-da109d42ce6b'||env.RAILWAY_SERVICE_NAME!=='ec-test-'+i)) ||
  ![1,2,3].includes(i) || +env.PORT!==web || env.DATABASE_URL || env.EC_DATA_DIR ||
  !(env.TEST_PASSWORD?.length>=16 && env.PAIR_KEY?.length>=40)) throw Error('Invalid test environment');
env.EC_DATA_DIR=fs.mkdtempSync('/tmp/ec-lab-'+i+'-');
env.JWT_SECRET=crypto.randomBytes(48).toString('hex');
const db=await import('./src/db.js');
const {authRouter,createAccount}=await import('./src/routes/auth.js');
const {requireAuth}=await import('./src/auth.js');
const {createService}=await import('./src/sync/service.js');
const {ensurePlan}=await import('./src/accounting/plan.js');
const login='test@easycompta.invalid', name='PC '+i, host='127.0.0.1';
const remote=n=>local?host:'ec-test-'+n+'.railway.internal';
await db.migrate();
await createAccount({email:login,name,password:env.TEST_PASSWORD,cabinetName:name+' · TEST'});
const user=(await db.query('select id,kind,cabinet_id,cabinet_role from users')).rows[0];
if (i===1){
  const company=(await db.query("insert into companies(user_id,cabinet_id,name,address) values ($1,$2,'TEST SYNC · Sfax','Sfax · Démonstration') returning id",[user.id,user.cabinet_id])).rows[0];
  await ensurePlan(company.id);
}
// Bridge IPv4 loopback peers to private Railway DNS. TLS remains end-to-end.
if(!local)for (const n of [1,2,3]) {
  net.createServer(a=>{
    const b=n===i?net.connect(peer,host):net.connect(33800+n,remote(n));
    for(const sock of [a,b]){
      sock.on('error',()=>sock.destroy());
      sock.on('close',()=>{a.destroy();b.destroy()});
    }
    a.pipe(b).pipe(a);
  }).listen(n===i?33800+i:32800+n,n===i?"::":host);
}
const sync=createService({db,machine:name,licensed:()=>!!env.PAIR_KEY,port:peer,ips:()=>[host]});
await sync.init();
const act=(op,d)=>sync.action(user,op,d);
const view=()=>sync.view(user);
if (i===1) await act('setup',{name});
// The private onboarding listener is separate from HTTP and closes after pairing.
const onboard=express();
onboard.use(express.json({limit:'4kb'}));
onboard.post('/join',async(req,res)=>{
  if(req.get('authorization')!=='Bearer '+env.PAIR_KEY)return res.sendStatus(403);
  try {
    if(!(await view()).id) await act('setup',{name,code:req.body.code});
    if(req.body.pull) await act('sync');
    const s=await view();
    res.json({id:s.id,ok:s.peers.length===2&&s.companies.length>0});
  }catch{res.sendStatus(409)}
});
const control=i!==1?onboard.listen(33900+i,local?host:'::'):null;
async function pair(n,pull){
 const code=pull?undefined:(await act('invite',{host})).code;
 const r=await fetch('http://'+remote(n)+':'+(33900+n)+'/join',{method:'POST',signal:AbortSignal.timeout(12000),headers:{authorization:'Bearer '+env.PAIR_KEY,'content-type':'application/json'},body:JSON.stringify({code,pull})});
 if(!r.ok)throw Error('join '+n+' '+r.status);
 const {id,ok}=await r.json();
 if(!pull) await act('grant',{id,roles:{1:'write'}});
 return ok;
}
let ready=false,checked=false;
async function checkReplication(){
 const origin='http://127.0.0.1:'+web;
 const post=async(route,data,cookie='')=>{
   const response=await fetch(origin+'/api/'+route,{method:'POST',headers:{origin:local?origin:origin.replace('http:','https:'),cookie,'content-type':'application/json'},body:JSON.stringify(data)});
   if(!response.ok)throw Error('Fixture '+route+' '+response.status);
   return response;
 };
 const loginRes=await post('auth/login',{email:login,password:env.TEST_PASSWORD});
 const cookie=loginRes.headers.get('set-cookie').split(';')[0];
 const amount=i+'.000';
 await post('companies/1/entries',{journal:'OD',piece_ref:'SYNC-0'+i,label:'Test de synchronisation · '+name,entry_date:'2026-12-25',lines:[{account:'54110000',debit:amount},{account:'70500000',credit:amount}]},cookie);
 for(let j=0;j<90;j++){
   const {rows}=await db.query("select distinct piece_ref from entries where piece_ref in ('SYNC-01','SYNC-02','SYNC-03')");
   if(rows.length===3){checked=true;console.log('Sync check OK',name);return}
   await wait(2000);
 }
}

async function provision(){
 if(i===1) {
   for(const n of [2,3]){
     for(let tries=0;;tries++){
       try {await pair(n,false);break}
       catch (e){if(tries%10===0)console.log('Waiting for PC',n,e.cause?.code||e.message);await wait(2500)}
     }
   }
   for(const n of [2,3]){
     for(let k=0;k<6;k++){
       try{if(await pair(n,true))break}catch{}
       await wait(2000);
     }
   }
 }
 for(;;){
   const s=await view();
   if(s.companies?.length&&s.peers?.length===2 && s.peers.every(p=>!p.pending)){
     control?.close();
     await act('sync');
     ready=true; console.log('Paired',name,web);await checkReplication();return;
   }
   await wait(1500);
 }
}
const app=express();
app.disable('x-powered-by');
app.locals.sync=sync;
app.use(cookieParser(),express.json({limit:'3mb'}));
app.use((req,res,next)=>{
 res.set({'Cache-Control':'no-store','X-Robots-Tag':'noindex, nofollow','Referrer-Policy':'no-referrer','Content-Security-Policy':"frame-ancestors 'self'"});
 if(!['GET','HEAD'].includes(req.method)&&req.get('origin')!==(local?'http://':'https://')+req.get('host'))return res.sendStatus(403);
 next();
});
app.get('/api/health',(_,res)=>res.json({ok:true,station:i,port:web,paired:ready,replicated:checked}));
app.get('/api/config',(_,res)=>res.json({mode:'cloud',station:i}));
let attempts=[];
app.post('/api/auth/login',(req,res,next)=>{
 attempts=attempts.filter(t=>Date.now()-t<60000);
 if(attempts.length>=35)return res.status(429).json({error:'Réessayez dans une minute.'});
 attempts.push(Date.now());next();
});
app.use('/api',(req,res,next)=>['/auth/me','/auth/login','/auth/logout'].includes(req.path)?authRouter(req,res,next):next());
app.use('/api',requireAuth);
app.get('/api/sync',async(_,res)=>res.json(await view()));
app.post('/api/sync/:op',async(req,res)=>{
 if(!ready||!['pause','resume','sync','resolve','grant'].includes(req.params.op))return res.status(409).json({error:'Réseau de test prédéfini.'});
 res.json(await act(req.params.op,req.body));
});
for (const route of ['workspace','entries','declaration','documents','analyse','accounts','openings']) {
 const mod=await import('./src/routes/'+route+'.js');
 app.use('/api',mod[route+'Router']);
}
app.use('/api',(_,res)=>res.status(404).json({error:'Fonction indisponible dans le test.'}));
for(const url of ['/','/index.html','/sync','/sync.html']){
 const html=fs.readFileSync('public/'+(url.startsWith('/sync')?'sync':'index')+'.html','utf8')
   .replace('<title>','<title>'+name+' · ').replace('<body>','<body data-station="'+i+'">');
 app.get(url,(_,res)=>res.type('html').send(html));
}
app.use(express.static('public'));
app.use((err,req,res,next)=>{
 if(err.sync||err.code==='P0001')return res.status(409).json({error:err.message});
 console.error(err.name,err.code,req.path);
 res.status(500).json({error:'Erreur de test.'});
});
app.listen(web,local?host:'::',()=>console.log('Ready',name,web));
provision().catch(e=>console.error('Provision',e.code||e.message));
process.on('SIGTERM',async()=>{sync.stop();await db.closeDb();process.exit(0)});
