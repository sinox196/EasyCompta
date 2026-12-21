import { api, esc, badge, toast, compressImage, uploadWithProgress, fmtDateTime, logo, autocomplete } from './common.js';
import { autoCrop, detectQuad } from './docscan.js';

const root = document.getElementById('root');
// /relais : téléphone d'un cabinet qui a installé EasyCompta chez lui. Les scans passent
// par le relais de l'éditeur et l'installation du cabinet les récupère.
const RELAY = location.pathname.startsWith('/relais');
// pages : document en cours de scan ; docs : documents terminés, prêts à envoyer.
const state = { companies: [], companyId: null, type: 'auto', pages: [], docs: [], galleryMode: 'separate', sending: false, banks: {}, bank: {} };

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
// Envoi direct : chaque photo part tout de suite comme un document (sinon : pages d'un même document).
state.direct = store('ec_scan_direct') !== '0';
// Caméra intégrée à la page (pas d'écran « Utiliser la photo » du téléphone).
const cam = { el: null, stream: null, sent: 0, busy: 0, timer: null };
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
  state.companies = companies;
  const saved = Number(store('ec_scan_company'));
  state.companyId = companies.find((c) => c.id === saved)?.id || companies[0]?.id || null;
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
  ['auto', 'Auto'],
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
  root.innerHTML = `
    <div class="scan-top">
      ${logo('', true)}
      <div class="scan-company">
        <b>${esc(state.companies.find((c) => c.id === state.companyId)?.name || '')}</b>
        ${state.companies.length > 1 ? '<input type="search" id="company" placeholder="🔍 Changer de client…" aria-label="Rechercher un dossier client">' : ''}
      </div>
    </div>
    <div class="chips" role="radiogroup" aria-label="Type de document">
      ${TYPES.map(([k, l]) => `<button role="radio" aria-checked="${state.type === k}" class="${state.type === k ? 'active' : ''}" data-type="${k}">${l}</button>`).join('')}
    </div>
    ${bankPicker()}
    <div style="margin-top:12px">
      <${liveCamera() ? 'button type="button" id="shoot"' : 'label for="camera"'} class="btn shoot" style="margin:0">
        <span class="big" aria-hidden="true">📷</span>
        ${state.pages.length ? `Ajouter une page (document ${state.docs.length + 1})` : state.docs.length ? 'Scanner le document suivant' : 'Scanner un document'}
        <span class="small" style="font-weight:400">${state.direct ? 'chaque photo est envoyée tout de suite' : 'facture, ticket, relevé bancaire…'}</span>
      </${liveCamera() ? 'button' : 'label'}>
      <div class="chips gmode" role="radiogroup" aria-label="Mode de scan">
        <button class="small ${state.direct ? 'active' : ''}" data-direct="1">⚡ Envoi direct : 1 photo = 1 document</button>
        <button class="small ${state.direct ? '' : 'active'}" data-direct="0">📑 Plusieurs pages</button>
      </div>
      <input id="camera" type="file" accept="image/*" capture="environment" class="hidden">
      <div class="row" style="margin-top:8px;justify-content:center">
        <label class="btn gallery-btn" for="gallery">🖼 Importer depuis la galerie / PDF</label>
        <input id="gallery" type="file" accept="image/*,application/pdf,.xlsx,.csv" multiple class="hidden">
      </div>
      <div class="chips gmode" role="radiogroup" aria-label="Photos de la galerie">
        <button class="small ${state.galleryMode === 'separate' ? 'active' : ''}" data-gmode="separate">1 photo = 1 document</button>
        <button class="small ${state.galleryMode === 'single' ? 'active' : ''}" data-gmode="single">Toutes = 1 document</button>
      </div>
    </div>
    <div class="pages" id="pages"></div>
    ${state.pages.length ? `<button class="next-doc" id="next-doc">✓ Document terminé — scanner le suivant</button>` : ''}
    <p class="small muted" id="hint" style="margin-top:8px"></p>
    <div id="queue"></div>
    <div class="card recent" style="margin-top:16px">
      <h2>Derniers envois</h2>
      <ul id="recent"><li class="muted">Chargement…</li></ul>
      ${RELAY ? `<p class="small muted" style="margin:8px 0 0">Les documents arrivent dans EasyCompta au cabinet${state.cabinet ? ` (${esc(state.cabinet)})` : ''} dès que l'ordinateur est allumé et connecté.</p>` : '<p class="small muted" style="margin:8px 0 0"><a href="/#/documents">Voir tout sur le site →</a></p>'}
    </div>
    <div class="sendbar ${state.pages.length || state.docs.length ? '' : 'hidden'}" id="sendbar">
      <div class="inner">
        <button id="clear">Annuler</button>
        <button class="primary" id="send">${sendLabel()}</button>
      </div>
      <div class="inner"><div class="progress" style="flex:1"><div id="bar"></div></div></div>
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
  root.querySelectorAll('[data-type]').forEach((b) => b.addEventListener('click', () => { state.type = b.dataset.type; render(); }));
  root.querySelector('#bank')?.addEventListener('change', (e) => {
    state.bank[state.companyId] = e.target.value;
    store(`ec_scan_bank_${state.companyId}`, e.target.value);
  });
  root.querySelector('#camera').addEventListener('change', (e) => {
    if (state.direct) shotsToDocs(e.target.files);
    else addFiles(e.target.files);
    e.target.value = '';
  });
  root.querySelector('#shoot')?.addEventListener('click', openCamera);
  root.querySelectorAll('[data-direct]').forEach((b) => b.addEventListener('click', () => {
    state.direct = b.dataset.direct === '1';
    store('ec_scan_direct', state.direct ? '1' : '0');
    render();
  }));
  root.querySelector('#gallery').addEventListener('change', (e) => addFiles(e.target.files, true));
  root.querySelector('#clear').addEventListener('click', () => {
    if ((state.docs.length || state.pages.length > 1) && !confirm('Abandonner les documents scannés ?')) return;
    [...state.pages, ...state.docs.flat()].forEach((p) => p.url && URL.revokeObjectURL(p.url));
    state.pages = [];
    state.docs = [];
    render();
  });
  root.querySelectorAll('[data-gmode]').forEach((b) => b.addEventListener('click', () => { state.galleryMode = b.dataset.gmode; render(); }));
  root.querySelector('#next-doc')?.addEventListener('click', finishDocument);
  root.querySelector('#send').addEventListener('click', () => {
    state.docs.forEach((d) => { delete d.failed; });
    send();
  });
  renderPages();
  loadRecent();
}

// Documents à envoyer = documents terminés + celui en cours de scan.
function pendingDocs() {
  return state.pages.length ? [...state.docs, state.pages] : state.docs;
}
function sendLabel() {
  const docs = pendingDocs();
  if (docs.length > 1) return `Envoyer les ${docs.length} documents`;
  const n = docs[0]?.length || 0;
  return `Envoyer (${n} page${n > 1 ? 's' : ''})`;
}

function finishDocument() {
  if (!state.pages.length) return;
  state.docs.push(state.pages);
  state.pages = [];
  if (navigator.vibrate) navigator.vibrate(30);
  render();
}

function thumb(p, i, rm) {
  return `<div class="page">${p.url ? `<img src="${p.url}" alt="Page ${i + 1}">` : `<span>${/\.(xlsx|csv)$/i.test(p.file?.name || '') ? '📊 Excel' : '📄 PDF'}</span>`}<span class="n">${i + 1}</span>${rm ? `<button ${rm} aria-label="Retirer">✕</button>` : ''}</div>`;
}

function renderPages() {
  const el = root.querySelector('#pages');
  el.innerHTML = state.pages.map((p, i) => thumb(p, i, `data-rm="${i}"`)).join('');
  el.querySelectorAll('[data-rm]').forEach((b) => b.addEventListener('click', () => {
    const [p] = state.pages.splice(Number(b.dataset.rm), 1);
    if (p.url) URL.revokeObjectURL(p.url);
    render();
  }));
  root.querySelector('#hint').textContent = state.pages.length
    ? 'Plusieurs factures dans ces photos ? Pas de souci : l\'IA les sépare automatiquement. Vous pouvez aussi appuyer sur « Document terminé » entre deux documents.'
    : '';
  const queue = root.querySelector('#queue');
  queue.innerHTML = state.docs.length ? `<div class="card queue-card"><h2>Prêts à envoyer (${state.docs.length})</h2>
    ${state.docs.map((d, i) => `<div class="queue-doc"><div class="queue-head"><b>Document ${i + 1}</b><span class="muted small">${d.length} page${d.length > 1 ? 's' : ''}</span><span class="spacer"></span><button class="ghost small" data-rmdoc="${i}" aria-label="Retirer le document">✕</button></div>
      <div class="pages mini">${d.map((p, j) => thumb(p, j)).join('')}</div></div>`).join('')}</div>` : '';
  queue.querySelectorAll('[data-rmdoc]').forEach((b) => b.addEventListener('click', () => {
    const [d] = state.docs.splice(Number(b.dataset.rmdoc), 1);
    d.forEach((p) => p.url && URL.revokeObjectURL(p.url));
    render();
  }));
}

async function addFiles(fileList, fromGallery = false) {
  const prepared = [];
  for (const f of [...fileList]) {
    try {
      const file = await compressImage(fromGallery ? f : await cropped(f));
      prepared.push({ file, url: file.type.startsWith('image/') ? URL.createObjectURL(file) : null });
    } catch (err) {
      toast(`${f.name} : ${err.message}`, 'error');
    }
  }
  // Galerie : chaque photo devient un document (sauf choix « pages d'un document »).
  // Un PDF est toujours un document complet.
  for (const p of prepared) {
    // PDF et tableurs : toujours un document complet à eux seuls.
    const isPdf = p.file.type === 'application/pdf' || /\.(xlsx|csv)$/i.test(p.file.name);
    if (fromGallery && (isPdf || state.galleryMode === 'separate')) {
      if (state.pages.length) { state.docs.push(state.pages); state.pages = []; }
      state.docs.push([p]);
    } else {
      state.pages.push(p);
    }
  }
  render();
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

// Envoi direct : les documents prêts partent dès que l'envoi précédent est fini.
function pump() {
  if (state.sending) return;
  const ready = state.docs.filter((d) => !d.failed);
  if (ready.length) send({ docs: ready, quiet: Boolean(cam.el) });
}

async function send({ docs = pendingDocs(), quiet = false } = {}) {
  if (state.sending || !docs.length) return;
  const bankAccount = bankAccountOrNull();
  if (bankAccount === null) return;
  const pagesSent = docs.includes(state.pages) ? state.pages : null;
  state.sending = true;
  const btn = root.querySelector('#send') || document.createElement('button');
  btn.disabled = true;
  let sent = 0, dups = 0;
  const failed = [];
  for (let i = 0; i < docs.length; i++) {
    btn.textContent = docs.length > 1 ? `Envoi ${i + 1}/${docs.length}…` : 'Envoi…';
    const form = new FormData();
    docs[i].forEach((p) => form.append('files', p.file));
    form.append('type_hint', state.type);
    if (bankAccount) form.append('bank_account', bankAccount);
    form.append('source', 'mobile');
    form.append('mode', 'single');
    if (RELAY) form.append('company_id', String(state.companyId));
    try {
      const res = await uploadWithProgress(RELAY ? '/relay/upload' : `/companies/${state.companyId}/documents`, form, (p) => {
        const bar = root.querySelector('#bar');
        if (bar) bar.style.width = `${Math.round(((i + p) / docs.length) * 100)}%`;
      });
      if (res.ids?.length) sent++; else dups++;
      docs[i].forEach((p) => p.url && URL.revokeObjectURL(p.url));
      cam.sent += res.ids?.length ? 1 : 0;
    } catch (err) {
      docs[i].failed = true;
      failed.push(docs[i]);
      toast(`Document ${i + 1} : ${err.message}`, 'error');
    }
    updateCam();
  }
  // Les documents envoyés (ou déjà importés) quittent la file ; ceux en erreur restent pour un
  // nouvel essai (bouton Envoyer), ceux scannés pendant l'envoi partent ensuite.
  if (pagesSent && state.pages === pagesSent) state.pages = [];
  state.docs = state.docs.filter((d) => !docs.includes(d) || failed.includes(d));
  state.sending = false;
  if (sent) {
    if (navigator.vibrate) navigator.vibrate(60);
    if (!quiet) showSuccess(sent);
  }
  if (dups) toast(dups > 1 ? `${dups} documents avaient déjà été importés` : 'Un document avait déjà été importé : il n\'est pas envoyé deux fois.', 'error');
  render();
  updateCam();
  if (state.direct) pump();
}

// Photos prises (caméra intégrée ou appareil photo du téléphone) en envoi direct :
// chacune devient un document et part aussitôt.
async function shotsToDocs(files) {
  if (bankAccountOrNull() === null) return;
  for (const f of [...files]) {
    try {
      const file = await compressImage(await cropped(f));
      state.docs.push([{ file, url: URL.createObjectURL(file) }]);
    } catch (err) {
      toast(`${f.name} : ${err.message}`, 'error');
    }
  }
  render();
  pump();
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
      ? 'Accès à la caméra refusé : autorisez-le dans le navigateur, ou utilisez « Scanner un document » (appareil photo du téléphone).'
      : 'Caméra indisponible : « Scanner un document » ouvre l\'appareil photo du téléphone.', 'error');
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
      <div class="cam-info"><b>${esc(company)}</b><span>${esc(TYPES.find(([k]) => k === state.type)?.[1] || '')}</span></div>
      <span class="cam-count" aria-live="polite"></span>
      <button type="button" class="cam-crop" aria-pressed="false" title="Recadrer et redresser la feuille automatiquement">✂ Recadrage</button>
    </div>
    <div class="cam-bottom">
      <div class="cam-modes" role="radiogroup" aria-label="Mode de scan">
        <button type="button" data-cmode="1">⚡ Envoi direct</button>
        <button type="button" data-cmode="0">📑 Plusieurs pages</button>
      </div>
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
  el.querySelectorAll('[data-cmode]').forEach((b) => b.addEventListener('click', () => {
    state.direct = b.dataset.cmode === '1';
    store('ec_scan_direct', state.direct ? '1' : '0');
    // Passage en envoi direct : les pages déjà prises partent comme un document.
    if (state.direct && state.pages.length) finishCamDocument();
    updateCam();
  }));
  el.querySelector('.cam-send').addEventListener('click', finishCamDocument);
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

function finishCamDocument() {
  if (!state.pages.length) return;
  state.docs.push(state.pages);
  state.pages = [];
  pump();
  updateCam();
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
  cam.busy++;
  updateCam();
  try {
    const blob = await grab(video);
    const file = await compressImage(await cropped(new File([blob], `scan-${Date.now()}.jpg`, { type: 'image/jpeg' })));
    const page = { file, url: URL.createObjectURL(file) };
    if (state.direct) state.docs.push([page]);
    else state.pages.push(page);
    if (cam.el) cam.el.querySelector('.cam-thumb').innerHTML = `<img src="${page.url}" alt="">`;
  } catch (err) {
    toast(`Photo : ${err.message}`, 'error');
  } finally {
    cam.busy--;
  }
  if (state.direct) pump();
  updateCam();
}

function updateCam() {
  const el = cam.el;
  if (!el) return;
  el.querySelectorAll('[data-cmode]').forEach((b) => b.classList.toggle('active', (b.dataset.cmode === '1') === state.direct));
  const crop = el.querySelector('.cam-crop');
  crop.classList.toggle('active', state.crop);
  crop.setAttribute('aria-pressed', String(state.crop));
  const waiting = state.docs.filter((d) => !d.failed).length + cam.busy;
  const failed = state.docs.filter((d) => d.failed).length;
  el.querySelector('.cam-count').textContent = [
    cam.sent ? `✓ ${cam.sent} envoyé${cam.sent > 1 ? 's' : ''}` : '',
    waiting ? `⏳ ${waiting} en cours` : '',
    failed ? `⚠ ${failed} en erreur` : '',
  ].filter(Boolean).join(' · ');
  const btn = el.querySelector('.cam-send');
  btn.hidden = state.direct || !state.pages.length;
  btn.textContent = `Envoyer (${state.pages.length} page${state.pages.length > 1 ? 's' : ''})`;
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

// Confirmation animée après l'envoi.
function showSuccess(count = 1) {
  const el = document.createElement('div');
  el.className = 'success';
  el.innerHTML = `<div class="box">
    <svg width="76" height="76" viewBox="0 0 76 76" aria-hidden="true"><circle cx="38" cy="38" r="30" fill="none" stroke="#02a091" stroke-width="5"/>
      <path d="M25 39l9 9 18-19" fill="none" stroke="#02a091" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/></svg>
    <h2 style="margin:10px 0 4px">${count > 1 ? `${count} documents envoyés !` : 'Envoyé !'}</h2><p class="muted" style="margin:0">L'IA s'occupe de la saisie.</p></div>`;
  document.body.appendChild(el);
  el.addEventListener('click', () => el.remove());
  setTimeout(() => el.remove(), 1800);
}

boot();
