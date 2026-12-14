import { api, esc, badge, toast, compressImage, uploadWithProgress, fmtDateTime, logo, autocomplete } from './common.js';

const root = document.getElementById('root');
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

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

function store(key, value) {
  try { if (value === undefined) return localStorage.getItem(key); localStorage.setItem(key, value); } catch { return null; }
  return null;
}

async function boot() {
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
      <label class="btn shoot" for="camera" style="margin:0">
        <span class="big" aria-hidden="true">📷</span>
        ${state.pages.length ? `Ajouter une page (document ${state.docs.length + 1})` : state.docs.length ? 'Scanner le document suivant' : 'Scanner un document'}
        <span class="small" style="font-weight:400">facture, ticket, relevé bancaire…</span>
      </label>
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
      <p class="small muted" style="margin:8px 0 0"><a href="/#/documents">Voir tout sur le site →</a></p>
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
  root.querySelector('#camera').addEventListener('change', (e) => addFiles(e.target.files));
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
  root.querySelector('#send').addEventListener('click', send);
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
      const file = await compressImage(f);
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

async function send() {
  const docs = pendingDocs();
  if (state.sending || !docs.length) return;
  const banks = state.type === 'releve_bancaire' ? state.banks[state.companyId] : null;
  const bankAccount = banks ? state.bank[state.companyId] || '' : '';
  if (banks && banks.length > 1 && !bankAccount) {
    toast('Choisissez le compte bancaire du relevé.', 'error');
    root.querySelector('#bank')?.focus();
    return;
  }
  state.sending = true;
  const btn = root.querySelector('#send');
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
    try {
      const res = await uploadWithProgress(`/companies/${state.companyId}/documents`, form, (p) => {
        const bar = root.querySelector('#bar');
        if (bar) bar.style.width = `${Math.round(((i + p) / docs.length) * 100)}%`;
      });
      if (res.ids?.length) sent++; else dups++;
      docs[i].forEach((p) => p.url && URL.revokeObjectURL(p.url));
    } catch (err) {
      failed.push(docs[i]);
      toast(`Document ${i + 1} : ${err.message}`, 'error');
    }
  }
  // Les documents envoyés (ou déjà importés) quittent la file ; ceux en erreur restent pour un nouvel essai.
  state.pages = [];
  state.docs = failed;
  state.sending = false;
  if (sent) {
    if (navigator.vibrate) navigator.vibrate(60);
    showSuccess(sent);
  }
  if (dups) toast(dups > 1 ? `${dups} documents avaient déjà été importés` : 'Un document avait déjà été importé : il n\'est pas envoyé deux fois.', 'error');
  render();
}

async function loadRecent() {
  clearTimeout(pollTimer);
  const list = root.querySelector('#recent');
  if (!list) return;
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
