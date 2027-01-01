import { api,esc } from './common.js';
const app=document.querySelector('#app');
const note=document.querySelector('#note');
const nameInput='<label>Nom de ce poste<input name="name" placeholder="Ex. Inès · Bureau 2" maxlength="60" required></label>';
let model,invitation,busy=false;
const time=n=>new Date(n).toLocaleTimeString('fr-FR',{hour:'2-digit',minute:'2-digit'});
function notify(text,error=false) {
  note.textContent=text;
  note.className=error?'error':'';
  if (text) note.scrollIntoView({block:'nearest'});
}
function setup() {
  return `<div class="grid">
    <section><span class="tag">Poste administrateur</span><h2>Créer le réseau</h2>
      <p>Choisissez ce poste si vos dossiers clients sont déjà ici. Vous pourrez inviter vos collaborateurs et attribuer les accès.</p>
      <form data-op="setup">${nameInput}<button>Créer mon réseau</button></form>
    </section>
    <section><span class="tag off">Poste collaborateur</span><h2>Rejoindre le cabinet</h2>
      <p>Utilisez le code transmis par l’administrateur. Les dossiers partagés apparaîtront après son accord.</p>
      <form data-op="setup">${nameInput}<label>Code d’invitation<textarea name="code" placeholder="EC2.…" required spellcheck="false"></textarea></label>
      <button>Demander l’accès</button></form>
    </section></div>
    <p class="alert">Version pilote. Faites une sauvegarde avant le premier partage. Les droits s’appliquent à tout le cabinet local du poste invité. Commencez avec des données de test.</p>`;
}
function invite(s) {
  if (s.root || s.paused) return '';
  if (invitation) return `<section><h2>Invitation valable jusqu’à ${time(invitation.until)}</h2>
    <p>Transmettez ce code à une seule personne par un canal privé. Vérifiez ensuite le nom et l’identifiant du poste avant de valider.</p>
    <label>Code à usage unique<textarea readonly id="code" spellcheck="false">${esc(invitation.code)}</textarea></label>
    <div class="actions"><button data-op="copy">Copier le code</button><button class="alt" data-op="cancel">Annuler l’invitation</button></div></section>`;
  return `<section class="row"><div><h2>Inviter un poste</h2><p>Le code expire après 10 minutes.</p></div>
    ${s.hosts.length ? `<form class="actions" data-op="invite"><select name="host" aria-label="Adresse IP privée">${s.hosts.map(h=>`<option>${esc(h)}</option>`).join('')}</select><button>Créer un code</button></form>`
    : '<p>Connectez ce poste au réseau privé du cabinet.</p>'}</section>`;
}
function peer(p,s) {
  const recent=!s.paused && Date.now()-p.last<65000;
  const badge=p.pending?'<span class="tag warn">En attente</span>':p.error||!recent?'<span class="tag off">Hors ligne</span>':'<span class="tag">En ligne</span>';
  const info=`<div><h3>${esc(p.name)} ${p.id===s.root?'· Admin':''}</h3><div class="sub">${esc(p.host)} · ID ${esc(p.id.slice(0,8))} · ${p.last?'Dernier échange à '+time(p.last):'Aucun échange'}</div></div>`;
  const error=p.error?`<p class="sub">${esc(p.error)}</p>`:'';
  if (s.root || s.paused) return `<section><div class="row">${info}${badge}</div>${error}</section>`;
  return `<details data-key="${p.id}" ${p.pending?'open':''}>
    <summary>${info}${badge}</summary>${error}
    <form data-op="grant">
      <input type="hidden" name="id" value="${p.id}">
      <p>Vérifiez l’identifiant avec votre collaborateur. Les modifications autorisées restent en brouillon jusqu’à validation sur ce poste.</p>
      ${s.companies.map(c=>`<label class="row line">${esc(c.name)}
        <select name="${c.id}"><option value="">Aucun accès</option>
        <option value="read" ${p.grants[c.folder]==='read'?'selected':''}>Lecture seule</option>
        <option value="write" ${p.grants[c.folder]==='write'?'selected':''}>Lecture et saisie</option></select></label>`).join('') || '<p>Créez d’abord un dossier client dans EasyCompta.</p>'}
      <div class="actions"><button ${s.companies.length?'':'disabled'}>${p.pending?'Approuver le partage':'Enregistrer les accès'}</button>
      <button type="button" data-op="revoke" data-id="${p.id}" class="red">${p.pending?'Refuser':'Retirer ce poste'}</button></div>
    </form></details>`;
}
function conflict(c,s) {
  const name=s.peers.find(p=>p.id===c.peer)?.name || 'Autre poste';
  return `<details data-key="conflict-${c.id}"><summary><div><h3>${esc(c.name)} · ${c.item==='plan'?'Plan comptable':c.item.startsWith('d:')?'Document':'Écriture'}</h3>
    <p>Deux versions à comparer · ${esc(name)}</p></div><span class="tag warn">À vérifier</span></summary>
    <div class="grid">${[['ours','Ce poste',c.ours],['theirs',name,c.theirs]].map(([key,title,text])=>`<div><h3>${esc(title)}</h3><pre>${esc(text)}</pre>
      ${s.root||s.paused?'':`<button class="alt" data-op="resolve" data-id="${c.id}" data-seq="${c.seq||''}" data-choice="${key}">Garder cette version</button>`}</div>`).join('')}</div>
    ${s.root?'<p>L’administrateur doit trancher sur son poste.</p>':''}</details>`;
}
function render(s) {
  if (!s.id) return setup();
  const shared=s.companies.filter(c=>c.folder);
  return `<section class="row"><div><h2>${esc(s.name)} · ${s.root?'Collaborateur':'Administrateur'}</h2>
    <p class="sub">ID ${s.id.slice(0,8)} · ${s.paused?'Synchronisation suspendue':'Échange automatique toutes les 15 secondes'}</p></div>
    <div class="actions">${s.paused?'<button data-op="resume">Reprendre</button>':'<button data-op="pause" class="alt">Pause</button><button data-op="sync">⇄ Synchroniser</button>'}</div></section>
    ${s.revoked?'<p class="alert">Ce poste a été retiré du réseau. Les dossiers déjà reçus restent en lecture seule.</p><button class="alt" data-op="leave">Configurer un nouveau réseau</button>':''}
    ${invite(s)}
    ${s.conflicts.map(c=>conflict(c,s)).join('')}
    <div class="row line"><h2>Postes associés · ${s.peers.length}</h2><button class="alt" data-op="refresh">Actualiser</button></div>
    ${s.peers.map(p=>peer(p,s)).join('') || (s.revoked?'':'<section>Aucun poste associé. Créez un code, puis ouvrez Local Sync sur l’autre ordinateur.</section>')}
    ${s.root?`<section><h2>Dossiers reçus · ${shared.length}</h2>${shared.map(c=>`<div class="row line">${esc(c.name)}<span class="tag">${c.permission==='write'?'Lecture et saisie':c.permission==='read'?'Lecture seule':'Partage interrompu'}</span></div>`).join('') || '<p>En attente des dossiers autorisés par le cabinet.</p>'}</section>`:''}
    ${s.history.length?`<details><summary><h3>Activité récente</h3></summary>${s.history.map(h=>`<div class="row line"><div><b>${esc(h.name)}</b> · ${esc(s.peers.find(p=>p.id===h.peer)?.name || h.peer.slice(0,8))}<p>${esc(h.message)}</p></div><span class="sub">${new Date(h.at).toLocaleString('fr-FR')}</span></div>`).join('')}</details>`:''}
    <p class="sub">Une révocation coupe les échanges directs. Les postes hors ligne reçoivent les nouveaux droits à leur reconnexion. Les copies déjà reçues restent sur disque.</p>`;
}
async function load() {
  model=await api('/sync');
  if (invitation?.until<Date.now() || model.peers?.some(p=>p.pending && !invitation?.known.includes(p.id))) invitation=null;
  app.innerHTML=render(model);
}
async function act(op,data={}) {
  if (busy) return;
  if (op==='copy') {
    const el=document.querySelector('#code');
    el.select();
    try { await navigator.clipboard.writeText(el.value); notify('Code copié.'); }
    catch { notify('Code sélectionné. Utilisez Ctrl+C.'); }
    return;
  }
  if (op==='revoke' && !confirm('Interrompre les échanges avec ce poste ? Les copies locales seront conservées.')) return;
  if (op==='resolve' && !confirm('Utiliser cette version pour tous les postes ?')) return;
  if (op==='grant') {
    const {id,...roles}=data;
    data={id,roles:Object.fromEntries(Object.entries(roles).filter(([,v])=>v))};
  }
  busy=true;
  app.setAttribute('inert','');
  notify(op==='sync'?'Échange en cours…':'');
  try {
    if (op!=='refresh') {
      const result=await api('/sync/'+op,{method:'POST',body:data});
      if (op==='invite') invitation={...result,known:model.peers.map(p=>p.id)};
      if (['pause','cancel'].includes(op)) invitation=null;
    }
    await load();
    if (op==='grant') notify('Accès enregistrés. Les dossiers seront transmis au prochain échange.');
    if (op==='sync') notify(model.peers.some(p=>p.error)?'Certains postes sont injoignables. Les modifications restent sur ce poste.':'Vérification terminée. Consultez les postes associés.');
  } catch (err) { notify(err.message,true); }
  finally { busy=false; app.removeAttribute('inert'); }
}
app.addEventListener('submit',event=>{
  event.preventDefault();
  act(event.target.dataset.op,Object.fromEntries(new FormData(event.target)));
});
app.addEventListener('click',event=>{
  const button=event.target.closest('button[data-op]');
  if (button) act(button.dataset.op,{...button.dataset});
});
act('refresh');
setInterval(()=>{
  if (!busy && !document.hidden && model?.id && !app.querySelector('details[open]') && !app.contains(document.activeElement)) {
    load().catch(err=>notify(err.message,true));
  }
},8000);
