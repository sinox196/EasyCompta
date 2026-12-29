import { mountPricing } from './tarifs.js';
import { invoice } from './documents.js';
import { modules, cases, dt, total } from './features.js';
import { glyph, visual } from './visuals.js';
import { flagMotion } from './flag.js';

// Lien vers une page de l'application (/#/…) ouvert sans être connecté.
if (location.hash.startsWith('#/')) location.replace('/connexion'+location.hash);

const $ = (s)=>document.querySelector(s);
const $$ = (s)=>[...document.querySelectorAll(s)];
$$('[data-i]').forEach((el)=>el.innerHTML=glyph(el.dataset.i));
$('.receipt').insertAdjacentHTML('afterbegin',invoice());
const reduce=matchMedia('(prefers-reduced-motion: reduce)');
let paused=reduce.matches;
const flags=$$('canvas.flag').map((canvas)=>flagMotion(canvas,()=>paused || document.hidden));
function motion(value) {
  paused=value;
  document.documentElement.style.scrollBehavior=paused?'auto':'';
  document.body.classList.toggle('paused',paused);
  $('#motion').innerHTML=glyph(paused?'play':'pause');
  $('#motion').title=paused?'Activer les animations':'Mettre les animations en pause';
  $('#motion').setAttribute('aria-label',$('#motion').title);
  flags.forEach((f)=>f());
}
motion(paused);
$('#motion').onclick=()=>motion(!paused);
reduce.addEventListener('change',()=>motion(reduce.matches));
document.addEventListener('visibilitychange',()=>flags.forEach((f)=>f()));

function dropdown(on) {
  $('#features').setAttribute('aria-expanded',String(on));
  $('#navList').hidden=!on;
}
function menu(on) {
  $('#nav').classList.toggle('open',on);
  $('#menu').setAttribute('aria-expanded',String(on));
  $('#menu').innerHTML=glyph(on?'close':'menu');
  dropdown(false);
}
$('#menu').onclick=()=>menu(!$('#nav').classList.contains('open'));
$('#features').onclick=()=>dropdown($('#navList').hidden);
document.addEventListener('click',(e)=>{
  // Le bouton du menu remplace son SVG pendant le clic. Conserver le chemin initial.
  const path=e.composedPath();
  if (!path.includes($('.navGroup'))) dropdown(false);
  if (!path.includes($('header')) || e.target.closest('header a')) menu(false);
});
document.addEventListener('keydown',(e)=>{
  if (e.key!=='Escape' || $('#reader').open || $('#viewer').open) return;
  if (!$('#navList').hidden) {dropdown(false);$('#features').focus();}
  else if ($('#nav').classList.contains('open')) {menu(false);$('#menu').focus();}
});
document.addEventListener('focusin',(e)=>{
  if (!e.target.closest('.navGroup')) dropdown(false);
  if (!e.target.closest('header')) menu(false);
});
mountPricing($('#tarifs'));
const links=['#accueil','#modules','#profils','#tarifs','#faq'];
function markPage() {
  const here=links.filter(id=>$(id).getBoundingClientRect().top<innerHeight*.36).pop();
  const target=window.scrollY+innerHeight>=document.body.scrollHeight-5 ? '#faq' : here;
  $$('nav>a,#features').forEach((a)=>a.classList.toggle('current',(a.hash || '#modules')===target));
}
window.addEventListener('scroll',markPage,{passive:true});
markPage();

let active=0, selected=0, params={};
$('#categories').innerHTML=modules.map((m,i)=>`<button data-index="${i}" style="--tone:${m.color}"><span>${glyph(m.icon)}</span>${m.label}</button>`).join('');
$('#navList').innerHTML=modules.map((m,i)=>`<button data-go="${i}">${glyph(m.icon)}${m.label}</button>`).join('');
const frame=(m,key,options={})=>`<div class="board" style="--tone:${m.color}"><div class="boardTitle">${glyph(m.icon)} ${m.label}<span>Exemple</span></div>${visual(key,cases[options.sale?1:0],options)}</div>`;
// Ces réglages modifient uniquement les exemples visibles, jamais un dossier.
function simulation(key) {
  const toggle=(name,label)=>`<button class="toggle" data-param="${name}" aria-pressed="${!!params[name]}">${label}</button>`;
  const range=(name,label,min,max,step,value)=>`<label>${label}<input type="range" data-param="${name}" min="${min}" max="${max}" step="${step}" value="${params[name]??value}"></label>`;
  switch(key) {
    case 'scan':return '<button id="tryScan">Tester le scan IA</button>';
    case 'journal':return toggle('sale','Facture de vente');
    case 'bank':return toggle('missing','Simuler un virement omis');
    case 'tax':return range('vat','Modifier la TVA collectée',400000,3000000,50000,1900000);
    case 'asset':case 'depreciate':case 'net':return range('cost','Prix du matériel',1000000,12000000,250000,4000000);
    case 'chart':return range('month','Choisir un mois',0,5,1,5);
    case 'portfolio':return toggle('pending','Dossiers à compléter');
    default:return '';
  }
}
function step(k) {
  selected=k;
  const m=modules[active];
  $$('#story button').forEach((b,i)=>{
    b.setAttribute('aria-expanded',String(i===k));
    b.nextElementSibling.hidden=i!==k;
  });
  const key=m.steps[k][2],controls=simulation(key);
  $('#stage').innerHTML=frame(m,key,params)+`<div class="stageActions">${controls}<button id="stepNext" class="btn" aria-label="${k===2?'Revoir':'Étape suivante dans'} ${m.label}">${k===2?'Revoir':'Étape suivante'} ${glyph(k===2?'refresh':'arrow')}</button></div>`;
  if ($('#tryScan')) $('#tryScan').onclick=()=>$('.cta [data-demo]').click();
  const control=$('#stage [data-param]');
  if (control) {
    const name=control.dataset.param;
    const update=()=>{
      const toggle=control.tagName==='BUTTON';
      params[name]=toggle?!params[name]:Number(control.value);
      if(toggle) control.setAttribute('aria-pressed',String(params[name]));
      else if(name==='month')control.setAttribute('aria-valuetext',['Juillet','Août','Septembre','Octobre','Novembre','Décembre'][params.month]);
      else control.setAttribute('aria-valuetext',dt(params[name])+' DT');
      const activePage=Number($('#stage [data-page][aria-pressed=true]')?.dataset.page);
      const board=$('#stage .board');
      board.classList.toggle('adjusting',!toggle);
      $('#stage .mock').outerHTML=visual(key,cases[params.sale?1:0],params);
      if(name==='vat') selectPage($('#stage .sample'),activePage||1);
    };
    if(control.tagName==='BUTTON') control.onclick=update;
    else {
      control.oninput=update;
      control.setAttribute('aria-valuetext',name==='month'?'Décembre':dt(+control.value)+' DT');
    }
  }
  $('#stepNext').onclick=()=>{step((selected+1)%3);$('#stepNext').focus({preventScroll:true});};
}
function showModule(i,scroll=false) {
  active=(i+modules.length)%modules.length;
  params={};
  const m=modules[active];
  $$('#categories button').forEach((b,j)=>b.setAttribute('aria-pressed',String(j===active)));
  $('#story').innerHTML=`<h2>${m.title}</h2>${m.steps.map(([name,desc],k)=>`<div class="step"><button aria-controls="description${k}"><span>0${k+1}</span>${name}${glyph('chevron')}</button><p id="description${k}">${desc}</p></div>`).join('')}`;
  $$('#story button').forEach((b,k)=>b.onclick=()=>{step(k);if (matchMedia('(max-width:760px)').matches) $('#stage').scrollIntoView({block:'start'});});
  $('#counter').textContent=`0${active+1} / 0${modules.length}`;
  $('#stage').style.setProperty('--tone',m.color);
  step(0);
  if (scroll) {
    const b=$('#categories [aria-pressed=true]');
    $('#categories').scrollLeft=b.offsetLeft-($('#categories').clientWidth-b.offsetWidth)/2;
    $('#modules').scrollIntoView({block:'start'});
  }
}
$$('[data-index]').forEach((b)=>b.onclick=()=>showModule(+b.dataset.index,true));
$$('[data-go]').forEach((b)=>b.onclick=()=>{menu(false);showModule(+b.dataset.go,true);});
$('#prev').onclick=()=>showModule(active-1,true);
$('#next').onclick=()=>showModule(active+1,true);
const target=()=>modules.findIndex(m=>m.icon===(location.hash==='#fiscalite'?'tva':location.hash.slice(1)));
showModule(Math.max(0,target()),target()>=0);
window.addEventListener('hashchange',()=>{if(target()>=0) showModule(target(),true);});
function profile(isClient) {
  const m=modules[isClient?0:6];
  $$('[data-profile]').forEach((b,i)=>b.setAttribute('aria-pressed',String(i===isClient)));
  $('#profilesBody').innerHTML=`<div class="stage" style="--tone:${m.color}">${frame(m,isClient?'phone':'portfolio')}</div>
    <div><h3>${isClient?'Envoyez vos justificatifs depuis votre téléphone.':'Repérez les dossiers qui demandent votre attention.'}</h3>
    <p>${isClient?'Après invitation du cabinet, ouvrez votre espace ou associez votre téléphone par QR code. Photographiez les pièces et suivez leur traitement.':'Donnez à chaque collaborateur les droits adaptés à son travail. Contrôlez les pièces en attente, les écritures et l’avancement des déclarations depuis une même interface.'}</p>
    <ul>${(isClient?['Photos, PDF et pièces de plusieurs pages','Historique des envois et suivi du traitement','Accès limité aux documents du client']:['Suivi de plusieurs clients par mois','Recherche globale, onglets et écran partagé','Alertes sur les doublons et les soldes inhabituels']).map(s=>`<li>${glyph('check')} ${s}</li>`).join('')}</ul>
    <button class="textBtn" id="roleMore">Explorer ${isClient?"le scan IA":"le suivi du cabinet"} ${glyph('arrow')}</button></div>`;
  $('#roleMore').onclick=()=>showModule(isClient?0:6,true);
}
$$('[data-profile]').forEach((b,i)=>b.onclick=()=>profile(i));
profile(0);

const viewer=$('#viewer'), screen=$('#screen');
let example=0, phase=0, mode='', raf;
function openViewer(type) {
  menu(false);
  mode=type;
  $('#viewerTitle').textContent=type==='demo'?'Démo interactive':'EasyCompta en 45 secondes';
  viewer.showModal();
  viewer.scrollTop=0;
  $('#close').focus({preventScroll:true});
}
$('#close').onclick=()=>viewer.close();
viewer.addEventListener('click',(e)=>{
  const r=viewer.getBoundingClientRect();
  if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)viewer.close();
});
viewer.addEventListener('close',()=>{cancelAnimationFrame(raf);mode='';screen.replaceChildren();});
function demo() {
  const item=cases[example];
  const issues=item.printed && phase===1;
  const question=issues?'Le montant imprimé est différent.':['Choisissez une facture.','Voici ce que l’IA repère.','Vérifiez l’écriture proposée.','Le paiement correspond.'][phase];
  const hint=issues?`Avec le timbre, le total est de ${dt(total(item))} DT, mais la pièce indique ${dt(item.printed)} DT. Vérifiez l’original avant de continuer. Pour cet exercice, utilisez le total recalculé.`:[
    'Testez un achat, une vente ou une facture avec une erreur. Aucun fichier à fournir.',
    'Vérifiez le tiers, la date, le montant hors taxes, la TVA et le timbre avant de passer au journal.',
    'Le débit et le crédit sont égaux. Confirmez la proposition pour simuler le lettrage.',
    'Le tiers et le montant du virement correspondent à la facture. Vous pouvez maintenant les associer dans le dossier.',
  ][phase];
  viewer.scrollTop=0;
  screen.innerHTML=`<div class="demoLayout">
    <div class="stage">${visual(['scan','extract','journal','match'][phase],item)}</div>
    <div class="demoCopy"><p class="over">Étape ${phase+1} / 4</p><h3>${question}</h3><p>${hint}</p>
    ${phase===0 ? `<div class="cases">${cases.map((c,i)=>`<button data-case="${i}" aria-pressed="${example===i}">${i===2?'Avec erreur':c.type}</button>`).join('')}</div>`:''}
    <button class="btn mainBtn" id="advance">${issues?'Utiliser le total recalculé':['Simuler la lecture IA','Voir l’écriture','Valider dans la démo','Autre exemple'][phase]} ${glyph(phase===3?'refresh':'arrow')}</button>
    ${phase?'<button class="textBtn" id="restart">Recommencer</button>':''}
    <small>Simulation sur données fictives. Aucune écriture enregistrée.</small></div></div>`;
  $$('[data-case]').forEach((b,i)=>b.onclick=()=>{example=i;demo();$$('[data-case]')[i].focus({preventScroll:true});});
  $('#advance').onclick=()=>{
    if(phase===3) example=(example+1)%cases.length;
    phase=(phase+1)%4;demo();
    $('#advance').focus({preventScroll:true});
  };
  if ($('#restart')) $('#restart').onclick=()=>{phase=0;demo();$('#advance').focus();};
}
$$('[data-demo]').forEach((b)=>b.onclick=()=>{openViewer('demo');phase=example=0;demo();});

// Présentation animée pilotée par une horloge locale, avec pause et navigation.
const story=[
  [0,'scan','Déposez une facture','Prenez une photo ou ajoutez un PDF, même de plusieurs pages.'],
  [0,'extract','L’IA lit les champs','Elle reconnaît le fournisseur, la date, le HT et la TVA.'],
  [0,'duplicate','Un doute ? À vous de vérifier.','Un doublon possible est signalé avant validation.'],
  [1,'journal','Retrouvez votre écriture','Les comptes proposés et les totaux restent visibles.'],
  [2,'match','Reliez le paiement','Comparez le virement à la facture correspondante.'],
  [3,'tax','Préparez la TVA','Vérifiez les montants du mois et le crédit reporté.'],
  [4,'net','Suivez les immobilisations','Retrouvez le coût du matériel et sa valeur nette.'],
  [5,'pdf','Exportez les états financiers','Bilan, résultat, flux, notes et amortissements dans un PDF.'],
  [6,'portfolio','Pilotez votre cabinet','Repérez les dossiers à reprendre et ceux qui avancent.'],
];
let time, last, playing, previous;
function paint() {
  const i=Math.min(8,Math.floor(time/5));
  if (previous!==i) {
    const [m,key,h,p]=story[i];
    $('#movie').innerHTML=`<div class="stage" style="--tone:${modules[m].color}">${frame(modules[m],key)}</div><div><h3>${h}</h3><p>${p}</p></div>`;
    previous=i;
  }
  $('#timeline').value=time;
  $('#time').textContent='0:'+String(Math.floor(time)).padStart(2,'0')+' / 0:45';
}
function loop(now) {
  if(!playing||mode!=='film'||!viewer.open)return;
  // La première image peut porter un horodatage antérieur au clic de lecture.
  time=Math.min(45,time+Math.max(0,now-last)/1000);
  last=Math.max(last,now);
  paint();
  if(time===45) play(false);
  else raf=requestAnimationFrame(loop);
}
function play(on) {
  playing=on;
  cancelAnimationFrame(raf);
  if (on&&time===45) time=0;
  last=performance.now();
  $('#play').innerHTML=glyph(on?'pause':time===45?'refresh':'play');
  $('#play').setAttribute('aria-label',on?'Pause':time===45?'Revoir':'Lire');
  $('#movie').classList.toggle('still',!on);
  if(on) raf=requestAnimationFrame(loop);
}
$$('[data-film]').forEach((b)=>b.onclick=()=>{
  openViewer('film');time=0;previous=-1;
  screen.innerHTML=`<div id="movie"></div><div class="player"><button class="circle" id="play"></button><input type="range" id="timeline" min="0" max="45" step=".1" aria-label="Position en secondes"><span id="time"></span></div>`;
  $('#timeline').oninput=(e)=>{time=+e.target.value;last=performance.now();paint();if(time===45||!playing)play(false);};
  $('#play').onclick=()=>play(!playing);
  paint();play(!paused);
});
document.addEventListener('visibilitychange',()=>{if(document.hidden&&mode==='film'&&viewer.open)play(false);});

// La loupe reprend exactement la pièce et les montants affichés dans la simulation.
const reader=$('#reader'), viewport=$('#viewport'), enlarged=$('#enlarged');
let zoom=1,original;
function selectPage(sample,index) {
  sample.querySelectorAll('.leaf').forEach((node,i)=>node.hidden=i!==index);
  sample.querySelectorAll('[data-page]').forEach((b,i)=>b.setAttribute('aria-pressed',i===index));
}
function setScale(n) {
  zoom=Math.min(3,Math.max(1,n));
  enlarged.style.width=zoom*100+'%';
  $('#fit').textContent=zoom*100+' %';
  $('#less').disabled=zoom===1;
  $('#more').disabled=zoom===3;
}
function loadPage() {
  enlarged.replaceChildren(original.querySelector('.leaf:not([hidden]) .sheet').cloneNode(true));
  viewport.scrollTo(0,0);
}
function inspect(sample) {
  if(mode==='film')play(false);
  original=sample;
  $('#paperTitle').textContent=sample.dataset.title;
  $('#paperNav').replaceChildren();
  const nav=sample.querySelector('.docTabs');
  if(nav) $('#paperNav').append(nav.cloneNode(true));
  reader.showModal();
  setScale(1);loadPage();
  $('#exitReader').focus({preventScroll:true});
}
document.addEventListener('click',e=>{
  const b=e.target.closest('button');
  if(!b)return;
  if(b.matches('.openPage,.readPage')) inspect(b.closest('.sample'));
  if(b.hasAttribute('data-page')) {
    if(reader.open){
      selectPage($('#paperNav'),+b.dataset.page);
      selectPage(original,+b.dataset.page);
      loadPage();
    } else selectPage(b.closest('.sample'),+b.dataset.page);
  }
});
$('#less').onclick=()=>setScale(zoom-.5);
$('#more').onclick=()=>setScale(zoom+.5);
$('#fit').onclick=()=>setScale(1);
$('#exitReader').onclick=()=>reader.close();
reader.addEventListener('click',e=>{if(e.target===reader) reader.close();});
reader.addEventListener('close',()=>{original=null;enlarged.replaceChildren();});
