import { api, esc, badge, toast, compressImage, uploadWithProgress, fmtDateTime, logo, autocomplete } from './common.js';
import { autoCrop, detectQuad } from './docscan.js';

const root = document.getElementById('root');
// /relais : téléphone d'un cabinet qui a installé EasyCompta chez lui. Les scans passent
// par le relais de l'éditeur et l'installation du cabinet les récupère.
const RELAY = location.pathname.startsWith('/relais');
// direct : chaque photo part tout de suite comme un document (sinon : pages d'un même document).
// pages : document de plusieurs pages en cours de scan ; docs : documents à envoyer ou en erreur
// ({ pages, companyId, type, bank }, fixés à la prise : changer de dossier ensuite n'y touche pas).
const state = { companies: [], companyId: null, type: 'auto', direct: true, pages: [], docs: [], sending: false, banks: {}, bank: {} };

// Comptes bancaires du plan comptable du dossier (532… à 539…), chargés une fois par dossier.
// null : liste non accessible (espace client) — le cabinet choisira le compte sur le site.
const bankLoads = {};
function loadBanks(companyId) {
  bankLoads[companyId] ||= fetchBanks(companyId);
  return bankLoads[companyId];
}
async function fetchBanks(companyId) {
  if (RELAY) {
    const banks = state.companies.find((c) => c.id === companyId)?.banks || [];
    state.banks[companyId] = banks;
    state.bank[companyId] = banks.length === 1 ? banks[0].code : store(`ec_scan_bank_${companyId}`) || '';
    if (!banks.some((a) => a.code === state.bank[companyId])) state.bank[companyId] = banks.length === 1 ? banks[0].code : '';
    return banks;
  }
  try {
    const { accounts } = await api(`/companies/${companyId}/accounts`);
    state.banks[companyId] = accounts.filter((a) => a.nature !== 'R' && /^53[2-9]/.test(a.code));
    if (state.banks[companyId].length === 1) state.bank[companyId] = state.banks[companyId][0].code;
    else state.bank[companyId] = store(`ec_scan_bank_${companyId}`) || '';
    if (!state.banks[companyId].some((a) => a.code === state.bank[companyId])) state.bank[companyId] = state.banks[companyId].length === 1 ? state.banks[companyId][0].code : '';
  } catch {
    state.banks[companyId] = null;
  }
  return state.banks[companyId];
}

function bankPicker() {
  if (state.type !== 'releve_bancaire') return '';
  const banks = state.banks[state.companyId];
  if (banks === undefined) {
    const id = state.companyId;
    if (!bankLoads[id]) loadBanks(id).then(() => { if (state.companyId === id && state.type === 'releve_bancaire') render(); });
    return '<p class="small muted" style="margin:8px 0 0">Chargement des comptes bancaires…</p>';
  }
  if (!banks) return '';
  if (!banks.length) return '<p class="small muted" style="margin:8px 0 0">Aucun compte bancaire dans le plan comptable : ajoutez-le sur le site.</p>';
  const cur = state.bank[state.companyId] || '';
  return `<label class="small" style="display:block;margin-top:10px">Compte bancaire du relevé
    <select id="bank" style="width:100%;margin-top:4px">${banks.length > 1 ? `<option value="">— Choisir le compte —</option>` : ''}${banks.map((a) => `<option value="${esc(a.code)}" ${a.code === cur ? 'selected' : ''}>${esc(a.code)} · ${esc(a.label)}</option>`).join('')}</select></label>`;
}
let pollTimer = null;
// Caméra intégrée à la page (pas d'écran « Utiliser la photo » du téléphone).
const cam = { el: null, stream: null, sent: 0, timer: null };
// Recadrage automatique : seule la feuille est envoyée, redressée (l'IA lit mieux et le fond
// inutile ne coûte rien).
state.crop = store('ec_scan_crop') !== '0';
async function cropped(file) {
  if (!state.crop || !file.type.startsWith('image/')) return file;
  try {
    const blob = await autoCrop(file);
    return blob ? new File([blob], file.name.replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' }) : file;
  } catch {
    return file;
  }
}
const liveCamera = () => Boolean(navigator.mediaDevices?.getUserMedia) && window.isSecureContext && !state.noLiveCam;

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

function store(key, value) {
  try { if (value === undefined) return localStorage.getItem(key); localStorage.setItem(key, value); } catch { return null; }
  return null;
}

async function bootRelay() {
  const token = new URLSearchParams(location.hash.slice(1)).get('d');
  if (token) {
    history.replaceState(null, '', '/relais');
    try {
      await api('/relay/session', { method: 'POST', body: { token } });
      toast('Téléphone connecté au cabinet ✓');
    } catch (err) {
      return renderRelayOff(err.message);
    }
  }
  let me;
  try {
    me = await api('/relay/me');
  } catch (err) {
    return renderRelayOff(err.status === 401 && !token ? '' : err.message);
  }
  state.cabinet = me.cabinet;
  state.companies = me.companies;
  const saved = Number(store('ec_scan_company'));
  state.companyId = me.companies.find((c) => c.id === saved)?.id || me.companies[0]?.id || null;
  render();
}

function renderRelayOff(error) {
  root.innerHTML = `
    <div class="scan-top">${logo('', true)}</div>
    ${error ? `<div class="alert error">${esc(error)}</div>` : ''}
    <div class="card"><h2>Connecter ce téléphone</h2>
      <p>Sur l'ordinateur du cabinet, ouvrez EasyCompta → <b>Connecter mon téléphone</b>, puis scannez le QR code avec l'appareil photo de ce téléphone.</p></div>`;
}

async function boot() {
  if (RELAY) return bootRelay();
  const params = new URLSearchParams(location.search);
  const pair = params.get('pair');
  if (pair) {
    history.replaceState(null, '', '/scan');
    try {
      const res = await api('/pairing/claim', { method: 'POST', body: { token: pair } });
      if (res.company_id) store('ec_scan_company', String(res.company_id));
      toast('Téléphone connecté à votre compte ✓');
    } catch (err) {
      toast(err.message, 'error');
    }
  }
  try {
    await api('/auth/me');
  } catch {
    return renderLogin();
  }
  const { companies } = await api('/companies');
  state.companies = companies.filter((c) => c.access !== 'read'); // lecture seule : pas d'envoi
  const saved = Number(store('ec_scan_company'));
  state.companyId = state.companies.find((c) => c.id === saved)?.id || state.companies[0]?.id || null;
  render();
}

function renderLogin(error = '') {
  root.innerHTML = `
    <div class="scan-top">${logo('', true)}</div>
    <div class="alert info">Le plus simple : sur l'ordinateur, ouvrez EasyCompta → <b>Connecter mon téléphone</b> et scannez le QR code avec l'appareil photo.</div>
    <div class="card login-card">
      <h2>Ou connectez-vous</h2>
      <form id="login">
        <div class="field"><label for="e">Email</label><input id="e" name="email" type="email" autocomplete="email" required></div>
        <div class="field"><label for="p">Mot de passe</label><input id="p" name="password" type="password" autocomplete="current-password" required></div>
        ${error ? `<div class="alert error">${esc(error)}</div>` : ''}
        <button class="primary" style="width:100%;justify-content:center;min-height:46px">Se connecter</button>
      </form>
    </div>`;
  root.querySelector('#login').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/auth/login', { method: 'POST', body: { ...Object.fromEntries(new FormData(e.target)), device: 'mobile' } });
      boot();
    } catch (err) {
      renderLogin(err.message);
    }
  });
}

const TYPES = [
  ['auto', 'Automatique'],
  ['facture_achat', 'Achat / ticket'],
  ['facture_vente', 'Vente'],
  ['releve_bancaire', 'Relevé bancaire'],
];

function render() {
  if (!state.companyId && RELAY) {
    root.innerHTML = `<div class="scan-top">${logo('', true)}</div><div class="card"><h2>Aucun dossier</h2><p>Aucun dossier n'est encore accessible depuis ce téléphone. Il apparaîtra quelques minutes après sa création dans EasyCompta (ordinateur du cabinet allumé et connecté à internet).</p></div>`;
    return;
  }
  if (!state.companyId) {
    root.innerHTML = `<div class="card"><h2>Aucune société</h2><p>Créez d'abord une société sur le site EasyCompta.</p><a class="btn primary" href="/#/clients">Ouvrir le site</a></div>`;
    return;
  }
  const live = liveCamera();
  const n = state.pages.length;
  const failed = state.docs.filter((d) => d.failed);
  // Sans caméra dans la page (connexion non sécurisée, accès refusé) : l'appareil photo du téléphone.
  const scan = (direct, icon, title, text) => `<${live ? 'button type="button"' : 'label for="camera"'} class="choice ${direct ? 'direct' : 'multi'}" data-scan="${direct ? 1 : 0}">
      <span class="ico" aria-hidden="true">${icon}</span><span class="txt"><b>${title}</b><span>${text}</span></span><span class="go" aria-hidden="true">›</span>
    </${live ? 'button' : 'label'}>`;
  root.innerHTML = `
    <div class="scan-top">
      ${logo('', true)}
      <div class="scan-company">
        <b>${esc(state.companies.find((c) => c.id === state.companyId)?.name || '')}</b>
        ${state.companies.length > 1 ? '<input type="search" id="company" placeholder="🔍 Changer de client…" aria-label="Rechercher un dossier client">' : ''}
      </div>
    </div>
    ${failed.length ? `<div class="alert error unsent"><b>${plural(failed.length, 'document')} pas encore ${failed.length > 1 ? 'envoyés' : 'envoyé'}</b><span>${esc(failed[0].failed)}</span>
      <div class="row"><button class="primary" id="retry">Réessayer</button><button id="drop">Supprimer</button></div></div>` : ''}
    ${n ? `
    <h2 class="scan-title">Votre document : ${plural(n, 'page')}</h2>
    <div class="pages" id="pages"></div>
    <button class="primary big-send" id="send">Envoyer (${plural(n, 'page')})</button>
    <div class="import-row">
      <${live ? 'button type="button"' : 'label for="camera"'} class="btn import" data-scan="0">📷 Ajouter une page</${live ? 'button' : 'label'}>
      <button class="import" id="clear">✕ Annuler</button>
    </div>` : `
    <h2 class="scan-title">Scanner avec l'appareil photo</h2>
    ${scan(true, '📷', 'Envoi direct', '1 photo = 1 document, envoyé tout de suite.')}
    ${scan(false, '📑', 'Plusieurs pages', 'Toutes les pages ensemble = 1 seul document.')}
    <h2 class="scan-title">Ou importer depuis le téléphone</h2>
    <div class="import-row">
      <label class="btn import" for="gallery">📄 Un document<span>photo ou PDF</span></label>
      <label class="btn import" for="folder">📁 Un dossier entier<span>tous ses fichiers</span></label>
    </div>`}
    <input id="camera" type="file" accept="image/*" capture="environment" class="hidden">
    <input id="gallery" type="file" accept="image/*,application/pdf,.xlsx,.csv" multiple class="hidden">
    <input id="folder" type="file" multiple webkitdirectory class="hidden">
    <label class="type-row">Type de document
      <select id="type">${TYPES.map(([k, l]) => `<option value="${k}" ${state.type === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
    ${bankPicker()}
    <div class="card recent" style="margin-top:16px">
      <h2>Derniers envois</h2>
      <ul id="recent"><li class="muted">Chargement…</li></ul>
      ${RELAY ? `<p class="small muted" style="margin:8px 0 0">Les documents arrivent dans EasyCompta au cabinet${state.cabinet ? ` (${esc(state.cabinet)})` : ''} dès que l'ordinateur est allumé et connecté.</p>` : '<p class="small muted" style="margin:8px 0 0"><a href="/#/documents">Voir tout sur le site →</a></p>'}
    </div>`;

  const picker = root.querySelector('#company');
  if (picker) {
    autocomplete(picker, {
      source: () => state.companies.map((c) => ({ value: '', id: c.id, label: c.name, fill: c.name, hint: c.matricule_fiscal || '', search: c.activity || '' })),
      emptyList: 8,
      clearOnPick: true,
      onPick: (it) => {
        state.companyId = it.id;
        store('ec_scan_company', String(it.id));
        render();
      },
    });
  }
  root.querySelector('#type').addEventListener('change', (e) => { state.type = e.target.value; render(); });
  root.querySelector('#bank')?.addEventListener('change', (e) => {
    state.bank[state.companyId] = e.target.value;
    store(`ec_scan_bank_${state.companyId}`, e.target.value);
  });
  root.querySelectorAll('[data-scan]').forEach((b) => b.addEventListener('click', (e) => {
    state.direct = b.dataset.scan === '1';
    if (liveCamera()) openCamera();
    else if (bankAccountOrNull() === null) e.preventDefault();
  }));
  root.querySelector('#camera').addEventListener('change', async (e) => {
    const [file] = e.target.files;
    e.target.value = '';
    if (file) { await takePage(file); render(); }
  });
  for (const id of ['gallery', 'folder']) {
    root.querySelector(`#${id}`).addEventListener('change', (e) => {
      const files = [...e.target.files];
      e.target.value = '';
      importFiles(files, id === 'folder');
    });
    root.querySelector(`[for="${id}"]`)?.addEventListener('click', (e) => { if (bankAccountOrNull() === null) e.preventDefault(); });
  }
  root.querySelector('#send')?.addEventListener('click', finishDocument);
  root.querySelector('#clear')?.addEventListener('click', () => {
    if (state.pages.length > 1 && !confirm('Abandonner les pages scannées ?')) return;
    state.pages.forEach(freePage);
    state.pages = [];
    render();
  });
  root.querySelector('#retry')?.addEventListener('click', retry);
  root.querySelector('#drop')?.addEventListener('click', () => {
    if (!confirm('Supprimer les documents non envoyés ?')) return;
    state.docs.filter((d) => d.failed).forEach((d) => d.pages.forEach(freePage));
    state.docs = state.docs.filter((d) => !d.failed);
    hideStatus();
    render();
  });
  renderPages();
  loadRecent();
}

const plural = (n, word) => `${n} ${word}${n > 1 ? 's' : ''}`;
const freePage = (p) => { if (p.url) URL.revokeObjectURL(p.url); };

function renderPages() {
  const el = root.querySelector('#pages');
  if (!el) return;
  el.innerHTML = state.pages.map((p, i) => `<div class="page"><img src="${p.url}" alt="Page ${i + 1}"><span class="n">${i + 1}</span><button data-rm="${i}" aria-label="Retirer la page ${i + 1}">✕</button></div>`).join('');
  el.querySelectorAll('[data-rm]').forEach((b) => b.addEventListener('click', () => {
    state.pages.splice(Number(b.dataset.rm), 1).forEach(freePage);
    render();
  }));
}

// --- Fenêtre au milieu de l'écran : où en est l'envoi ---------------------------------
// Elle laisse passer les appuis (on peut déjà prendre la photo suivante), sauf sur ses boutons.
let statusTimer = null;
function hideStatus() {
  clearTimeout(statusTimer);
  document.getElementById('status')?.remove();
}
const ICONS = {
  wait: '<span class="spin"></span>',
  ok: '<svg width="84" height="84" viewBox="0 0 76 76"><circle cx="38" cy="38" r="30" fill="none" stroke="#02a091" stroke-width="5"/><path d="M25 39l9 9 18-19" fill="none" stroke="#02a091" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  page: '<span class="emoji">📑</span>',
  warn: '<span class="emoji">⚠️</span>',
};
function showStatus(kind, title, text = '', { progress = null, actions = [], ms = 0 } = {}) {
  let el = document.getElementById('status');
  if (el?.classList.contains('ask') && !actions.length) return; // une question attend sa réponse
  clearTimeout(statusTimer);
  if (!el) {
    el = document.createElement('div');
    el.id = 'status';
    el.innerHTML = '<div class="box" role="status" aria-live="polite"></div>';
    document.body.appendChild(el);
  }
  const box = el.firstElementChild;
  // Même étape : seuls le texte et la barre changent (l'animation ne recommence pas).
  if (el.dataset.kind !== kind || actions.length) {
    el.dataset.kind = kind;
    box.innerHTML = `<div class="icon" aria-hidden="true">${ICONS[kind]}</div><h2></h2><p></p><div class="progress" hidden><div></div></div><div class="actions"></div>`;
    actions.forEach(([label, fn, cls = '']) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.className = cls;
      b.addEventListener('click', () => { hideStatus(); fn?.(); });
      box.querySelector('.actions').append(b);
    });
  }
  el.classList.toggle('ask', actions.length > 0);
  box.querySelector('h2').textContent = title;
  box.querySelector('p').textContent = text;
  box.querySelector('.progress').hidden = progress === null;
  if (progress !== null) box.querySelector('.progress div').style.width = `${progress}%`;
  if (ms) statusTimer = setTimeout(hideStatus, ms);
}

/** Document prêt : il part dès que l'envoi précédent est fini. */
function queueDoc(pages) {
  state.docs.push({ pages, companyId: state.companyId, type: state.type, bank: bankAccountOrNull() || '' });
}

/** Une photo prise : envoyée tout de suite, ou ajoutée au document de plusieurs pages. */
async function takePage(photo) {
  const { direct } = state;
  if (!state.sending) showStatus('wait', 'Préparation de la photo…');
  try {
    const file = await compressImage(await cropped(photo));
    const page = { file, url: URL.createObjectURL(file) };
    if (cam.el) cam.el.querySelector('.cam-thumb').innerHTML = `<img src="${page.url}" alt="">`;
    if (direct) {
      queueDoc([page]);
      pump();
    } else {
      state.pages.push(page);
      if (!state.sending) showStatus('page', `Page ${state.pages.length} ajoutée`, 'Pas encore envoyée : prenez la page suivante, ou appuyez sur « Envoyer ».', { ms: 1800 });
    }
  } catch (err) {
    showStatus('warn', 'Photo non prise', err.message, { actions: [['Fermer']] });
  }
  updateCam();
}

/** Pages terminées : elles partent ensemble, comme un seul document. */
function finishDocument() {
  if (!state.pages.length || bankAccountOrNull() === null) return;
  queueDoc(state.pages);
  state.pages = [];
  pump();
  render();
  updateCam();
}

// Fichiers du téléphone : on dit ce qui va partir avant de l'envoyer.
const isImage = (f) => f.type.startsWith('image/') || /\.(jpe?g|png|webp|gif|heic|heif)$/i.test(f.name);
const accepted = (f) => !f.name.startsWith('.') && (isImage(f) || /\.(pdf|xlsx|csv)$/i.test(f.name) || f.type === 'application/pdf');
function importFiles(all, folder) {
  if (!all.length) return;
  const files = all.filter(accepted);
  const ignored = all.length - files.length;
  if (!files.length) {
    showStatus('warn', 'Aucun document', 'Seuls les photos, PDF, Excel (.xlsx) et CSV peuvent être envoyés.', { actions: [['Fermer']] });
    return;
  }
  const go = (groups) => {
    groups.forEach((g) => queueDoc(g.map((file) => ({ file, raw: true }))));
    pump();
  };
  const name = folder ? all[0].webkitRelativePath?.split('/')[0] : '';
  const info = [name ? `Dossier « ${name} »` : files.length === 1 ? files[0].name : '', ignored ? `${plural(ignored, 'fichier')} d'un autre type ne ${ignored > 1 ? 'seront' : 'sera'} pas envoyé${ignored > 1 ? 's' : ''}.` : ''].filter(Boolean).join(' — ');
  const separate = () => go(files.map((f) => [f]));
  // Plusieurs photos choisies : autant de documents, ou les pages d'un seul (50 au plus).
  const together = !folder && files.length > 1 && files.length <= 50 && files.every(isImage);
  showStatus('page', files.length > 1 ? `${files.length} ${together ? 'photos choisies' : 'documents à envoyer'}` : 'Envoyer ce document ?', info, { actions: together
    ? [[`Envoyer ${files.length} documents séparés`, separate, 'primary'], [`Envoyer 1 seul document de ${files.length} pages`, () => go([files]), 'primary'], ['Annuler']]
    : [[files.length > 1 ? `Envoyer les ${files.length} documents` : 'Envoyer', separate, 'primary'], ['Annuler']] });
}

function bankAccountOrNull() {
  const banks = state.type === 'releve_bancaire' ? state.banks[state.companyId] : null;
  const bankAccount = banks ? state.bank[state.companyId] || '' : '';
  if (banks && banks.length > 1 && !bankAccount) {
    toast('Choisissez le compte bancaire du relevé.', 'error');
    root.querySelector('#bank')?.focus();
    return null;
  }
  return bankAccount;
}

function retry() {
  state.docs.forEach((d) => { delete d.failed; });
  pump();
}

/** Envoie les documents prêts, l'un après l'autre, et le montre au milieu de l'écran. */
async function pump() {
  if (state.sending) return;
  state.sending = true;
  let sent = 0;
  let dups = 0;
  let done = 0;
  for (let doc; (doc = state.docs.find((d) => !d.failed));) {
    const show = (p) => {
      const now = done + state.docs.filter((d) => !d.failed).length; // photos prises entre-temps
      const pct = Math.min(99, Math.round(p * 100)); // 100 % : seulement quand le serveur a répondu
      showStatus('wait', now > 1 ? `Envoi en cours… ${done + 1} sur ${now}` : 'Envoi en cours…', `${pct} % — ne fermez pas cette page`, { progress: ((done + p) / now) * 100 });
    };
    show(0);
    updateCam();
    try {
      const form = new FormData();
      for (const p of doc.pages) {
        if (p.raw) { p.file = await compressImage(p.file); p.raw = false; }
        form.append('files', p.file);
      }
      form.append('type_hint', doc.type);
      if (doc.bank) form.append('bank_account', doc.bank);
      form.append('source', 'mobile');
      form.append('mode', 'single');
      if (RELAY) form.append('company_id', String(doc.companyId));
      const res = await uploadWithProgress(RELAY ? '/relay/upload' : `/companies/${doc.companyId}/documents`, form, show);
      if (res.ids?.length) { sent++; cam.sent++; } else dups++;
      doc.pages.forEach(freePage);
      state.docs = state.docs.filter((d) => d !== doc);
      done++;
    } catch (err) {
      doc.failed = err.message;
    }
  }
  state.sending = false;
  const failed = state.docs.filter((d) => d.failed);
  if (failed.length) {
    showStatus('warn', failed.length > 1 ? `${failed.length} documents pas envoyés` : 'Pas envoyé', `${failed[0].failed}${sent ? ` (${plural(sent, 'autre')} bien envoyé${sent > 1 ? 's' : ''})` : ''}`,
      { actions: [['Réessayer', retry, 'primary'], ['Plus tard']] });
  } else if (sent) {
    if (navigator.vibrate) navigator.vibrate(60);
    showStatus('ok', sent > 1 ? `${sent} documents envoyés` : 'Envoyé', dups ? `${plural(dups, 'autre')} déjà envoyé${dups > 1 ? 's' : ''} avant.` : sent > 1 ? 'Ils sont bien arrivés.' : 'Le document est bien arrivé.', { ms: 2200 });
  } else if (dups) {
    showStatus('ok', 'Déjà envoyé', 'Ce document avait déjà été envoyé : il n\'est pas compté deux fois.', { ms: 3500 });
  }
  if (!cam.el) render();
  updateCam();
}

// --- Caméra intégrée ---------------------------------------------------------------

async function openCamera() {
  if (bankAccountOrNull() === null) return;
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 3840 }, height: { ideal: 2160 } },
    });
  } catch (err) {
    state.noLiveCam = true;
    render();
    toast(err.name === 'NotAllowedError'
      ? 'Accès à la caméra refusé : autorisez-le dans le navigateur, ou appuyez de nouveau pour utiliser l\'appareil photo du téléphone.'
      : 'Caméra indisponible : appuyez de nouveau pour utiliser l\'appareil photo du téléphone.', 'error');
    return;
  }
  cam.stream = stream;
  cam.sent = 0;
  const company = state.companies.find((c) => c.id === state.companyId)?.name || '';
  const el = document.createElement('div');
  el.className = 'cam';
  el.innerHTML = `
    <video playsinline muted autoplay></video>
    <canvas class="cam-guide" aria-hidden="true"></canvas>
    <div class="cam-flash"></div>
    <div class="cam-hint" aria-live="polite"></div>
    <div class="cam-top">
      <button type="button" class="cam-x" aria-label="Fermer la caméra">✕</button>
      <div class="cam-info"><b>${esc(company)}</b><span>${state.direct ? '📷 Envoi direct' : '📑 Plusieurs pages'}</span></div>
      <span class="cam-count" aria-live="polite"></span>
      <button type="button" class="cam-crop" aria-pressed="false" title="Recadrer et redresser la feuille automatiquement">✂ Recadrage</button>
    </div>
    <div class="cam-bottom">
      <div class="cam-row">
        <div class="cam-thumb"></div>
        <button type="button" class="cam-shutter" aria-label="Prendre la photo"><span></span></button>
        <button type="button" class="cam-send" hidden></button>
      </div>
    </div>`;
  document.body.appendChild(el);
  document.body.classList.add('cam-open');
  cam.el = el;
  const video = el.querySelector('video');
  video.srcObject = stream;
  el.querySelector('.cam-x').addEventListener('click', closeCamera);
  el.querySelector('.cam-shutter').addEventListener('click', shoot);
  el.querySelector('.cam-send').addEventListener('click', finishDocument);
  el.querySelector('.cam-crop').addEventListener('click', () => {
    state.crop = !state.crop;
    store('ec_scan_crop', state.crop ? '1' : '0');
    updateCam();
  });
  cam.timer = setInterval(drawGuide, 350);
  updateCam();
}

// Cadre de la feuille détectée, dessiné sur la vidéo (affichée en « cover »).
function drawGuide() {
  const el = cam.el;
  const video = el?.querySelector('video');
  const canvas = el?.querySelector('.cam-guide');
  if (!video?.videoWidth || !canvas) return;
  const cw = canvas.clientWidth, ch = canvas.clientHeight;
  if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, cw, ch);
  const hint = el.querySelector('.cam-hint');
  if (!state.crop) { hint.textContent = ''; return; }
  const vw = video.videoWidth, vh = video.videoHeight;
  const det = detectQuad(video, vw, vh);
  if (!det || det.full) {
    hint.textContent = det?.full ? 'Feuille en plein cadre' : 'Posez la feuille sur un fond plus sombre, bien à plat';
    hint.classList.remove('ok');
    return;
  }
  const sc = Math.max(cw / vw, ch / vh);
  const ox = (cw - vw * sc) / 2, oy = (ch - vh * sc) / 2;
  ctx.beginPath();
  det.quad.forEach((p, i) => (i ? ctx.lineTo : ctx.moveTo).call(ctx, ox + p.x * sc, oy + p.y * sc));
  ctx.closePath();
  ctx.fillStyle = 'rgba(2,160,145,.18)';
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = '#2ee6d0';
  ctx.stroke();
  hint.textContent = '📄 Feuille détectée : elle sera recadrée et redressée';
  hint.classList.add('ok');
}

function closeCamera() {
  clearInterval(cam.timer);
  cam.timer = null;
  cam.stream?.getTracks().forEach((t) => t.stop());
  cam.stream = null;
  cam.el?.remove();
  cam.el = null;
  document.body.classList.remove('cam-open');
  render();
}

async function grab(video) {
  // Photo pleine résolution quand le navigateur le permet, sinon l'image de la vidéo.
  const track = cam.stream?.getVideoTracks()[0];
  if (track && 'ImageCapture' in window) {
    try {
      const blob = await new window.ImageCapture(track).takePhoto();
      if (blob?.size) return blob;
    } catch { /* image de la vidéo */ }
  }
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext('2d').drawImage(video, 0, 0);
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
}

async function shoot() {
  const el = cam.el;
  const video = el?.querySelector('video');
  if (!video?.videoWidth) return;
  el.querySelector('.cam-flash').classList.remove('on');
  void el.offsetWidth;
  el.querySelector('.cam-flash').classList.add('on');
  if (navigator.vibrate) navigator.vibrate(25);
  try {
    await takePage(new File([await grab(video)], `scan-${Date.now()}.jpg`, { type: 'image/jpeg' }));
  } catch (err) {
    showStatus('warn', 'Photo non prise', err.message, { actions: [['Fermer']] });
  }
}

function updateCam() {
  const el = cam.el;
  if (!el) return;
  const crop = el.querySelector('.cam-crop');
  crop.classList.toggle('active', state.crop);
  crop.setAttribute('aria-pressed', String(state.crop));
  el.querySelector('.cam-count').textContent = cam.sent ? `✓ ${cam.sent} envoyé${cam.sent > 1 ? 's' : ''}` : '';
  const btn = el.querySelector('.cam-send');
  btn.hidden = state.direct || !state.pages.length;
  btn.textContent = `Envoyer (${plural(state.pages.length, 'page')})`;
}

async function loadRecent() {
  clearTimeout(pollTimer);
  const list = root.querySelector('#recent');
  if (!list) return;
  if (RELAY) return loadRelayRecent(list);
  try {
    const { documents } = await api(`/companies/${state.companyId}/documents?limit=10`);
    list.innerHTML = documents.length
      ? documents.map((d) => `<li><span class="t">${esc(d.summary || d.original_name)}<br><span class="small muted">${fmtDateTime(d.created_at)}</span></span>${badge(d.status)}</li>`).join('')
      : '<li class="muted">Rien pour l\'instant. Scannez votre premier document !</li>';
    if (documents.some((d) => d.status === 'pending' || d.status === 'processing')) {
      pollTimer = setTimeout(loadRecent, 4000);
    }
  } catch (err) {
    if (err.status === 401) return renderLogin();
    list.innerHTML = `<li class="muted">${esc(err.message)}</li>`;
  }
}

// Relais : « en route » jusqu'à la récupération par l'installation du cabinet.
async function loadRelayRecent(list) {
  try {
    const { items } = await api('/relay/sent');
    list.innerHTML = items.length
      ? items.map((d) => `<li><span class="t">${esc(d.original_name)}<br><span class="small muted">${fmtDateTime(d.created_at)}${d.company ? ` · ${esc(d.company)}` : ''}</span></span>${d.fetched_at ? '<span class="badge done">Reçu au cabinet</span>' : '<span class="badge pending">En route</span>'}</li>`).join('')
      : '<li class="muted">Rien pour l\'instant. Scannez votre premier document !</li>';
    if (items.some((d) => !d.fetched_at)) pollTimer = setTimeout(loadRecent, 10000);
  } catch (err) {
    if (err.status === 401) return renderRelayOff(err.message);
    list.innerHTML = `<li class="muted">${esc(err.message)}</li>`;
  }
}

boot();
