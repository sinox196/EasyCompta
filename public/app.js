import { filterEntries, filterBalance, filterLedger, totals } from './books.js';
import { entryChanges, millimes } from './changes.js';
import { amountText, bindGrid } from './grid.js';
import { portfolioModes, portfolioToolbar, portfolioView, cardProgress } from './portfolio.js';
import { createDesk, deskHeader, applyTheme } from './desk.js';
import { icon, invoicePreview } from './interface.js';
import { plans, planOf, demoPlan } from './packs.js';
import { api, esc, money, fmtDate, fmtDateTime, badge, toast, compressImage, uploadWithProgress, DOC_TYPE_LABELS, docBadge, docStatusText, logo, countUp, downloadExcel, downloadReport, autocomplete } from './common.js';

const root = document.getElementById('root');
const state = { user: null, companies: [], companyId: null, plan: null, year: new Date().getFullYear() };
// Mode intégré : l'application affichée dans le panneau « à côté » d'un autre
// dossier (?embed=1&company=ID). Pas de barre latérale, le dossier est imposé.
const embedParams = new URLSearchParams(location.search);
state.embed = embedParams.get('embed') === '1';
// EasyCompta déjà ouvert sur ce navigateur avant cette page (voir showNews).
const usedBefore = (() => { try { return Object.keys(localStorage).some((k) => k.startsWith('ec_')); } catch { return false; } })();
let pollTimer = null;
let desk;
const tabFrame = window.frameElement?.classList.contains('desk-frame') ? window.frameElement : null;
if (tabFrame) tabFrame.dataset.started = '1'; // programme chargé (voir desk.js)
const emitTab = (name, detail) => tabFrame?.dispatchEvent(new CustomEvent('ec-' + name, { detail }));
const theme = () => applyTheme(store('ec_theme') || 'auto');
theme();
const frameLifetime = new AbortController();
window.addEventListener('pagehide', () => frameLifetime.abort(), { once: true });
window.frameElement?.addEventListener('ec-theme', theme, { signal: frameLifetime.signal });
window.addEventListener('keydown', (event) => {
  if (!state.user || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k') return;
  event.preventDefault();
  if (tabFrame) emitTab('search');
  else desk?.palette();
});
if (tabFrame) {
  document.addEventListener('pointerdown', () => emitTab('content'));
  document.addEventListener('input', (e) => {
    if (!e.target.closest('.entry-modal') && e.target.closest('.entry-card, .modal, .decl-form')) e.target.dataset.unsaved = 'true';
  });
}


function store(key, value) {
  try { if (value === undefined) return localStorage.getItem(key); localStorage.setItem(key, value); } catch { return null; }
  return null;
}

const company = () => state.companies.find((c) => c.id === state.companyId);
const isLocal = () => state.config?.mode === 'local';
const localLicense = () => state.config?.license || {};

// --- Démarrage -----------------------------------------------------------------

async function boot() {
  if (location.pathname === '/invite') return renderInvite(new URLSearchParams(location.search).get('token'));
  if (location.pathname === '/reset') return renderReset(new URLSearchParams(location.search).get('token'));
  if (location.pathname === '/support') return renderSupport();
  if (location.pathname === '/recuperation') return renderRecovery(new URLSearchParams(location.search).get('t'));
  if (location.pathname === '/licences') return renderLicences();
  // Version installée au cabinet : mode et état de la licence.
  state.config = await api('/config').catch(() => ({ mode: 'cloud' }));
  try {
    const { user } = await api('/auth/me');
    state.user = user;
    await loadCompanies();
    renderShell();
    emitTab('ready');
    if (tabFrame) {
      const month = embedParams.get('month');
      const monthly = /^\d{4}-(0[1-9]|1[0-2])$/.test(month) && Number(month.slice(0,4)) === state.year;
      if (monthly) {
        selectDeclMonth(month);
        Object.assign(period, { preset: 'custom', from: month + '-01', to: month + '-' + daysIn(month),
          journal: ({ bank: 'BQ', saisie: 'saisie' })[embedParams.get('action')] || '' });
      } else {
        Object.assign(period, { preset: 'year', from: `${state.year}-01-01`, to: `${state.year}-12-31` });
      }
      const status = embedParams.get('status');
      if (['review', 'error', 'pending', 'done', 'processing', 'todo', 'done_agent', 'done_ia'].includes(status)) docFilter = status;
    }
    await route();
    if (tabFrame) {
      const buttons = { entry: '#new-entry', client: '#new-client', import: '#choose-files' };
      const action = embedParams.get('action');
      const button = main()?.querySelector(buttons[action] || '.no-action');
      if (action === 'import') button?.focus();
      else button?.click();
      tabFrame.addEventListener('ec-active', () => {
        if (document.querySelector('.modal-backdrop, .inline-grid')) return;
        const page = pageKey(location.hash);
        if (['clients','dossiers'].includes(page)) softRefresh(viewClients, routeSeq);
        else if (page === 'declaration') selectDeclMonth(declMonth);
        else if (page === 'dashboard') softRefresh(viewDashboard, routeSeq);
      }, { signal: frameLifetime.signal });
    }
  } catch (err) {
    if (err.status === 401) return renderAuth();
    root.innerHTML = '<div class="card" role="alert">Chargement impossible. <button>Réessayer</button></div>';
    root.querySelector('button').onclick = () => location.reload();
    emitTab('ready');
  }
}

async function loadCompanies() {
  const { companies } = await api('/companies');
  state.companies = companies;
  state.year = (tabFrame && Number(embedParams.get('year'))) || Number(store('ec_year')) || state.year;
  const saved = state.embed || tabFrame ? Number(embedParams.get('company')) : Number(store('ec_company'));
  state.companyId = companies.find((c) => c.id === saved)?.id || (state.embed || (tabFrame && saved) ? null : companies[0]?.id) || null;
}

// Plan comptable : journaux et types (communs) + comptes de la société courante.
async function loadPlan(force = false) {
  if (!state.plan) state.plan = await api('/plan-comptable');
  if (state.companyId && !isClient() && (force || state.accountsFor !== state.companyId)) {
    const { accounts } = await api(`/companies/${state.companyId}/accounts`);
    state.accountList = accounts;
    state.plan.accounts = Object.fromEntries(accounts.map((a) => [a.code, a.label]));
    state.accountsFor = state.companyId;
    state.tiers = null;
  }
  return state.plan;
}

// Sources des suggestions (dès 2 caractères).
function accountItems(detailOnly = true) {
  return (state.accountList || [])
    .filter((a) => !detailOnly || a.nature !== 'R')
    .map((a) => ({ value: a.code, label: a.label, hint: a.auxiliary ? (a.code.startsWith('411') ? 'client' : 'fournisseur') : a.nature === 'R' ? 'regroupement' : '' }));
}
async function loadTiers() {
  if (!state.tiers && state.companyId) state.tiers = (await api(`/companies/${state.companyId}/tiers`)).tiers;
  return state.tiers || [];
}
function tiersItems() {
  return (state.tiers || []).map((t) => ({ value: '', label: t, hint: 'tiers', fill: t }));
}

// Champs « compte » des éditeurs d'écritures : suggestions + intitulé mis à jour.
// Échap dans un champ compte modifié (pas encore enregistré) : on revient à l'ancien compte
// (celui d'avant la saisie en cours, sinon celui enregistré) au lieu de fermer la fenêtre.
function bindAccountRevert(inp, after) {
  let atFocus = inp.value;
  inp.addEventListener('focus', () => { atFocus = inp.value; });
  inp.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const back = inp.value !== atFocus ? atFocus : inp.defaultValue;
    if (back === inp.value) return;
    e.stopPropagation();
    e.preventDefault();
    inp.value = back;
    atFocus = back;
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    inp.dispatchEvent(new Event('change', { bubbles: true }));
    after?.();
  });
}

function bindAccountAC(scope) {
  scope.querySelectorAll('input[name=account]').forEach((inp) => bindAccountRevert(inp, () => { const tr = inp.closest('tr'); if (tr?.querySelector('.acc-label')) setAccLabel(tr); }));
  scope.querySelectorAll('input[name=account]').forEach((inp) => autocomplete(inp, {
    source: () => accountItems(true),
    onPick: () => {
      const tr = inp.closest('tr');
      if (tr) setAccLabel(tr);
      tr?.querySelector('[name=label]')?.focus();
    },
  }));
}

// Champ « intitulé du compte » au-dessus du libellé d'une ligne d'écriture. Compte connu :
// son intitulé du plan (modifiable : il sera renommé dans le plan). Compte inconnu :
// champ vide à remplir pour créer le compte dans le plan comptable.
function accLabelInput(l = {}) {
  const code = String(l.account || '').trim();
  const known = state.plan?.accounts?.[code];
  const value = l.account_label || known || '';
  return `<input class="acc-label" name="account_label" value="${esc(value)}" placeholder="${code && !known ? `Nouveau compte ${esc(code)} : son intitulé` : 'Intitulé du compte'}" aria-label="Intitulé du compte dans le plan comptable" title="Intitulé du compte dans le plan comptable (modifiable)">`;
}
function setAccLabel(tr) {
  const code = tr.querySelector('[name=account]').value.trim();
  const inp = tr.querySelector('.acc-label');
  if (!inp) return;
  const known = state.plan?.accounts?.[code];
  inp.value = known || '';
  inp.placeholder = code && !known ? `Nouveau compte ${code} : son intitulé` : 'Intitulé du compte';
  markAccLabel(tr);
}
function markAccLabel(tr) {
  const code = tr.querySelector('[name=account]').value.trim();
  const inp = tr.querySelector('.acc-label');
  const known = state.plan?.accounts?.[code];
  tr.classList.toggle('new-account', Boolean(code) && !known && /^\d{4,}$/.test(code));
  tr.classList.toggle('renamed-account', Boolean(known) && inp.value.trim() !== '' && inp.value.trim() !== known);
}
// Avant d'enregistrer : un compte inconnu avec son intitulé sera ajouté au plan
// comptable -> on demande confirmation (faute de frappe sur le numéro, etc.).
function confirmNewAccounts(lines) {
  const fresh = new Map();
  for (const l of lines) {
    const code = String(l.account || '').trim();
    const label = String(l.account_label || '').trim();
    if (code && label && /^[1-7]\d{3,9}$/.test(code) && !state.plan?.accounts?.[code]) fresh.set(code, label);
  }
  if (!fresh.size) return true;
  const list = [...fresh].map(([c, l]) => `   ${c} — ${l}`).join('\n');
  return confirm(`${fresh.size > 1 ? `Ajouter ces ${fresh.size} nouveaux comptes` : 'Ajouter ce nouveau compte'} au plan comptable ?\n\n${list}\n\nVérifiez le numéro : il servira pour toutes les écritures.`);
}
// Après un enregistrement : comptes créés ou renommés -> plan rechargé.
async function afterAccountsSync(r) {
  const a = r?.accounts;
  if (!a || (!a.created?.length && !a.renamed?.length)) return;
  await loadPlan(true);
  const parts = [];
  if (a.created.length) parts.push(`compte${a.created.length > 1 ? 's' : ''} ${a.created.join(', ')} ajouté${a.created.length > 1 ? 's' : ''} au plan comptable`);
  if (a.renamed.length) parts.push(`intitulé${a.renamed.length > 1 ? 's' : ''} du plan mis à jour (${a.renamed.join(', ')})`);
  toast(parts.join(' ; '));
}

// Écriture validée par une personne (bouton « Enregistrer et valider », saisie
// manuelle, « Tout valider ») : affichée en vert. Validée seule par l'IA : neutre.
function isHumanValidated(e) {
  return e.status === 'validated' && Boolean(e.validated_by || (!e.document_id && e.opening !== 'auto'));
}
function entryBadge(e) {
  if (isHumanValidated(e)) {
    const who = e.validated_by_name ? ` · ${esc(e.validated_by_name.split('@')[0])}` : '';
    return `<span class="badge human" title="Validée par ${esc(e.validated_by_name || 'le cabinet')}${e.validated_at ? ` le ${fmtDateTime(e.validated_at)}` : ''}">Validée ✓${who}</span>`;
  }
  if (e.status === 'validated' && e.opening === 'auto') return '<span class="badge auto" title="À-nouveaux calculés automatiquement">Auto</span>';
  if (e.status === 'validated') return `<span class="badge auto" title="${esc(e.agent_note || 'Validée automatiquement par l\'IA, pas encore revue')}">Auto (agent)</span>`;
  return badge(e.status);
}

window.addEventListener('hashchange', () => state.user && route());

// --- Authentification ----------------------------------------------------------

// Pas d'inscription libre : le compte administrateur est créé par l'éditeur (fichier licence
// ou page /licences), les autres par l'administrateur du cabinet.
function renderAuth() {
  if (tabFrame) return emitTab('logout');
  desk = null;
  state.user = null;
  document.body.classList.remove('peek-open', 'compact-nav');
  if (state.embed) {
    root.innerHTML = '<p class="muted" style="padding:20px">Session expirée : rechargez la page.</p>';
    return;
  }
  root.innerHTML = `
  <div class="auth-wrap sign-in">
    <section class="auth-hero">
      ${logo('', true)}
      <div class="intro-copy">
        <h1>De la facture<br><em>à l’écriture.</em></h1>
        <p>Scannez vos pièces. EasyCompta prépare les écritures selon le plan comptable tunisien. Vous gardez la main sur la validation.</p>
      </div>
      ${invoicePreview()}
    </section>
    <main class="auth-side">
      <div class="auth-card">
        ${logo()}
        <h2>Connexion</h2>
        <p class="muted">${isLocal() ? 'Utilisez les identifiants de votre licence ou ceux fournis par votre cabinet.' : 'Accédez à votre espace EasyCompta.'}</p>
        <form id="auth-form">
          <div class="field"><label for="f-email">Adresse e-mail</label>
            <div class="input-icon">${icon('mail')}<input id="f-email" name="email" type="email" placeholder="vous@cabinet.tn" autocomplete="email" required></div>
          </div>
          <div class="field">
            <div class="pass-line"><label for="f-pass">Mot de passe</label><a href="#" id="forgot-link">Mot de passe oublié ?</a></div>
            <div class="input-icon">${icon('lock')}<input id="f-pass" name="password" type="password" placeholder="Votre mot de passe" minlength="8" autocomplete="current-password" required>
              <button type="button" class="ghost" id="show-pass" aria-label="Afficher le mot de passe">${icon('eye')}</button>
            </div>
          </div>
          <div id="auth-error" class="alert error hidden" role="alert"></div>
          <button class="primary" type="submit">Se connecter ${icon('arrow')}</button>
        </form>
        <p class="account-tip">Besoin d’un accès ? Contactez l’administrateur de votre cabinet${isLocal() ? '' : ' ou l’éditeur d’EasyCompta'}.${isLocal() ? '' : '<br><a href="/decouvrir">Découvrir EasyCompta et essayer la démo ↗</a>'}</p>
      </div>
    </main>
  </div>`;
  // Lien envoyé à un collaborateur (/connexion?email=…) : il ne reste que son mot de passe.
  const linkEmail = new URLSearchParams(location.search).get('email') || '';
  if (linkEmail) {
    root.querySelector('#f-email').value = linkEmail;
    root.querySelector('#f-pass').focus();
  }
  root.querySelector('#show-pass').addEventListener('click', (event) => {
    const input = root.querySelector('#f-pass');
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    event.currentTarget.setAttribute('aria-label', show ? 'Masquer le mot de passe' : 'Afficher le mot de passe');
    event.currentTarget.innerHTML = icon(show ? 'hidden' : 'eye');
  });
  root.querySelector('#forgot-link')?.addEventListener('click', (e) => { e.preventDefault(); renderForgot(root.querySelector('#f-email').value); });
  root.querySelector('#auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(e.target));
    const errBox = root.querySelector('#auth-error');
    try {
      await api('/auth/login', { method: 'POST', body });
      if (linkEmail) history.replaceState(null, '', '/');
      boot();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.classList.remove('hidden');
    }
  });
}

// Mot de passe oublié : lien par e-mail, ou à demander à l'administrateur du cabinet.
function authPage(inner) {
  root.innerHTML = `
  <div class="auth-wrap">
    <section class="auth-hero">
      <div class="blob b1"></div><div class="blob b2"></div><div class="blob b3"></div>
      ${logo('', true)}
      <h1>Mot de passe oublié ?</h1>
      <p class="lead">Choisissez-en un nouveau en quelques secondes : vos dossiers et votre travail ne changent pas.</p>
    </section>
    <div class="auth-side"><div class="card auth-card">
      <div style="text-align:center">${logo()}</div>
      ${inner}
    </div></div>
  </div>`;
}

function renderForgot(email = '') {
  authPage(`
      <h2 style="text-align:center;margin-top:8px">Réinitialiser le mot de passe</h2>
      <p class="muted small" style="text-align:center">Indiquez l'adresse e-mail de votre compte : nous vous envoyons un lien pour choisir un nouveau mot de passe.</p>
      <form id="forgot-form">
        <div class="field"><label for="fg-email">Email</label><input id="fg-email" name="email" type="email" autocomplete="email" required value="${esc(email)}"></div>
        <div id="forgot-msg"></div>
        <button class="primary" style="width:100%;justify-content:center;min-height:46px">Recevoir le lien</button>
      </form>
      <p class="small" style="text-align:center;margin-top:14px"><a href="#" id="back-login">← Retour à la connexion</a></p>`);
  root.querySelector('#back-login').addEventListener('click', (e) => { e.preventDefault(); renderAuth('login'); });
  root.querySelector('#forgot-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const box = root.querySelector('#forgot-msg');
    const btn = e.target.querySelector('button');
    btn.disabled = true;
    try {
      const r = await api('/auth/forgot', { method: 'POST', body: Object.fromEntries(new FormData(e.target)) });
      box.innerHTML = r.mail
        ? `<div class="alert info">Si un compte existe pour cette adresse, un e-mail vient de lui être envoyé avec un lien valable 1 heure. Pensez à regarder dans les spams.</div>
           <p class="small muted">Rien reçu ? L'administrateur de votre cabinet peut aussi vous créer un lien depuis « 🏢 Mon cabinet ».</p>`
        : `<div class="alert warn">L'envoi d'e-mails n'est pas encore activé. Demandez à un administrateur de votre cabinet de vous créer un lien : menu « 🏢 Mon cabinet » → bouton « 🔑 Mot de passe » à côté de votre nom.</div>
           <p class="small muted"><b>Vous êtes l'administrateur ?</b> Un autre administrateur du cabinet peut vous créer le lien.${isLocal()
             ? ' Sinon, sur l\'ordinateur où EasyCompta est installé : menu Démarrer → EasyCompta → <b>Mot de passe administrateur oublié</b>.'
             : ' Seul administrateur : contactez le support EasyCompta.'}</p>
           <p class="small muted">Client d'un cabinet ? Contactez votre comptable.</p>`;
    } catch (err) {
      box.innerHTML = `<div class="alert error">${esc(err.message)}</div>`;
    } finally {
      btn.disabled = false;
    }
  });
}

// Version installée : mot de passe oublié, depuis le raccourci du menu Démarrer de l'ordinateur
// où EasyCompta est installé (ticket de 15 minutes).
async function renderRecovery(ticket) {
  const t = encodeURIComponent(ticket || '');
  let users = [];
  let error = '';
  try { ({ users } = await api(`/local/recovery/${t}`)); } catch (err) { error = err.message; }
  authPage(`
      <h2 style="text-align:center;margin-top:8px">Mot de passe oublié</h2>
      ${error ? `<div class="alert error">${esc(error)}</div>` : `
      <p class="muted small" style="text-align:center">Choisissez le compte : un lien s'ouvre pour lui donner un nouveau mot de passe. Les dossiers et la comptabilité ne changent pas.</p>
      <form id="rec-form">
        <div class="field"><label for="rec-user">Compte</label><select id="rec-user" name="user_id" required>
          ${users.map((u) => `<option value="${u.id}">${esc(u.email)}${u.name ? ` — ${esc(u.name)}` : ''}${u.cabinet_role === 'admin' ? ' (administrateur)' : ''}</option>`).join('')}
        </select></div>
        <div id="rec-msg"></div>
        <button class="primary" style="width:100%;justify-content:center;min-height:46px">Choisir un nouveau mot de passe</button>
      </form>`}
      <p class="small" style="text-align:center;margin-top:14px"><a href="/connexion">← Connexion</a></p>`);
  root.querySelector('#rec-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const r = await api(`/local/recovery/${t}`, { method: 'POST', body: { user_id: Number(e.target.user_id.value) } });
      location.href = r.url;
    } catch (err) {
      root.querySelector('#rec-msg').innerHTML = `<div class="alert error">${esc(err.message)}</div>`;
    }
  });
}

// Support EasyCompta : lien de réinitialisation pour un compte (clé SUPPORT_KEY du serveur).
function renderSupport() {
  authPage(`
      <h2 style="text-align:center;margin-top:8px">Support EasyCompta</h2>
      <p class="muted small" style="text-align:center">Créer un lien de réinitialisation du mot de passe pour un compte. Clé : variable <b>SUPPORT_KEY</b> du serveur (Railway).</p>
      <form id="support-form">
        <div class="field"><label for="sp-key">Clé support</label><input id="sp-key" name="key" type="password" autocomplete="off" required></div>
        <div class="field"><label for="sp-email">Email du compte</label><input id="sp-email" name="email" type="email" autocomplete="off" required></div>
        <div id="support-msg"></div>
        <button class="primary" style="width:100%;justify-content:center;min-height:46px">Créer le lien</button>
      </form>
      <p class="small" style="text-align:center;margin-top:14px"><a href="/connexion">← Connexion</a></p>`);
  root.querySelector('#support-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const box = root.querySelector('#support-msg');
    try {
      const r = await api('/support/reset-link', { method: 'POST', body: Object.fromEntries(new FormData(e.target)) });
      box.innerHTML = `<div class="alert info">Lien créé pour <b>${esc(r.user.name || r.user.email)}</b> (valable 1 h, une seule fois).
          <input readonly value="${esc(r.url)}" style="margin-top:8px" aria-label="Lien de réinitialisation">
          <div class="row" style="margin-top:8px"><a class="btn small primary" href="${esc(r.url)}">Ouvrir le lien</a><button type="button" class="small" id="sp-copy">📋 Copier</button></div></div>`;
      box.querySelector('#sp-copy').addEventListener('click', () => copyText(r.url));
    } catch (err) {
      box.innerHTML = `<div class="alert error">${esc(err.message)}</div>`;
    }
  });
}

// --- Éditeur : licences de la version installée au cabinet -------------------------
// Page /licences du serveur de l'éditeur, protégée par la clé SUPPORT_KEY.
async function vendorApi(path, { method = 'GET', body } = {}) {
  let key = '';
  try { key = sessionStorage.getItem('ec_vendor_key') || ''; } catch { /* navigation privée */ }
  const res = await fetch(`/api/vendor${path}`, {
    method, headers: { 'x-support-key': key, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Erreur ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

const licFilter = { q: '', status: '' };
const pagesLabel = (plan) => `Pages IA ${plan === demoPlan.name ? 'au total' : 'par mois'} (vide : sans limite)`;
async function renderLicences() {
  document.title = 'Licences · EasyCompta';
  let data;
  try {
    data = await vendorApi('/licenses');
    data.requests = (await vendorApi('/license-requests').catch(() => ({ requests: [] }))).requests;
  } catch (err) {
    authPage(`
      <h2 style="text-align:center;margin-top:8px">Licences EasyCompta</h2>
      <p class="muted small" style="text-align:center">Version installée au cabinet : création, renouvellement, suspension et suppression des licences. Clé : variable <b>SUPPORT_KEY</b> du serveur.</p>
      ${err.status && err.status !== 403 ? `<div class="alert error">${esc(err.message)}</div>` : ''}
      <form id="lic-login">
        <div class="field"><label for="lic-key">Clé support</label><input id="lic-key" type="password" autocomplete="off" required></div>
        <div id="lic-msg">${err.status === 403 && sessionStorage.getItem('ec_vendor_key') ? `<div class="alert error">${esc(err.message)}</div>` : ''}</div>
        <button class="primary" style="width:100%;justify-content:center;min-height:46px">Ouvrir</button>
      </form>`);
    root.querySelector('h1').textContent = 'Licences';
    root.querySelector('.auth-hero .lead').textContent = 'Les cabinets qui installent EasyCompta chez eux reçoivent une clé de licence signée.';
    root.querySelector('#lic-login').addEventListener('submit', (e) => {
      e.preventDefault();
      try { sessionStorage.setItem('ec_vendor_key', root.querySelector('#lic-key').value); } catch { /* ignoré */ }
      renderLicences();
    });
    return;
  }
  const today = new Date().toISOString().slice(0, 10);
  const statusOf = (l) => (l.revoked_at ? ['error', 'Suspendue'] : l.expires < today ? ['error', 'Expirée']
    : (new Date(l.expires) - new Date()) / 86400000 < 30 ? ['review', 'Expire bientôt'] : ['done', 'Active']);
  const tokens = (n) => new Intl.NumberFormat('fr-FR').format(Number(n || 0));
  const usd = (n) => `${Number(n || 0) < 0.01 && Number(n) > 0 ? '< 0,01' : new Intl.NumberFormat('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(n || 0))} $`;
  const older = (v) => data.latest_version && v && String(data.latest_version).localeCompare(String(v), undefined, { numeric: true }) > 0;
  const late = data.licenses.filter((l) => !l.revoked_at && older(l.instance_version));
  root.innerHTML = `
    <div style="max-width:1480px;margin:0 auto;padding:20px 16px 60px">
      <div class="page-head"><span style="display:inline-flex">${logo()}</span><h1 style="margin-left:12px">Licences</h1><span class="spacer"></span>
        <button class="ghost" id="lic-logout">Fermer</button></div>
      <div class="row" style="gap:12px;margin-bottom:16px;flex-wrap:wrap">
        <div class="card" style="flex:1;min-width:200px;margin:0"><div class="small muted">Coût IA ce mois (tous les cabinets)</div><div style="font-size:1.6rem;font-weight:700">${usd(data.ia_cout?.month)}</div></div>
        <div class="card" style="flex:1;min-width:200px;margin:0"><div class="small muted">Coût IA le mois dernier</div><div style="font-size:1.6rem;font-weight:700">${usd(data.ia_cout?.last_month)}</div></div>
        <div class="card" style="flex:1;min-width:200px;margin:0"><div class="small muted">Dernière version de l'installateur</div><div style="font-size:1.6rem;font-weight:700">${esc(data.latest_version || '–')}</div><a class="small" href="/telecharger">⬇ Télécharger</a>
          ${late.length ? `<div class="small" style="color:var(--warn, #b26a00);margin-top:4px">⚠ ${late.length} cabinet${late.length > 1 ? 's' : ''} avec une ancienne version</div>` : ''}</div>
      </div>
      ${data.requests.length ? `<div class="card" style="margin-bottom:16px" id="lic-requests">
        <h2>Demandes de licence (${data.requests.filter((r) => r.status === 'new').length} nouvelle${data.requests.filter((r) => r.status === 'new').length > 1 ? 's' : ''})</h2>
        <p class="small muted">Envoyées depuis la page de présentation (/decouvrir). « Préparer la licence » remplit le formulaire ci-dessous.</p>
        <div class="table-wrap"><table>
          <thead><tr><th>Date</th><th>Cabinet</th><th>Contact</th><th>Forfait</th><th class="num">Utilisateurs</th><th>Message</th><th></th></tr></thead>
          <tbody>${data.requests.map((r) => `<tr${r.status === 'done' ? ' style="opacity:.55"' : ''}>
            <td class="small">${fmtDateTime(r.created_at)}</td>
            <td><b>${esc(r.cabinet)}</b>${r.city ? `<br><span class="small muted">${esc(r.city)}</span>` : ''}</td>
            <td class="small">${esc(r.name)}${r.name ? '<br>' : ''}<a href="mailto:${esc(r.email)}">${esc(r.email)}</a><br><a href="tel:${esc(r.phone)}">${esc(r.phone)}</a></td>
            <td>${esc(r.plan || '–')}</td>
            <td class="num">${r.users ?? '–'}</td>
            <td class="small" style="max-width:280px;white-space:pre-wrap">${esc(r.message)}</td>
            <td><div class="row" style="justify-content:flex-end;gap:6px;flex-wrap:wrap">
              ${r.status === 'new' ? `<button class="small" data-req-fill="${r.id}">Préparer la licence</button>` : ''}
              <button class="small ghost" data-req-status="${r.id}" data-to="${r.status === 'new' ? 'done' : 'new'}">${r.status === 'new' ? '✓ Traitée' : 'Rouvrir'}</button>
            </div></td></tr>`).join('')}</tbody>
        </table></div>
      </div>` : ''}
      ${data.can_sign ? '' : '<div class="alert error">La clé de signature (variable <b>LICENSE_PRIVATE_KEY</b>) n\'est pas configurée sur ce serveur : impossible de créer des licences.</div>'}
      <div class="card" style="margin-bottom:16px">
        <h2>Nouvelle licence</h2>
        <form id="lic-new" class="grid-2" style="gap:10px 16px">
          <div class="field"><label>Cabinet</label><input name="cabinet" required placeholder="Cabinet Ben Ali"></div>
          <div class="field"><label>Email de connexion (compte administrateur du cabinet)</label><input name="email" type="email" required placeholder="contact@cabinet.tn"></div>
          <div class="field"><label>Pack</label><select name="plan" required><option value="">Choisir le pack</option><option value="${demoPlan.name}">Compte démo · ${demoPlan.companies} clients · ${demoPlan.pages} pages IA au total</option>${plans.map((p) => `<option value="${p.name}">${p.name} · ${(p.subscription + p.training) / 1000} DT / mois · ${p.companies} sociétés · ${p.pages} pages IA</option>`).join('')}<option value="Sur mesure">Sur mesure</option></select></div>
          <div class="field"><label id="lic-pages-label">${pagesLabel('')}</label><input name="ai_pages" type="number" min="0" step="1" placeholder="Rempli selon le pack"></div>
          <div class="field"><label>Durée</label><select name="months"><option value="1">1 mois</option><option value="3">3 mois</option><option value="6">6 mois</option><option value="12" selected>12 mois</option><option value="24">24 mois</option></select></div>
          <div class="field"><label>Notes (facture, contact…)</label><input name="notes"></div>
          <label class="row small" style="gap:6px"><input type="checkbox" name="ai" checked style="width:auto"> Lecture IA (clé Claude de l'éditeur, via la passerelle)</label>
          <label class="row small" style="gap:6px"><input type="checkbox" name="relay" checked style="width:auto"> Relais mobile (scan par téléphone)</label>
          <div><button class="primary">Créer la licence</button></div>
        </form>
        <div id="lic-created"></div>
      </div>
      <div class="card" style="margin-bottom:16px">
        <h2>Nouveau cabinet sur le site en ligne</h2>
        <p class="small muted">Il n'y a plus d'inscription libre. Ce formulaire crée le cabinet et son compte administrateur sur ce site (version web, pas la version installée). Transmettez l'email et le mot de passe affichés : l'administrateur crée ensuite les comptes de ses collaborateurs (menu « Mon cabinet »).</p>
        <form id="web-new" class="row" style="flex-wrap:wrap;gap:8px">
          <input name="cabinet" placeholder="Nom du cabinet" required style="max-width:240px">
          <input name="name" placeholder="Nom de l'administrateur" style="max-width:220px">
          <input name="email" type="email" placeholder="Email de connexion" required style="max-width:240px">
          <button class="primary">Créer le compte</button>
        </form>
        <div id="web-created"></div>
      </div>
      <div class="card">
        <h2>Licences (<span id="lic-count">${data.licenses.length}</span>)</h2>
        <div class="row" style="flex-wrap:wrap;gap:8px;margin-bottom:10px">
          <input id="lic-q" type="search" list="lic-clients" placeholder="Client : cabinet, email, n° de licence…" aria-label="Filtrer par client" value="${esc(licFilter.q)}" style="max-width:320px">
          <datalist id="lic-clients">${[...new Set(data.licenses.map((l) => l.cabinet))].map((c) => `<option value="${esc(c)}">`).join('')}</datalist>
          <select id="lic-status" aria-label="Filtrer par statut" style="width:auto"><option value="">Tous les statuts</option>${['Active', 'Expire bientôt', 'Expirée', 'Suspendue'].map((s) => `<option value="${s}" ${s === licFilter.status ? 'selected' : ''}>${s} (${data.licenses.filter((l) => statusOf(l)[1] === s).length})</option>`).join('')}</select>
          <button type="button" class="ghost small" id="lic-clear">Effacer les filtres</button>
        </div>
        <div class="table-wrap"><table>
          <thead><tr><th>Licence</th><th>Cabinet</th><th>Validité</th><th>Ordinateur</th><th>Dernier contact</th><th class="num">Dossiers</th><th class="num">Téléphones</th><th>Pack et pages IA</th><th class="num">Coût IA ce mois</th><th></th></tr></thead>
          <tbody>${data.licenses.map((l) => { const [cls, txt] = statusOf(l); return `<tr data-lic="${esc(l.id)}">
            <td class="mono">${esc(l.id)}<br><span class="badge ${cls}">${txt}</span></td>
            <td><b>${esc(l.cabinet)}</b><br><span class="small muted">${esc(l.email)}${l.notes ? ` · ${esc(l.notes)}` : ''}</span><br><span class="small muted">${l.ai ? 'IA' : 'sans IA'} · ${l.relay ? 'relais' : 'sans relais'}</span></td>
            <td>jusqu'au <b>${fmtDate(l.expires)}</b><br><span class="small muted">depuis le ${fmtDate(l.issued)}</span></td>
            <td class="small">${l.activated_at ? `${esc(l.machine_name || 'Ordinateur')}<br><span class="muted">activée le ${fmtDate(l.activated_at)}</span>` : '<span class="muted">pas encore activée</span>'}</td>
            <td class="small">${l.last_seen_at ? fmtDateTime(l.last_seen_at) : '<span class="muted">jamais</span>'}${l.instance_version ? `<br><span class="${older(l.instance_version) ? 'badge review' : 'muted'}" ${older(l.instance_version) ? `title="Ancienne version : ${['1.0.0', '1.0.1'].includes(l.instance_version) ? 'cette version n\'affiche pas l\'avis de mise à jour, prévenez le cabinet' : 'le cabinet voit l\'avis de mise à jour dans EasyCompta'}"` : ''}>version ${esc(l.instance_version)}${older(l.instance_version) ? ' · à mettre à jour' : ''}</span>` : ''}</td>
            <td class="num">${l.dossiers}${l.plan === demoPlan.name ? ` / ${demoPlan.companies}` : ''}</td>
            <td class="num">${l.telephones}${l.en_attente ? `<br><span class="small muted">${l.en_attente} doc. en attente</span>` : ''}</td>
            <td class="nowrap">${l.plan ? `<b>${esc(l.plan)}</b>` : '<span class="badge review">Pack à choisir</span>'}<br>
              <span class="${l.ai_pages !== null && l.ia_pages_mois >= l.ai_pages + l.ai_extra ? 'badge error' : 'small'}">${tokens(l.ia_pages_mois)} / ${l.ai_pages === null ? 'sans limite' : tokens(l.ai_pages + l.ai_extra)}${l.plan === demoPlan.name ? ' au total' : ''}</span>${l.ai_extra ? `<br><span class="small muted">dont ${tokens(l.ai_extra)} ajoutées ce mois</span>` : ''}
              <br><button class="small ghost" data-pages="${esc(l.id)}" title="Changer le pack ou ajouter des pages IA, sans nouvelle licence">Modifier</button></td>
            <td class="num"><b>${usd(l.ia_cout_mois)}</b><br><span class="small muted">${l.ia_appels_mois} appel${l.ia_appels_mois > 1 ? 's' : ''} · mois dernier ${usd(l.ia_cout_mois_dernier)}</span><br><span class="small muted" title="Jetons d'entrée + de sortie">${tokens(l.ia_entree_mois)} + ${tokens(l.ia_sortie_mois)} jetons</span></td>
            <td><div class="row" style="justify-content:flex-end;gap:6px;flex-wrap:wrap">
              <button class="small" data-copy="${esc(l.id)}">📋 Clé</button>
              <button class="small" data-file="${esc(l.id)}">⬇ Fichier</button>
              ${l.admin_password ? '' : `<button class="small" data-admin="${esc(l.id)}" title="Ancienne licence sans identifiant : créer le compte administrateur du cabinet">🔑 Créer le login</button>`}
              <button class="small" data-renew="${esc(l.id)}">Renouveler</button>
              ${l.activated_at ? `<button class="small" data-release="${esc(l.id)}" title="Autoriser une nouvelle activation (changement d'ordinateur)">Libérer l'ordinateur</button>` : ''}
              <button class="small ${l.revoked_at ? '' : 'danger'}" data-revoke="${esc(l.id)}" data-on="${l.revoked_at ? 0 : 1}">${l.revoked_at ? 'Réactiver' : 'Suspendre'}</button>
              <button class="small danger" data-remove="${esc(l.id)}">Supprimer</button>
            </div></td></tr>`; }).join('') || '<tr><td colspan="10" class="muted">Aucune licence.</td></tr>'}<tr id="lic-none" class="hidden"><td colspan="10" class="muted">Aucune licence ne correspond aux filtres.</td></tr></tbody>
        </table></div>
        <p class="small muted">« Coût IA » : appels à la passerelle IA (clé Claude de l'éditeur), au prix public du modèle utilisé, en dollars (crédits Claude). « Pages IA » : pages lues ce mois / pages permises. Compte démo : pages comptées au total. À la limite, l'IA s'arrête pour ce cabinet ; ajoutez des pages avec « Modifier », la licence ne change pas. Une licence suspendue garde sa comptabilité locale en lecture, sans IA ni relais ; elle peut être réactivée. Une licence supprimée ne peut pas être récupérée.</p>
      </div>
    </div>`;
  const byId = Object.fromEntries(data.licenses.map((l) => [l.id, l]));
  // Filtres de la liste (gardés quand la page se recharge après une action).
  const plain = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const filterList = () => {
    licFilter.q = root.querySelector('#lic-q').value;
    licFilter.status = root.querySelector('#lic-status').value;
    const words = plain(licFilter.q).split(/\s+/).filter(Boolean);
    let n = 0;
    root.querySelectorAll('[data-lic]').forEach((tr) => {
      const l = byId[tr.dataset.lic];
      const text = plain([l.id, l.cabinet, l.email, l.notes].join(' '));
      const show = words.every((w) => text.includes(w)) && (!licFilter.status || statusOf(l)[1] === licFilter.status);
      tr.classList.toggle('hidden', !show);
      n += show;
    });
    root.querySelector('#lic-count').textContent = n === data.licenses.length ? n : `${n} sur ${data.licenses.length}`;
    root.querySelector('#lic-none').classList.toggle('hidden', n > 0 || !data.licenses.length);
    root.querySelector('#lic-clear').classList.toggle('hidden', !licFilter.q && !licFilter.status);
  };
  root.querySelector('#lic-q').addEventListener('input', filterList);
  root.querySelector('#lic-status').addEventListener('change', filterList);
  root.querySelector('#lic-clear').addEventListener('click', () => {
    root.querySelector('#lic-q').value = '';
    root.querySelector('#lic-status').value = '';
    filterList();
  });
  filterList();
  const fileOf = (l) => {
    const login = l.admin_password
      ? `\nConnexion à EasyCompta après l'installation (compte administrateur du cabinet) :\n  Email : ${l.email}\n  Mot de passe : ${l.admin_password}\nChangez ce mot de passe après la première connexion. L'administrateur crée ensuite les comptes des collaborateurs (menu « Mon cabinet »).\n`
      : '';
    const blob = new Blob([`EasyCompta — licence ${l.id}\nCabinet : ${l.cabinet}\nValable jusqu'au ${l.expires}\n${login}\nClé à saisir pendant l'installation d'EasyCompta (ou dans EasyCompta → Licence).\nElle ne s'active que sur un seul ordinateur :\n\n${l.token}\n`], { type: 'text/plain' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `licence-easycompta-${l.id}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  };
  root.querySelectorAll('[data-req-fill]').forEach((b) => b.addEventListener('click', () => {
    const r = data.requests.find((x) => String(x.id) === b.dataset.reqFill);
    const f = root.querySelector('#lic-new');
    f.cabinet.value = r.cabinet;
    f.email.value = r.email;
    f.plan.value = planOf(r.plan) ? r.plan : r.plan ? 'Sur mesure' : '';
    f.plan.dispatchEvent(new Event('change'));
    f.notes.value = [r.name, r.phone, r.city].filter(Boolean).join(' · ');
    f.scrollIntoView({ behavior: 'smooth', block: 'center' });
    f.cabinet.focus();
  }));
  root.querySelectorAll('[data-req-status]').forEach((b) => b.addEventListener('click', async () => {
    try {
      await vendorApi(`/license-requests/${b.dataset.reqStatus}`, { method: 'POST', body: { status: b.dataset.to } });
      renderLicences();
    } catch (err) { toast(err.message, 'error'); }
  }));
  root.querySelector('#lic-logout').addEventListener('click', () => { try { sessionStorage.removeItem('ec_vendor_key'); } catch { /* ignoré */ } renderLicences(); });
  // Compte démo : pages au total et 1 mois proposé (12 mois en revenant à un pack).
  let wasDemo = false;
  root.querySelector('#lic-new').plan.addEventListener('change', (e) => {
    const f = e.target.form;
    const demo = f.plan.value === demoPlan.name;
    f.ai_pages.value = planOf(f.plan.value)?.pages ?? '';
    root.querySelector('#lic-pages-label').textContent = pagesLabel(f.plan.value);
    if (demo) f.months.value = '1'; else if (wasDemo) f.months.value = '12';
    wasDemo = demo;
  });
  root.querySelectorAll('[data-pages]').forEach((b) => b.addEventListener('click', () => {
    const l = byId[b.dataset.pages];
    const m = openModal('Pack et pages IA', `<form class="modal-pad" id="pages-form">
      <p style="margin-top:0"><b>${esc(l.cabinet)}</b> <span class="mono small muted">${esc(l.id)}</span><br><span class="small muted">${tokens(l.ia_pages_mois)} page(s) lue(s) ${l.plan === demoPlan.name ? 'depuis le début' : 'ce mois-ci'}</span></p>
      <div class="field"><label for="pg-plan">Pack</label><select id="pg-plan" name="plan"><option value="">Non précisé</option>${[demoPlan.name, ...plans.map((p) => p.name), 'Sur mesure'].map((n) => `<option ${n === l.plan ? 'selected' : ''}>${n}</option>`).join('')}</select></div>
      <div class="field"><label for="pg-pages">${pagesLabel(l.plan)}</label><input id="pg-pages" name="ai_pages" type="number" min="0" step="1" value="${l.ai_pages ?? ''}"></div>
      <div class="field ${l.plan === demoPlan.name ? 'hidden' : ''}"><label for="pg-extra">Pages ajoutées pour ce mois seulement</label><input id="pg-extra" name="ai_extra" type="number" min="0" step="1" value="${l.ai_extra || 0}"></div>
      <p class="small muted">Pris en compte par le cabinet en 10 minutes au plus, sans nouvelle licence. Les documents en attente sont alors lus tout seuls.</p>
      <div class="row"><span class="spacer"></span><button type="button" data-close>Annuler</button><button class="primary">Enregistrer</button></div></form>`, { width: 480 });
    const f = m.el.querySelector('form');
    f.plan.addEventListener('change', () => {
      if (planOf(f.plan.value)) f.ai_pages.value = planOf(f.plan.value).pages;
      const demo = f.plan.value === demoPlan.name;
      f.querySelector('[for="pg-pages"]').textContent = pagesLabel(f.plan.value);
      f.ai_extra.closest('.field').classList.toggle('hidden', demo);
      if (demo) f.ai_extra.value = 0;
    });
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await vendorApi(`/licenses/${encodeURIComponent(l.id)}`, { method: 'PUT', body: { plan: f.plan.value, ai_pages: f.ai_pages.value === '' ? null : Number(f.ai_pages.value), ai_extra: Number(f.ai_extra.value) || 0 } });
        m.close();
        toast('Pages IA enregistrées');
        renderLicences();
      } catch (err) { toast(err.message, 'error'); }
    });
  }));
  root.querySelector('#lic-new').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    try {
      const { license } = await vendorApi('/licenses', { method: 'POST', body: { cabinet: f.get('cabinet'), email: f.get('email'), months: Number(f.get('months')), notes: f.get('notes'), plan: f.get('plan'), ai_pages: f.get('ai_pages') === '' ? null : Number(f.get('ai_pages')), ai: f.get('ai') === 'on', relay: f.get('relay') === 'on' } });
      toast(`Licence ${license.id} créée`);
      await renderLicences();
      root.querySelector('#lic-created').innerHTML = `<div class="alert info" style="margin-top:12px">Licence <b>${esc(license.id)}</b> pour ${esc(license.cabinet)}, valable jusqu'au ${fmtDate(license.expires)}.
        Le fichier licence vient d'être téléchargé : envoyez-le au cabinet. Il contient la clé et l'identifiant de connexion de l'administrateur (<b>${esc(license.email)}</b>, mot de passe <b class="mono">${esc(license.admin_password)}</b>).</div>`;
      fileOf(license);
    } catch (err) { toast(err.message, 'error'); }
  });
  root.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', () => copyText(byId[b.dataset.copy].token)));
  root.querySelectorAll('[data-file]').forEach((b) => b.addEventListener('click', () => fileOf(byId[b.dataset.file])));
  root.querySelectorAll('[data-renew]').forEach((b) => b.addEventListener('click', async () => {
    const l = byId[b.dataset.renew];
    const months = Number(prompt(`Renouveler ${l.id} (${l.cabinet}) de combien de mois ?`, '12'));
    if (!months) return;
    try {
      const { license } = await vendorApi(`/licenses/${encodeURIComponent(l.id)}/renew`, { method: 'POST', body: { months } });
      toast(`Licence prolongée jusqu'au ${fmtDate(license.expires)} : envoyez la nouvelle clé au cabinet`);
      await renderLicences();
      fileOf(license);
    } catch (err) { toast(err.message, 'error'); }
  }));
  root.querySelector('#web-new').addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(e.target));
    try {
      const { user, password } = await vendorApi('/web-accounts', { method: 'POST', body });
      e.target.reset();
      const txt = `EasyCompta — ${body.cabinet}\nAdresse : ${location.origin}\nEmail : ${user.email}\nMot de passe : ${password}\n(à changer après la première connexion : « 🔑 Mon mot de passe » en bas du menu)`;
      root.querySelector('#web-created').innerHTML = `<div class="alert info" style="margin-top:12px">Compte créé. Transmettez ces informations au cabinet (le mot de passe n'est affiché qu'une fois) :
        <textarea readonly rows="5" style="margin-top:8px;font-family:var(--mono, monospace);font-size:.85rem">${esc(txt)}</textarea>
        <button class="small" id="web-copy" style="margin-top:6px">📋 Copier</button></div>`;
      root.querySelector('#web-copy').addEventListener('click', () => copyText(txt));
    } catch (err) { toast(err.message, 'error'); }
  });
  root.querySelectorAll('[data-admin]').forEach((b) => b.addEventListener('click', async () => {
    const l = byId[b.dataset.admin];
    const email = prompt(`Email de connexion de l'administrateur du cabinet ${l.cabinet} :`, l.email || '');
    if (!email) return;
    try {
      const { license } = await vendorApi(`/licenses/${encodeURIComponent(l.id)}/admin`, { method: 'POST', body: { email } });
      toast('Login créé : fichier licence téléchargé. Si le cabinet n\'a encore aucun compte, il est créé dans les 10 minutes (internet nécessaire).');
      await renderLicences();
      fileOf(license);
    } catch (err) { toast(err.message, 'error'); }
  }));
  root.querySelectorAll('[data-release]').forEach((b) => b.addEventListener('click', async () => {
    const l = byId[b.dataset.release];
    if (!confirm(`Libérer la licence ${l.id} de l'ordinateur « ${l.machine_name || ''} » ? La clé pourra être activée une nouvelle fois, sur un autre ordinateur. L'ancien ordinateur perd l'IA et le relais mobile.`)) return;
    try {
      await vendorApi(`/licenses/${encodeURIComponent(l.id)}/release`, { method: 'POST', body: {} });
      toast('Ordinateur libéré : la clé peut être activée sur le nouvel ordinateur');
      renderLicences();
    } catch (err) { toast(err.message, 'error'); }
  }));
  root.querySelectorAll('[data-remove]').forEach((b) => b.addEventListener('click', async () => {
    const l = byId[b.dataset.remove];
    const lost = [l.telephones && `${l.telephones} téléphone(s) relié(s)`, l.en_attente && `${l.en_attente} document(s) scanné(s) pas encore reçu(s) par le cabinet`, 'historique du coût IA de cette licence'].filter(Boolean).join(', ');
    if (!confirm(`Supprimer définitivement la licence ${l.id} (${l.cabinet}) ?\n\nEffacé ici : ${lost}.\n${l.activated_at ? `Sur l'ordinateur « ${l.machine_name || ''} », la comptabilité du cabinet reste en place mais en consultation seule, sans IA ni scan.\n` : ''}Cette clé ne pourra plus jamais servir. Pour une coupure provisoire, utilisez « Suspendre ».`)) return;
    try {
      await vendorApi(`/licenses/${encodeURIComponent(l.id)}`, { method: 'DELETE' });
      toast('Licence supprimée');
      renderLicences();
    } catch (err) { toast(err.message, 'error'); }
  }));
  root.querySelectorAll('[data-revoke]').forEach((b) => b.addEventListener('click', async () => {
    const l = byId[b.dataset.revoke];
    const on = b.dataset.on === '1';
    if (on && !confirm(`Suspendre la licence ${l.id} (${l.cabinet}) ? L'IA et le relais mobile seront coupés pour ce cabinet.`)) return;
    try {
      await vendorApi(`/licenses/${encodeURIComponent(l.id)}/revoke`, { method: 'POST', body: { revoked: on } });
      toast(on ? 'Licence suspendue' : 'Licence réactivée');
      renderLicences();
    } catch (err) { toast(err.message, 'error'); }
  }));
}

async function renderReset(token) {
  let info;
  try { info = await api(`/auth/reset/${encodeURIComponent(token || '')}`); } catch (err) { info = { error: err.message }; }
  if (info.error) {
    authPage(`<div class="alert error" style="margin-top:14px">${esc(info.error)}</div>
      <a class="btn primary" href="/connexion" style="width:100%;justify-content:center">Aller à la connexion</a>`);
    return;
  }
  authPage(`
      <h2 style="text-align:center;margin-top:8px">Nouveau mot de passe</h2>
      <p class="muted small" style="text-align:center">Compte : <b>${esc(info.email)}</b></p>
      <form id="reset-form">
        <div class="field"><label for="rs-pass">Nouveau mot de passe</label><input id="rs-pass" name="password" type="password" minlength="8" autocomplete="new-password" required></div>
        <div class="field"><label for="rs-pass2">Confirmez le mot de passe</label><input id="rs-pass2" type="password" minlength="8" autocomplete="new-password" required></div>
        <p class="small muted" style="margin-top:-4px">8 caractères minimum. Les autres appareils connectés à ce compte seront déconnectés.</p>
        <div id="reset-error" class="alert error hidden"></div>
        <button class="primary" style="width:100%;justify-content:center;min-height:46px">Enregistrer et me connecter</button>
      </form>`);
  root.querySelector('#reset-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = root.querySelector('#reset-error');
    const password = root.querySelector('#rs-pass').value;
    if (password !== root.querySelector('#rs-pass2').value) {
      err.textContent = 'Les deux mots de passe ne sont pas identiques.';
      err.classList.remove('hidden');
      return;
    }
    try {
      await api(`/auth/reset/${encodeURIComponent(token)}`, { method: 'POST', body: { password } });
      location.href = '/';
    } catch (ex) {
      err.textContent = ex.message;
      err.classList.remove('hidden');
    }
  });
}

// --- Squelette -----------------------------------------------------------------

// Le client (espace client) ne voit que ses documents ; le cabinet voit tout.
const CLIENT_NAV = [
  ['dashboard', 'Mon espace'],
  ['documents', 'Mes documents'],
  ['telephone', 'Scanner avec mon téléphone'],
  ['aide', 'Comment ça marche ?'],
];
const isClient = () => company()?.role === 'client' || (state.user?.kind === 'client' && !state.companies.some((c) => c.role !== 'client'));
const isCabinetAdmin = () => state.user?.cabinet_role === 'admin';
// Dossier affecté en lecture seule par l'administrateur : on consulte et on exporte.
const isReadOnly = () => company()?.access === 'read';
// Droits donnés par l'administrateur du cabinet (un administrateur a tous les droits).
const can = (perm) => { const v = state.user?.perms?.[perm]; return v === true || (typeof v === 'string' && v !== 'none'); };
const navItems = () => (isClient() ? CLIENT_NAV : NAV.filter(([id]) => id !== 'cabinet' || can('cabinet')));

const NAV = [
  ['clients', 'Mes clients'],
  ['agent', 'À vérifier'],
  ['dashboard', 'Tableau de bord'],
  ['documents', 'Documents'],
  ['journal', 'Écritures'],
  ['echeancier', 'Échéancier & lettrage'],
  ['balance', 'Balance & grand livre'],
  ['plan', 'Plan comptable'],
  ['ouverture', 'Ouverture & clôture'],
  ['etats', 'États financiers'],
  ['immobilisations', 'Immobilisations'],
  ['controles', 'Contrôles'],
  ['declaration-config', 'Configuration DM'],
  ['declaration', 'Déclaration fiscale'],
  ['tva', 'TVA de l\'année'],
  ['telephone', 'Connecter mon téléphone'],
  ['aide', 'Comment ça marche ?'],
  ['cabinet', 'Mon cabinet'], // selon les droits (voir navItems)
];

const navSections = { clients: 'Espace de travail', journal: 'Comptabilité', 'declaration-config': 'Fiscalité', telephone: 'Outils' };

function homePage() {
  return !isClient() && state.companies.filter((c) => c.role !== 'client').length > 1 ? 'clients' : 'dashboard';
}

function toggleMenu(open) {
  const sidebar = root.querySelector('#sidebar');
  if (!sidebar) return;
  const button = root.querySelector('#menu-btn');
  const wasOpen = sidebar.classList.contains('open');
  sidebar.classList.toggle('open', open);
  button.setAttribute('aria-expanded', String(open));
  main().inert = open;
  if (open) sidebar.querySelector('#close-menu').focus();
  else if (wasOpen) button.focus({ preventScroll: true });
}

function renderShell() {
  if (state.embed || tabFrame) {
    document.body.classList.add(state.embed ? 'embed' : 'tab-view');
    root.innerHTML = '<div class="top-loader" id="top-loader"></div><main class="main" id="main"></main>';
    return;
  }
  root.innerHTML = `
  <div class="layout">
    <button class="menu-shade" tabindex="-1" aria-label="Fermer le menu"></button>
    <aside class="sidebar" id="sidebar">
      <div class="sidebar-brand">
      <a href="#/dashboard" aria-label="Tableau de bord">${logo('', true)}</a>
        <button class="ghost" id="close-menu" aria-label="Fermer le menu">${icon('close')}</button>
      </div>
      <div class="folder-select">
        <label for="company-search">${state.user.kind === 'client' ? 'Ma société' : 'Dossier client'}</label>
        <div class="company-head"><div class="company-current" id="company-current"></div>
</div>
        <input type="search" id="company-search" class="company-search" placeholder="Rechercher un dossier…" aria-label="Rechercher un dossier client">
      </div>
      <nav class="nav" id="nav" aria-label="Navigation principale"></nav>
      <div class="spacer"></div>
      ${isLocal() && state.config.update && state.user.kind !== 'client' ? `<a class="small cabinet-link" ${state.config.update.install && isCabinetAdmin() ? 'href="#" id="update-link"' : `href="${esc(state.config.update.url)}"`} title="Nouvelle version d'EasyCompta">⬆ Nouvelle version ${esc(state.config.update.version)} <span class="count">!</span></a>` : ''}
      ${isLocal() && state.user.kind !== 'client' ? `<a class="small cabinet-link" href="#/licence" title="Licence de la version installée au cabinet">🔑 Licence${localLicense().ok ? '' : ' <span class="count">!</span>'}</a>` : ''}
      ${isLocal() && state.config.backups && isCabinetAdmin() ? '<a class="small cabinet-link" href="/sync" title="Partager des dossiers entre les PC du cabinet">⇄ Local Sync</a>' : ''}
      ${isLocal() && state.config.backups && state.user.kind !== 'client' ? '<a class="small cabinet-link" href="#/sauvegardes" title="Sauvegardes de la comptabilité">💾 Sauvegardes</a>' : ''}
      ${state.config?.version ? `<div class="small app-version" title="Version d'EasyCompta">Version ${esc(state.config.version)}</div>` : ''}
    </aside>
    <div class="desk">${deskHeader(state.user)}</div>
  </div>
  <aside class="peek hidden" id="peek" aria-label="Autre dossier affiché à côté"></aside>
  <button class="peek-handle hidden" id="peek-handle"></button>`;
  desk = createDesk({ state, items: navItems, company, can, isClient, store, redraw: renderSidebar,
    openPeek, logout: renderAuth, menu: toggleMenu, home: homePage });
  loadPeekState();
  bindPeekShell();
  resumeUpdate();
  root.querySelector('#menu-btn').onclick = () => toggleMenu(!root.querySelector('#sidebar').classList.contains('open'));
  root.querySelectorAll('#close-menu, .menu-shade, .sidebar-brand a').forEach((el) => {
    el.onclick = (event) => { if (el.id !== 'nav' || event.target.closest('a')) toggleMenu(false); };
  });
  root.querySelector('#side-password')?.addEventListener('click', openPasswordModal);
  root.querySelector('#update-link')?.addEventListener('click', (e) => { e.preventDefault(); toggleMenu(false); updateDialog(); });
  root.querySelector('#logout').addEventListener('click', async () => {
    await api('/auth/logout', { method: 'POST' });
    try {
      for (const key of Object.keys(sessionStorage)) if (key.startsWith('ec_draft_')) sessionStorage.removeItem(key);
      localStorage.removeItem('ec_peek');
    } catch { /* stockage indisponible */ }
    history.replaceState(null, '', '/connexion');
    renderAuth();
  });
  // Choix du dossier : 2 lettres (nom, matricule fiscal, activité) et les clients
  // correspondants sont proposés ; au clic sans rien taper, les premiers dossiers.
  autocomplete(root.querySelector('#company-search'), {
    source: () => state.companies.map((c) => ({
      value: '', id: c.id, fill: c.name,
      label: c.name,
      hint: [c.matricule_fiscal, c.role === 'client' ? '' : c.to_review ? `${c.to_review} à vérifier` : '', c.id === state.companyId ? 'dossier ouvert' : ''].filter(Boolean).join(' · '),
      search: `${c.matricule_fiscal || ''} ${c.activity || ''}`,
    })),
    emptyList: 8,
    clearOnPick: true,
    onPick: (it) => switchCompany(it.id),
    secondary: {
      label: '⧉ À côté',
      title: 'Ouvrir ce dossier à droite, sans quitter le dossier actuel (Maj + Entrée)',
      show: () => peekAvailable(),
      onPick: (it) => { toggleMenu(false); openPeek({ companyId: it.id }); },
    },
  });
  root.querySelector('#year-select').addEventListener('change', (e) => {
    const hash = pageKey(location.hash) === 'ledger' ? location.hash : location.hash.split('/').slice(0,2).join('/');
    desk.open(hash, { year: Number(e.target.value) });
  });
  renderSidebar();
}

// Exercice comptable choisi dans la barre latérale : toutes les pages le suivent.
function yearOptions() {
  const now = new Date().getFullYear();
  const ys = new Set([now + 1, now, now - 1, now - 2, now - 3, now - 4, now - 5, state.year]);
  return [...ys].sort((a, b) => b - a);
}
// Exercice clôturé : plus aucune écriture ne peut y être ajoutée, modifiée ou supprimée.
function isClosedYear(y = state.year, c = company()) {
  return Boolean(c?.closed_years?.includes(Number(y)));
}
function closedBanner(what = 'Aucune écriture ne peut plus y être ajoutée, modifiée ni supprimée') {
  if (!isClosedYear()) return '';
  return `<div class="alert closed-year">🔒 <b>Exercice ${state.year} clôturé.</b> ${what}.${isClient() ? '' : ' <a href="#/ouverture">Clôture et ouverture</a>'}</div>`;
}
function setYear(y, rerender = true) {
  if (!y || y === state.year) return;
  state.year = y;
  store('ec_year', String(y));
  // Journal, balance, grand livre : la période devient l'exercice choisi.
  Object.assign(period, { preset: 'year', from: `${y}-01-01`, to: `${y}-12-31` });
  renderSidebar();
  if (rerender) route();
}

function switchCompany(id) {
  if (!id || id === state.companyId) return;
  if (desk) return desk.open(['clients', 'dossiers', 'ledger'].includes(pageKey(location.hash)) ? '#/dashboard' :
    location.hash.split('/').slice(0, 2).join('/'), { id, folder: true });
  state.companyId = id;
  store('ec_company', String(id));
  const page = location.hash.replace(/^#\/?/, '').split('/')[0];
  // Une page de détail (document, compte) n'existe pas dans l'autre dossier.
  if (['documents', 'ledger'].includes(page) && location.hash.split('/').length > 2) location.hash = `#/${page}`;
  else if (page === 'clients' || !page) location.hash = '#/dashboard';
  else route();
  toast(`Dossier ouvert : ${company()?.name || ''}`);
}

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && root.querySelector('#sidebar.open') && !document.querySelector('.modal-backdrop, .ac-box')) toggleMenu(false);
});
matchMedia('(max-width: 900px)').addEventListener('change', () => toggleMenu(false));

function renderSidebar() {
  if (tabFrame) {
    emitTab('context', { id: state.companyId, year: state.year, hash: location.hash || '#/' + homePage(),
      user: state.user.id, companies: state.companies });
    return;
  }
  const cur = root.querySelector('#company-current');
  if (!cur) return;
  syncPeek();
  const c = company();
  const ys = root.querySelector('#year-select');
  if (ys) {
    ys.innerHTML = yearOptions().map((y) => `<option value="${y}" ${y === state.year ? 'selected' : ''}>${y}${isClosedYear(y, c) ? ' 🔒' : ''}</option>`).join('');
    ys.classList.toggle('hidden', !c);
  }
  const syncLabel = ({ owner: 'Partagé', write: 'Saisie · brouillons', read: 'Lecture seule', blocked: 'Partage arrêté' })[c?.sync_permission];
  cur.innerHTML = c
    ? `<div class="client-avatar sm" aria-hidden="true">${esc(c.name.trim().slice(0, 2).toUpperCase())}</div><div class="cc-text"><b>${esc(c.name)}</b>${c.matricule_fiscal ? `<span>${esc(c.matricule_fiscal)}</span>` : ''}${syncLabel ? `<span>⇄ ${syncLabel}</span>` : ''}</div>`
    : '<span class="small">Aucun dossier</span>';
  root.querySelector('#company-search').classList.toggle('hidden', state.companies.length < 2);
  const page = location.hash.replace(/^#\/?/, '').split('/')[0] || homePage();
  const current = ({ ledger: 'balance', dossiers: 'clients' })[page] || page;
  const counts = { documents: c?.to_review, agent: c?.to_check };
  desk?.nav(current, counts, navSections);
}

function main() {
  return root.querySelector('#main');
}

let routeSeq = 0; // incrémenté à chaque changement de page

async function route() {
  if (desk) return desk.open(location.hash || '#/' + homePage());
  routeSeq++;
  clearInterval(pollTimer);
  if (uploadReport && uploadReport.at !== location.hash) uploadReport = null;
  toggleMenu(false);
  let [page, arg] = location.hash.replace(/^#\/?/, '').split('/');
  if (state.embed && (!page || EMBED_HIDDEN.includes(page))) { location.replace('#/documents'); return; }
  // Page d'accueil : « Mes clients » pour un cabinet qui suit plusieurs dossiers.
  if (!page) page = homePage();
  renderSidebar();
  if (!state.companyId && !['clients', 'dossiers', 'aide', 'cabinet', 'licence', 'sauvegardes'].includes(page)) { await viewNoCompany(); licenseBanner(page); return; }
  if (page !== 'ledger' && (page !== 'documents' || Number(arg) !== ledgerReturn?.doc)) {
    ledgerParty = '';
    ledgerReturn = null;
  }
  if (isClient() && !CLIENT_NAV.some(([id]) => id === page) && page !== 'documents') { location.hash = '#/dashboard'; return; }
  if (page === 'cabinet' && !can('cabinet')) { location.hash = '#/dashboard'; return; }
  const loader = root.querySelector('#top-loader');
  loader?.classList.add('on');
  const views = { dashboard: viewDashboard, documents: arg ? () => viewDocument(Number(arg)) : viewDocuments, journal: viewJournal, balance: viewBalance, ledger: () => viewLedger(arg), tva: viewTva, declaration: viewDeclaration, 'declaration-config': viewDeclarationConfig, echeancier: viewEcheancier, etats: viewEtats, immobilisations: viewImmobilisations, controles: viewControles, plan: viewPlanComptable, ouverture: viewOuverture, telephone: viewPhone, clients: viewClients, dossiers: viewClients, cabinet: viewCabinet, agent: viewAgent, aide: viewHelp, licence: viewLicence, sauvegardes: viewBackups };
  try {
    document.body.classList.toggle('read-only', isReadOnly() && !['clients', 'dossiers', 'cabinet', 'licence', 'sauvegardes', 'aide'].includes(page));
    await (views[page] || viewDashboard)();
    licenseBanner(page);
    readOnlyBanner();
  } catch (err) {
    if (err.status === 401) return renderAuth();
    main().innerHTML = `<div class="alert error">${esc(err.message)}</div>`;
  } finally {
    loader?.classList.remove('on');
  }
  animatePage();
  const target = main()?.querySelector('.search-target');
  if (target) target.scrollIntoView({block:'center'});
  else window.scrollTo({ top: 0 });
}

function readOnlyBanner() {
  if (!document.body.classList.contains('read-only') || main().querySelector('.read-only-note')) return;
  main().insertAdjacentHTML('afterbegin', '<div class="alert info small read-only-note">👁 Dossier en lecture seule : vous pouvez consulter et exporter.</div>');
}

// Entrée de page : les blocs apparaissent les uns après les autres, puis les
// rafraîchissements automatiques (documents en cours) se font sans animation.
let enterTimer;
function animatePage() {
  const m = main();
  if (!m) return;
  [...m.children].forEach((el, i) => el.style.setProperty('--i', Math.min(i, 8)));
  m.classList.remove('page-enter');
  void m.offsetWidth;
  m.classList.add('page-enter');
  countUp(m);
  clearTimeout(enterTimer);
  enterTimer = setTimeout(() => m.classList.remove('page-enter'), 1400);
}

function viewNoCompany() {
  main().innerHTML = state.user.kind === 'client'
    ? `<div class="card" style="max-width:560px"><h1>Bienvenue 👋</h1><p>Votre comptable ne vous a pas encore donné accès à un dossier. Demandez-lui un lien d'invitation.</p></div>`
    : state.user.cabinet_role && !isCabinetAdmin() ? `<div class="card" style="max-width:560px"><h1>Bienvenue 👋</h1><p>Aucun dossier ne vous est affecté pour l'instant : demandez à l'administrateur de votre cabinet.</p></div>`
    : `<div class="card" style="max-width:560px">
      <h1>Bienvenue 👋</h1>
      <p>Commencez par ajouter votre premier client (ou votre propre société).</p>
      <a class="btn primary" href="#/clients">Ajouter un client</a>
    </div>`;
}

async function refreshCompanyCounts() {
  const { companies } = await api('/companies');
  state.companies = companies;
  renderSidebar();
}

// --- Tableau de bord -----------------------------------------------------------

async function viewDashboard(seq = routeSeq) {
  if (isClient()) return viewClientHome(seq);
  const c = company();
  const year = state.year;
  const [stats, { documents, ai_ready, ai_pages: aiPages }, evo, { checks }] = await Promise.all([
    api(`/companies/${c.id}/stats?year=${year}`),
    api(`/companies/${c.id}/documents?limit=8`),
    api(`/companies/${c.id}/evolution?year=${year}`),
    api(`/companies/${c.id}/controles?year=${year}`),
  ]);
  const issues = checks.filter((k) => k.level !== 'ok');
  const d = stats.documents;
  const inQueue = (d.pending || 0) + (d.processing || 0);
  if (seq !== routeSeq) return; // l'utilisateur a changé de page entre-temps
  const produits = Number(stats.totals.produits);
  const charges = Number(stats.totals.charges);
  const resultat = produits - charges;
  // Montant signé : vert « + » ou rouge « − » (le signe suit la valeur, jamais la couleur seule).
  const signed = (n, plus = 'plus', minus = 'minus') => `<span class="${n < 0 ? minus : n > 0 ? plus : ''}">${n < 0 ? '−' : n > 0 ? '+' : ''} ${money(Math.abs(n))} <small>DT</small></span>`;
  main().innerHTML = `
    <div class="page-head dash-head">
      <div><div class="eyebrow">Tableau de bord · Exercice ${year}</div><h1>${esc(c.name)}</h1></div>
      <div class="row no-print">
        <button id="dash-scan">${icon('telephone')} Scanner</button>
        <button class="primary" id="dash-add">${icon('upload')} Importer</button>
      </div>
    </div>
    ${ai_ready ? '' : isLocal() ? '<div class="alert warn">La lecture IA est indisponible (licence non valide ou sans IA). Les documents restent en attente.</div>' : '<div class="alert warn">L\'IA n\'est pas encore configurée sur le serveur (variable <b>GEMINI_API_KEY</b> ou <b>ANTHROPIC_API_KEY</b>). Les documents restent en attente.</div>'}
    <div class="kpis financials">
      <div class="card kpi"><div class="label"><span class="symbol up">${icon('up')}</span>Chiffre d’affaires</div><div class="value">${signed(produits)}</div></div>
      <div class="card kpi"><div class="label"><span class="symbol down">${icon('down')}</span>Charges</div><div class="value">${signed(-charges)}</div></div>
      <div class="card kpi result ${resultat < 0 ? 'loss' : 'gain'}"><div class="label"><span class="symbol">${icon('etats')}</span>Résultat${resultat ? ` · ${resultat < 0 ? 'perte' : 'bénéfice'}` : ''}</div><div class="value">${signed(resultat)}</div></div>
      <div class="card kpi bank"><div class="label"><span class="symbol bank">${icon('bank')}</span>Mouvements bancaires</div>
        <dl class="bank-moves"><div><dt>Débit</dt><dd>${signed(Number(stats.totals.banque_debit))}</dd></div><div><dt>Crédit</dt><dd>${signed(-Number(stats.totals.banque_credit))}</dd></div></dl></div>
    </div>
    ${entryProgress(evo.saisie || [], year)}
    <div class="summary-grid">
      <section class="card monthly">
        <div class="block-heading"><h2>Activité mensuelle</h2><span class="muted small">En DT</span></div>
        <div class="chart-key"><span>Chiffre d’affaires</span><span>Charges</span></div>
        ${barChart(evo.months)}
      </section>
      <section class="card workflow">
        <div class="block-heading"><h2>Suivi du dossier</h2></div>
        <a href="#/documents" data-status="review"><span class="symbol review">${icon('agent')}</span>À vérifier <b>${d.review || 0}</b>${icon('arrow')}</a>
        <a href="#/documents" data-status="pending"><span class="symbol reading">${icon('clock')}</span>En attente <b>${d.pending || 0}</b>${icon('arrow')}</a>
        ${d.processing ? `<a href="#/documents" data-status="processing"><span class="symbol reading">${icon('documents')}</span>En lecture <b>${d.processing}</b>${icon('arrow')}</a>` : ''}
        <a href="#/documents" data-status="done"><span class="symbol done">${icon('check')}</span>Comptabilisés <b>${d.done || 0}</b>${icon('arrow')}</a>
        <a href="#/echeancier"><span class="symbol match">${icon('echeancier')}</span>Lignes à lettrer <b>${Number(evo.a_lettrer)}</b>${icon('arrow')}</a>
      </section>
    </div>
    <div class="summary-grid">
      <section class="card">
        <div class="block-heading"><h2>Derniers documents</h2><a href="#/documents" data-status="">Tout voir ${icon('arrow')}</a></div>
        ${documentsTable(documents)}
      </section>
      <section class="card">
        <div class="block-heading"><h2>Contrôles</h2><a href="#/controles">Détail ${icon('arrow')}</a></div>
        ${issues.length ? `<ul class="checks">${issues.slice(0, 5).map(checkItem).join('')}</ul>` : '<p style="color:var(--ok)">✓ Aucune anomalie détectée.</p>'}
        ${evo.dernier_releve ? '' : '<p class="small muted">Aucun relevé bancaire scanné pour l\'instant.</p>'}
      </section>
    </div>
    ${uploadCard()}`;
  main().querySelector('#dash-add').onclick = () => {
    main().querySelector('#dropzone').scrollIntoView({ block: 'center' });
    main().querySelector('#upload-mode').focus({ preventScroll: true });
  };
  main().querySelector('#dash-scan').onclick = () => {
    const modal = openModal('Scanner avec le téléphone', `
      <div class="modal-pad">
        <p>Scannez ce code avec l’appareil photo du téléphone pour ouvrir le dossier <b>${esc(c.name)}</b>.</p>
        <div class="qr-box"><span class="muted">Génération…</span></div>
        <p class="small muted" style="margin-top:12px">Ce code donne accès au dossier. Gardez-le confidentiel.</p>
      </div>`, { width: 420 });
    modal.el.querySelector('[data-close]').focus();
    generateQr(modal.el.querySelector('.qr-box'), () => {
      modal.close();
      toast('Téléphone connecté');
    }, { force: true });
  };
  main().querySelectorAll('[data-status]').forEach((link) => {
    link.onclick = () => { docFilter = link.dataset.status; docType = ''; docJournal = ''; };
  });
  main().querySelectorAll('[data-progress]').forEach((link) => {
    link.onclick = () => {
      const [journal, month] = link.dataset.progress.split('|');
      Object.assign(period, { preset: 'custom', from: `${month}-01`, to: `${month}-${daysIn(month)}`, journal });
    };
  });
  aiQuotaPopup(aiPages?.forfait);
  bindUpload(() => viewDashboard().then(() => aiQuotaPopup(aiPages?.forfait, { force: true })));
  bindDocRows();
  if (inQueue) startPolling(viewDashboard, 4000);
  else stopPolling();
}

// Jusqu'à quel mois chaque type de pièce est saisi : une ligne par journal, une case par mois.
const MONTHS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
const MONTHS_SHORT = ['Jan', 'Fév', 'Mar', 'Avr', 'Mai', 'Juin', 'Juil', 'Août', 'Sep', 'Oct', 'Nov', 'Déc'];
function entryProgress(saisie, year) {
  const now = new Date();
  const current = year < now.getFullYear() ? 13 : year > now.getFullYear() ? 0 : now.getMonth() + 1; // mois en cours
  const rows = [['ACH', 'Achats', 'balance'], ['VTE', 'Ventes', 'up'], ['BQ', 'Relevés bancaires', 'bank'], ['OD', 'Opérations diverses', 'journal']].map(([journal, label, glyph]) => {
    const months = Array.from({ length: 12 }, (_, i) => saisie.find((x) => x.journal === journal && Number(x.month) === i + 1) || null);
    const last = months.findLastIndex(Boolean);
    // Mois sautés avant le dernier mois saisi (les OD ne sont pas forcément mensuelles).
    const gaps = journal === 'OD' ? [] : months.map((m, i) => (!m && i < last ? i : -1)).filter((i) => i >= 0);
    const drafts = months.reduce((a, m) => a + (m?.drafts || 0), 0);
    const cells = months.map((m, i) => {
      const id = `${year}-${String(i + 1).padStart(2, '0')}`;
      const state = m ? (m.drafts ? 'part' : 'ok') : gaps.includes(i) ? 'gap' : i + 1 > current ? 'future' : 'none';
      const text = `${label}, ${MONTHS[i]} ${year} : ${m ? `${plural(m.n, 'écriture')}${m.drafts ? `, dont ${m.drafts} à valider` : ''}` : 'rien de saisi'}`;
      const inner = `<i class="${state}">${m ? (m.drafts ? '!' : '✓') : state === 'gap' ? '?' : ''}</i>`;
      return m ? `<a href="#/journal" data-progress="${journal}|${id}" title="${esc(text)}" aria-label="${esc(text)}">${inner}</a>` : `<span title="${esc(text)}">${inner}</span>`;
    }).join('');
    return `<div class="prog-row">
      <div class="prog-name"><span class="symbol ${journal.toLowerCase()}">${icon(glyph)}</span><div><b>${label}</b>
        <div class="small ${gaps.length ? 'prog-gap' : 'muted'}">${last < 0 ? 'Rien de saisi' : gaps.length ? `Manque : ${gaps.slice(0, 3).map((i) => MONTHS[i]).join(', ')}${gaps.length > 3 ? '…' : ''}` : drafts ? `${drafts} à valider` : 'Tout est validé'}</div></div></div>
      <div class="prog-cells">${cells}</div>
      <div class="prog-until">${last < 0 ? '<span class="muted">—</span>' : `<span class="small muted">jusqu'à</span> <b>${MONTHS[last]}</b>`}</div></div>`;
  }).join('');
  return `<section class="card entry-progress">
    <div class="block-heading"><h2>Avancement de la saisie ${year}</h2>
      <div class="prog-key small muted"><span><i class="ok">✓</i>Validé</span><span><i class="part">!</i>À valider</span><span><i class="gap">?</i>Mois manquant</span></div></div>
    <div class="prog-row prog-months" aria-hidden="true"><div></div><div class="prog-cells">${MONTHS_SHORT.map((m, i) => `<span class="${i + 1 === current ? 'now' : ''}">${m}</span>`).join('')}</div><div></div></div>
    ${rows}</section>`;
}

// Rafraîchissement automatique pendant que l'IA lit des documents. Une seule
// minuterie à la fois (startPolling), jamais deux rafraîchissements en même temps,
// et un rafraîchissement lancé avant un changement de page n'écrit rien.
let refreshing = false;
function startPolling(view, ms) {
  clearInterval(pollTimer);
  const seq = routeSeq;
  pollTimer = setInterval(() => {
    if (seq !== routeSeq) return clearInterval(pollTimer);
    softRefresh(view, seq);
  }, ms);
}
function stopPolling() {
  clearInterval(pollTimer);
}
async function softRefresh(view, seq) {
  if (document.hidden || tabFrame?.hidden || refreshing) return;
  refreshing = true;
  const y = window.scrollY;
  try {
    await view(seq);
  } catch {
    // Erreur réseau passagère : on réessaiera au prochain passage.
  } finally {
    refreshing = false;
  }
  if (seq !== routeSeq) return;
  window.scrollTo(0, y);
  if (view !== viewClients) refreshCompanyCounts().catch(() => {});
}

// Comptes bancaires du plan comptable (532… à 539…) : relevés passés sur le compte choisi.
const isBankCode = (code) => /^53[2-9]/.test(code || '');
function bankAccountOptions(selected = '') {
  const banks = (state.accountList || []).filter((a) => a.nature !== 'R' && isBankCode(a.code));
  return `<option value="">— Compte bancaire du relevé —</option>${banks.map((a) => `<option value="${esc(a.code)}" ${a.code === selected ? 'selected' : ''}>${esc(a.code)} · ${esc(a.label)}</option>`).join('')}
    <option value="__new">＋ Nouveau compte bancaire…</option>`;
}
// Crée un compte bancaire (5321 + numéro suivant) et renvoie son code, ou null.
async function createBankAccount() {
  const name = prompt('Nom du nouveau compte bancaire (ex. BIAT agence Sfax, Amen Bank compte 2) :');
  if (!name || !name.trim()) return null;
  const list = state.accountList || [];
  const base = list.find((a) => a.code.startsWith('5321') && /0+$/.test(a.code.slice(4)))?.code || '53210000';
  const same = list.filter((a) => a.code.length === base.length && a.code.startsWith('5321')).map((a) => Number(a.code));
  const code = String(Math.max(Number(base), ...same) + 1);
  await api(`/companies/${state.companyId}/accounts`, { method: 'POST', body: { code, label: name.trim() } });
  await loadPlan(true);
  toast(`Compte ${code} « ${name.trim()} » ajouté au plan comptable`);
  return code;
}
// Sélecteur de compte bancaire : « Nouveau compte… » crée le compte puis le sélectionne.
function bindBankSelect(select, selected = '') {
  let last = selected;
  select.innerHTML = bankAccountOptions(selected);
  select.addEventListener('change', async () => {
    if (select.value !== '__new') { last = select.value; return; }
    const code = await createBankAccount().catch((err) => { toast(err.message, 'error'); return null; });
    last = code || last;
    select.innerHTML = bankAccountOptions(last);
    select.dispatchEvent(new Event('change'));
  });
}

// Page d'un relevé : compte bancaire sur lequel passent ses mouvements (modifiable).
function bankAccountCard(doc, entries) {
  const used = entries.flatMap((e) => e.lines || []).find((l) => isBankCode(l.account))?.account || '';
  const current = doc.bank_account || used;
  const missing = !doc.bank_account && (doc.warnings || []).some((w) => /plusieurs comptes bancaires/.test(w));
  return `<div class="card" style="margin-bottom:14px" id="bank-account-card">
    <h2>Compte bancaire</h2>
    <p class="small muted">Tous les mouvements de ce relevé passent sur ce compte du plan comptable.${doc.bank_account ? '' : missing ? ' <b>Aucun compte choisi</b> : le dossier en a plusieurs.' : current ? ' Compte déduit du relevé : vérifiez-le.' : ''}</p>
    <div class="row"><select id="doc-bank-account" style="width:auto;max-width:360px"></select>
      <button class="primary small" id="doc-bank-apply">Appliquer</button></div>
  </div>`;
}

function uploadCard() {
  return `
  <div class="card">
    <h2>Ajouter des documents</h2>
    <div class="dropzone" id="dropzone">
      <div class="drop-icon" aria-hidden="true">${icon('upload')}</div>
      <p><b>Glissez ici vos factures, tickets ou relevés</b><br><span class="muted small">PDF, photos, Excel (.xlsx) ou CSV · Plusieurs fichiers acceptés</span></p>
      <div class="row" style="justify-content:center">
        <select id="upload-mode" style="width:auto" aria-label="Regroupement des fichiers">
          <option value="separate">Chaque fichier = un document</option>
          <option value="single">Tous les fichiers = un seul document (plusieurs pages)</option>
        </select>
        <select id="type-hint" aria-label="Type de document" style="width:auto">
          <option value="auto">Type : détection automatique</option>
          <option value="facture_achat">Factures d'achat / tickets</option>
          <option value="facture_vente">Factures de vente</option>
          <option value="releve_bancaire">Relevés bancaires</option>
        </select>
        <select id="bank-account" class="hidden" style="width:auto;max-width:340px" aria-label="Compte bancaire du relevé"></select>
        <button class="primary" id="choose-files" type="button">${icon('plus')} Choisir des fichiers</button>
        <input type="file" id="file-input" multiple accept="image/*,application/pdf,.xlsx,.csv" class="hidden">
      </div>
      <div role="status" id="upload-status" class="small muted" style="margin-top:8px">${esc(uploadReport?.status || '')}</div>
      <div class="progress hidden" id="upload-progress"><div></div></div>
      <ul class="upload-list" id="upload-list">${uploadReport?.list || ''}</ul>
    </div>
  </div>`;
}

const isSheetMime = (m) => /spreadsheetml|text\/csv/.test(m || '');

// Résultat du dernier envoi, conservé quand la page se rafraîchit (documents en cours).
let uploadReport = null;

function bindUpload(after) {
  const seq = routeSeq;
  const zone = main().querySelector('#dropzone');
  const input = main().querySelector('#file-input');
  const status = main().querySelector('#upload-status');
  const list = main().querySelector('#upload-list');
  const bar = main().querySelector('#upload-progress');
  const BATCH = 8; // fichiers par envoi : de gros lots passent aussi sur une connexion lente
  const send = async (fileList) => {
    const files = [...fileList].filter((f) => f.type.startsWith('image/') || f.type === 'application/pdf' || /\.(xlsx|csv|xls)$/i.test(f.name));
    if (!files.length) return;
    const mode = main().querySelector('#upload-mode').value;
    const typeHint = main().querySelector('#type-hint').value;
    const bankAccount = typeHint === 'releve_bancaire' && !isClient() ? main().querySelector('#bank-account').value : '';
    if (typeHint === 'releve_bancaire' && !isClient() && !bankAccount) {
      toast('Choisissez d\'abord le compte bancaire du relevé (plan comptable).', 'error');
      main().querySelector('#bank-account').focus();
      input.value = '';
      return;
    }
    // En mode « un seul document », tout part dans un seul envoi.
    const batches = mode === 'single' ? [files] : Array.from({ length: Math.ceil(files.length / BATCH) }, (_, i) => files.slice(i * BATCH, (i + 1) * BATCH));
    list.innerHTML = files.map((f, i) => `<li data-f="${i}"><span class="t">${esc(f.name)}</span><span class="badge pending">En attente</span></li>`).join('');
    bar.classList.remove('hidden');
    let done = 0, sent = 0, dups = 0, failed = 0;
    const mark = (i, cls, label) => { const li = list.querySelector(`[data-f="${i}"] .badge`); if (li) { li.className = `badge ${cls}`; li.textContent = label; } };
    for (const batch of batches) {
      const first = files.indexOf(batch[0]);
      status.textContent = `Préparation des fichiers ${first + 1} à ${first + batch.length} sur ${files.length}…`;
      const form = new FormData();
      for (const f of batch) form.append('files', await compressImage(f));
      form.append('type_hint', typeHint);
      if (bankAccount) form.append('bank_account', bankAccount);
      form.append('mode', mode);
      batch.forEach((_, j) => mark(first + j, 'processing', 'Envoi…'));
      try {
        const res = await uploadWithProgress(`/companies/${state.companyId}/documents`, form, (p) => {
          bar.firstElementChild.style.width = `${Math.round(((done + p * batch.length) / files.length) * 100)}%`;
        });
        // Un résultat par document, dans l'ordre : un par fichier, ou un seul en mode « un document ».
        batch.forEach((f, j) => {
          const r = res.results?.[mode === 'single' ? 0 : j];
          if (r?.duplicate) mark(first + j, 'duplicate', 'Déjà importé');
          else mark(first + j, 'done', 'Envoyé');
        });
        dups += (res.results || []).filter((r) => r.duplicate).length;
        sent += res.ids.length;
      } catch (err) {
        failed += batch.length;
        batch.forEach((_, j) => mark(first + j, 'error', err.message.slice(0, 60)));
      }
      done += batch.length;
      bar.firstElementChild.style.width = `${Math.round((done / files.length) * 100)}%`;
    }
    status.textContent = `${sent} document(s) envoyé(s)${dups ? `, ${dups} déjà importé(s)` : ''}${failed ? `, ${failed} fichier(s) en erreur` : ''}.`;
    uploadReport = { status: status.textContent, list: list.innerHTML, at: location.hash };
    if (sent) toast(`${sent} document(s) envoyé(s). L'IA s'en occupe.`);
    else if (dups && !failed) toast('Ces documents ont déjà été importés.', 'error');
    input.value = '';
    setTimeout(() => { if (seq === routeSeq) after(); }, 1200);
  };
  zone.querySelector('#choose-files').onclick = () => input.click();
  input.addEventListener('change', () => send(input.files));
  // Relevés bancaires : choix du compte du plan comptable avant l'envoi.
  const typeSel = main().querySelector('#type-hint');
  const bankSel = main().querySelector('#bank-account');
  const showBank = async () => {
    const on = typeSel.value === 'releve_bancaire' && !isClient();
    if (on && !bankSel.options.length) {
      await loadPlan();
      const banks = (state.accountList || []).filter((a) => a.nature !== 'R' && isBankCode(a.code));
      bindBankSelect(bankSel, banks.length === 1 ? banks[0].code : '');
    }
    bankSel.classList.toggle('hidden', !on);
  };
  typeSel.addEventListener('change', showBank);
  ['dragenter', 'dragover'].forEach((ev) => zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.remove('over'); }));
  zone.addEventListener('drop', (e) => send(e.dataTransfer.files));
}

async function generateQr(slot, onPaired, { force = false } = {}) {
  // Version installée au cabinet : le téléphone passe par le relais de l'éditeur (scan de
  // partout, même hors du cabinet). Le lien reste valable jusqu'à la déconnexion du téléphone :
  // il n'est créé qu'à la demande (un QR = un téléphone).
  if (isLocal()) {
    if (!force) {
      slot.innerHTML = '<button class="ghost" type="button">📱 Afficher le QR code de connexion</button>';
      slot.querySelector('button').onclick = () => { slot.innerHTML = '<span class="muted small">Génération…</span>'; generateQr(slot, onPaired, { force: true }); };
      return null;
    }
    try {
      const { qr, url } = await api('/local/relay/devices', { method: 'POST', body: {} });
      slot.innerHTML = qr;
      slot.title = url;
      return url;
    } catch (err) {
      slot.innerHTML = `<span class="small">${esc(err.message)}</span>`;
      return null;
    }
  }
  try {
    const { qr, url, token } = await api('/pairing', { method: 'POST', body: { company_id: state.companyId } });
    slot.innerHTML = qr;
    slot.title = url;
    if (onPaired) {
      const t = setInterval(async () => {
        if (!document.body.contains(slot)) return clearInterval(t);
        const s = await api(`/pairing/${token}`).catch(() => null);
        if (s?.used) { clearInterval(t); onPaired(); }
        if (s?.expired) { clearInterval(t); slot.innerHTML = '<button id="qr-renew">QR expiré — générer un nouveau</button>'; slot.querySelector('#qr-renew').onclick = () => generateQr(slot, onPaired); }
      }, 3000);
    }
    return url;
  } catch (err) {
    slot.innerHTML = `<span class="small">${esc(err.message)}</span>`;
    return null;
  }
}

// --- Documents -----------------------------------------------------------------

function documentsTable(documents) {
  if (!documents.length) return '<p class="muted">Aucun document pour l\'instant.</p>';
  return `<div class="table-wrap doc-list"><table>
    <thead><tr><th>Reçu le</th><th>Document</th><th>Type</th><th>Statut</th></tr></thead>
    <tbody>${documents.map((d) => `
      <tr class="clickable" data-doc="${d.id}">
        <td class="small">${fmtDateTime(d.created_at)}<br><span class="muted">${d.source === 'mobile' ? `${icon('telephone')} Téléphone` : `${icon('web')} Web`}${d.user_name ? ` · ${esc(d.user_name)}` : ''}</span></td>
        <td><a href="#/documents/${d.id}">${esc(d.summary || d.original_name || 'Document')}</a>${d.error ? (d.status === 'pending'
          ? `<div class="small muted">⏳ Nouvel essai automatique dans quelques minutes (${esc(d.error)})</div>`
          : `<div class="small" style="color:var(--danger)">${esc(d.error)}</div>`) : ''}</td>
        <td class="small">${esc(DOC_TYPE_LABELS[d.doc_type] || (d.status === 'pending' || d.status === 'processing' ? '…' : ''))}</td>
        <td>${docBadge(d)}</td>
      </tr>`).join('')}</tbody></table></div>`;
}

function bindDocRows() {
  main().querySelectorAll('[data-doc]').forEach((tr) => tr.addEventListener('click', (event) => {
    if (!event.target.closest('a')) location.hash = `#/documents/${tr.dataset.doc}`;
  }));
}

let docFilter = '', docType = '', docJournal = '';

// --- Pages IA : compteur et forfait ---------------------------------------------
const plural = (n, word) => `${new Intl.NumberFormat('fr-FR').format(n)} ${word}${n > 1 ? 's' : ''}`;
const nextMonth = () => { const d = new Date(); return fmtDate(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 10)); };
// Barre « pages lues / forfait », avec l'alerte à 80 % puis au blocage.
function pagesMeter(f) {
  const pct = f.limit ? Math.min(100, Math.round((f.used / f.limit) * 100)) : 100;
  const level = f.exhausted ? 'full' : pct >= 80 ? 'high' : '';
  return `<div class="pages-meter ${level}" role="meter" aria-label="Pages IA" aria-valuemin="0" aria-valuemax="${f.limit}" aria-valuenow="${f.used}"><i style="width:${pct}%"></i></div>`;
}
function aiPagesCard(p) {
  if (!p) return '';
  const f = p.forfait;
  if (!f || f.limit === null) {
    return `<div class="card pages-card"><span class="symbol reading">${icon('documents')}</span>
      <div><b>Pages lues par l'IA</b><div class="small muted">${plural(p.dossier, 'page')} pour ce dossier, dont ${p.dossier_month} ce mois-ci · cabinet : ${plural(p.cabinet_month, 'page')} ce mois-ci</div></div></div>`;
  }
  const left = Math.max(0, f.limit - f.used);
  return `<div class="card pages-card"><span class="symbol reading">${icon('documents')}</span>
    <div class="pages-body"><div class="row"><b>Pages lues par l'IA${f.total ? '' : ' ce mois'}</b><span class="spacer"></span><b class="pages-count">${new Intl.NumberFormat('fr-FR').format(f.used)} / ${new Intl.NumberFormat('fr-FR').format(f.limit)}</b></div>
      ${pagesMeter(f)}
      <div class="small muted">${f.exhausted ? `Forfait atteint : la lecture par l'IA est arrêtée jusqu'${f.total ? 'au passage à un pack' : `au ${nextMonth()}, ou dès que l'éditeur ajoute des pages`}.` : `Reste ${plural(left, 'page')} pour tout le cabinet`}
        · ce dossier : ${plural(p.dossier, 'page')}, dont ${p.dossier_month} ce mois-ci</div></div></div>`;
}
// Forfait atteint : message affiché une fois par jour, et à chaque nouvel envoi de documents.
function aiQuotaPopup(f, { force = false } = {}) {
  if (!f?.exhausted || document.querySelector('.modal-backdrop')) return false;
  const key = `${new Date().toISOString().slice(0, 10)}|${f.limit}`;
  if (!force && store('ec_ai_quota_seen') === key) return false;
  store('ec_ai_quota_seen', key);
  const m = openModal('Forfait de pages IA atteint', `<div class="modal-pad">
    <p>${f.limit === null ? 'Votre cabinet a utilisé toutes ses pages IA.' : `Votre cabinet a utilisé <b>${plural(f.used, 'page')} IA</b> sur les <b>${new Intl.NumberFormat('fr-FR').format(f.limit)}</b> ${f.total ? 'du compte démo' : `de ce mois${f.plan ? ` (Pack ${esc(f.plan)})` : ''}`}.`}</p>
    <p>L'IA ne lit plus les documents. Ceux que vous importez restent « En attente » : rien n'est perdu, et vous pouvez toujours saisir les écritures à la main.</p>
    <p>La lecture reprend toute seule ${f.total ? 'dès que l\'éditeur passe votre licence à un pack' : `le <b>${nextMonth()}</b>, ou dès que l'éditeur ajoute des pages à votre licence`}. Aucune nouvelle clé n'est nécessaire.</p>
    <div class="row"><span class="spacer"></span>${isCabinetAdmin() ? '<a class="btn" href="#/licence" data-close>Voir ma licence</a>' : ''}<button class="primary" data-close>J'ai compris</button></div></div>`, { width: 520 });
  m.el.querySelector('button.primary').focus();
  return true;
}

// Compteur des documents importés du dossier : total, par type, ce mois-ci.
function docCounters(counts) {
  const sum = (f, k = 'n') => counts.filter(f).reduce((a, x) => a + x[k], 0);
  const total = sum(() => true);
  const kpi = (label, n, sub = '') => `<div class="card kpi"><div class="label">${label}</div><div class="value">${n}</div>${sub ? `<div class="small muted">${sub}</div>` : ''}</div>`;
  const ofType = (...types) => sum((x) => types.includes(x.doc_type));
  const others = total - ofType('facture_achat', 'avoir_achat', 'facture_vente', 'avoir_vente', 'releve_bancaire');
  return `<div class="kpis doc-counters" style="margin-bottom:16px">
    ${kpi('Documents importés', total, `${sum(() => true, 'pages')} page(s) · ${sum(() => true, 'month')} ce mois-ci`)}
    ${kpi('Achats', ofType('facture_achat', 'avoir_achat'), 'factures et avoirs fournisseurs')}
    ${kpi('Ventes', ofType('facture_vente', 'avoir_vente'), 'factures et avoirs clients')}
    ${kpi('Relevés bancaires', ofType('releve_bancaire'))}
    ${kpi('Autres', others, sum((x) => ['pending', 'processing'].includes(x.status)) ? `${sum((x) => ['pending', 'processing'].includes(x.status))} en cours de lecture` : 'tickets, non lus…')}
  </div>`;
}

async function viewDocuments(seq = routeSeq) {
  const c = company();
  const asked = new URLSearchParams({ limit: 300, status: docFilter, type: docType, journal: docJournal }).toString();
  const [{ documents, counts = [], scoped = counts, ai_pages: aiPages }] = await Promise.all([api(`/companies/${c.id}/documents?${asked}`), loadPlan()]);
  const isTodo = (x) => ['review', 'pending', 'processing', 'error'].includes(x.status);
  // [valeur, libellé, lignes comptées]
  const filters = [['', 'Tous', () => true], ['todo', 'Reste à faire', isTodo],
    ...(isClient() ? [['done', 'Comptabilisés', (x) => x.status === 'done']] : [
      ['done_agent', 'Comptabilisés par agent', (x) => x.done_by === 'agent'], ['done_ia', 'Comptabilisés avec IA', (x) => x.done_by === 'ia']]),
    ...[['review', 'À vérifier'], ['pending', 'En attente'], ['processing', 'En cours'], ['error', 'Erreurs'], ['duplicate', 'Doublons']]
      .map(([v, l]) => [v, l, (x) => x.status === v])];
  // Arrivée depuis le tableau de bord avec « Comptabilisés » : les deux ensemble.
  if (docFilter === 'done' && !isClient()) filters.splice(2, 0, ['done', 'Tous les comptabilisés', (x) => x.status === 'done']);
  if (seq !== routeSeq) return;
  // Filtre changé pendant le chargement : la demande suivante affichera la bonne liste.
  if (asked !== new URLSearchParams({ limit: 300, status: docFilter, type: docType, journal: docJournal }).toString()) return;
  main().innerHTML = `
    <div class="page-head"><h1>Documents</h1><span class="spacer"></span>
      ${isClient() ? '' : '<button id="docs-rebuild" title="Recalcule les écritures des documents déjà lus avec les règles actuelles (libellé unique, retenues à la source, devises…), sans relancer l\'IA. Les écritures validées par le cabinet ne sont pas touchées.">↻ Appliquer les règles actuelles</button>'}
      <button id="docs-export">⬇ Exporter la liste</button></div>
    ${closedBanner('Les documents datés de cette année ne seront plus passés en écriture')}
    ${docCounters(counts)}
    ${aiPagesCard(aiPages)}
    ${uploadCard()}
    <div class="card" style="margin-top:16px">
      <div class="filters doc-selects">
        <div><label for="doc-type">Type de document</label><select id="doc-type"><option value="">Tous les types</option>${Object.entries(DOC_TYPE_LABELS).map(([k, l]) => `<option value="${k}" ${docType === k ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></div>
        ${isClient() ? '' : `<div><label for="doc-journal">Journal</label><select id="doc-journal"><option value="">Tous les journaux</option>${journalOptions(docJournal)}</select></div>`}
        ${docType || docJournal ? '<button class="ghost small" id="doc-clear">Effacer les filtres</button>' : ''}</div>
      <div class="row doc-filters" style="margin-bottom:10px" role="group" aria-label="Filtrer par statut">${filters.map(([v, l, match]) => {
        const n = scoped.filter(match).reduce((a, x) => a + x.n, 0);
        return `<button class="${docFilter === v ? 'primary' : ''}" data-filter="${v}" aria-pressed="${docFilter === v}">${l} <span class="count-chip">${n}</span></button>`;
      }).join('')}
        ${!isClient() && documents.some((d) => d.status === 'error') ? '<span class="spacer"></span><button id="retry-errors">↻ Relancer les documents en erreur</button>' : ''}</div>
      ${!documents.length && (docType || docJournal || docFilter) ? '<p class="muted">Aucun document avec ces filtres.</p>' : documentsTable(documents)}
    </div>`;
  main().querySelector('#doc-type').addEventListener('change', (e) => { docType = e.target.value; viewDocuments(); });
  main().querySelector('#doc-journal')?.addEventListener('change', (e) => { docJournal = e.target.value; viewDocuments(); });
  main().querySelector('#doc-clear')?.addEventListener('click', () => { docType = ''; docJournal = ''; viewDocuments(); });
  main().querySelectorAll('[data-filter]').forEach((b) => b.addEventListener('click', () => { docFilter = b.dataset.filter; viewDocuments(); }));
  bindUpload(() => viewDocuments().then(() => aiQuotaPopup(aiPages?.forfait, { force: true })));
  bindDocRows();
  aiQuotaPopup(aiPages?.forfait);
  main().querySelector('#docs-rebuild')?.addEventListener('click', async (ev) => {
    if (!confirm('Recalculer les écritures des documents déjà lus avec les règles actuelles (libellé unique, retenues à la source, devises) ?\n\nL\'IA n\'est pas relancée (aucun crédit utilisé). Les documents dont une écriture a été validée par le cabinet (en vert) ne sont pas modifiés.')) return;
    ev.target.disabled = true;
    try {
      const r = await api(`/companies/${c.id}/documents/rebuild`, { method: 'POST' });
      toast(r.rebuilt ? `${r.rebuilt} document(s) recalculé(s)` : 'Aucun document à recalculer');
      refreshCompanyCounts();
      viewDocuments();
    } catch (err) { toast(err.message, 'error'); ev.target.disabled = false; }
  });
  main().querySelector('#docs-export').addEventListener('click', (ev) => {
    downloadExcel(c.id, {
      filename: `documents-${c.name}`, title: 'Documents reçus', subtitle: `${documents.length} documents`,
      columns: [{ header: 'N°', type: 'int' }, { header: 'Reçu le', type: 'datetime' }, 'Source', 'Type', { header: 'Document', width: 45 }, 'Statut', { header: 'Erreur', width: 40 }],
      rows: documents.map((d) => [d.id, d.created_at, d.source === 'mobile' ? 'Téléphone' : 'Web', DOC_TYPE_LABELS[d.doc_type] || '', d.summary || d.original_name, docStatusText(d), d.error || '']),
    }, ev.currentTarget);
  });
  main().querySelector('#retry-errors')?.addEventListener('click', async () => {
    const { count } = await api(`/companies/${c.id}/documents/retry-errors`, { method: 'POST' });
    toast(`${count} document(s) renvoyé(s) à l'IA`);
    viewDocuments();
  });
  if (documents.some((d) => d.status === 'pending' || d.status === 'processing')) {
    startPolling(viewDocuments, 4000);
  } else {
    stopPolling();
  }
}

async function viewDocument(id) {
  const data = await api(`/documents/${id}`);
  // Lien direct vers un document d'un autre dossier : on passe sur son dossier
  // (plan comptable, comptes et barre latérale de ce dossier).
  const docCompany = data.document?.company_id;
  if (docCompany && docCompany !== state.companyId && state.companies.some((c) => c.id === docCompany)) {
    state.companyId = docCompany;
    store('ec_company', String(docCompany));
    renderSidebar();
  }
  if (data.role === 'client') return viewClientDocument(data);
  const [{ document: doc, pages, entries }, plan] = [data, await loadPlan()];
  const isBankDoc = doc.extracted?.doc_type === 'releve_bancaire';
  const bankTable = isBankDoc && bankView === 'table' && entries.length > 0;
  const notes = (doc.warnings || []).filter((w) => w.startsWith('Note IA'));
  // En vue tableau, le filtre « À classer » remplace l'avertissement sur les mouvements en 461.
  const warnings = (doc.warnings || []).filter((w) => !w.startsWith('Note IA') && !(bankTable && /mis en compte d'attente 461/.test(w)));
  const preview = previewTools(pages) + pages
    .map((p) => (p.mime === 'application/pdf' || isSheetMime(p.mime)
      ? `<div class="page-wrap"><iframe src="/api/documents/${doc.id}/pages/${p.page_no}" title="Page ${p.page_no}"></iframe></div>${isSheetMime(p.mime) ? `<a class="btn small" href="/api/documents/${doc.id}/pages/${p.page_no}?download=1">⬇ Fichier d'origine</a>` : ''}`
      : `<div class="page-wrap"><a href="/api/documents/${doc.id}/pages/${p.page_no}" target="_blank"><img src="/api/documents/${doc.id}/pages/${p.page_no}" alt="Page ${p.page_no}" loading="lazy"></a></div>`))
    .join('');

  const entriesBlock = `
        <div class="row" style="margin-bottom:12px">
          <h2 style="margin:0">${bankTable ? `Mouvements (${entries.length})` : `Écritures générées (${entries.length})`}</h2><span class="spacer"></span>
          ${isBankDoc ? '<button id="bank-stats">Statistiques du relevé</button>' : ''}
          ${isBankDoc && entries.length ? `<button id="bank-view-toggle">${bankTable ? '☰ Vue détaillée (écritures)' : '▦ Vue tableau'}</button>` : ''}
        </div>
        <div id="entries">${bankTable ? bankTableHtml(entries) : entries.map(entryEditor).join('')}</div>
        ${!bankTable && entries.some((e) => !isHumanValidated(e)) ? '<div class="row validate-all-row"><span class="spacer"></span><button class="primary" id="validate-all">✓ Tout valider</button></div>' : ''}
`;

  // Saisie à la main : quand l'IA n'a pas su lire le document (erreur, aucune écriture)
  // un encadré bien visible ; sinon un simple bouton pour ajouter une écriture.
  const reading = doc.status === 'pending' || doc.status === 'processing';
  const aiFailed = !reading && doc.status !== 'duplicate' && (doc.status === 'error' || entries.length === 0);
  const manualCard = reading || doc.status === 'duplicate' ? '' : aiFailed
    ? `<div class="card manual-card" style="margin-bottom:14px">
        <h2>✍ Saisie manuelle</h2>
        <p class="muted" style="margin-top:0">L'IA n'a pas pu lire ou comprendre ce document. Saisissez son écriture à la main en regardant l'image : elle sera rattachée à ce document.</p>
        <button class="primary" id="doc-manual">✍ Saisir l'écriture à la main</button>
      </div>`
    : `<div class="row" style="margin-bottom:10px"><span class="spacer"></span><button class="small" id="doc-manual" title="Ajouter une écriture saisie à la main, rattachée à ce document">✍ Ajouter une écriture à la main</button></div>`;

  main().innerHTML = `
    <div class="page-head sticky-head">
      ${ledgerReturn?.doc === doc.id && ledgerReturn.company === doc.company_id ? `<a class="btn primary" id="back-ledger" href="${esc(ledgerReturn.hash)}">← Retour au grand livre</a>` : ''}
      <a href="#/documents" class="btn">← Documents</a>
      <h1>${esc(doc.summary || doc.original_name)}</h1>
      ${docBadge(doc)}
      <span class="spacer"></span>
      ${peekAvailable() ? '<button id="compare-side" title="Garder ce document ouvert et afficher un autre dossier (ou un autre document de ce client) à droite">⧉ Comparer à côté</button>' : ''}
    </div>
    <div class="doc-grid">
      <div class="card preview">${preview}</div>
      <div>
        ${doc.status === 'pending' || doc.status === 'processing' ? '<div class="alert info">L\'IA lit ce document… la page se met à jour toute seule.</div>' : ''}
        ${doc.status === 'duplicate' ? `<div class="alert warn"><b>Document déjà importé.</b> Il n'a pas été comptabilisé une deuxième fois.
          <div class="row" style="margin-top:8px">${doc.duplicate_of ? `<a class="btn small" href="#/documents/${doc.duplicate_of}">Voir l'original (n° ${doc.duplicate_of})</a>` : ''}
          <button class="small" id="not-duplicate">Ce n'est pas un doublon : comptabiliser</button></div></div>` : ''}
        ${doc.error ? `<div class="alert ${doc.status === 'pending' ? 'info' : 'error'}">${doc.status === 'pending' ? '⏳ Nouvel essai automatique dans quelques minutes : ' : ''}${esc(doc.error)}</div>` : ''}
        ${notes.map((n) => `<div class="alert info">${esc(n)}</div>`).join('')}
        ${warnings.length ? `<div class="alert warn"><b>Points à vérifier</b><ul>${warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>` : ''}
        ${isBankDoc && ['done', 'review'].includes(doc.status) ? bankAccountCard(doc, entries) : ''}
        ${fxCard(doc)}
        ${doc.extracted ? `<div class="card" style="margin-bottom:14px">
          <h2>Ce que l'IA a lu</h2>
          ${extractedDetails(doc.extracted)}
        </div>` : ''}
        ${manualCard}
        ${bankTable ? '' : entriesBlock}
        <div class="row" style="margin-top:14px"><span class="spacer"></span><button class="danger" id="delete-doc">Supprimer le document</button></div>
      </div>
    </div>
    ${bankTable ? `<div class="bank-section">${entriesBlock}</div>` : ''}`;

  main().querySelectorAll('.entry-card').forEach((card) => bindEntryEditor(card, entries.find((x) => x.id === Number(card.dataset.entry)), {
    // Une écriture de ce document a aussi reçu le changement : on recharge la page.
    onApplied: (ids) => { if (ids.some((x) => entries.some((e) => e.id === x))) viewDocument(id); },
  }));
  main().querySelector('#bank-stats')?.addEventListener('click', async () => {
    // Relu sur le serveur : une ligne validée seule ne recharge pas la page.
    try { const fresh = await api(`/documents/${id}`); showBankStats(fresh.document, fresh.entries); } catch (err) { toast(err.message, 'error'); }
  });
  if (bankTable) bindBankTable(doc, entries, () => viewDocument(id));
  main().querySelector('#bank-view-toggle')?.addEventListener('click', () => {
    bankView = bankView === 'table' ? 'detail' : 'table';
    store('ec_bank_view', bankView);
    viewDocument(id);
  });
  bindRotation(main().querySelector('.preview'), doc.id);
  main().querySelector('#fx-apply')?.addEventListener('click', async () => {
    const rate = main().querySelector('#fx-rate').value;
    try {
      await api(`/documents/${doc.id}/fx`, { method: 'POST', body: { rate } });
      toast('Écritures recalculées en dinars avec ce taux');
      viewDocument(id);
    } catch (err) { toast(err.message, 'error'); }
  });
  main().querySelector('#compare-side')?.addEventListener('click', () => openPeek());
  main().querySelector('#doc-manual')?.addEventListener('click', () => openEntryModal(null, () => { refreshCompanyCounts(); viewDocument(id); }, manualDefaults(doc)));
  main().querySelector('#validate-all')?.addEventListener('click', async () => {
    await api(`/documents/${doc.id}/validate`, { method: 'POST' });
    toast('Écritures validées');
    refreshCompanyCounts();
    viewDocument(id);
  });
  main().querySelector('#not-duplicate')?.addEventListener('click', async () => {
    await api(`/documents/${doc.id}/not-duplicate`, { method: 'POST' });
    toast('Le document va être comptabilisé');
    viewDocument(id);
  });
  const docBankSel = main().querySelector('#doc-bank-account');
  if (docBankSel) {
    const used = entries.flatMap((e) => e.lines || []).find((l) => isBankCode(l.account))?.account || '';
    bindBankSelect(docBankSel, doc.bank_account || used);
    main().querySelector('#doc-bank-apply').addEventListener('click', async () => {
      const account = docBankSel.value;
      if (!account || account === '__new') return toast('Choisissez le compte bancaire.', 'error');
      if (entries.some(isHumanValidated) && !confirm('Des écritures de ce relevé ont été validées à la main : elles seront refaites sur ce compte. Continuer ?')) return;
      try {
        await api(`/documents/${doc.id}/bank-account`, { method: 'POST', body: { account } });
        toast(`Relevé passé sur le compte ${account}`);
        refreshCompanyCounts();
        viewDocument(id);
      } catch (err) { toast(err.message, 'error'); }
    });
  }
  main().querySelector('#delete-doc').addEventListener('click', async () => {
    if (!confirm('Supprimer ce document et ses écritures ?')) return;
    await api(`/documents/${doc.id}`, { method: 'DELETE' });
    refreshCompanyCounts();
    location.hash = '#/documents';
  });
  if (doc.status === 'pending' || doc.status === 'processing') {
    clearInterval(pollTimer);
    const seq = routeSeq;
    pollTimer = setInterval(async () => {
      if (seq !== routeSeq) return clearInterval(pollTimer);
      const r = await api(`/documents/${id}`).catch(() => null);
      if (!r || seq !== routeSeq) return;
      if (r.document.status !== 'pending' && r.document.status !== 'processing') { clearInterval(pollTimer); viewDocument(id); refreshCompanyCounts(); }
    }, 3000);
  }
}

// Valeurs proposées pour une écriture saisie à la main depuis un document :
// journal selon le type, date, n° de pièce et libellé tirés de ce que l'IA a pu lire.
function manualDefaults(doc) {
  const x = doc.extracted || {};
  const inv = x.invoice || {};
  const type = x.doc_type || doc.doc_type || doc.type_hint || '';
  const journal = /achat/.test(type) ? 'ACH' : /vente/.test(type) ? 'VTE' : type === 'releve_bancaire' ? 'BQ' : type === 'ticket_caisse' ? 'CAI' : 'OD';
  const partner = /vente/.test(type) ? inv.customer_name : inv.supplier_name;
  const d = {
    journal,
    piece_ref: String(inv.number || '').slice(0, 100),
    label: String(doc.summary || [partner, inv.number].filter(Boolean).join(' ') || '').slice(0, 250),
    document_id: doc.id,
  };
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(inv.date || ''))) d.entry_date = inv.date;
  return d;
}

// --- Relevé bancaire : tableau des mouvements ------------------------------------
// Un relevé de plusieurs pages donne des centaines d'écritures : au lieu de les valider
// une par une, une ligne par mouvement avec son compte de contrepartie, des filtres,
// la sélection multiple, un compte pour toute la sélection, « appliquer aux
// mouvements semblables » et la validation en masse. Le compte choisi est retenu
// pour les prochains relevés (par tiers ou par libellé).

let bankView = store('ec_bank_view') || 'table';
const bankState = { filter: 'all', search: '' };

// Même signature que bankLabelKey côté serveur (src/accounting/entries.js).
function bankSig(label) {
  const words = String(label || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z؀-ۿ]+/g, ' ').split(' ').filter((w) => w.length > 1);
  const sig = words.slice(0, 6).join(' ');
  return words.length < 2 || sig.replace(/ /g, '').length < 7 ? '' : sig;
}

// Caisse ↔ banque : les deux lignes de passage par le compte 58 ne sont pas la contrepartie
// (même règle que withoutTransfer côté serveur, src/accounting/plan-resolve.js).
function directLines(lines) {
  const via = lines.filter((l) => l.account.startsWith('58'));
  return via.length === 2 && Number(via[0].debit) === Number(via[1].credit) && Number(via[0].credit) === Number(via[1].debit)
    && lines.some((l) => l.account.startsWith('54')) && lines.some((l) => /^53[2-9]/.test(l.account)) ? lines.filter((l) => !via.includes(l)) : lines;
}

function bankRow(e) {
  const lines = directLines(e.lines);
  const bl = lines.find((l) => /^53[2-9]/.test(l.account)) || {};
  const cp = lines.find((l) => !/^53[2-9]/.test(l.account)) || {};
  const human = isHumanValidated(e);
  const todo = cp.account?.startsWith('461');
  return { e, bl, cp, human, todo, out: Number(bl.credit) || 0, in: Number(bl.debit) || 0, multi: lines.length !== 2, sig: bankSig(e.label), partner: (e.partner || '').toLowerCase() };
}
// Montant affiché dans un champ : « 1234,500 » (vide si nul).
const amountField = (v) => (v ? Number(v).toFixed(3).replace('.', ',') : '');
const amountOf = (s) => Number(String(s || '').replace(/\s/g, '').replace(',', '.')) || 0;

function showBankStats(doc, entries) {
  const bank = doc.extracted.bank || {};
  const currency = String(bank.currency || 'TND').toUpperCase();
  const foreign = !['TND','DT','TD','DTN'].includes(currency);
  const rows = entries.map(bankRow);
  // Ne jamais additionner les montants convertis en dinars à un solde en devises.
  const moves = foreign || !rows.length ? (bank.transactions || []).map(t => ({ in: t.amount_in, out: t.amount_out })) : rows;
  const sums = totals(moves.map(m => ({ debit: m.out, credit: m.in })));
  const done = rows.filter(r => r.human).length;
  const stateLabel = !done ? 'À traiter' : done === rows.length ? 'Traité' : 'Partiellement traité';
  const account = doc.bank_account || rows.find(r => r.bl.account)?.bl.account;
  const month = (bank.period_start || rows[0]?.e.entry_date || '').slice(0, 7);
  const period = month && bank.period_end?.startsWith(month) ? declMonthName(month) :
    [bank.period_start, bank.period_end].filter(Boolean).map(fmtDate).join(' – ') || month;
  const metric = (label, value, cls = '') => `<div class="stat ${cls}"><strong>${esc(value)}</strong><span>${esc(label)}</span></div>`;
  const balance = (label, n) => n == null || n === '' ? metric(label, '—') :
    metric(label + (n < 0 ? ' · Débit' : n > 0 ? ' · Crédit' : ''), money(n), n < 0 ? 'out' : 'in');
  const gap = bank.closing_balance != null && bank.opening_balance != null ?
    Math.round((Number(bank.closing_balance) - Number(bank.opening_balance) + sums.net) * 1000) : null;
  const fields = [
    ['État', `${stateLabel} · ${done} / ${rows.length} validés`],
    ['Journal', [[...new Set(entries.map(e => e.journal))].join(', '), account, accountLabelOf(account)].filter(Boolean).join('  ·  ')],
    ['RIB / N° de compte', bank.account_number], ["Date d’import", new Date(doc.created_at).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })],
  ];
  openModal('Statistiques du relevé bancaire', `<div class="bank-stats">
    <div class="row"><b>${esc(doc.original_name || doc.summary)}</b>
      ${[bank.bank_name, currency, period].filter(Boolean).map(s => `<span>${esc(s)}</span>`).join('')}</div>
    <div class="stat-grid">
      ${metric('Lignes', moves.length)}
      ${metric('Total débit · sorties', money(-sums.debit || 0), 'out')}
      ${metric('Total crédit · entrées', money(sums.credit), 'in')}
      ${balance('Solde initial', bank.opening_balance)}${balance('Solde final', bank.closing_balance)}
    </div>
    ${gap ? `<div class="alert warn">Écart entre le solde final lu et le solde calculé : ${money(gap / 1000)} ${esc(currency)}</div>` : ''}
    <dl class="kv">${fields.map(([k,v]) => `<dt>${k}</dt><dd>${esc(v || '—')}</dd>`).join('')}</dl>
    <small class="muted">${foreign ? 'Montants en devise du relevé original.' : 'Montants enregistrés sur tout le relevé, hors modifications non sauvegardées.'}</small>
  </div>`, { width: 760 });
}

function bankTableHtml(entries) {
  const rows = entries.map(bankRow);
  const n = { all: rows.length, todo: rows.filter((r) => r.todo).length, open: rows.filter((r) => !r.human).length, done: rows.filter((r) => r.human).length };
  const chip = (k, l) => `<button class="small ${bankState.filter === k ? 'primary' : ''}" data-bfilter="${k}">${l} <span class="count-chip">${n[k]}</span></button>`;
  return `<div class="card bank-tools">
      <div class="row">
        ${chip('all', 'Tous')}${chip('todo', 'À classer (461)')}${chip('open', 'À valider')}${chip('done', 'Validés')}
        <span class="spacer"></span>
        <input type="search" id="bt-search" placeholder="Filtrer : libellé, tiers, compte ou intitulé, montant…" value="${esc(bankState.search)}" style="width:300px" aria-label="Filtrer les mouvements">
      </div>
      <div class="row bank-actions">
        <label class="small" style="display:flex;align-items:center;gap:6px;margin:0"><input type="checkbox" id="bt-all"> Tout sélectionner</label>
        <span class="small muted" id="bt-count">0 sélectionné</span>
        <span class="spacer"></span>
        <button class="primary" id="bt-validate-sel" disabled>✓ Valider la sélection</button>
      </div>
      <div class="row bank-actions">
        <span class="small muted" id="bt-dirty"></span><span class="spacer"></span>
        <button id="bt-save" class="hidden">💾 Enregistrer les modifications</button>
        <button id="bt-validate-classified" ${rows.some((r) => !r.human && !r.todo) ? '' : 'disabled'} title="Valide tous les mouvements qui ont un compte (hors 461 « à classer »)">✓ Valider tout sauf « à classer »</button>
      </div>
    </div>
    <div class="card" style="padding:0"><div class="table-wrap"><table class="bank-table">
      <thead><tr><th style="width:34px"></th><th>Date</th><th>Libellé</th><th class="num">Sortie</th><th class="num">Entrée</th><th style="min-width:230px">Compte de contrepartie</th><th class="bt-end">Validation</th></tr></thead>
      <tbody>${rows.map((r) => `<tr data-id="${r.e.id}" class="${r.human ? 'human' : ''} ${r.todo ? 'todo' : ''}">
        <td><input type="checkbox" class="bt-sel" aria-label="Sélectionner"></td>
        <td class="nowrap">${fmtDate(r.e.entry_date)}</td>
        <td><input class="bt-label" value="${esc(r.e.label)}" data-orig="${esc(r.e.label)}" aria-label="Libellé du mouvement">${r.e.partner ? `<div class="small muted">${esc(r.e.partner)}</div>` : ''}${r.e.status === 'draft' && r.e.agent_note ? `<div class="agent-note">🤖 ${esc(r.e.agent_note)}</div>` : ''}<div class="bt-similar"></div></td>
        <td class="num"><input class="mono num bt-out" inputmode="decimal" value="${amountField(-r.out)}" data-orig="${amountField(-r.out)}" ${r.multi ? 'disabled title="Écriture à plusieurs lignes : montant modifiable dans la vue détaillée"' : ''} aria-label="Sortie"></td>
        <td class="num"><input class="mono num bt-in" inputmode="decimal" value="${amountField(r.in)}" data-orig="${amountField(r.in)}" ${r.multi ? 'disabled title="Écriture à plusieurs lignes : montant modifiable dans la vue détaillée"' : ''} aria-label="Entrée"></td>
        <td><input class="mono bt-acc" name="account" value="${esc(r.cp.account || '')}" data-orig="${esc(r.cp.account || '')}" aria-label="Compte de contrepartie">${accLabelInput(r.cp)}</td>
        <td class="nowrap bt-end">${bankEnd(r)}</td>
      </tr>`).join('')}</tbody>
    </table></div></div>`;
}
// Bout de ligne : le bouton pour valider ce mouvement seul, ou son état quand c'est fait.
const bankEnd = (r) => (r.human ? entryBadge(r.e) : `<button type="button" class="small bt-validate" title="Valider ce mouvement">✓ Valider</button>${r.e.status === 'validated' ? `<div>${entryBadge(r.e)}</div>` : ''}`);

function bindBankTable(doc, entries, reload) {
  const box = main().querySelector('#entries');
  const rows = new Map(entries.map((e) => [String(e.id), bankRow(e)]));
  const trs = [...box.querySelectorAll('tbody tr')];
  const accOf = (tr) => tr.querySelector('.bt-acc');
  const field = (tr, cls) => tr.querySelector(cls);
  const changed = (inp) => inp.value.trim() !== inp.dataset.orig;
  const accLabelChanged = (tr) => {
    const code = accOf(tr).value.trim();
    const v = tr.querySelector('.acc-label').value.trim();
    return Boolean(code && v && v !== (state.plan.accounts[code] || ''));
  };
  const isDirty = (tr) => ['.bt-acc', '.bt-label', '.bt-out', '.bt-in'].some((c) => changed(field(tr, c))) || accLabelChanged(tr);
  const visible = () => trs.filter((tr) => !tr.classList.contains('hidden'));
  const selected = () => trs.filter((tr) => tr.querySelector('.bt-sel').checked);
  const dirty = () => trs.filter(isDirty);

  // Texte cherché : libellé, tiers, compte et son intitulé, montants (tels qu'à l'écran).
  const haystack = (tr) => {
    const r = rows.get(tr.dataset.id);
    return [field(tr, '.bt-label').value, r.e.partner, accOf(tr).value, tr.querySelector('.acc-label').value,
      field(tr, '.bt-out').value, field(tr, '.bt-in').value, money(r.out || r.in)].join(' ').toLowerCase();
  };
  const applyFilter = () => {
    const q = bankState.search.toLowerCase().trim();
    for (const tr of trs) {
      const r = rows.get(tr.dataset.id);
      let ok = bankState.filter === 'all' || (bankState.filter === 'todo' && tr.classList.contains('todo'))
        || (bankState.filter === 'open' && !r.human) || (bankState.filter === 'done' && r.human);
      if (ok && q) ok = q.split(/\s+/).every((w) => haystack(tr).includes(w));
      tr.classList.toggle('hidden', !ok);
      if (!ok) tr.querySelector('.bt-sel').checked = false;
    }
    refresh();
  };
  const refresh = () => {
    const sel = selected().length;
    box.querySelector('#bt-count').textContent = `${sel} sélectionné${sel > 1 ? 's' : ''}`;
    box.querySelector('#bt-validate-sel').disabled = !sel;
    const vis = visible();
    box.querySelector('#bt-all').checked = vis.length > 0 && vis.every((tr) => tr.querySelector('.bt-sel').checked);
    const d = dirty().length;
    box.querySelector('#bt-dirty').textContent = d ? `${d} mouvement${d > 1 ? 's' : ''} modifié${d > 1 ? 's' : ''}, pas encore enregistré${d > 1 ? 's' : ''}` : '';
    box.querySelector('#bt-save').classList.toggle('hidden', !d);
    for (const tr of trs) {
      tr.classList.toggle('dirty', isDirty(tr));
      for (const c of ['.bt-acc', '.bt-label', '.bt-out', '.bt-in']) field(tr, c).classList.toggle('changed', changed(field(tr, c)));
    }
  };
  const setAccount = (tr, code, label) => {
    accOf(tr).value = code;
    setAccLabel(tr);
    if (label && !state.plan.accounts[code]) { tr.querySelector('.acc-label').value = label; markAccLabel(tr); }
    tr.classList.toggle('todo', code.startsWith('461'));
  };
  // Mouvements semblables (même tiers ou même libellé sans les numéros) qui n'ont pas ce compte.
  const similarTo = (tr) => {
    const r = rows.get(tr.dataset.id);
    const code = accOf(tr).value.trim();
    return trs.filter((o) => {
      if (o === tr || accOf(o).value.trim() === code) return false;
      const x = rows.get(o.dataset.id);
      return !x.human && ((r.partner && x.partner === r.partner) || (r.sig && x.sig === r.sig));
    });
  };
  const showSimilar = (tr) => {
    box.querySelectorAll('.bt-similar').forEach((d) => { d.innerHTML = ''; });
    const code = accOf(tr).value.trim();
    const label = tr.querySelector('.acc-label').value.trim();
    const sim = similarTo(tr);
    if (!code || !sim.length || (!state.plan.accounts[code] && !label)) return;
    const slot = tr.querySelector('.bt-similar');
    slot.innerHTML = `<button class="small bt-sim-btn">⇣ Mettre ${esc(code)} sur ${sim.length} mouvement${sim.length > 1 ? 's' : ''} semblable${sim.length > 1 ? 's' : ''}</button>`;
    slot.querySelector('button').addEventListener('click', () => {
      sim.forEach((o) => setAccount(o, code, label));
      slot.innerHTML = '';
      toast(`Compte ${code} mis sur ${sim.length} mouvement(s) semblable(s) — pensez à enregistrer ou valider`);
      refresh();
    });
  };

  box.querySelectorAll('[data-bfilter]').forEach((b) => b.addEventListener('click', () => {
    bankState.filter = b.dataset.bfilter;
    box.querySelectorAll('[data-bfilter]').forEach((x) => x.classList.toggle('primary', x === b));
    applyFilter();
  }));

  // Filtre : propositions dès 2 lettres (tiers, libellés, comptes utilisés dans le relevé
  // avec leur intitulé du plan comptable).
  const search = box.querySelector('#bt-search');
  const searchItems = () => {
    const seen = new Set();
    const items = [];
    const add = (key, it) => { if (!seen.has(key)) { seen.add(key); items.push(it); } };
    for (const tr of trs) {
      const r = rows.get(tr.dataset.id);
      if (r.e.partner) add(`t:${r.partner}`, { value: '', label: r.e.partner, hint: 'tiers', fill: r.e.partner });
      const words = field(tr, '.bt-label').value.replace(/\d[\d/.-]*/g, ' ').replace(/\s+/g, ' ').trim();
      if (words) add(`l:${words.toLowerCase()}`, { value: '', label: words, hint: 'libellé', fill: words });
      const code = accOf(tr).value.trim();
      if (code) add(`c:${code}`, { value: code, label: tr.querySelector('.acc-label').value || state.plan.accounts[code] || '', hint: 'compte' });
    }
    // Comptes du relevé d'abord : ce sont eux qui donnent des résultats.
    return items.sort((x, y) => (x.hint === 'compte' ? 1 : 0) - (y.hint === 'compte' ? 1 : 0));
  };
  autocomplete(search, { source: searchItems });
  search.addEventListener('input', () => { bankState.search = search.value; applyFilter(); });

  box.querySelector('#bt-all').addEventListener('change', (ev) => { visible().forEach((tr) => { tr.querySelector('.bt-sel').checked = ev.target.checked; }); refresh(); });
  box.addEventListener('change', (ev) => {
    const t = ev.target;
    if (t.matches('.bt-out') && amountOf(t.value) > 0) t.value = '-' + t.value.trim();
    if (t.classList.contains('bt-sel')) refresh();
    if (t.classList.contains('bt-acc')) {
      const tr = t.closest('tr');
      setAccount(tr, t.value.trim());
      showSimilar(tr);
      refresh();
    }
    if (t.classList.contains('acc-label')) { markAccLabel(t.closest('tr')); showSimilar(t.closest('tr')); refresh(); }
  });
  box.addEventListener('input', (ev) => {
    const t = ev.target;
    const tr = t.closest('tbody tr');
    if (!tr) return;
    // Un mouvement est soit une sortie, soit une entrée.
    if (t.classList.contains('bt-out') && t.value.trim()) field(tr, '.bt-in').value = '';
    if (t.classList.contains('bt-in') && t.value.trim()) field(tr, '.bt-out').value = '';
    if (t.classList.contains('acc-label')) markAccLabel(tr);
    refresh();
  });
  // Suggestions du plan comptable : branchées au premier passage dans le champ.
  box.addEventListener('focusin', (ev) => {
    const t = ev.target;
    if (t.matches('.bt-acc') && !t.dataset.rv) { t.dataset.rv = '1'; bindAccountRevert(t, () => setAccLabel(t.closest('tr'))); }
    if (t.matches('.bt-acc')) autocomplete(t, { source: () => accountItems(true), onPick: () => t.closest('tr').querySelector('.acc-label')?.focus() });
  });
  // Mouvement validé seul : la ligne change sur place, sans recharger le relevé (les
  // modifications en cours sur les autres lignes et la position à l'écran sont gardées).
  const settle = (tr) => {
    const r = rows.get(tr.dataset.id);
    Object.assign(r.e, { status: 'validated', validated_by: state.user.id, validated_by_name: state.user.name || state.user.email, validated_at: new Date().toISOString(), label: field(tr, '.bt-label').value.trim() });
    r.human = true;
    r.out = Math.abs(amountOf(field(tr, '.bt-out').value));
    r.in = amountOf(field(tr, '.bt-in').value);
    r.todo = accOf(tr).value.trim().startsWith('461');
    for (const c of ['.bt-acc', '.bt-label', '.bt-out', '.bt-in']) field(tr, c).dataset.orig = field(tr, c).value.trim();
    tr.classList.add('human');
    tr.classList.toggle('todo', r.todo);
    tr.querySelector('.bt-sel').checked = false;
    tr.querySelector('.bt-end').innerHTML = bankEnd(r);
    const all = [...rows.values()];
    const n = { all: all.length, todo: all.filter((x) => x.todo).length, open: all.filter((x) => !x.human).length, done: all.filter((x) => x.human).length };
    box.querySelectorAll('[data-bfilter]').forEach((b) => { b.querySelector('.count-chip').textContent = n[b.dataset.bfilter]; });
    box.querySelector('#bt-validate-classified').disabled = !all.some((x) => !x.human && !x.todo);
    setAccLabel(tr);
    applyFilter();
    return n.open;
  };
  // `only` : enregistre et valide cette seule ligne.
  const send = async (validateTrs, only = null) => {
    const updates = [];
    for (const tr of only ? [only].filter(isDirty) : dirty()) {
      const code = accOf(tr).value.trim();
      const accLabel = tr.querySelector('.acc-label').value.trim();
      const label = field(tr, '.bt-label').value.trim();
      if (!code) return toast(`« ${label} » : compte de contrepartie manquant`, 'error');
      if (!state.plan.accounts[code] && !accLabel) {
        tr.querySelector('.acc-label').focus();
        return toast(`Nouveau compte ${code} : saisissez son intitulé sous le numéro`, 'error');
      }
      const u = { entry_id: Number(tr.dataset.id), account: code };
      if (accLabelChanged(tr)) u.account_label = accLabel;
      if (changed(field(tr, '.bt-label'))) {
        if (!label) return toast('Le libellé d\'un mouvement ne peut pas être vide', 'error');
        u.label = label;
      }
      if (changed(field(tr, '.bt-out')) || changed(field(tr, '.bt-in'))) {
        const out = field(tr, '.bt-out').value.trim().replace(/^[-−]\s*/, '');
        const inn = field(tr, '.bt-in').value.trim();
        if ((amountOf(out) > 0) === (amountOf(inn) > 0)) return toast(`« ${label} » : saisissez soit une sortie, soit une entrée`, 'error');
        u.amount_out = out;
        u.amount_in = inn;
      }
      updates.push(u);
    }
    if (!confirmNewAccounts(updates)) return;
    const validate = validateTrs.map((tr) => Number(tr.dataset.id));
    try {
      const r = await api(`/documents/${doc.id}/bank-lines`, { method: 'POST', body: { updates, validate } });
      toast([r.updated ? `${r.updated} mouvement(s) modifié(s)` : '', r.validated ? `${r.validated} mouvement(s) validé(s)` : ''].filter(Boolean).join(' · ') || 'Rien à enregistrer');
      await afterAccountsSync(r);
      refreshCompanyCounts();
      if (only && settle(only)) return;
      const y = window.scrollY;
      await reload();
      window.scrollTo(0, y);
    } catch (err) { toast(err.message, 'error'); }
  };
  box.addEventListener('click', async (ev) => {
    const b = ev.target.closest('.bt-validate');
    if (!b) return;
    const tr = b.closest('tr');
    // Ligne suivante encore à valider : elle reçoit le curseur, Entrée valide à la suite.
    const next = visible().slice(visible().indexOf(tr) + 1).find((x) => x.querySelector('.bt-validate'));
    b.disabled = true;
    await send([tr], tr);
    if (b.isConnected) b.disabled = false;
    else if (next?.isConnected) next.querySelector('.bt-validate')?.focus({ preventScroll: true });
  });
  box.querySelector('#bt-save').addEventListener('click', () => send([]));
  box.querySelector('#bt-validate-sel').addEventListener('click', () => send(selected()));
  box.querySelector('#bt-validate-classified').addEventListener('click', () => {
    const list = trs.filter((tr) => !rows.get(tr.dataset.id).human && !accOf(tr).value.trim().startsWith('461'));
    if (!list.length) return;
    if (!confirm(`Valider ${list.length} mouvement(s) ? Les mouvements en 461 « à classer » restent à traiter.`)) return;
    send(list);
  });
  applyFilter();
}

// Rotation de l'aperçu (photo prise de travers) : mémorisée pour ce document.
function previewTools(pages) {
  if (!pages.some((p) => !isSheetMime(p.mime))) return '';
  return `<div class="preview-tools no-print">
    <button class="ghost small" data-rot="-90" title="Pivoter à gauche">↺ Pivoter à gauche</button>
    <button class="ghost small" data-rot="90" title="Pivoter à droite">↻ Pivoter à droite</button>
  </div>`;
}
function bindRotation(box, docId) {
  if (!box) return;
  const key = `ec_rot_${docId}`;
  let deg = Number(store(key)) || 0;
  const apply = () => box.querySelectorAll('.page-wrap').forEach((w) => rotatePage(w, deg));
  box.querySelectorAll('[data-rot]').forEach((b) => b.addEventListener('click', () => {
    deg = (((deg + Number(b.dataset.rot)) % 360) + 360) % 360;
    store(key, String(deg));
    apply();
  }));
  box.querySelectorAll('.page-wrap img').forEach((img) => img.addEventListener('load', apply));
  // Clic sur une image : visionneuse plein écran (pivoter, zoomer, pages), au lieu
  // d'ouvrir le fichier brut dans un autre onglet.
  const imgs = [...box.querySelectorAll('.page-wrap img')];
  imgs.forEach((img, i) => img.closest('a')?.addEventListener('click', (ev) => {
    if (ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.button === 1) return; // nouvel onglet demandé
    ev.preventDefault();
    openViewer(imgs.map((im) => im.src), i, deg, (d) => { deg = d; store(key, String(deg)); apply(); });
  }));
  apply();
}

function openViewer(srcs, start, startDeg, onRotate) {
  let index = start;
  let deg = startDeg;
  let zoom = 1;
  let pan = { x: 0, y: 0 };
  const wrap = document.createElement('div');
  wrap.className = 'viewer';
  wrap.setAttribute('role', 'dialog');
  wrap.setAttribute('aria-modal', 'true');
  wrap.setAttribute('aria-label', 'Aperçu du document');
  wrap.innerHTML = `
    <div class="viewer-bar">
      <span class="viewer-page"></span>
      <span class="spacer"></span>
      <button data-v="rot-l" title="Pivoter à gauche (Maj + R)">↺ <span class="hide-sm">Pivoter à gauche</span></button>
      <button data-v="rot-r" title="Pivoter à droite (R)">↻ <span class="hide-sm">Pivoter à droite</span></button>
      <button data-v="zoom-out" title="Zoom arrière (−)" aria-label="Zoom arrière">−</button>
      <span class="viewer-zoom"></span>
      <button data-v="zoom-in" title="Zoom avant (+)" aria-label="Zoom avant">＋</button>
      <button data-v="fit" title="Ajuster à l'écran (0)">⤢ <span class="hide-sm">Ajuster</span></button>
      <a class="btn" data-v="open" target="_blank" rel="noopener" title="Ouvrir le fichier d'origine dans un nouvel onglet">⬈</a>
      <button data-v="close" title="Fermer (Échap)" aria-label="Fermer">✕</button>
    </div>
    <div class="viewer-stage"><img alt="" draggable="false"></div>
    <button class="viewer-nav prev" data-v="prev" aria-label="Page précédente">‹</button>
    <button class="viewer-nav next" data-v="next" aria-label="Page suivante">›</button>`;
  document.body.appendChild(wrap);
  const img = wrap.querySelector('img');
  const stage = wrap.querySelector('.viewer-stage');
  const layout = () => {
    if (!img.naturalWidth) return;
    const side = deg % 180 !== 0;
    const rw = side ? img.naturalHeight : img.naturalWidth;
    const rh = side ? img.naturalWidth : img.naturalHeight;
    const fit = Math.min((stage.clientWidth - 24) / rw, (stage.clientHeight - 24) / rh);
    img.style.width = `${img.naturalWidth * fit * zoom}px`;
    img.style.transform = `translate(calc(-50% + ${pan.x}px), calc(-50% + ${pan.y}px)) rotate(${deg}deg)`;
    wrap.querySelector('.viewer-zoom').textContent = `${Math.round(zoom * 100)} %`;
    stage.classList.toggle('zoomed', zoom > 1);
  };
  const show = () => {
    zoom = 1; pan = { x: 0, y: 0 };
    img.src = srcs[index];
    wrap.querySelector('.viewer-page').textContent = srcs.length > 1 ? `Page ${index + 1} / ${srcs.length}` : 'Aperçu';
    wrap.querySelector('[data-v=open]').href = srcs[index];
    wrap.querySelectorAll('.viewer-nav').forEach((b) => b.classList.toggle('hidden', srcs.length < 2));
    if (img.complete) layout();
  };
  img.addEventListener('load', layout);
  const rotate = (d) => { deg = (((deg + d) % 360) + 360) % 360; pan = { x: 0, y: 0 }; layout(); onRotate?.(deg); };
  const setZoom = (z) => { zoom = Math.min(6, Math.max(1, z)); if (zoom === 1) pan = { x: 0, y: 0 }; layout(); };
  const go = (d) => { index = (index + d + srcs.length) % srcs.length; show(); };
  const close = () => { wrap.remove(); document.removeEventListener('keydown', onKey); window.removeEventListener('resize', layout); };
  const actions = {
    'rot-l': () => rotate(-90), 'rot-r': () => rotate(90), 'zoom-in': () => setZoom(zoom * 1.25), 'zoom-out': () => setZoom(zoom / 1.25),
    fit: () => setZoom(1), prev: () => go(-1), next: () => go(1), close,
  };
  wrap.addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-v]');
    if (b && actions[b.dataset.v]) actions[b.dataset.v]();
    else if (ev.target === stage) close();
  });
  function onKey(ev) {
    if (ev.key === 'Escape') close();
    else if (ev.key === 'ArrowLeft') go(-1);
    else if (ev.key === 'ArrowRight') go(1);
    else if (ev.key === 'r' || ev.key === 'R') rotate(ev.shiftKey ? -90 : 90);
    else if (ev.key === '+' || ev.key === '=') setZoom(zoom * 1.25);
    else if (ev.key === '-') setZoom(zoom / 1.25);
    else if (ev.key === '0') setZoom(1);
  }
  document.addEventListener('keydown', onKey);
  window.addEventListener('resize', layout);
  stage.addEventListener('wheel', (ev) => { ev.preventDefault(); setZoom(zoom * (ev.deltaY < 0 ? 1.15 : 1 / 1.15)); }, { passive: false });
  // Image agrandie : on la déplace en la faisant glisser. Double-clic : zoom.
  let drag = null;
  img.addEventListener('pointerdown', (ev) => { if (zoom <= 1) return; drag = { x: ev.clientX - pan.x, y: ev.clientY - pan.y }; img.setPointerCapture(ev.pointerId); });
  img.addEventListener('pointermove', (ev) => { if (!drag) return; pan = { x: ev.clientX - drag.x, y: ev.clientY - drag.y }; layout(); });
  img.addEventListener('pointerup', () => { drag = null; });
  img.addEventListener('dblclick', () => setZoom(zoom > 1 ? 1 : 2.5));
  show();
  wrap.querySelector('[data-v=close]').focus();
}
function rotatePage(wrap, deg) {
  const el = wrap.querySelector('img, iframe');
  if (!el) return;
  Object.assign(el.style, { position: '', left: '', top: '', width: '', height: '', maxWidth: '', transform: '' });
  wrap.style.height = '';
  wrap.classList.toggle('rotated', deg !== 0);
  if (!deg) return;
  if (deg === 180) { el.style.transform = 'rotate(180deg)'; return; }
  // Quart de tour : l'élément est tourné autour de son centre et dimensionné pour
  // que sa largeur une fois tourné soit celle de l'aperçu.
  const W = wrap.clientWidth;
  let w, h;
  if (el.tagName === 'IMG') {
    const ratio = el.naturalWidth ? el.naturalHeight / el.naturalWidth : 1.414;
    w = W / ratio;
    h = W;
  } else {
    w = Math.round(window.innerHeight * 0.75);
    h = W;
  }
  Object.assign(el.style, { position: 'absolute', left: '50%', top: '50%', width: `${w}px`, height: el.tagName === 'IMG' ? 'auto' : `${h}px`, maxWidth: 'none', transform: `translate(-50%, -50%) rotate(${deg}deg)` });
  wrap.style.height = `${w}px`;
}

// Facture en devise : taux de conversion en dinars, modifiable.
function fxCard(doc) {
  if (doc.extracted?.doc_type === 'releve_bancaire') return bankFxCard(doc.extracted.bank);
  const inv = doc.extracted?.invoice;
  const cur = String(inv?.currency || '').trim().toUpperCase();
  if (!inv || ['', 'TND', 'DT', 'DTN', 'TD'].includes(cur)) return '';
  const fx = inv.fx || {};
  const rate = Number(fx.rate) || 0;
  return `<div class="card fx-card" style="margin-bottom:14px">
    <h2 style="margin-bottom:6px">Facture en ${esc(cur)}</h2>
    <p class="small muted" style="margin-top:0">${rate
      ? `Convertie en dinars au taux de <b>${rate}</b> DT pour 1 ${esc(cur)} (${esc(fx.source || 'taux')}${fx.date ? ` du ${fmtDate(fx.date)}` : ''}). Total ${money(inv.total_ttc)} ${esc(cur)} = <b>${money(Number(inv.total_ttc || 0) * rate)} DT</b>.`
      : `Taux de change introuvable pour le ${fmtDate(inv.date)} : saisissez-le pour convertir les écritures en dinars.`}</p>
    <div class="row">
      <div><label for="fx-rate">1 ${esc(cur)} =</label><input id="fx-rate" inputmode="decimal" value="${rate || ''}" placeholder="ex. 3,4210" style="width:140px"></div>
      <span class="small muted" style="align-self:end;padding-bottom:10px">DT</span>
      <button class="primary" id="fx-apply" style="align-self:end">Recalculer en dinars</button>
    </div>
  </div>`;
}

// Relevé en devise : taux du jour de chaque mouvement, ou un taux unique saisi.
function bankFxCard(bank) {
  const cur = String(bank?.currency || '').trim().toUpperCase();
  if (!bank || ['', 'TND', 'DT', 'DTN', 'TD'].includes(cur)) return '';
  const fx = bank.fx || {};
  const single = Number(fx.rate) || 0;
  const dates = Object.keys(fx.rates || {}).sort();
  const vals = dates.map((d) => fx.rates[d]);
  const range = vals.length ? (Math.min(...vals) === Math.max(...vals) ? `${vals[0]}` : `de ${Math.min(...vals)} à ${Math.max(...vals)}`) : '';
  return `<div class="card fx-card" style="margin-bottom:14px">
    <h2 style="margin-bottom:6px">Relevé en ${esc(cur)}</h2>
    <p class="small muted" style="margin-top:0">${single
      ? `Tous les mouvements sont convertis au taux unique de <b>${single}</b> DT pour 1 ${esc(cur)} (taux saisi). Videz le champ pour revenir au taux du jour de chaque mouvement.`
      : dates.length
        ? `Chaque mouvement est converti en dinars au taux de sa date (${esc(fx.source || 'taux de marché')}, ${range} DT pour 1 ${esc(cur)}), sur le compte bancaire en devises (5324). Vous pouvez imposer un taux unique.`
        : `Taux de change introuvable : saisissez un taux pour convertir les mouvements en dinars.`}</p>
    <div class="row">
      <div><label for="fx-rate">Taux unique : 1 ${esc(cur)} =</label><input id="fx-rate" inputmode="decimal" value="${single || ''}" placeholder="${dates.length ? 'taux du jour' : 'ex. 3,4210'}" style="width:140px"></div>
      <span class="small muted" style="align-self:end;padding-bottom:10px">DT</span>
      <button class="primary" id="fx-apply" style="align-self:end">Recalculer en dinars</button>
    </div>
  </div>`;
}

// Résumé de ce que l'IA a lu (page du document et panneau « à côté »).
function extractedDetails(x = {}) {
  const inv = x.invoice || {};
  const isBank = x.doc_type === 'releve_bancaire';
  return `<dl class="kv">
    <dt>Type</dt><dd>${esc(DOC_TYPE_LABELS[x.doc_type] || x.doc_type)}</dd>
    ${isBank ? `
      <dt>Banque</dt><dd>${esc(x.bank?.bank_name)} ${esc(x.bank?.account_number)}</dd>
      <dt>Période</dt><dd>${fmtDate(x.bank?.period_start)} → ${fmtDate(x.bank?.period_end)}</dd>
      <dt>Solde initial / final</dt><dd class="mono">${money(x.bank?.opening_balance)} / ${money(x.bank?.closing_balance)}${x.bank?.currency && !['TND', 'DT', 'DTN', 'TD'].includes(String(x.bank.currency).toUpperCase()) ? ` ${esc(x.bank.currency)}` : ''}</dd>
      <dt>Mouvements</dt><dd>${x.bank?.transactions?.length || 0}</dd>` : `
      <dt>Fournisseur</dt><dd>${esc(inv.supplier_name)} <span class="muted small">${esc(inv.supplier_tax_id)}</span></dd>
      <dt>Client</dt><dd>${esc(inv.customer_name)} <span class="muted small">${esc(inv.customer_tax_id)}</span></dd>
      <dt>N° / date</dt><dd>${esc(inv.number)} — ${fmtDate(inv.date)}</dd>
      <dt>HT / TVA / TTC</dt><dd class="mono">${money(inv.total_ht)} / ${money(inv.total_vat)} / ${money(inv.total_ttc)}${inv.currency && !['TND', 'DT', 'DTN', 'TD'].includes(String(inv.currency).toUpperCase()) ? ` ${esc(inv.currency)}` : ''}</dd>
      ${inv.stamp_duty ? `<dt>Timbre</dt><dd class="mono">${money(inv.stamp_duty)}</dd>` : ''}
      ${inv.fodec ? `<dt>FODEC</dt><dd class="mono">${money(inv.fodec)}</dd>` : ''}
      ${inv.withholding_tax ? `<dt>Retenue à la source</dt><dd class="mono">${money(inv.withholding_tax)}</dd>` : ''}
      <dt>Objet</dt><dd>${esc(inv.description)}</dd>`}
    <dt>Confiance IA</dt><dd>${Math.round((x.confidence || 0) * 100)} %</dd>
  </dl>`;
}

// --- Écran partagé : un autre dossier ouvert à côté ------------------------------
// Le dossier de travail reste à gauche. À droite, n'importe quelle page d'un autre
// client (documents, écritures, balance, grand livre, TVA…) : c'est l'application
// elle-même, chargée dans un cadre en mode intégré (?embed=1&company=ID). Toutes
// les pages y sont donc disponibles, avec les mêmes droits que d'habitude.
// L'écran partagé reste ouvert quand on change de page et après un rechargement ;
// sur un petit écran le panneau passe par-dessus la page.

const PEEK_PAGES = [
  ['documents', 'Documents'], ['journal', 'Écritures'], ['balance', 'Balance'], ['ledger', 'Grand livre'],
  ['dashboard', 'Tableau de bord'], ['echeancier', 'Échéancier'], ['etats', 'États financiers'], ['tva', 'TVA'],
  ['declaration', 'Déclaration'], ['immobilisations', 'Immobilisations'], ['controles', 'Contrôles'], ['plan', 'Plan comptable'], ['ouverture', 'Ouverture'],
];
const EMBED_HIDDEN = ['clients', 'dossiers', 'telephone', 'aide'];
const SIDEBAR_W = 260;
const peek = { mode: 'closed', companyId: null, page: '#/documents', width: 0, recent: [] };

const safePage = (h) => {
  const page = String(h || '').replace(/^#\/?/, '').split('/')[0];
  return /^#\/[\w-]+(\/[\w.-]*)?$/.test(h || '') && !EMBED_HIDDEN.includes(page) ? h : '#/documents';
};

function loadPeekState() {
  try {
    const saved = JSON.parse(store('ec_peek') || '{}');
    for (const k of ['mode', 'companyId', 'page', 'width', 'recent']) if (saved[k] !== undefined) peek[k] = saved[k];
  } catch { /* état illisible : valeurs par défaut */ }
  const ids = new Set(state.companies.map((c) => c.id));
  if (!ids.has(peek.companyId)) peek.companyId = null;
  peek.recent = (Array.isArray(peek.recent) ? peek.recent : []).filter((id) => ids.has(id));
  if (!['open', 'min'].includes(peek.mode)) peek.mode = 'closed';
  peek.page = safePage(peek.page);
}

function savePeek() {
  const { mode, companyId, page, width, recent } = peek;
  store('ec_peek', JSON.stringify({ mode, companyId, page, width, recent }));
}

const peekAvailable = () => Boolean(state.user && !state.embed && !isClient() && state.companies.some((c) => c.role !== 'client'));
const peekCompany = () => state.companies.find((c) => c.id === peek.companyId);
const initials = (name) => esc(String(name || '').trim().slice(0, 2).toUpperCase());

// Largeur du panneau : réglable à la souris, sans jamais écraser le dossier de travail.
function peekWidth() {
  const avail = window.innerWidth - SIDEBAR_W;
  const w = peek.width || Math.round(avail / 2);
  return Math.max(360, Math.min(w, avail - 420));
}

function setPeekCompany(id) {
  peek.companyId = id;
  if (id) peek.recent = [id, ...peek.recent.filter((r) => r !== id)].slice(0, 5);
}

function openPeek({ companyId, page } = {}) {
  if (tabFrame) return emitTab('peek', { companyId, page });
  if (!peekAvailable()) return;
  if (companyId !== undefined) setPeekCompany(companyId);
  if (page) peek.page = safePage(page);
  const wasOpen = peek.mode === 'open';
  peek.mode = 'open';
  savePeek();
  syncPeek();
  // Panneau déjà ouvert sur ce client : on change seulement de page, sans recharger.
  if (wasOpen && companyId === undefined && !page) return;
  renderPeek();
  document.querySelector('#peek #peek-q')?.focus({ preventScroll: true });
}

function minimizePeek() {
  peek.mode = 'min';
  savePeek();
  syncPeek();
}

function closePeek() {
  peek.mode = 'closed';
  savePeek();
  syncPeek();
  const panel = document.getElementById('peek');
  if (panel) panel.innerHTML = '';
}

// Met la page en deux colonnes (ou non) et tient à jour l'onglet du bord droit.
function syncPeek() {
  const panel = document.getElementById('peek');
  if (!panel) return;
  const ok = peekAvailable();
  const open = ok && peek.mode === 'open';
  document.body.classList.toggle('peek-open', open);
  panel.classList.toggle('hidden', !open);
  document.documentElement.style.setProperty('--peek-w', `${peekWidth()}px`);
  const c = peekCompany();
  const handle = document.getElementById('peek-handle');
  handle.classList.toggle('hidden', !ok || open);
  handle.classList.toggle('has-client', peek.mode === 'min' && Boolean(c));
  handle.title = peek.mode === 'min' && c ? `Réafficher ${c.name} à côté` : 'Ouvrir un autre dossier client à côté de celui-ci';
  handle.innerHTML = `<span class="peek-handle-icon" aria-hidden="true">⧉</span><span class="peek-handle-text">${peek.mode === 'min' && c ? esc(c.name) : 'Ouvrir un autre dossier'}</span>`;
}

function bindPeekShell() {
  document.getElementById('peek-handle').addEventListener('click', () => openPeek());
  if (!window.__peekResize) {
    window.__peekResize = true;
    window.addEventListener('resize', () => document.documentElement.style.setProperty('--peek-w', `${peekWidth()}px`));
    // Raccourci clavier : Alt + D ouvre ou ferme l'écran partagé.
    document.addEventListener('keydown', (e) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.code !== 'KeyD' || !peekAvailable()) return;
      e.preventDefault();
      if (peek.mode === 'open') minimizePeek(); else openPeek();
    });
  }
  syncPeek();
  if (peek.mode === 'open') renderPeek();
}

const peekPages = () => (peekCompany()?.role === 'client' ? PEEK_PAGES.filter(([id]) => ['documents', 'dashboard'].includes(id)) : PEEK_PAGES);
const pageKey = (h) => String(h || '').replace(/^#\/?/, '').split('/')[0] || 'dashboard';

function peekHeader() {
  const c = peekCompany();
  const same = c && c.id === state.companyId;
  return `
    <div class="peek-resize" title="Glisser pour élargir ou réduire · double-clic : moitié-moitié" aria-hidden="true"></div>
    <header class="peek-head">
      ${c ? `<button class="peek-who" data-peek="clients" title="Changer de client">
        <span class="client-avatar sm peek-avatar" aria-hidden="true">${initials(c.name)}</span>
        <span class="peek-who-text"><span class="peek-kicker">À côté${same ? ' · même dossier' : ''}</span><b>${esc(c.name)}</b></span>
        <span class="peek-caret" aria-hidden="true">▾</span>
      </button>` : '<div class="peek-who static"><span class="peek-who-text"><span class="peek-kicker">Écran partagé</span><b>Choisir un dossier</b></span></div>'}
      ${c ? '<button class="ghost small" data-peek="reload" title="Actualiser" aria-label="Actualiser">↻</button>' : ''}
      ${c && !same ? '<button class="ghost small" data-peek="swap" title="Travailler sur ce dossier à gauche : les deux côtés s\'échangent">⇄<span class="peek-lbl"> Échanger</span></button>' : ''}
      <button class="ghost small" data-peek="min" title="Réduire (Alt + D) : un onglet reste sur le bord droit" aria-label="Réduire">–</button>
      <button class="ghost small" data-peek="close" title="Fermer l'écran partagé" aria-label="Fermer">✕</button>
    </header>`;
}

function renderPeek() {
  const panel = document.getElementById('peek');
  if (!panel || peek.mode !== 'open') return;
  const c = peekCompany();
  if (c && !peekPages().some(([id]) => id === pageKey(peek.page))) peek.page = '#/documents';
  const active = pageKey(peek.page);
  panel.innerHTML = peekHeader() + (c
    ? `<nav class="peek-tabs" aria-label="Pages du dossier ${esc(c.name)}">${peekPages().map(([id, l]) => `<button class="${id === active ? 'active' : ''}" data-tab="${id}">${l}</button>`).join('')}</nav>
       <div class="peek-frame"><div class="peek-loading">Chargement de ${esc(c.name)}…</div>
       <iframe id="peek-frame" src="/?embed=1&amp;company=${c.id}${esc(peek.page)}" title="Dossier ${esc(c.name)}"></iframe></div>`
    : peekChooser());
  bindPeek(panel);
  panel.querySelector('.peek-tabs .active')?.scrollIntoView({ block: 'nearest', inline: 'center' });
}

// Choix du client : les dossiers consultés récemment, puis tous les dossiers.
function peekChooser() {
  return `<div class="peek-body">
    <p class="peek-intro">Le dossier <b>${esc(company()?.name || '')}</b> reste ouvert à gauche. Quel dossier voulez-vous voir à côté ?</p>
    <input type="search" id="peek-q" class="peek-search" placeholder="🔍 Rechercher un client (nom, matricule, activité)…" aria-label="Rechercher un client" autocomplete="off">
    <div id="peek-clients" class="peek-clients">${peekClientItems('')}</div>
  </div>`;
}

function peekClientItems(q) {
  const fold = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  const f = fold(q).trim();
  const match = (c) => !f || fold([c.name, c.matricule_fiscal, c.activity].join(' ')).includes(f);
  const item = (c) => `<button class="peek-client ${c.id === state.companyId ? 'current' : ''}" data-pc="${c.id}">
      <span class="client-avatar sm" aria-hidden="true">${initials(c.name)}</span>
      <span class="peek-client-text"><b>${esc(c.name)}</b><span>${[c.matricule_fiscal, `${c.documents || 0} document(s)`, c.to_review ? `${c.to_review} à vérifier` : ''].filter(Boolean).map(esc).join(' · ')}</span></span>
      ${c.id === state.companyId ? '<span class="peek-tag">ouvert à gauche</span>' : ''}
    </button>`;
  const all = state.companies.filter(match);
  const recent = f ? [] : peek.recent.map((id) => all.find((c) => c.id === id)).filter(Boolean);
  const rest = all.filter((c) => !recent.includes(c));
  if (!all.length) return '<p class="muted small">Aucun dossier ne correspond.</p>';
  return `${recent.length ? `<div class="peek-section">Consultés récemment</div>${recent.map(item).join('')}` : ''}
    ${rest.length ? `${recent.length ? '<div class="peek-section">Tous les dossiers</div>' : ''}${rest.map(item).join('')}` : ''}`;
}

// « Échanger » : le dossier de droite passe à gauche (sur la même page) et
// celui de gauche passe à droite.
function swapPeek() {
  const c = peekCompany();
  if (!c) return;
  const leftCompany = state.companyId;
  const leftPage = safePage(location.hash);
  const target = peek.page;
  state.companyId = c.id;
  store('ec_company', String(c.id));
  setPeekCompany(state.companies.some((x) => x.id === leftCompany) ? leftCompany : null);
  peek.page = leftPage;
  savePeek();
  desk.open(target, { id: c.id });
  renderPeek();
  toast(`Vous travaillez maintenant sur ${c.name}`);
}

function bindPeek(panel) {
  panel.querySelectorAll('[data-peek]').forEach((b) => b.addEventListener('click', () => {
    const a = b.dataset.peek;
    if (a === 'close') closePeek();
    else if (a === 'min') minimizePeek();
    else if (a === 'swap') swapPeek();
    else if (a === 'reload') panel.querySelector('#peek-frame')?.contentWindow.location.reload();
    else if (a === 'clients') { setPeekCompany(null); savePeek(); renderPeek(); panel.querySelector('#peek-q')?.focus(); }
  }));
  // Choix du client.
  const pickClient = (id) => { setPeekCompany(id); savePeek(); syncPeek(); renderPeek(); };
  const bindClients = () => panel.querySelectorAll('[data-pc]').forEach((b) => b.addEventListener('click', () => pickClient(Number(b.dataset.pc))));
  bindClients();
  const q = panel.querySelector('#peek-q');
  q?.addEventListener('input', () => { panel.querySelector('#peek-clients').innerHTML = peekClientItems(q.value); bindClients(); });
  q?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); const first = panel.querySelector('[data-pc]'); if (first) pickClient(Number(first.dataset.pc)); }
  });
  // Onglets : on change la page du cadre sans le recharger.
  const frame = panel.querySelector('#peek-frame');
  const markTab = () => {
    const key = pageKey(peek.page);
    panel.querySelectorAll('[data-tab]').forEach((t) => t.classList.toggle('active', t.dataset.tab === key));
    panel.querySelector('.peek-tabs .active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };
  panel.querySelectorAll('[data-tab]').forEach((t) => t.addEventListener('click', () => {
    peek.page = `#/${t.dataset.tab}`;
    savePeek();
    markTab();
    try { frame.contentWindow.location.replace(`/?embed=1&company=${peek.companyId}${peek.page}`); } catch { renderPeek(); }
  }));
  // La page affichée à droite (lien vers un document, un compte…) est retenue.
  frame?.addEventListener('load', () => {
    panel.querySelector('.peek-loading')?.remove();
    try {
      const w = frame.contentWindow;
      const onHash = () => { peek.page = safePage(w.location.hash); savePeek(); markTab(); };
      w.addEventListener('hashchange', onHash);
      onHash();
    } catch { /* cadre non accessible */ }
  });
  // Poignée de redimensionnement (bord gauche du panneau).
  const handle = panel.querySelector('.peek-resize');
  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    document.body.classList.add('peek-resizing');
    const move = (ev) => {
      peek.width = window.innerWidth - ev.clientX;
      document.documentElement.style.setProperty('--peek-w', `${peekWidth()}px`);
    };
    const up = () => {
      handle.removeEventListener('pointermove', move);
      document.body.classList.remove('peek-resizing');
      peek.width = peekWidth();
      savePeek();
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up, { once: true });
    handle.addEventListener('pointercancel', up, { once: true });
  });
  handle.addEventListener('dblclick', () => {
    peek.width = Math.round((window.innerWidth - SIDEBAR_W) / 2);
    document.documentElement.style.setProperty('--peek-w', `${peekWidth()}px`);
    savePeek();
  });
}

// --- En-tête d'écriture façon Axeane : Journal, Mois, Jour, Mvt, Référence, Libellé ------------
// Le mois et le jour font la date comptable (mois de saisie). Mvt : numéro automatique par journal et
// par mois ; Référence vide → « mois-Mvt » (ex. 1-12). Un mois dont la déclaration est validée est
// signalé : une écriture qui y entre ne change plus la déclaration.
let declMonthsCache = null;
function validatedDeclMonths() {
  const now = Date.now();
  if (!declMonthsCache || declMonthsCache.company !== state.companyId || now - declMonthsCache.at > 15000) {
    declMonthsCache = {
      company: state.companyId,
      at: now,
      p: api(`/companies/${state.companyId}/declaration-months`).then((r) => new Set(r.validated || [])).catch(() => new Set()),
    };
  }
  return declMonthsCache.p;
}
const MOIS_FR = ['Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin', 'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre'];
const declMonthName = (m) => `${MOIS_FR[Number(m.slice(5, 7)) - 1].toLowerCase()} ${m.slice(0, 4)}`;
const daysIn = (m) => new Date(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0).getDate();
// Dernier journal / mois saisis : la saisie suivante reprend là (comme Axeane).
const lastSaisie = { journal: '', month: '' };

function entryHeadFields(e, { isNew = false, remember = isNew, journalLabels = true, lockRef = false } = {}) {
  const today = new Date().toISOString().slice(0, 10);
  let date = e.entry_date;
  if (remember) {
    const y = String(state.year);
    const month = lastSaisie.month.startsWith(y) ? lastSaisie.month : today.startsWith(y) ? today.slice(0, 7) : `${y}-01`;
    date = `${month}-${month === today.slice(0, 7) ? today.slice(8) : ''}`;
  }
  const month = date.slice(0, 7);
  const day = date.slice(8) ? Number(date.slice(8)) : '';
  const year = month.slice(0, 4);
  const journal = remember ? (lastSaisie.journal || e.journal) : e.journal;
  return `
    <select name="journal" aria-label="Journal" style="width:auto">${Object.entries(state.plan.journals).map(([k, l]) => `<option value="${k}" ${k === journal ? 'selected' : ''} title="${esc(l)}">${journalLabels ? `${k} — ${esc(l)}` : k}</option>`).join('')}</select>
    <label class="hf">Mois <select name="e_month" aria-label="Mois">${MOIS_FR.map((n, i) => {
      const v = `${year}-${String(i + 1).padStart(2, '0')}`;
      return `<option value="${v}" ${v === month ? 'selected' : ''}>${n}</option>`;
    }).join('')}</select></label>
    <label class="hf">Jour <input name="e_day" type="number" min="1" max="31" inputmode="numeric" value="${day}" style="width:64px" aria-label="Jour"></label>
    <label class="hf">Mvt <input name="mvt" value="${isNew || !e.mvt ? 'auto' : e.mvt}" readonly tabindex="-1" style="width:60px" aria-label="Numéro de mouvement"></label>
    <label class="hf">Réf. <input name="piece_ref" value="${esc(e.piece_ref || '')}" style="width:${lockRef ? 70 : 120}px" aria-label="Référence / N° pièce"${lockRef ? ' readonly tabindex="-1" title="Référence automatique : mois-Mvt"' : ''}></label>
    <input type="hidden" name="entry_date" value="${esc(date)}">`;
}

function bindEntryHead(root, e, { isNew = false } = {}) {
  const jSel = root.querySelector('.head [name=journal]');
  const mSel = root.querySelector('[name=e_month]');
  const dIn = root.querySelector('[name=e_day]');
  const mvtIn = root.querySelector('[name=mvt]');
  const refIn = root.querySelector('.head [name=piece_ref]');
  const dateIn = root.querySelector('[name=entry_date]');
  let hint = root.querySelector('.decl-month-hint');
  if (!hint) {
    root.querySelector('.head').insertAdjacentHTML('afterend', '<div class="decl-month-hint small" hidden></div>');
    hint = root.querySelector('.decl-month-hint');
  }
  const initialMonth = isNew ? null : String(e.entry_date).slice(0, 7);
  let validated = new Set();
  const refresh = () => {
    const m = mSel.value;
    const d = Number(dIn.value);
    const ok = Number.isInteger(d) && d >= 1 && d <= daysIn(m);
    dIn.classList.toggle('invalid', Boolean(dIn.value) && !ok);
    dateIn.value = ok ? `${m}-${String(d).padStart(2, '0')}` : '';
    const sameGroup = !isNew && m === initialMonth && jSel.value === e.journal && e.mvt;
    mvtIn.value = sameGroup ? e.mvt : 'auto';
    refIn.placeholder = `${Number(m.slice(5))}-${sameGroup ? e.mvt : 'auto'}`;
    // Référence par défaut (« mois-Mvt ») : elle suit le nouveau numéro si l'écriture change de groupe.
    if (!isNew && e.mvt && refIn.value === `${Number(initialMonth.slice(5))}-${e.mvt}` && !sameGroup) refIn.value = '';
    let msg = '';
    if (validated.has(m) && m === initialMonth) msg = `Écriture de ${declMonthName(m)} : la déclaration de ce mois est déjà validée (les montants déclarés ne changent plus).`;
    else if (validated.has(m)) msg = `⚠ La déclaration de ${declMonthName(m)} est déjà validée : cette écriture n'y sera pas reprise. Une facture reçue en retard se saisit dans le mois en cours.`;
    hint.innerHTML = msg;
    hint.hidden = !msg;
    hint.classList.toggle('warn', validated.has(m) && m !== initialMonth);
  };
  [jSel, mSel, dIn].forEach((el) => el.addEventListener('input', refresh));
  mSel.addEventListener('change', refresh);
  refresh();
  validatedDeclMonths().then((v) => {
    validated = v;
    [...mSel.options].forEach((o) => { o.textContent = `${MOIS_FR[Number(o.value.slice(5)) - 1]}${v.has(o.value) ? ' · déclaré' : ''}`; });
    refresh();
  });
  return {
    // Contrôle avant enregistrement : jour valide, confirmation pour un mois déjà déclaré.
    check: () => {
      if (!dateIn.value) {
        toast(`Jour invalide : ${MOIS_FR[Number(mSel.value.slice(5)) - 1].toLowerCase()} compte ${daysIn(mSel.value)} jours.`, 'error');
        dIn.focus();
        return false;
      }
      if (validated.has(mSel.value) && mSel.value !== initialMonth
        && !confirm(`La déclaration de ${declMonthName(mSel.value)} est déjà validée : cette écriture n'y sera pas reprise. Enregistrer quand même ?`)) return false;
      if (jSel.value !== 'AN') {
        lastSaisie.journal = jSel.value;
        lastSaisie.month = mSel.value;
      }
      return true;
    },
  };
}

function entryEditor(e) {
  const lineRow = (l = {}) => `
    <tr>
      <td style="width:110px"><input class="mono" name="account" value="${esc(l.account)}" aria-label="Compte"></td>
      <td>${accLabelInput(l)}<input name="label" value="${esc(l.label)}" aria-label="Libellé"></td>
      <td style="width:120px"><input class="num" name="debit" inputmode="decimal" value="${Number(l.debit) ? Number(l.debit).toFixed(3) : ''}" aria-label="Débit"></td>
      <td style="width:120px"><input class="num" name="credit" inputmode="decimal" value="${Number(l.credit) ? Number(l.credit).toFixed(3) : ''}" aria-label="Crédit"></td>
      <td style="width:36px"><button class="ghost small" data-remove title="Supprimer la ligne">✕</button></td>
    </tr>`;
  return `
  <div class="entry-card ${isHumanValidated(e) ? 'human' : ''}" data-entry="${e.id}">
    <div class="head">
      ${entryHeadFields(e, { journalLabels: false })}
      <input name="label" value="${esc(e.label)}" style="flex:1;min-width:160px" aria-label="Libellé de l'écriture">
      ${entryBadge(e)}
    </div>
    ${e.agent_note ? `<div class="agent-note entry-note">🤖 ${esc(e.agent_note)}</div>` : ''}
    <div class="table-wrap"><table>
      <thead><tr><th>Compte</th><th>Libellé</th><th class="num">Débit</th><th class="num">Crédit</th><th></th></tr></thead>
      <tbody>${e.lines.map(lineRow).join('')}</tbody>
      <tfoot><tr><td></td><td class="balance-msg"></td><td class="num tot-d"></td><td class="num tot-c"></td><td></td></tr></tfoot>
    </table></div>
    <template class="row-tpl">${lineRow()}</template>
    <div class="foot">
      <button class="ghost" data-add>+ Ligne</button><span class="spacer"></span>
      <button class="danger ghost" data-del-entry>Supprimer</button>
      <button class="primary" data-save>Enregistrer et valider</button>
      <button class="edit-btn" data-unlock hidden>✎ Modifier</button>
    </div>
  </div>`;
}

function bindEntryEditor(card, entry = {}, opts = {}) {
  const id = card.dataset.entry;
  const recompute = () => {
    let d = 0, c = 0;
    card.querySelectorAll('tbody tr').forEach((tr) => {
      d += Math.round(parseFloat((tr.querySelector('[name=debit]').value || '0').replace(',', '.')) * 1000) || 0;
      c += Math.round(parseFloat((tr.querySelector('[name=credit]').value || '0').replace(',', '.')) * 1000) || 0;
    });
    card.querySelector('.tot-d').textContent = money(d / 1000);
    card.querySelector('.tot-c').textContent = money(c / 1000);
    const msg = card.querySelector('.balance-msg');
    msg.textContent = d === c ? '✓ Équilibrée' : `Écart : ${money((d - c) / 1000)}`;
    msg.style.color = d === c ? 'var(--ok)' : 'var(--danger)';
  };
  const bindRow = (tr) => {
    tr.querySelector('[data-remove]').addEventListener('click', () => { tr.remove(); recompute(); });
    tr.querySelectorAll('input').forEach((i) => i.addEventListener('input', recompute));
    bindAccountAC(tr);
    tr.querySelector('[name=account]').addEventListener('change', () => setAccLabel(tr));
    tr.querySelector('.acc-label').addEventListener('input', () => markAccLabel(tr));
    markAccLabel(tr);
  };
  card.querySelectorAll('tbody tr').forEach(bindRow);
  const head = bindEntryHead(card, entry);
  // Écriture validée par le cabinet : verrouillée, bouton « Modifier » à la place de
  // « Enregistrer et valider ». « Modifier » la déverrouille.
  const setLocked = (locked) => {
    card.classList.toggle('locked', locked);
    card.querySelectorAll('input, select, button:not([data-unlock])').forEach((el) => { el.disabled = locked; });
    card.querySelector('[data-save]').hidden = locked;
    card.querySelector('[data-unlock]').hidden = !locked;
  };
  card.querySelector('[data-unlock]').addEventListener('click', () => { setLocked(false); card.querySelector('.head [name=e_day]').focus(); });
  setLocked(isHumanValidated(entry));
  // Un seul libellé : modifier celui de l'écriture le recopie sur toutes les lignes.
  card.querySelector('.head [name=label]').addEventListener('input', (ev) => {
    card.querySelectorAll('tbody [name=label]').forEach((i) => { i.value = ev.target.value; });
  });
  card.querySelector('[data-add]').addEventListener('click', () => {
    const tbody = card.querySelector('tbody');
    tbody.insertAdjacentHTML('beforeend', card.querySelector('.row-tpl').innerHTML);
    tbody.lastElementChild.querySelector('[name=label]').value = card.querySelector('.head [name=label]').value;
    bindRow(tbody.lastElementChild);
  });
  card.querySelector('[data-del-entry]').addEventListener('click', async () => {
    if (!confirm('Supprimer cette écriture ?')) return;
    await api(`/entries/${id}`, { method: 'DELETE' });
    card.remove();
  });
  card.querySelector('[data-save]').addEventListener('click', async () => {
    const lines = [...card.querySelectorAll('tbody tr')].map((tr) => ({
      account: tr.querySelector('[name=account]').value,
      label: tr.querySelector('[name=label]').value,
      account_label: tr.querySelector('.acc-label').value.trim(),
      debit: tr.querySelector('[name=debit]').value.replace(',', '.'),
      credit: tr.querySelector('[name=credit]').value.replace(',', '.'),
    }));
    if (!head.check()) return;
    if (!confirmNewAccounts(lines)) return;
    try {
      const r = await api(`/entries/${id}`, {
        method: 'PUT',
        body: {
          journal: card.querySelector('[name=journal]').value,
          entry_date: card.querySelector('[name=entry_date]').value,
          label: card.querySelector('.head [name=label]').value,
          piece_ref: card.querySelector('.head [name=piece_ref]').value.trim(),
          lines,
          validate: true,
        },
      });
      toast('Écriture enregistrée. Le compte choisi sera retenu pour ce tiers.');
      card.querySelector('.head .badge').outerHTML = entryBadge(r.entry || { status: 'validated', validated_by: state.user.id });
      card.classList.add('human');
      card.querySelectorAll('tbody tr').forEach((tr) => tr.classList.remove('new-account', 'renamed-account'));
      setLocked(true);
      card.querySelectorAll('input[name=account]').forEach((i) => { i.defaultValue = i.value; });
      await afterAccountsSync(r);
      refreshCompanyCounts();
      const before = entry.lines || [];
      if (r.entry) Object.assign(entry, r.entry);
      proposeSimilarChanges({ before, entry: { ...entry, id: Number(id), lines: r.entry?.lines || lines }, onApplied: opts.onApplied });
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  recompute();
}

function accountLabelOf(account) {
  const accounts = state.plan?.accounts || {};
  const code = String(account || '');
  for (let i = code.length; i > 0; i--) if (accounts[code.slice(0, i)]) return accounts[code.slice(0, i)];
  return '';
}

// --- Écritures (journal) -------------------------------------------------------

// Par défaut : toutes les dates (une facture de l'année précédente doit apparaître).
// `bookJournal` : journal choisi dans la balance et le grand livre (celui des écritures est à part).
const period = { from: '', to: '', journal: '', bookJournal: '', preset: 'all' };

function presetRange(preset) {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth();
  const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  switch (preset) {
    case 'year': return [`${state.year}-01-01`, `${state.year}-12-31`];
    case 'last-year': return [`${y - 1}-01-01`, `${y - 1}-12-31`];
    case 'month': return [iso(new Date(y, m, 1)), iso(new Date(y, m + 1, 0))];
    case 'last-month': return [iso(new Date(y, m - 1, 1)), iso(new Date(y, m, 0))];
    default: return ['', ''];
  }
}
const PRESETS = [['all', 'Toutes les dates'], ['year', 'Cette année'], ['last-year', 'L\'année dernière'], ['month', 'Ce mois'], ['last-month', 'Mois dernier'], ['custom', 'Personnalisée']];

const periodText = () => {
  const f = (d) => d.split('-').reverse().join('/');
  if (period.from && period.to) return `Du ${f(period.from)} au ${f(period.to)}`;
  if (period.from) return `À partir du ${f(period.from)}`;
  if (period.to) return `Jusqu'au ${f(period.to)}`;
  return 'Toutes les dates';
};
const periodSlug = () => (period.from || period.to ? `${period.from || 'debut'}-${period.to || 'fin'}` : 'toutes-dates');

const journalOptions = (current) => Object.entries(state.plan.journals).map(([k, l]) => `<option value="${k}" ${current === k ? 'selected' : ''}>${k} — ${esc(l)}</option>`).join('');
function periodForm(key) {
  const month = period.from?.slice(0, 7);
  const whole = month && period.from === month + '-01' && period.to === month + '-' + daysIn(month);
  return `<div class="row">
    <div><label for="p-preset">Période</label><select id="p-preset">${PRESETS.map(([k, l]) => `<option value="${k}" ${period.preset === k ? 'selected' : ''}>${k === 'year' ? `Exercice ${state.year}` : l}</option>`).join('')}</select></div>
    <div><label for="p-month">Mois</label><select id="p-month"><option value="">Tous les mois</option>${MOIS_FR.map((name, i) => {
      const value = state.year + '-' + String(i + 1).padStart(2, '0');
      return `<option value="${value}" ${whole && month === value ? 'selected' : ''}>${name} ${state.year}</option>`;
    }).join('')}</select></div>
    <div><label for="p-from">Du</label><input type="date" id="p-from" value="${period.from}"></div>
    <div><label for="p-to">Au</label><input type="date" id="p-to" value="${period.to}"></div>
    <div><label for="p-journal">Journal</label><select id="p-journal" data-key="${key}"><option value="">Tous</option><option value="saisie" ${period[key] === 'saisie' ? 'selected' : ''}>Saisie hors banque et à-nouveaux</option>${journalOptions(period[key])}</select></div>
  </div>`;
}

// --- Balance et grand livre : général, ou auxiliaire (par client / fournisseur) ---------------
let aux = '', ledgerParty = '', ledgerReturn;
const bookQuery = (filters) => new URLSearchParams(Object.entries({ from: period.from, to: period.to, journal: period.bookJournal, ...filters }).filter(([, v]) => v));
const options = (values, current) => Object.entries(values).map(([k, v]) => `<option value="${esc(k)}" ${current === k ? 'selected' : ''}>${esc(v)}</option>`).join('');
const auxLabels = { all: 'Tous les tiers', clients: 'Clients', suppliers: 'Fournisseurs' };
function bookMode() {
  return `<div class="chip-filter book-mode">
    <button type="button" data-mode="" class="small ${!aux ? 'active' : ''}">Général</button>
    <button type="button" data-mode="all" class="small ${aux ? 'active' : ''}">Auxiliaire</button>
    ${aux ? `<select id="aux-kind" aria-label="Catégorie de tiers">${options(auxLabels, aux)}</select>` : ''}
  </div>`;
}
function bindMode(view) {
  const change = mode => {
    aux = mode;
    ledgerParty = '';
    balanceFilter.cls = '';
    view();
  };
  main().querySelectorAll('[data-mode]').forEach(b => b.onclick = () => change(b.dataset.mode));
  main().querySelector('#aux-kind')?.addEventListener('change', e => change(e.target.value));
}

// --- Filtres par colonne (écritures, balance, grand livre) : une case sous chaque titre -------
const AMOUNT_COLUMNS = ['debit', 'credit', 'sd', 'sc', 'net'];
function columnFilters(fields, filters) {
  return `<tr class="col-search no-print">${fields.map(([key, label]) => (key ? `<th><input type="search" data-column="${key}" aria-label="Filtrer : ${label}" value="${esc(filters[key] || '')}"
    title="${AMOUNT_COLUMNS.includes(key) ? 'Montant exact, ou comparaison : >=100,500' : `Filtrer : ${label}`}" placeholder="${AMOUNT_COLUMNS.includes(key) ? '= > <' : 'Filtrer'}" autocomplete="off"></th>` : '<th></th>')).join('')}</tr>`;
}
const clearColumnsButton = '<button type="button" class="small ghost" id="clear-columns" hidden>Effacer les filtres de colonnes</button>';
function bindColumnFilters(filters, refresh) {
  const inputs = [...main().querySelectorAll('[data-column]')];
  const clear = main().querySelector('#clear-columns');
  const mark = () => { clear.hidden = !inputs.some((i) => i.value.trim()); };
  let timer = null;
  const read = () => {
    clearTimeout(timer);
    // Rien de nouveau (sortie de la case) : ne pas redessiner, le clic en cours sur une ligne serait perdu.
    if (inputs.every((i) => (filters[i.dataset.column] || '') === i.value.trim())) return;
    inputs.forEach((i) => { filters[i.dataset.column] = i.value.trim(); });
    mark();
    refresh();
  };
  inputs.forEach((i) => {
    i.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { if (i.isConnected) read(); }, 200); });
    i.addEventListener('change', read);
  });
  clear.addEventListener('click', () => { inputs.forEach((i) => { i.value = ''; }); read(); });
  mark();
}

function bindPeriod(view) {
  main().querySelector('#p-month').onchange = e => {
    const m = e.target.value;
    period.preset = m ? 'custom' : 'year';
    [period.from, period.to] = m ? [m + '-01', m + '-' + daysIn(m)] : presetRange('year');
    view();
  };
  main().querySelector('#p-preset')?.addEventListener('change', (e) => {
    period.preset = e.target.value;
    if (period.preset !== 'custom') [period.from, period.to] = presetRange(period.preset);
    view();
  });
  ['p-from', 'p-to', 'p-journal'].forEach((id) => main().querySelector(`#${id}`)?.addEventListener('change', (e) => {
    period[{ 'p-from': 'from', 'p-to': 'to', 'p-journal': e.target.dataset.key }[id]] = e.target.value;
    if (id !== 'p-journal') period.preset = period.from || period.to ? 'custom' : 'all';
    view();
  }));
}

// Rien sur la période choisie mais des écritures ailleurs : on le dit, avec un bouton.
function otherPeriodsHint(total, shown, view) {
  if (shown || !total) return '';
  return `<div class="alert info no-print">Aucune écriture sur cette période, mais ${total} écriture(s) existent à d'autres dates.
    <button class="small" style="margin-left:8px" data-all-dates>Afficher toutes les dates</button></div>`;
}
function bindOtherPeriods(view) {
  main().querySelector('[data-all-dates]')?.addEventListener('click', () => {
    Object.assign(period, { from: '', to: '', preset: 'all', journal: '' });
    journalSearch = '';
    for (const k of Object.keys(journalColumns)) delete journalColumns[k];
    view();
  });
}

async function viewJournal() {
  await loadPlan();
  const c = company();
  const qs = `from=${period.from}&to=${period.to}${period.journal ? `&journal=${period.journal}` : ''}`;
  const { entries, total_all: totalAll } = await api(`/companies/${c.id}/entries?${qs}`);
  const canBulk = !isClient() && !isReadOnly();
  // Sélection pour la modification en masse : seulement les écritures encore affichées.
  const byId = new Map(entries.map((e) => [e.id, e]));
  for (const id of [...journalPick]) if (!byId.has(id)) journalPick.delete(id);
  const targetId = Number(location.hash.split('/')[2]);
  let shown = [];
  const draw = () => {
  const filters = { ...journalColumns, q: journalSearch };
  shown = filterEntries(entries, filters);
  // Une écriture cachée par un filtre n'est plus choisie : la modification en masse ne la touche pas.
  const visible = new Set(shown.map((e) => e.id));
  for (const id of [...journalPick]) if (!visible.has(id)) journalPick.delete(id);
  let td = 0, tc = 0;
  const rows = shown.map((e) => {
    const lines = e.lines.map((l, index) => {
      td += Number(l.debit); tc += Number(l.credit);
      return `<tr data-line="${index}" data-owner="${e.id}" class="${isHumanValidated(e) ? 'human' : ''}"><td></td><td class="mono">${esc(l.account)}</td><td>${esc(l.label)}<div class="small muted">${esc(l.account_label)}${l.third_party ? ` · ${esc(l.third_party)}` : ''}</div></td><td class="num">${Number(l.debit) ? money(l.debit) : ''}</td><td class="num">${Number(l.credit) ? money(l.credit) : ''}</td></tr>`;
    }).join('');
    return `<tr data-entry-id="${e.id}" class="entry-head ${targetId === e.id ? 'search-target' : ''} ${isHumanValidated(e) ? 'human' : ''}"><td>${canBulk ? `<input type="checkbox" class="j-pick" data-pick="${e.id}" aria-label="Choisir cette écriture"${journalPick.has(e.id) ? ' checked' : ''}> ` : ''}${fmtDate(e.entry_date)}</td><td>${e.journal}${e.mvt ? `<div class="small muted">Mvt ${e.mvt}</div>` : ''}</td><td>${esc(e.label)}${e.piece_ref ? ` <span class="muted small">· Réf. ${esc(e.piece_ref)}</span>` : ''} ${e.document_id ? `<a href="#/documents/${e.document_id}" class="small">pièce</a>` : '<span class="small muted">· saisie manuelle</span>'}</td>
      <td colspan="2" style="text-align:right">${entryBadge(e)} ${isClosedYear(String(e.entry_date).slice(0, 4)) ? '<span class="small muted" title="Exercice clôturé : écriture non modifiable">🔒</span>' : `<button class="ghost small" data-edit="${e.id}" title="Modifier">✎ Modifier</button>`}</td></tr>${lines}`;
  }).join('');
    const filtered = Object.values(filters).some(Boolean);
    main().querySelector('#j-body').innerHTML = rows || `<tr><td colspan="5" class="muted">Aucune écriture${filtered ? ' avec ces filtres' : ''} sur la période.</td></tr>`;
    main().querySelector('#j-foot').innerHTML = `<tr><td colspan="3">Total (${shown.length} écritures)</td><td class="num">${money(td)}</td><td class="num">${money(tc)}</td></tr>`;
    // L'export contient ce qui est affiché.
    main().querySelector('#j-export').href = `/api/companies/${c.id}/export.xlsx?${qs}&${new URLSearchParams(Object.entries(filters).filter(([, v]) => v))}`;
    bindRows();
  };
  main().innerHTML = `
    <div class="page-head"><h1>Écritures comptables</h1><span class="spacer"></span>
      ${!isClient() ? '<button id="gl-undo" class="ghost" hidden></button><button id="gl-import" title="Reprise depuis un autre logiciel : grand livre Excel, CSV ou PDF, avec aperçu avant import">⬆ Importer un grand livre</button><input type="file" id="gl-file" accept=".xlsx,.xls,.xlsm,.csv,.txt,.pdf" hidden>' : ''}
      <button class="primary" id="new-entry" ${isClosedYear() ? 'disabled title="Exercice clôturé"' : ''}>＋ Nouvelle écriture</button>
      <a class="btn" id="j-export" href="/api/companies/${c.id}/export.xlsx?${qs}" download>⬇ Exporter (Excel)</a></div>
    ${closedBanner()}
    <div class="card" style="margin-bottom:14px"><div class="filters journal-filters">${periodForm('journal')}
      <div><label for="j-search">Rechercher</label><input type="search" id="j-search" placeholder="Libellé, compte, tiers, pièce…" value="${esc(journalSearch)}"></div>${clearColumnsButton}</div></div>
    ${otherPeriodsHint(totalAll, entries.length, viewJournal)}
    <div class="card journal-card"><div class="journal-tip">${icon('edit')} Double-cliquez sur une ligne pour la modifier dans la grille.</div><div class="table-wrap table-scroll"><table>
      <thead><tr><th>${canBulk ? '<input type="checkbox" id="j-all" aria-label="Tout choisir" title="Choisir toutes les écritures affichées"> ' : ''}Date</th><th>Compte</th><th>Libellé</th><th class="num">Débit</th><th class="num">Crédit</th></tr>
      ${columnFilters([['date', 'Date'], ['code', 'Compte'], ['text', 'Libellé'], ['debit', 'Débit'], ['credit', 'Crédit']], journalColumns)}</thead>
      <tbody id="j-body"></tbody><tfoot id="j-foot"></tfoot>
    </table></div></div>
    ${canBulk ? `<div class="let-bar" id="j-bar" hidden><span class="j-info"></span><span class="spacer"></span>
      <button class="small" id="j-replace">⇄ Remplacer un compte</button><button class="small" id="j-addline">＋ Ajouter une ligne</button><button class="ghost small" id="j-none">Désélectionner</button></div>` : ''}`;
  const bulk = canBulk ? bindJournalBulk(c, entries, () => shown) : null;
  function bindRows() {
    main().querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => {
      openEntryModal(byId.get(Number(b.dataset.edit)), viewJournal, {}, { row: 0, key: 'account' });
    }));
    main().querySelectorAll('tr[data-owner]').forEach((row) => {
      const entry = byId.get(Number(row.dataset.owner));
      if (isClosedYear(String(entry.entry_date).slice(0,4))) return;
      row.classList.add('editable-line');
      row.ondblclick = (event) => {
        const key = ['account','account','label','debit','credit'][event.target.closest('td')?.cellIndex] || 'account';
        openEntryModal(entry, viewJournal, {}, { row: Number(row.dataset.line), key });
      };
    });
    bulk?.();
  }
  draw();
  bindColumnFilters(journalColumns, draw);
  if (targetId) main().querySelector('.search-target')?.scrollIntoView({block:'center'});
  bindPeriod(viewJournal);
  bindOtherPeriods(viewJournal);
  const search = main().querySelector('#j-search');
  await loadTiers();
  autocomplete(search, { source: () => [...accountItems(false), ...tiersItems()] });
  search.addEventListener('change', () => { journalSearch = search.value.trim(); draw(); });
  main().querySelector('#new-entry').addEventListener('click', () => openEntryModal(null, viewJournal));
  bindLedgerImport(c);
}
const journalColumns = {};
let journalSearch = '';
const journalPick = new Set();

// Modification en masse : les écritures cochées reçoivent le même changement.
// Rend la fonction à rappeler quand les lignes affichées changent (filtres).
function bindJournalBulk(c, entries, getShown) {
  const bar = main().querySelector('#j-bar');
  const all = main().querySelector('#j-all');
  const refresh = () => {
    const n = journalPick.size;
    bar.hidden = !n;
    bar.querySelector('.j-info').innerHTML = `<b>${n}</b> écriture${n > 1 ? 's' : ''} choisie${n > 1 ? 's' : ''}`;
    const shown = getShown();
    all.checked = shown.length > 0 && shown.every((e) => journalPick.has(e.id));
    all.indeterminate = !all.checked && shown.some((e) => journalPick.has(e.id));
  };
  const bindPicks = () => main().querySelectorAll('.j-pick').forEach((cb) => cb.addEventListener('change', () => {
    const id = Number(cb.dataset.pick);
    if (cb.checked) journalPick.add(id); else journalPick.delete(id);
    refresh();
  }));
  all.addEventListener('change', () => {
    getShown().forEach((e) => { if (all.checked) journalPick.add(e.id); else journalPick.delete(e.id); });
    main().querySelectorAll('.j-pick').forEach((cb) => { cb.checked = journalPick.has(Number(cb.dataset.pick)); });
    refresh();
  });
  main().querySelector('#j-none').addEventListener('click', () => { journalPick.clear(); viewJournal(); });
  const picked = () => entries.filter((e) => journalPick.has(e.id));
  main().querySelector('#j-replace').addEventListener('click', () => openBulkModal(c, 'replace_account', picked()));
  main().querySelector('#j-addline').addEventListener('click', () => openBulkModal(c, 'add_line', picked()));
  return () => { bindPicks(); refresh(); };
}

// --- Même changement sur les écritures semblables --------------------------------
// Après la correction d'une écriture (compte remplacé, ligne ajoutée comme le droit de
// timbre), on propose de faire la même chose sur les autres écritures concernées :
// celles du même tiers sont cochées d'office, les autres sont listées à part.

const tiersAccountOf = (lines = []) => (lines.find((l) => /^4[01]/.test(String(l.account || ''))) || {}).account || '';

async function proposeSimilarChanges({ before, entry, onApplied }) {
  if (isClient() || !state.companyId) return;
  const changes = entryChanges(before, entry.lines || []);
  if (!changes.length) return;
  let all;
  try {
    ({ entries: all } = await api(`/companies/${state.companyId}/entries?from=&to=`));
  } catch { return; }
  for (const ch of changes) {
    const others = all.filter((e) => e.id !== entry.id && (ch.action === 'replace_account'
      ? e.lines.some((l) => l.account === ch.from)
      : !e.lines.some((l) => l.account === ch.account)
        && e.journal === entry.journal
        && e.lines.some((l) => String(l.account).startsWith(ch.balance_prefix) && (ch.side === 'D' ? Number(l.credit) > 0 : Number(l.debit) > 0))));
    if (!others.length) continue;
    // Une proposition à la fois : la suivante s'ouvre quand celle-ci est fermée.
    const done = await similarChangeModal(ch, entry, others);
    if (done?.length) onApplied?.(done);
  }
}

function similarChangeModal(ch, entry, others) {
  return new Promise((resolve) => {
    const tiers = tiersAccountOf(entry.lines);
    const sig = bankSig(entry.label);
    const same = (e) => (tiers ? e.lines.some((l) => l.account === tiers) : Boolean(sig) && bankSig(e.label) === sig);
    // Une rangée par LIGNE touchée (pas l'écriture entière) : la ligne sur l'ancien compte,
    // ou la ligne d'équilibre qui augmente quand on ajoute une ligne.
    const linesOf = (e) => (ch.action === 'replace_account'
      ? e.lines.filter((l) => l.account === ch.from)
      : [e.lines.find((x) => String(x.account).startsWith(ch.balance_prefix) && (ch.side === 'D' ? Number(x.credit) > 0 : Number(x.debit) > 0))].filter(Boolean)
    ).map((l) => ({ e, l }));
    const near = others.filter(same).flatMap(linesOf);
    const restAll = others.filter((e) => !same(e)).flatMap(linesOf);
    const rest = restAll.slice(0, 300);
    const accTxt = (a, l) => `<b class="mono">${esc(a)}</b> ${esc(l || accountLabelOf(a))}`;
    const what = ch.action === 'replace_account'
      ? `Vous avez remplacé ${accTxt(ch.from)} par ${accTxt(ch.account, ch.account_label)}.`
      : `Vous avez ajouté la ligne ${accTxt(ch.account, ch.account_label)} de <b>${money(ch.amount)}</b> au ${ch.side === 'D' ? 'débit' : 'crédit'}, équilibrée sur ${accTxt(ch.balance_account)}.`;
    const tiersOf = (e) => { const t = e.lines.find((l) => /^4[01]/.test(l.account)); return t ? `${t.account} ${t.account_label || ''}` : (e.partner || ''); };
    const amt = (l) => (Number(l.debit) ? `${money(l.debit)} <span class="muted">D</span>` : `${money(l.credit)} <span class="muted">C</span>`);
    const change = (l) => {
      if (ch.action === 'replace_account') return `<span class="nowrap"><span class="mono muted"><s>${esc(l.account)}</s></span> → <b class="mono">${esc(ch.account)}</b></span>`;
      const f = ch.side === 'D' ? 'credit' : 'debit';
      return `<span class="mono">${esc(l.account)}</span> ${money(l[f])} → <b>${money(Number(l[f]) + Number(ch.amount))}</b>
        <div class="small muted">＋ <span class="mono">${esc(ch.account)}</span> ${money(ch.amount)} ${ch.side === 'D' ? 'D' : 'C'}</div>`;
    };
    const row = ({ e, l }, on) => `<tr><td><input type="checkbox" class="sim-pick" value="${l.id}" data-entry="${e.id}"${on ? ' checked' : ''} aria-label="Appliquer à cette ligne"></td>
      <td class="nowrap">${fmtDate(e.entry_date)}</td><td>${e.journal}</td>
      <td>${esc(l.label || e.label)}<div class="small muted">${e.piece_ref ? `Réf. ${esc(e.piece_ref)} · ` : ''}${esc(tiersOf(e))}${e.document_id ? ` · <a href="#/documents/${e.document_id}" target="_blank">pièce</a>` : ''}</div></td>
      <td>${change(l)}</td><td class="num nowrap">${ch.action === 'replace_account' ? amt(l) : ''}</td><td class="nowrap">${entryBadge(e)}</td></tr>`;
    const table = (list, on) => `<div class="table-wrap" style="max-height:260px;overflow:auto"><table class="sim-table">
      <thead><tr><th></th><th>Date</th><th>Jnl</th><th>Ligne</th><th>Changement</th><th class="num">${ch.action === 'replace_account' ? 'Montant' : ''}</th><th></th></tr></thead>
      <tbody>${list.map((x) => row(x, on)).join('')}</tbody></table></div>`;
    if (!near.length && !rest.length) { resolve(null); return; }
    const m = openModal('Même changement sur d\'autres écritures ?', `<div class="modal-pad">
      <p style="margin-top:0">${what}</p>
      <p class="small muted">Seules les lignes cochées changent ; le reste de chaque écriture n'est pas touché.</p>
      ${near.length ? `<h3 style="margin:10px 0 6px">${tiers ? `Même tiers · ${esc(tiers)} ${esc(accountLabelOf(tiers))}` : 'Lignes semblables'} (${near.length})</h3>${table(near, true)}` : ''}
      ${rest.length ? `<details open style="margin-top:10px"><summary><b>Autres lignes concernées (${rest.length}${restAll.length > rest.length ? ` sur ${restAll.length}` : ''})</b></summary>
        <label class="small sim-all"><input type="checkbox" id="sim-rest-all"> Tout cocher</label>${table(rest, false)}</details>` : ''}
      <div class="row" style="margin-top:14px"><span class="small muted" id="sim-count"></span><span class="spacer"></span>
        <button class="ghost" data-close>Ne rien changer</button><button class="primary" id="sim-go">Appliquer</button></div></div>`, { width: 860 });
    const el = m.el;
    let result = null;
    const picks = () => [...el.querySelectorAll('.sim-pick:checked')].map((x) => Number(x.value));
    const pickedEntries = () => [...new Set([...el.querySelectorAll('.sim-pick:checked')].map((x) => Number(x.dataset.entry)))];
    const go = el.querySelector('#sim-go');
    const refresh = () => {
      const n = picks().length;
      el.querySelector('#sim-count').textContent = `${n} ligne${n > 1 ? 's' : ''} cochée${n > 1 ? 's' : ''}`;
      go.textContent = n ? `Appliquer à ${n} ligne${n > 1 ? 's' : ''}` : 'Appliquer';
      go.disabled = !n;
    };
    el.querySelectorAll('.sim-pick').forEach((x) => x.addEventListener('change', refresh));
    el.querySelector('#sim-rest-all')?.addEventListener('change', (ev) => {
      el.querySelectorAll('details .sim-pick').forEach((x) => { x.checked = ev.target.checked; });
      refresh();
    });
    // Fermeture (bouton, Échap, clic à côté) : on rend la main à la proposition suivante.
    new MutationObserver((_, obs) => { if (!el.isConnected) { obs.disconnect(); resolve(result); } }).observe(document.body, { childList: true });
    go.addEventListener('click', async () => {
      const lineIds = picks();
      const ids = pickedEntries();
      if (!lineIds.length) return;
      go.disabled = true;
      try {
        const body = { entry_ids: ids, line_ids: lineIds, action: ch.action, account: ch.account, account_label: ch.account_label || '' };
        if (ch.action === 'replace_account') body.from = ch.from;
        else Object.assign(body, { amount: ch.amount, side: ch.side, balance_prefix: ch.balance_prefix, skip_if_present: true, label: accountLabelOf(ch.account) });
        const r = await api(`/companies/${state.companyId}/entries/bulk`, { method: 'POST', body });
        toast(`${r.changed} écriture${r.changed > 1 ? 's' : ''} modifiée${r.changed > 1 ? 's' : ''}${r.skipped.length ? `, ${r.skipped.length} ignorée${r.skipped.length > 1 ? 's' : ''}` : ''}`);
        result = ids.filter((x) => !r.skipped.some((k) => k.id === x));
        refreshCompanyCounts();
        m.close();
      } catch (err) {
        toast(err.message, 'error');
        go.disabled = false;
      }
    });
    refresh();
  });
}

function openBulkModal(c, action, list) {
  const ids = list.map((e) => e.id);
  // Comptes présents dans les écritures choisies (le plus fréquent d'abord).
  const counts = new Map();
  for (const e of list) for (const a of new Set(e.lines.map((l) => l.account))) counts.set(a, (counts.get(a) || 0) + 1);
  const present = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const accField = (id, label, help = '') => `<div class="field"><label for="${id}">${label}</label><input id="${id}" class="mono" placeholder="Numéro ou nom du compte" autocomplete="off">
      <input id="${id}-label" placeholder="Intitulé (seulement pour créer un nouveau compte)" style="margin-top:6px" hidden>
      <div class="small muted" id="${id}-name">${help}</div></div>`;
  const body = action === 'replace_account'
    ? `<p class="small muted" style="margin-top:0">Dans les <b>${ids.length}</b> écritures choisies, chaque ligne sur l'ancien compte passe sur le nouveau compte. Les montants ne changent pas.</p>
      <div class="field"><label for="bk-from">Compte à remplacer</label><select id="bk-from">${present.map(([a, n]) => `<option value="${esc(a)}">${esc(a)} · ${esc(accountLabelOf(a))} (${n} écriture${n > 1 ? 's' : ''})</option>`).join('')}</select></div>
      ${accField('bk-acc', 'Nouveau compte')}`
    : `<p class="small muted" style="margin-top:0">Ajoute la même ligne dans les <b>${ids.length}</b> écritures choisies, par exemple le <b>droit de timbre</b> de 1 DT au débit, équilibré sur la ligne du fournisseur (son crédit augmente d'autant).</p>
      ${accField('bk-acc', 'Compte de la nouvelle ligne', 'ex. 66540000 Droits d\'enregistrement et de timbre')}
      <div class="row" style="gap:10px;align-items:flex-end">
        <div class="field" style="flex:1"><label for="bk-amount">Montant</label><input id="bk-amount" type="number" step="0.001" min="0.001" value="1.000"></div>
        <div class="field" style="flex:1"><label for="bk-side">Sens de la ligne</label><select id="bk-side"><option value="D">Débit</option><option value="C">Crédit</option></select></div>
      </div>
      <div class="field"><label for="bk-label">Libellé de la ligne</label><input id="bk-label" placeholder="ex. Droit de timbre"></div>
      <div class="field"><label for="bk-bal">Équilibrer sur la ligne</label><select id="bk-bal">
        <option value="40">du fournisseur (40…)</option><option value="41">du client (41…)</option><option value="53">de la banque (53…)</option><option value="54">de la caisse (54…)</option><option value="other">d'un autre compte…</option></select>
        <input id="bk-bal-other" class="mono" placeholder="Début du compte, ex. 4011" style="margin-top:6px" hidden>
        <div class="small muted">Cette ligne augmente du même montant, du côté opposé, pour garder l'écriture équilibrée.</div></div>
      <label class="small"><input type="checkbox" id="bk-skip" checked> Ignorer les écritures qui ont déjà ce compte</label>`;
  const m = openModal(action === 'replace_account' ? '⇄ Remplacer un compte' : '＋ Ajouter une ligne', `<div class="modal-pad">${body}
    <div class="alert info small" id="bk-preview" hidden></div>
    <div class="row" style="margin-top:14px"><span class="spacer"></span><button class="ghost" data-close>Annuler</button><button class="primary" id="bk-go">Vérifier</button></div></div>`, { width: 600 });
  const el = m.el;
  const acc = el.querySelector('#bk-acc');
  const accLabel = el.querySelector('#bk-acc-label');
  const accName = el.querySelector('#bk-acc-name');
  const hint = accName.textContent;
  autocomplete(acc, { source: () => accountItems(true), minChars: 1 });
  const showAcc = () => {
    const code = acc.value.trim();
    const known = (state.accountList || []).find((a) => a.code === code);
    accLabel.hidden = !/^\d{4,10}$/.test(code) || Boolean(known);
    accName.textContent = known ? `${known.code} · ${known.label}` : /^\d{4,10}$/.test(code) ? 'Nouveau compte : saisissez son intitulé pour le créer.' : hint;
    const lab = el.querySelector('#bk-label');
    if (lab && known && !lab.dataset.touched) lab.value = known.label;
    reset();
  };
  el.querySelector('#bk-label')?.addEventListener('input', (e) => { e.target.dataset.touched = '1'; reset(); });
  acc.addEventListener('input', showAcc);
  acc.addEventListener('change', showAcc);
  const bal = el.querySelector('#bk-bal');
  bal?.addEventListener('change', () => { el.querySelector('#bk-bal-other').hidden = bal.value !== 'other'; reset(); });
  el.querySelector('#bk-side')?.addEventListener('change', (e) => { bal.value = e.target.value === 'D' ? '40' : '41'; reset(); });
  el.querySelectorAll('input, select').forEach((x) => x !== acc && x.addEventListener('input', () => reset()));
  const go = el.querySelector('#bk-go');
  const preview = el.querySelector('#bk-preview');
  let checked = false;
  function reset() { checked = false; go.textContent = 'Vérifier'; preview.hidden = true; }
  const payload = () => ({
    entry_ids: ids, action, account: acc.value.trim(), account_label: accLabel.value.trim(),
    ...(action === 'replace_account'
      ? { from: el.querySelector('#bk-from').value }
      : {
        amount: el.querySelector('#bk-amount').value, side: el.querySelector('#bk-side').value, label: el.querySelector('#bk-label').value.trim(),
        balance_prefix: bal.value === 'other' ? el.querySelector('#bk-bal-other').value.trim() : bal.value, skip_if_present: el.querySelector('#bk-skip').checked,
      }),
  });
  go.addEventListener('click', async () => {
    go.disabled = true;
    try {
      const r = await api(`/companies/${c.id}/entries/bulk`, { method: 'POST', body: { ...payload(), preview: !checked } });
      if (!checked) {
        const why = {};
        r.skipped.forEach((x) => { why[x.reason] = (why[x.reason] || 0) + 1; });
        preview.hidden = false;
        preview.innerHTML = `<b>${r.changed}</b> écriture${r.changed > 1 ? 's' : ''} ser${r.changed > 1 ? 'ont' : 'a'} modifiée${r.changed > 1 ? 's' : ''}.${r.skipped.length ? ` ${r.skipped.length} ignorée${r.skipped.length > 1 ? 's' : ''} : ${Object.entries(why).map(([k, n]) => `${esc(k)} (${n})`).join(', ')}.` : ''}`;
        checked = r.changed > 0;
        go.textContent = checked ? `Appliquer à ${r.changed} écriture${r.changed > 1 ? 's' : ''}` : 'Vérifier';
      } else {
        m.close();
        toast(`${r.changed} écriture${r.changed > 1 ? 's' : ''} modifiée${r.changed > 1 ? 's' : ''}`);
        journalPick.clear();
        await loadPlan(true);
        viewJournal();
      }
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      go.disabled = false;
    }
  });
  acc.focus();
}

// --- Import d'un fichier d'un autre logiciel : aperçu, corrections, puis validation ------------

const FIELD_LABEL = { date: 'Date', journal: 'Journal', mvt: 'N° mouvement', piece: 'N° pièce', account: 'Compte', accountLabel: 'Intitulé du compte', label: 'Libellé', lettrage: 'Lettrage', third: 'Tiers', debit: 'Débit', credit: 'Crédit', amount: 'Montant', sens: 'Sens (D/C)', solde: 'Solde' };
const READ_BY = {
  header: ['ok', 'Colonnes reconnues'], content: ['ok', 'Fichier sans en-tête : colonnes reconnues d\'après leur contenu'], given: ['ok', 'Colonnes choisies par vous'],
  ai_layout: ['ia', 'Colonnes reconnues par l\'IA'], ai_read: ['ia', 'Lignes lues par l\'IA : vérifiez quelques montants avec votre document'],
};
const nb = (n, one, many = `${one}s`) => `${Number(n).toLocaleString('fr-FR')} ${n > 1 ? many : one}`;

function importHead(d) {
  const [cls, text] = READ_BY[d.by] || READ_BY.header;
  return `<p class="imp-file"><b>${esc(d.file)}</b> <span class="badge ${cls === 'ia' ? 'done by-ia' : 'done'}">${esc(text)}</span>${d.sheet ? ` <span class="small muted">Feuille ${esc(d.sheet)}</span>` : ''}${d.pages ? ` <span class="small muted">${nb(d.pages, 'page')}</span>` : ''}</p>
    ${d.ai_error ? `<div class="alert warn small">L'IA n'a pas pu aider : ${esc(d.ai_error)}</div>` : ''}
    ${d.ignored_sheets?.length ? `<div class="alert warn small">Feuilles non lues (colonnes différentes) : ${d.ignored_sheets.map(esc).join(', ')}.</div>` : ''}`;
}

function importColumnsHtml(d) {
  const at = Object.fromEntries(Object.entries(d.layout || {}).map(([k, j]) => [j, k]));
  return `<p class="small muted">Si une colonne est mal reconnue, changez-la ici puis cliquez sur « Appliquer ».</p>
    <div class="table-wrap"><table class="imp-cols"><thead><tr><th>Colonne du fichier</th><th>Premières valeurs</th><th>Contenu</th></tr></thead>
    <tbody>${d.columns.map((c) => `<tr><td>${esc(c.title || `Colonne ${c.j + 1}`)}</td><td class="small muted">${c.sample.map(esc).join(' · ')}</td>
      <td><select data-col="${c.j}" aria-label="Contenu de ${esc(c.title || `colonne ${c.j + 1}`)}"><option value="">Ignorée</option>${d.fields.map((f) => `<option value="${f}" ${at[c.j] === f ? 'selected' : ''}>${FIELD_LABEL[f]}</option>`).join('')}</select></td></tr>`).join('')}</tbody></table></div>
    <div class="row" style="margin-top:10px"><button class="small" data-apply-cols>Appliquer</button>${d.ai_ready ? '<button class="small ghost" data-ai-cols title="Une page de votre forfait IA">Relire les colonnes avec l\'IA</button>' : ''}</div>`;
}

const importTabs = (tabs) => `<div class="tabs imp-tabs">${tabs.map(([t], i) => `<button type="button" data-tab="${i}" class="${i ? '' : 'active'}">${t}</button>`).join('')}</div>
  ${tabs.map(([, html], i) => `<div data-pane="${i}" ${i ? 'hidden' : ''}>${html}</div>`).join('')}`;
const importTiles = (list) => `<div class="imp-tiles">${list.map(([k, v, cls = '']) => `<div class="${cls}"><span>${k}</span><b>${v}</b></div>`).join('')}</div>`;

const ledgerRows = (rows) => rows.map((l, i) => `<tr class="${i && rows[i - 1].entry !== l.entry ? 'imp-new' : ''}"><td>${fmtDate(l.date)}</td><td>${esc(l.journal)}</td><td>${esc(l.piece)}</td><td class="mono">${esc(l.account)}</td><td>${esc(l.account_label)}</td><td>${esc(l.label)}</td><td class="num">${Number(l.debit) ? money(l.debit) : ''}</td><td class="num">${Number(l.credit) ? money(l.credit) : ''}</td></tr>`).join('');

function ledgerPreviewHtml(d) {
  const fresh = d.accounts.filter((a) => a.is_new).length;
  const others = d.accounts.filter((a) => a.other);
  const alerts = [];
  if (d.unbalanced_count) alerts.push(['error', `<b>${nb(d.unbalanced_count, 'écriture déséquilibrée', 'écritures déséquilibrées')}</b> : l'import est bloqué. Corrigez le fichier, ou vérifiez l'onglet « Colonnes ».<ul>${d.unbalanced.slice(0, 8).map((u) => `<li>${esc(u.journal)} du ${fmtDate(u.date)}${u.mvt ? `, mvt ${u.mvt}` : u.piece ? `, pièce ${esc(u.piece)}` : ''} : écart ${money(u.ecart)}</li>`).join('')}</ul>${d.unbalanced_count > 8 ? `et ${d.unbalanced_count - 8} autres.` : ''}`]);
  if (d.closed.length) alerts.push(['error', `L'exercice ${d.closed.join(', ')} est clôturé : rouvrez-le avant d'importer.`]);
  if (d.grouped.length) alerts.push(['error', `Comptes de regroupement dans votre plan comptable : ${d.grouped.map(esc).join(', ')}. Utilisez des comptes de détail.`]);
  if (d.skipped_count) alerts.push(['warn', `<b>${nb(d.skipped_count, 'ligne non reprise', 'lignes non reprises')}</b> (compte, date ou montant illisible) :<ul>${d.skipped.slice(0, 6).map((k) => `<li>Ligne ${k.row} : ${esc(k.text)}</li>`).join('')}</ul>`]);
  if (d.an_years.length) alerts.push(['warn', `Les à-nouveaux ${d.an_years.join(', ')} existent déjà dans EasyCompta : ceux du fichier ne seront pas repris.`]);
  if (d.existing) alerts.push(['warn', `<b>${nb(d.existing, 'écriture existe', 'écritures existent')} déjà</b> sur les mêmes journaux et mois. Si ce fichier a déjà été importé, annulez pour éviter les doublons.<label class="imp-check"><input type="checkbox" data-confirm> Importer quand même</label>`]);
  if (others.length) alerts.push(['warn', `Comptes déjà utilisés dans EasyCompta avec un autre nom : ${others.slice(0, 6).map((a) => `${esc(a.account)} (« ${esc(a.label)} » ici, « ${esc(a.other)} » dans le fichier)`).join(', ')}${others.length > 6 ? '…' : ''}.`]);
  for (const s of d.spread.slice(0, 5)) alerts.push(['info', `Journal ${esc(s.source)} : ${s.lignes} lignes du ${s.dates.map(fmtDate).join(' et du ')} ne s'équilibrent qu'ensemble. Elles forment une seule écriture datée du ${fmtDate(s.date)}.`]);
  if (d.no_labels) alerts.push(['info', `Le fichier ne donne pas le nom des comptes : les ${fresh} nouveaux comptes prennent un nom par défaut, modifiable dans le plan comptable.`]);
  const more = d.total_lines > d.rows.length;
  return `${importHead(d)}
    ${importTiles([['Écritures', d.entries.toLocaleString('fr-FR')], ['Lignes', d.total_lines.toLocaleString('fr-FR')], ['Période', d.from ? `${fmtDate(d.from)} – ${fmtDate(d.to)}` : '—'], ['Total débit', money(d.debit)], ['Total crédit', money(d.credit), d.balanced ? '' : 'bad'], ...(d.solde_check ? [['Soldes identiques au fichier', `${d.solde_check.same} comptes sur ${d.solde_check.total}`, d.solde_check.same === d.solde_check.total ? '' : 'bad']] : [])])}
    ${alerts.map(([k, h]) => `<div class="alert ${k} small">${h}</div>`).join('')}
    ${importTabs([
    ['Écritures', `<div class="table-wrap imp-scroll"><table><thead><tr><th>Date</th><th>Journal</th><th>Pièce</th><th>Compte</th><th>Intitulé</th><th>Libellé</th><th class="num">Débit</th><th class="num">Crédit</th></tr></thead><tbody data-rows>${ledgerRows(d.rows)}</tbody></table></div>
      ${more ? `<div class="row imp-pager"><button class="small ghost" data-page="-1">Précédent</button><span class="small muted" data-page-text></span><button class="small ghost" data-page="1">Suivant</button></div>` : ''}`],
    ['Journaux', `<p class="small muted">Journal EasyCompta de chaque journal du fichier, choisi d'après son contenu.</p><div class="table-wrap"><table><thead><tr><th>Journal du fichier</th><th class="num">Écritures</th><th class="num">Lignes</th><th>Journal EasyCompta</th></tr></thead><tbody>${d.journals.map((j) => `<tr><td>${esc(j.code)}</td><td class="num">${j.entries}</td><td class="num">${j.lines}</td><td><select data-journal="${esc(j.code)}" aria-label="Journal EasyCompta pour ${esc(j.code)}">${Object.entries(d.journal_list).map(([k, v]) => `<option value="${k}" ${k === j.to ? 'selected' : ''}>${k} · ${esc(v)}</option>`).join('')}</select></td></tr>`).join('') || '<tr><td colspan="4" class="muted">Pas de colonne journal : le journal de chaque écriture est déduit de ses comptes.</td></tr>'}</tbody></table></div>`],
    [`Comptes (${d.accounts.length})`, `<div class="table-wrap imp-scroll"><table><thead><tr><th>Compte du fichier</th><th>Compte EasyCompta</th><th>Intitulé</th><th class="num">Débit</th><th class="num">Crédit</th><th class="num">Solde</th></tr></thead><tbody>${d.accounts.map((a) => `<tr><td class="mono">${esc(a.file_account)}</td><td class="mono">${esc(a.account)}</td><td>${esc(a.label)}${a.is_new ? ' <span class="badge">nouveau</span>' : ''}</td><td class="num">${money(a.debit)}</td><td class="num">${money(a.credit)}</td><td class="num">${money(a.solde)}</td></tr>`).join('')}</tbody></table></div>`],
    ['Colonnes', importColumnsHtml(d)],
  ])}
    <div class="modal-actions imp-actions"><button class="ghost" data-close>Annuler</button><button class="primary" data-go ${d.can_import ? '' : 'disabled'}>Importer ${nb(d.entries, 'écriture')}</button></div>`;
}

function balancePreviewHtml(d) {
  return `${importHead(d)}
    ${importTiles([['Comptes', d.rows.length.toLocaleString('fr-FR')], ['Total débit', money(d.debit)], ['Total crédit', money(d.credit), Number(d.ecart) ? 'bad' : ''], ...(Number(d.ecart) ? [['Écart', money(d.ecart), 'bad']] : [])])}
    ${Number(d.ecart) ? '<div class="alert error small"><b>Balance déséquilibrée</b> : l\'import est bloqué. Corrigez le fichier, ou vérifiez l\'onglet « Colonnes ».</div>' : ''}
    ${importTabs([
    ['Soldes', `<div class="table-wrap imp-scroll"><table><thead><tr><th>Compte du fichier</th><th>Compte EasyCompta</th><th>Intitulé</th><th class="num">Solde débiteur</th><th class="num">Solde créditeur</th></tr></thead><tbody>${d.rows.map((a) => `<tr><td class="mono">${esc(a.file_account)}</td><td class="mono">${esc(a.account)}</td><td>${esc(a.label)}${a.is_new ? ' <span class="badge">nouveau</span>' : ''}</td><td class="num">${Number(a.debit) ? money(a.debit) : ''}</td><td class="num">${Number(a.credit) ? money(a.credit) : ''}</td></tr>`).join('')}</tbody></table></div>`],
    ['Colonnes', importColumnsHtml(d)],
  ])}
    <div class="modal-actions imp-actions"><button class="ghost" data-close>Annuler</button><button class="primary" data-go ${d.can_import ? '' : 'disabled'}>Importer la balance ${d.year}</button></div>`;
}

function openImportPreview({ file, title, base, view, submit, done }) {
  const m = openModal(title, '<div class="modal-pad" data-imp></div>', { width: 1120, strict: true });
  const box = m.el.querySelector('[data-imp]');
  let d = null;
  let page = 0;
  let tab = '0';
  const wait = (t) => { box.innerHTML = `<div class="imp-wait" role="status"><span class="imp-spin"></span><p>${esc(t)}</p></div>`; };
  const fail = (t) => { box.innerHTML = `<div class="alert error">${esc(t)}</div><div class="modal-actions"><button class="ghost" data-close>Fermer</button></div>`; };
  const read = async (ai) => {
    wait(ai ? 'L\'IA lit le document. Cela peut prendre quelques minutes, gardez cette fenêtre ouverte.' : 'Lecture du fichier…');
    const form = new FormData();
    form.append('file', file);
    if (ai) form.append('ai', '1');
    try { show(await api(base, { method: 'POST', form })); } catch (e) { fail(e.message); }
  };
  const update = async (body, text) => {
    const before = d;
    wait(text);
    try { show(await api(`${base}/${before.token}`, { method: 'POST', body })); } catch (e) { toast(e.message, 'error'); show(before); }
  };
  const turn = async (step) => {
    const last = Math.ceil(d.total_lines / d.page_size) - 1;
    page = Math.min(last, Math.max(0, page + step));
    if (step) {
      try {
        const r = await api(`${base}/${d.token}?page=${page}`);
        box.querySelector('[data-rows]').innerHTML = ledgerRows(r.rows);
        box.querySelector('.imp-scroll').scrollTop = 0;
      } catch (e) { return toast(e.message, 'error'); }
    }
    box.querySelector('[data-page-text]').textContent = `Page ${page + 1} sur ${last + 1}`;
    box.querySelector('[data-page="-1"]').disabled = !page;
    box.querySelector('[data-page="1"]').disabled = page === last;
  };
  function show(r) {
    page = 0;
    if (r.needs_ai) {
      const why = r.reason === 'scan' ? 'Ce PDF est une image scannée : il n\'a pas de texte à lire directement.' : 'Ce fichier n\'a pas de colonnes régulières.';
      box.innerHTML = `<div class="alert ${r.ai_ready && !r.too_long ? 'info' : 'error'}"><b>${why}</b><br>${r.too_long ? `Il fait ${nb(r.pages, 'page')}, c'est trop long pour l'IA : exportez-le en Excel depuis l'ancien logiciel.`
        : r.ai_ready ? `L'IA peut en recopier les lignes : <b>${nb(r.pages, 'page')}</b> de votre forfait IA. Vous vérifiez le résultat avant l'import.`
          : 'La lecture par l\'IA n\'est pas disponible ici : exportez le fichier en Excel ou en PDF avec du texte.'}${r.ai_error ? `<br>${esc(r.ai_error)}` : ''}</div>
        <div class="modal-actions"><button class="ghost" data-close>Annuler</button>${r.ai_ready && !r.too_long ? `<button class="primary" data-read-ai>Lire ${nb(r.pages, 'page')} avec l'IA</button>` : ''}</div>`;
      box.querySelector('[data-read-ai]')?.addEventListener('click', () => read(true));
      return;
    }
    d = r;
    box.innerHTML = r.unknown
      ? `<p class="imp-file"><b>${esc(r.file)}</b></p><div class="alert warn"><b>Colonnes non reconnues.</b> Indiquez ce que contient chaque colonne.${r.ai_error ? `<br>L'IA n'a pas pu aider : ${esc(r.ai_error)}` : ''}</div>${importColumnsHtml(r)}<div class="modal-actions"><button class="ghost" data-close>Annuler</button></div>`
      : view(r);
    const turnTab = () => {
      box.querySelectorAll('[data-tab]').forEach((x) => x.classList.toggle('active', x.dataset.tab === tab));
      box.querySelectorAll('[data-pane]').forEach((x) => { x.hidden = x.dataset.pane !== tab; });
    };
    box.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => { tab = b.dataset.tab; turnTab(); }));
    if (box.querySelector('[data-tab]')) turnTab();
    box.querySelectorAll('[data-page]').forEach((b) => b.addEventListener('click', () => turn(Number(b.dataset.page))));
    if (box.querySelector('[data-page-text]')) turn(0);
    box.querySelectorAll('[data-journal]').forEach((s) => s.addEventListener('change', () => update({ journals: { [s.dataset.journal]: s.value } }, 'Mise à jour…')));
    // Un contenu ne va qu'à une seule colonne.
    box.querySelectorAll('[data-col]').forEach((s) => s.addEventListener('change', () => { if (s.value) box.querySelectorAll('[data-col]').forEach((x) => { if (x !== s && x.value === s.value) x.value = ''; }); }));
    box.querySelector('[data-apply-cols]')?.addEventListener('click', () => {
      const columns = {};
      box.querySelectorAll('[data-col]').forEach((s) => { if (s.value) columns[s.value] = Number(s.dataset.col); });
      update({ columns }, 'Lecture avec ces colonnes…');
    });
    box.querySelector('[data-ai-cols]')?.addEventListener('click', () => update({ ai: true }, 'L\'IA analyse les colonnes…'));
    box.querySelector('[data-go]')?.addEventListener('click', async (e) => {
      const ok = box.querySelector('[data-confirm]');
      if (ok && !ok.checked) { ok.focus(); return toast('Des écritures existent déjà sur ces mois : cochez « Importer quand même » pour continuer.', 'error'); }
      const btn = e.currentTarget;
      const text = btn.textContent;
      btn.disabled = true; btn.textContent = 'Import en cours…';
      try { const res = await submit(d, ok ? { confirm_existing: true } : {}); m.close(); await done(res); } catch (err) { toast(err.message, 'error'); btn.disabled = false; btn.textContent = text; }
    });
  }
  read(false);
}

// Reprise d'un grand livre d'un autre logiciel : aperçu au modèle EasyCompta, puis import.
function bindLedgerImport(c) {
  const file = main().querySelector('#gl-file');
  if (!file) return;
  const btn = main().querySelector('#gl-import');
  const undo = main().querySelector('#gl-undo');
  api(`/companies/${c.id}/ledger/import`).then((r) => {
    if (!r.imported) return;
    undo.hidden = false;
    undo.textContent = `↶ Annuler le dernier import (${r.imported} écritures)`;
    undo.title = `${r.file || 'Import'}${r.at ? ` du ${new Date(r.at).toLocaleString('fr-FR')}` : ''}`;
  }).catch(() => {});
  btn.addEventListener('click', () => file.click());
  file.addEventListener('change', () => {
    const f = file.files[0];
    file.value = '';
    if (!f) return;
    openImportPreview({
      file: f, title: 'Importer un grand livre', base: `/companies/${c.id}/ledger/preview`, view: ledgerPreviewHtml,
      submit: (d, flags) => api(`/companies/${c.id}/ledger/import`, { method: 'POST', body: { token: d.token, ...flags } }),
      done: async (r) => {
        toast(`${r.entries} écritures importées (${r.lines} lignes, du ${fmtDate(r.from)} au ${fmtDate(r.to)})${r.accounts_created ? `, ${r.accounts_created} compte(s) créé(s)` : ''}${r.skipped_an ? ', à-nouveaux ignorés' : ''}`);
        await loadPlan(true);
        viewJournal();
      },
    });
  });
  undo.addEventListener('click', async () => {
    if (!confirm(`Supprimer les écritures du dernier import ?\n${undo.title}`)) return;
    try { const r = await api(`/companies/${c.id}/ledger/import`, { method: 'DELETE' }); toast(`${r.deleted} écritures supprimées`); viewJournal(); } catch (e) { toast(e.message, 'error'); }
  });
}

// Saisie manuelle (ou modification) d'une écriture, dans une fenêtre.
function openEntryModal(entry, onSaved, defaults = {}, inline = null) {
  if (isReadOnly()) return toast('Dossier en lecture seule');
  if (inline && main().querySelector('.inline-grid')) {
    main().querySelector('.inline-grid').scrollIntoView({block:'start'});
    return toast('Terminez la modification en cours avant de changer de ligne.');
  }
  const isNew = !entry;
  const e = entry || {
    journal: 'OD', entry_date: new Date().toISOString().slice(0, 10), label: '', piece_ref: '', status: 'draft',
    lines: [{ account: '', label: '', debit: '', credit: '' }],
    ...defaults,
  };
  // Ligne d'un modèle : le sens attendu (débit ou crédit) est signalé, le montant reste à saisir.
  const amountIn = (l, k) => `<input class="num${l.side === (k === 'debit' ? 'D' : 'C') ? ' want' : ''}" name="${k}" inputmode="decimal" value="${Number(l[k]) ? Number(l[k]).toFixed(3) : ''}"${l.side === (k === 'debit' ? 'D' : 'C') ? ' placeholder="montant"' : ''} aria-label="${k === 'debit' ? 'Débit' : 'Crédit'}">`;
  const lineRow = (l = {}) => `
    <tr${l.side ? ` data-side="${esc(l.side)}"` : ''}>
      <td class="e-acc"><input class="mono" name="account" value="${esc(l.account)}" placeholder="ex. 626" aria-label="Compte"></td>
      <td>${accLabelInput(l)}<input name="label" value="${esc(l.label)}" placeholder="Libellé" aria-label="Libellé"><input type="hidden" name="third_party" value="${esc(l.third_party || '')}"></td>
      <td class="e-amt">${amountIn(l, 'debit')}</td>
      <td class="e-amt">${amountIn(l, 'credit')}</td>
      <td style="width:36px"><button type="button" class="ghost small" data-remove title="Supprimer la ligne" tabindex="-1">✕</button></td>
    </tr>`;
  const wrap = document.createElement('div');
  wrap.className = 'modal-backdrop entry-backdrop';
  wrap.innerHTML = `
    <div class="modal entry-modal" role="dialog" aria-modal="true" aria-label="${isNew ? 'Nouvelle écriture' : 'Modifier l\'écriture'}">
      <header><h2>${isNew ? 'Nouvelle écriture' : 'Modifier l\'écriture'}</h2><span class="spacer"></span><button class="ghost" data-close aria-label="Fermer">✕</button></header>
      <div class="entry-card">
        <div class="head">
          ${entryHeadFields(e, { isNew, remember: isNew && !defaults.entry_date, lockRef: isNew })}
          <input name="label" value="${esc(e.label)}" placeholder="Libellé de l'écriture" style="flex:1;min-width:220px" aria-label="Libellé de l'écriture">
          ${!isNew && e.created_at ? `<span class="small muted" title="Date à laquelle l'écriture a été saisie">Saisie le ${fmtDate(e.created_at)}</span>` : ''}
        </div>
        <div class="decl-month-hint small" hidden></div>
        ${isNew ? '<div class="tpl-bar" aria-label="Écritures modèles"><span class="small muted">Chargement des modèles…</span></div>' : ''}
        <div class="table-wrap"><table>
          <thead><tr><th>Compte</th><th>Libellé</th><th class="num">Débit</th><th class="num">Crédit</th><th></th></tr></thead>
          <tbody>${e.lines.map(lineRow).join('')}</tbody>
          <tfoot><tr><td></td><td class="balance-msg"></td><td class="num tot-d"></td><td class="num tot-c"></td><td></td></tr></tfoot>
        </table></div>
        <div class="tpl-save" hidden></div>
        <div class="foot">
          <button type="button" class="ghost" data-add title="Ou touche Entrée sur la dernière ligne">＋ Ligne</button>
          <button type="button" class="ghost" data-balance title="Ajouter une ligne avec l'écart : il reste à saisir le compte (raccourci : touche +)">⇄ Équilibrer <kbd>+</kbd></button>
          <button type="button" class="ghost" data-tpl-save title="Garder les comptes et libellés (sans les montants) pour les réutiliser">☆ Enregistrer comme modèle</button>
          <span class="spacer"></span>
          ${isNew ? '' : '<button type="button" class="danger ghost" data-delete>Supprimer</button>'}
          <button type="button" data-close>Annuler</button>
          <button type="button" class="primary" data-save>${isNew ? 'Enregistrer l\'écriture' : 'Enregistrer'}</button>
        </div>
      </div>
    </div>`;
  if (inline) {
    wrap.className = 'inline-grid';
    wrap.firstElementChild.removeAttribute('aria-modal');
    main().querySelector('.journal-card').before(wrap);
    wrap.scrollIntoView({block:'start'});
    main().querySelectorAll('#new-entry,[data-edit],#gl-import,.filters input,.filters select,.j-pick,#j-all,#j-bar button,#gl-undo').forEach((el) => {
      if (!el.disabled) { el.disabled = true; el.dataset.gridDisabled = '1'; }
    });
  } else document.body.appendChild(wrap);
  const tbody = wrap.querySelector('tbody');
  const parse = (v) => Math.round(parseFloat(String(v || '0').replace(/\s/g, '').replace(',', '.')) * 1000) || 0;
  const totals = () => {
    let d = 0, c = 0;
    tbody.querySelectorAll('tr').forEach((tr) => { d += parse(tr.querySelector('[name=debit]').value); c += parse(tr.querySelector('[name=credit]').value); });
    return { d, c };
  };
  const recompute = () => {
    const { d, c } = totals();
    wrap.querySelector('.tot-d').textContent = money(d / 1000);
    wrap.querySelector('.tot-c').textContent = money(c / 1000);
    const msg = wrap.querySelector('.balance-msg');
    msg.textContent = d === c && d > 0 ? '✓ Équilibrée' : `Écart : ${money((d - c) / 1000)}`;
    msg.style.color = d === c && d > 0 ? 'var(--ok)' : 'var(--danger)';
  };
  const bindRow = (tr) => {
    tr.querySelector('[data-remove]').addEventListener('click', () => { tr.remove(); if (!tbody.children.length) addLine(); recompute(); });
    tr.querySelectorAll('input').forEach((i) => i.addEventListener('input', recompute));
    bindAccountAC(tr);
    tr.querySelector('[name=account]').addEventListener('input', () => setAccLabel(tr));
    tr.querySelector('.acc-label').addEventListener('input', () => markAccLabel(tr));
    markAccLabel(tr);
  };
  tbody.querySelectorAll('tr').forEach(bindRow);
  const headCtl = bindEntryHead(wrap, e, { isNew });
  // Libellé répété : celui de l'écriture (ou, à défaut, celui tapé sur une ligne) se recopie
  // sur toutes les lignes qui n'ont pas reçu de libellé propre. Une ligne modifiée à la main garde le sien.
  const head = wrap.querySelector('.head [name=label]');
  const lineLabels = () => [...tbody.querySelectorAll('[name=label]')];
  const syncLines = (except) => lineLabels().forEach((i) => { if (i !== except && i.dataset.sync === '1') i.value = head.value; });
  let headSource = null; // ligne dont le libellé remplit celui de l'écriture (tant qu'il est vide)
  const bindLabel = (input) => {
    input.dataset.sync = !input.value || input.value === head.value ? '1' : '0';
    input.addEventListener('input', () => {
      if (!head.value.trim() || headSource === input) {
        head.value = input.value;
        headSource = input;
        syncLines(input);
      }
      input.dataset.sync = input.value === head.value ? '1' : '0';
    });
  };
  lineLabels().forEach(bindLabel);
  head.addEventListener('input', () => { headSource = null; syncLines(); });
  const makeRow = (row) => {
    tbody.insertAdjacentHTML('beforeend',lineRow(row));
    const tr = tbody.lastElementChild;
    bindRow(tr);
    bindLabel(tr.querySelector('[name=label]'));
    return tr;
  };
  const grid = bindGrid(wrap, {
    makeRow, recompute, setAccount: setAccLabel,
    sync: () => {
      headSource = null;
      lineLabels().forEach((input) => { input.dataset.sync = !input.value || input.value === head.value ? '1' : '0'; });
    },
    draftKey: isNew && !Object.keys(defaults).length ? `ec_draft_${state.user.id}_${state.companyId}_${state.year}` : null,
  });
  const escapeEditor = (ev) => {
    if (ev.key === 'Escape' && !ev.defaultPrevented && wrap.isConnected) close();
  };
  // Tab sur le libellé de l'écriture : directement au compte de la 1re ligne (sans passer par
  // les modèles et les outils de la grille).
  head.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Tab' || ev.shiftKey || ev.altKey || ev.ctrlKey || ev.metaKey) return;
    const first = tbody.querySelector('tr [name=account]');
    if (!first) return;
    ev.preventDefault();
    first.focus();
    first.select?.();
  });
  // Touche « + » (clavier ou pavé numérique) dans une case compte ou montant : Équilibrer.
  wrap.addEventListener('keydown', (ev) => {
    if (ev.key !== '+' || ev.ctrlKey || ev.metaKey || ev.altKey || ev.isComposing) return;
    if (!tbody.contains(ev.target) || !['account', 'debit', 'credit'].includes(ev.target.name)) return;
    ev.preventDefault();
    wrap.querySelector('[data-balance]').click();
  });
  const close = (saved = false) => {
    if (saved !== true && wrap.dataset.unsaved === 'true' && !confirm('Abandonner les modifications de cette écriture ?')) return;
    grid.discard();
    document.removeEventListener('keydown', escapeEditor);
    wrap.remove();
    if (inline) main().querySelectorAll('[data-grid-disabled]').forEach((el) => {
      el.disabled = false;
      delete el.dataset.gridDisabled;
    });
  };
  wrap.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', close));
  wrap.addEventListener('click', (ev) => { if (ev.target === wrap) close(); });
  document.addEventListener('keydown', escapeEditor);
  const addLine = () => {
    const prev = lineLabels().pop();
    makeRow({ label: head.value || prev?.value || '' });
    tbody.lastElementChild.querySelector('[name=account]').focus();
  };
  wrap.querySelector('[data-add]').addEventListener('click', addLine);
  // Entrée dans une ligne : nouvelle ligne (sur la dernière), sinon ligne suivante.
  // Ctrl+Entrée : enregistrer l'écriture.
  tbody.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' || ev.defaultPrevented || ev.shiftKey || ev.altKey) return;
    if (!ev.target.matches('input')) return;
    ev.preventDefault();
    if (ev.ctrlKey || ev.metaKey) { wrap.querySelector('[data-save]').click(); return; }
    const tr = ev.target.closest('tr');
    const next = tr.nextElementSibling;
    if (next) next.querySelector('[name=account]').focus();
    else wrap.querySelector('[data-add]').click();
  });

  // --- Écritures modèles : comptes et libellés enregistrés, on ne saisit que les montants. ---
  let templates = [];
  let canShare = false;
  const tplBar = wrap.querySelector('.tpl-bar');
  const applyTemplate = (t) => {
    wrap.querySelector('.head [name=journal]').value = t.journal;
    wrap.querySelector('.head [name=journal]').dispatchEvent(new Event('input'));
    head.value = t.label || t.name;
    tbody.innerHTML = t.lines.map((l) => lineRow({ ...l, label: l.label || head.value })).join('');
    tbody.querySelectorAll('tr').forEach((tr) => { bindRow(tr); bindLabel(tr.querySelector('[name=label]')); });
    recompute();
    tplBar?.querySelectorAll('.tpl-chip').forEach((c) => c.classList.toggle('on', Number(c.dataset.id) === t.id));
    (tbody.querySelector('input.want') || tbody.querySelector('[name=debit]')).focus();
    api(`/companies/${state.companyId}/entry-templates/${t.id}/used`, { method: 'POST' }).catch(() => {});
  };
  // Filtres des modèles : texte (nom, libellé, compte), journal, portée (ce dossier / communs).
  const tplFilter = { q: '', journal: '', scope: '' };
  const renderTemplates = () => {
    if (!tplBar) return;
    const f = tplFilter.q.trim().toLowerCase();
    const shown = templates.filter((t) => (!f || `${t.name} ${t.label} ${t.lines.map((l) => `${l.account} ${l.account_label || ''} ${l.label || ''}`).join(' ')}`.toLowerCase().includes(f))
      && (!tplFilter.journal || t.journal === tplFilter.journal)
      && (!tplFilter.scope || (tplFilter.scope === 'shared') === Boolean(t.shared)));
    const journals = [...new Set(templates.map((t) => t.journal))].sort();
    const hasShared = templates.some((t) => t.shared) && templates.some((t) => !t.shared);
    tplBar.innerHTML = `
      <div class="tpl-head"><b>📑 Modèles</b>
        <span class="small muted">${templates.length ? 'Cliquez un modèle : comptes et libellés se remplissent, il ne reste que les montants.' : 'Aucun modèle pour l\'instant : saisissez une écriture qui revient chaque mois (loyer, salaires, CNSS…) puis « ☆ Enregistrer comme modèle ».'}</span>
        ${templates.length ? `<span class="tpl-filters">
          <input type="search" class="tpl-q" placeholder="Filtrer : nom, compte, libellé…" value="${esc(tplFilter.q)}" aria-label="Filtrer les modèles">
          ${journals.length > 1 ? `<select class="tpl-j" aria-label="Journal du modèle"><option value="">Tous les journaux</option>${journals.map((j) => `<option${j === tplFilter.journal ? ' selected' : ''}>${esc(j)}</option>`).join('')}</select>` : ''}
          ${hasShared ? `<select class="tpl-s" aria-label="Portée du modèle"><option value="">Tous les modèles</option><option value="company"${tplFilter.scope === 'company' ? ' selected' : ''}>Ce dossier</option><option value="shared"${tplFilter.scope === 'shared' ? ' selected' : ''}>🌐 Communs</option></select>` : ''}
          ${shown.length !== templates.length ? `<span class="small muted">${shown.length} / ${templates.length}</span>` : ''}
        </span>` : ''}</div>
      ${templates.length ? `<div class="tpl-chips">${shown.map((t) => `<div class="tpl-chip" data-id="${t.id}" role="button" tabindex="0" title="${esc(t.lines.map((l) => `${l.side === 'C' ? 'C' : 'D'} ${l.account} ${l.account_label || ''}`).join('\n'))}">
          <span class="tpl-name">${t.shared ? '<span title="Commun à tous les dossiers du cabinet">🌐</span> ' : ''}${esc(t.name)}</span>
          <span class="tpl-meta">${esc(t.journal)} · ${t.lines.length} lignes${t.last_used_at ? ` · utilisé le ${fmtDate(t.last_used_at)}` : ''}</span>
          <button type="button" class="tpl-del" data-del="${t.id}" title="Supprimer ce modèle" aria-label="Supprimer le modèle ${esc(t.name)}">✕</button>
        </div>`).join('') || '<span class="small muted">Aucun modèle ne correspond.</span>'}</div>` : ''}`;
    const q = tplBar.querySelector('.tpl-q');
    q?.addEventListener('input', () => { const pos = q.selectionStart; tplFilter.q = q.value; renderTemplates(); const n = tplBar.querySelector('.tpl-q'); n.focus(); n.setSelectionRange(pos, pos); });
    // Entrée dans le filtre : un seul modèle affiché → il est appliqué.
    q?.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); if (shown.length === 1) applyTemplate(shown[0]); } });
    tplBar.querySelector('.tpl-j')?.addEventListener('change', (ev) => { tplFilter.journal = ev.target.value; renderTemplates(); });
    tplBar.querySelector('.tpl-s')?.addEventListener('change', (ev) => { tplFilter.scope = ev.target.value; renderTemplates(); });
  };
  const loadTemplates = async () => {
    try {
      const r = await api(`/companies/${state.companyId}/entry-templates`);
      templates = r.templates;
      canShare = r.can_share;
    } catch { templates = []; }
    renderTemplates();
  };
  tplBar?.addEventListener('click', async (ev) => {
    const del = ev.target.closest('[data-del]');
    if (del) {
      ev.stopPropagation();
      const t = templates.find((x) => x.id === Number(del.dataset.del));
      if (!confirm(`Supprimer le modèle « ${t.name} »${t.shared ? ' (commun à tous les dossiers)' : ''} ?`)) return;
      await api(`/companies/${state.companyId}/entry-templates/${t.id}`, { method: 'DELETE' });
      toast('Modèle supprimé');
      loadTemplates();
      return;
    }
    const chip = ev.target.closest('.tpl-chip');
    if (chip) applyTemplate(templates.find((x) => x.id === Number(chip.dataset.id)));
  });
  tplBar?.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && ev.target.matches('.tpl-chip')) { ev.preventDefault(); ev.target.click(); } });
  if (tplBar) loadTemplates();
  const tplSave = wrap.querySelector('.tpl-save');
  wrap.querySelector('[data-tpl-save]').addEventListener('click', async () => {
    if (!tplBar && !templates.length) { try { const r = await api(`/companies/${state.companyId}/entry-templates`); templates = r.templates; canShare = r.can_share; } catch { /* liste indisponible */ } }
    const lines = [...tbody.querySelectorAll('tr')].map((tr) => ({
      account: tr.querySelector('[name=account]').value.trim(),
      account_label: tr.querySelector('.acc-label').value.trim(),
      label: tr.querySelector('[name=label]').value,
      side: parse(tr.querySelector('[name=debit]').value) ? 'D' : parse(tr.querySelector('[name=credit]').value) ? 'C' : (tr.dataset.side || ''),
    })).filter((l) => l.account);
    if (lines.length < 2) { toast('Saisissez au moins 2 lignes avec un compte pour créer un modèle.', 'error'); return; }
    tplSave.hidden = false;
    tplSave.innerHTML = `<div class="tpl-save-box">
      <b>☆ Nouveau modèle</b> <span class="small muted">${lines.length} lignes : comptes, libellés et sens débit/crédit sont gardés, <b>sans les montants</b>.</span>
      <div class="row" style="gap:8px;margin-top:8px;flex-wrap:wrap">
        <input class="tpl-name-in" value="${esc(head.value)}" placeholder="Nom du modèle (ex. Salaires du mois)" style="flex:1;min-width:220px" aria-label="Nom du modèle">
        ${canShare ? '<label class="small"><input type="checkbox" class="tpl-shared"> Commun à tous les dossiers du cabinet</label>' : ''}
        <button type="button" class="ghost" data-tpl-cancel>Annuler</button><button type="button" class="primary" data-tpl-go>Enregistrer le modèle</button>
      </div>
      <div class="small muted" style="margin-top:4px">Le modèle est visible par tous les utilisateurs du cabinet qui travaillent sur ce dossier.</div></div>`;
    const nameIn = tplSave.querySelector('.tpl-name-in');
    nameIn.focus();
    nameIn.select();
    tplSave.querySelector('[data-tpl-cancel]').addEventListener('click', () => { tplSave.hidden = true; });
    const go = async () => {
      const name = nameIn.value.trim();
      if (!name) { nameIn.focus(); return; }
      const body = { name, journal: wrap.querySelector('.head [name=journal]').value, label: head.value, lines, shared: tplSave.querySelector('.tpl-shared')?.checked || false };
      const same = templates.find((t) => t.name.toLowerCase() === name.toLowerCase());
      try {
        if (same) {
          if (!confirm(`Un modèle « ${same.name} » existe déjà : le remplacer ?`)) return;
          await api(`/companies/${state.companyId}/entry-templates/${same.id}`, { method: 'PUT', body });
        } else {
          await api(`/companies/${state.companyId}/entry-templates`, { method: 'POST', body });
        }
        tplSave.hidden = true;
        toast(`Modèle « ${name} » enregistré`);
        if (tplBar) loadTemplates();
      } catch (err) { toast(err.message, 'error'); }
    };
    tplSave.querySelector('[data-tpl-go]').addEventListener('click', go);
    nameIn.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); go(); } });
  });
  wrap.querySelector('[data-balance]').addEventListener('click', () => {
    const { d, c } = totals();
    if (d === c) return;
    // L'écart va sur une nouvelle ligne (ou une ligne encore vide : ni compte ni montant) ;
    // les lignes déjà saisies ne sont jamais modifiées. Il reste à saisir le compte.
    const blank = (tr) => !tr.querySelector('[name=account]').value.trim()
      && !parse(tr.querySelector('[name=debit]').value) && !parse(tr.querySelector('[name=credit]').value);
    let target = [...tbody.querySelectorAll('tr')].find(blank);
    if (!target) { addLine(); target = tbody.lastElementChild; }
    target.querySelector(`[name=${d > c ? 'credit' : 'debit'}]`).value = (Math.abs(d - c) / 1000).toFixed(3);
    recompute();
    target.querySelector('[name=account]').focus();
  });
  wrap.querySelector('[data-delete]')?.addEventListener('click', async () => {
    if (!confirm('Supprimer cette écriture ?')) return;
    await api(`/entries/${e.id}`, { method: 'DELETE' });
    toast('Écriture supprimée');
    close(true);
    onSaved?.();
  });
  wrap.querySelector('[data-save]').addEventListener('click', async (event) => {
    if (!grid.validate()) return;
    const { d, c } = totals();
    if (!d || d !== c) return toast('Vérifiez les totaux débit et crédit avant de valider.', 'error');
    const submit = event.currentTarget;
    const lines = [...tbody.querySelectorAll('tr')].map((tr) => ({
      account: tr.querySelector('[name=account]').value.trim(),
      label: tr.querySelector('[name=label]').value,
      third_party: tr.querySelector('[name=third_party]').value,
      account_label: tr.querySelector('.acc-label').value.trim(),
      debit: amountText(tr.querySelector('[name=debit]').value),
      credit: amountText(tr.querySelector('[name=credit]').value),
    })).filter((l) => l.account || Number(l.debit) || Number(l.credit));
    const body = {
      journal: wrap.querySelector('[name=journal]').value,
      entry_date: wrap.querySelector('[name=entry_date]').value,
      piece_ref: wrap.querySelector('.head [name=piece_ref]').value.trim(),
      label: wrap.querySelector('.head [name=label]').value,
      lines,
      validate: true,
      ...(isNew && defaults.document_id ? { document_id: defaults.document_id } : {}),
    };
    if (!headCtl.check()) return;
    if (!confirmNewAccounts(lines)) return;
    submit.disabled = true;
    try {
      const r = isNew
        ? await api(`/companies/${state.companyId}/entries`, { method: 'POST', body })
        : await api(`/entries/${e.id}`, { method: 'PUT', body });
      toast(isNew ? 'Écriture enregistrée' : 'Écriture modifiée');
      await afterAccountsSync(r);
      close(true);
      onSaved?.();
      if (!isNew) proposeSimilarChanges({ before: e.lines || [], entry: { ...e, ...(r.entry || {}), id: e.id, lines: r.entry?.lines || lines }, onApplied: () => onSaved?.() });
    } catch (err) {
      toast(err.message, 'error');
    } finally { submit.disabled = false; }
  });
  recompute();
  if (inline) {
    const target = tbody.rows[inline.row]?.querySelector(`[name="${inline.key}"]`);
    target?.focus();
    target?.select();
    return;
  }
  wrap.querySelector(isNew ? (wrap.querySelector('[name=e_day]').value ? '.head [name=label]' : '[name=e_day]') : '[data-save]').focus();
}

// --- Balance & grand livre -----------------------------------------------------

const balanceFilter = { account: '', label: '', cls: '' };
async function viewBalance() {
  await loadPlan();
  const c = company();
  const scope = () => String(bookQuery({ aux }));
  const qs = scope();
  const { accounts: all } = await api(`/companies/${c.id}/balance?${qs}`);
  if (pageKey(location.hash) !== 'balance' || c !== company() || qs !== scope()) return;
  const render = () => {
    const f = balanceFilter;
    const list = filterBalance(all, f);
    const t = totals(list);
    const rows = list.map((a, i) => `<tr class="clickable" data-acc="${i}"><td class="mono">${esc(a.account)}</td><td>${esc(a.label)}</td><td class="num">${money(a.debit)}</td><td class="num">${money(a.credit)}</td><td class="num">${a.sd ? money(a.sd) : ''}</td><td class="num">${a.sc ? money(a.sc) : ''}</td></tr>`).join('');
    main().querySelector('#bal-body').innerHTML = rows || '<tr><td colspan="6" class="muted">Aucun compte ne correspond.</td></tr>';
    main().querySelector('#bal-foot').innerHTML = `<tr><td colspan="2">Total (${list.length} ${aux ? 'tiers' : 'comptes'})</td><td class="num">${money(t.debit)}</td><td class="num">${money(t.credit)}</td><td class="num">${money(t.sd)}</td><td class="num">${money(t.sc)}</td></tr>`;
    main().querySelectorAll('[data-acc]').forEach(tr => tr.onclick = () => {
      const row = list[tr.dataset.acc];
      ledgerParty = row.party || '';
      location.hash = `#/ledger/${row.account}`;
    });
    main().querySelectorAll('[data-cls]').forEach((b) => b.classList.toggle('active', b.dataset.cls === f.cls));
    return list;
  };
  const classes = [['', 'Toutes'], ['1', '1 Capitaux'], ['2', '2 Immobilisations'], ['3', '3 Stocks'], ['4', '4 Tiers'], ['5', '5 Trésorerie'], ['6', '6 Charges'], ['7', '7 Produits']];
  const balanced = totals(all).net === 0;
  const title = aux ? 'Balance auxiliaire' : 'Balance générale';
  main().innerHTML = `
    <div class="page-head"><h1>${title}</h1>${bookMode()}${!aux && all.length ? `<span class="badge ${balanced ? 'done' : 'error'}">${balanced ? 'équilibrée' : 'déséquilibrée'}</span>` : ''}
      <span class="spacer"></span><a class="btn" id="full-ledger" href="#/ledger">Grand livre ${aux ? "auxiliaire" : "complet"}</a><button id="bal-pdf">↓ PDF</button><button id="bal-export">⬇ Exporter (Excel)</button></div>
    <div class="card" style="margin-bottom:14px">
      <div class="filters">${periodForm('bookJournal')}${clearColumnsButton}</div>
      ${aux ? '' : `<div class="chip-filter" style="margin-top:12px">${classes.map(([k, l]) => `<button class="small" data-cls="${k}">${l}</button>`).join('')}</div>`}
      <p class="small muted" style="margin:10px 0 0">Cliquez sur un compte pour voir son grand livre, puis sur une ligne du grand livre pour ouvrir l'écriture.</p>
    </div>
    <div class="card"><div class="table-wrap table-scroll"><table>
      <thead><tr><th>Compte</th><th>${aux ? 'Tiers' : 'Intitulé'}</th><th class="num">Débit</th><th class="num">Crédit</th><th class="num">Solde débiteur</th><th class="num">Solde créditeur</th></tr>
      ${columnFilters([['account', 'Compte'], ['label', aux ? 'Tiers' : 'Intitulé'], ['debit', 'Débit'], ['credit', 'Crédit'], ['sd', 'Solde débiteur'], ['sc', 'Solde créditeur']], balanceFilter)}</thead>
      <tbody id="bal-body"></tbody><tfoot id="bal-foot"></tfoot>
    </table></div></div>`;
  bindPeriod(viewBalance);
  let shown = render();
  bindColumnFilters(balanceFilter, () => { shown = render(); });
  bindMode(viewBalance);
  main().querySelector('#full-ledger').onclick = () => { ledgerParty = ''; };
  main().querySelector('#bal-pdf').onclick = (e) => downloadReport(`/api/companies/${c.id}/balance.pdf?${bookQuery({ aux, ...balanceFilter })}`, e.currentTarget, 'Balance.pdf');
  main().querySelectorAll('[data-cls]').forEach((b) => b.addEventListener('click', () => { balanceFilter.cls = b.dataset.cls; shown = render(); }));
  main().querySelector('#bal-export').addEventListener('click', (ev) => {
    downloadExcel(c.id, {
      filename: `balance-${c.name}-${periodSlug()}`, title, subtitle: `${periodText()}${period.bookJournal ? ` · journal ${period.bookJournal}` : ''} · montants en dinars`,
      columns: [{ header: 'Compte', type: 'code' }, { header: aux ? 'Tiers' : 'Intitulé', width: 40 }, { header: 'Débit', type: 'money' }, { header: 'Crédit', type: 'money' }, { header: 'Solde débiteur', type: 'money' }, { header: 'Solde créditeur', type: 'money' }],
      rows: shown.map((a) => { const so = Math.round((Number(a.debit) - Number(a.credit)) * 1000) / 1000; return [a.account, a.label, Number(a.debit), Number(a.credit), so > 0 ? so : null, so < 0 ? -so : null]; }),
      totals: `Total (${shown.length} ${aux ? 'tiers' : 'comptes'})`, zebra: 'row',
    }, ev.currentTarget);
  });
}

const ledgerFilter = { q: '', side: '' };
async function viewLedger(account = '') {
  await loadPlan();
  const c = company();
  const scope = () => String(bookQuery({ account, aux, party: aux && ledgerParty }));
  const qs = scope();
  const { lines } = await api(`/companies/${c.id}/ledger?${qs}`);
  const [, page, arg = ''] = location.hash.split('/');
  if (page !== 'ledger' || decodeURIComponent(arg) !== account || c !== company() || qs !== scope()) return;
  // Lettrage manuel : lignes de tiers cochées (même compte, débit = crédit).
  const canLetter = !isClient();
  const tiersLine = (l) => /^4[01]/.test(l.account);
  const picked = new Map();
  const letCell = (l) => {
    const part = l.lettre_partiel ? ' partial' : '';
    if (l.lettrage?.startsWith('F') || (l.lettrage && !canLetter)) return `<b class="lettre mono${part}" title="${l.lettre_partiel ? 'Lettrage partiel : la facture n\'est pas encore entièrement réglée' : 'Lettrage automatique'}">${esc(l.lettre || '')}</b>`;
    if (l.lettrage) return canLetter
      ? `<button type="button" class="lettre-btn mono${part}" data-unlet="${esc(l.lettrage)}" data-letter="${esc(l.lettre || '')}" title="Défaire ce lettrage">${esc(l.lettre || l.lettrage)}</button>`
      : `<b class="lettre mono">${esc(l.lettre || '')}</b>`;
    return canLetter && tiersLine(l) ? `<input type="checkbox" class="let-pick" data-line="${l.line_id}" aria-label="Choisir pour le lettrage"${picked.has(l.line_id) ? ' checked' : ''}>` : '';
  };
  const letBar = () => {
    const bar = main().querySelector('#let-bar');
    const ls = [...picked.values()];
    bar.hidden = !ls.length;
    if (!ls.length) return;
    const d = ls.reduce((t, l) => t + Math.round(Number(l.debit) * 1000), 0);
    const cr = ls.reduce((t, l) => t + Math.round(Number(l.credit) * 1000), 0);
    const accs = new Set(ls.map((l) => l.account));
    const why = accs.size > 1 ? 'Lignes de comptes différents' : ls.length < 2 ? 'Choisissez au moins deux lignes' : d !== cr ? `Écart ${money((d - cr) / 1000)}` : '';
    bar.querySelector('.let-info').innerHTML = `<b>${ls.length}</b> ligne(s) · Débit <b class="mono">${money(d / 1000)}</b> · Crédit <b class="mono">${money(cr / 1000)}</b> ${why ? `<span class="let-warn">${esc(why)}</span>` : '<span class="let-ok">✓ équilibré</span>'}`;
    bar.querySelector('#let-go').disabled = Boolean(why);
  };
  const render = () => {
    const list = filterLedger(lines, ledgerFilter);
    // Une ligne cachée par un filtre n'est plus cochée pour le lettrage.
    const visible = new Set(list.map((l) => l.line_id));
    for (const id of [...picked.keys()]) if (!visible.has(id)) picked.delete(id);
    letBar();
    // Regroupement par compte, avec solde progressif et sous-total.
    const groups = new Map();
    for (const l of list) {
      const key = `${l.account}|${l.party || ''}`;
      (groups.get(key) || groups.set(key, []).get(key)).push(l);
    }
    let td = 0, tc = 0;
    const html = [...groups.values()].map((ls) => {
      const { account: acc, party } = ls[0];
      let gd = 0, gc = 0;
      const rows = ls.map((l) => {
        const d = Number(l.debit), cr = Number(l.credit);
        gd += d; gc += cr;
        return `<tr class="clickable" data-entry="${l.entry_id}" title="Ouvrir l'écriture"><td>${fmtDate(l.entry_date)}</td><td>${l.journal}</td><td class="small mono">${l.mvt ?? ''}</td><td class="small">${esc(l.piece_ref)}</td><td>${esc(l.label)}${l.third_party ? `<div class="small muted">${esc(l.third_party)}</div>` : ''}</td><td class="num">${d ? money(d) : ''}</td><td class="num">${cr ? money(cr) : ''}</td><td class="num">${money(l.running)}</td><td class="let-cell">${letCell(l)}</td><td>${l.document_id ? `<a data-piece="${l.document_id}" href="#/documents/${l.document_id}" class="small nowrap">Pièce ${l.document_id}</a>` : ''}</td></tr>`;
      }).join('');
      td += gd; tc += gc;
      return `<tr class="entry-head"><td colspan="10"><a href="#/ledger/${esc(acc)}" class="mono">${esc(acc)}</a> — ${esc(party || ls[0].account_label || accountLabelOf(acc))}</td></tr>${rows}
        <tr class="subtotal"><td colspan="5">Total ${esc(acc)}</td><td class="num">${money(gd)}</td><td class="num">${money(gc)}</td><td class="num">${money(gd - gc)}</td><td></td><td></td></tr>`;
    }).join('');
    main().querySelector('#gl-body').innerHTML = html || '<tr><td colspan="10" class="muted">Aucun mouvement.</td></tr>';
    main().querySelector('#gl-foot').innerHTML = `<tr><td colspan="5">Total général (${list.length} lignes)</td><td class="num">${money(td)}</td><td class="num">${money(tc)}</td><td class="num">${money(td - tc)}</td><td></td><td></td></tr>`;
    main().querySelectorAll('[data-side]').forEach((b) => b.classList.toggle('active', b.dataset.side === ledgerFilter.side));
    // Clic sur une ligne : ouvre l'écriture complète (modifiable), puis rafraîchit le grand livre.
    main().querySelectorAll('#gl-body [data-piece]').forEach(a => a.onclick = () => {
      ledgerReturn = { hash: location.hash, doc: Number(a.dataset.piece), company: c.id,
        top: a.closest('.table-scroll').scrollTop, y: window.scrollY };
    });
    main().querySelectorAll('#gl-body .let-pick').forEach((cb) => cb.addEventListener('change', () => {
      const l = lines.find((x) => x.line_id === Number(cb.dataset.line));
      if (cb.checked) picked.set(l.line_id, l); else picked.delete(l.line_id);
      letBar();
    }));
    main().querySelectorAll('#gl-body [data-unlet]').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm(`Défaire le lettrage ${b.dataset.letter || b.dataset.unlet} ? Ses lignes redeviendront non lettrées.`)) return;
      try {
        await api(`/companies/${c.id}/lettrage/${encodeURIComponent(b.dataset.unlet)}`, { method: 'DELETE' });
        toast('Lettrage défait');
        viewLedger(account);
      } catch (err) { toast(err.message, 'error'); }
    }));
    main().querySelectorAll('#gl-body tr[data-entry]').forEach((tr) => tr.addEventListener('click', async (ev) => {
      if (ev.target.closest('a, input, button')) return;
      try {
        const { entry } = await api(`/entries/${tr.dataset.entry}`);
        openEntryModal(entry, () => viewLedger(account));
      } catch (err) {
        toast(err.message, 'error');
      }
    }));
    return list;
  };
  const title = account ? `${account} ${accountLabelOf(account)}` : 'tous les comptes';
  main().innerHTML = `
    <div class="page-head"><a class="btn" href="#/balance">← Balance</a><h1>Grand livre${aux ? ' auxiliaire' : ''} — ${esc(title)}</h1>${bookMode()}${aux && ledgerParty ? `<button id="clear-party" class="small" title="Voir tous les tiers">${esc(ledgerParty)} ×</button>` : ''}<span class="spacer"></span>${canLetter ? '<button id="gl-autolet" title="Rapproche automatiquement factures et règlements des comptes de tiers">↻ Lettrage automatique</button>' : ''}<button id="gl-pdf">↓ PDF</button><button id="gl-export">⬇ Exporter (Excel)</button></div>
    ${canLetter ? '<p class="small muted" style="margin:-6px 0 12px">Lettrage manuel : cochez des lignes d\'un même compte de tiers dont le débit égale le crédit, puis « Lettrer ». Cliquez sur une lettre pour défaire son lettrage.</p>' : ''}
    <div class="card" style="margin-bottom:14px">
      <div class="filters">${periodForm('bookJournal')}
        <div><label for="gl-acc">Compte (ou début de compte)</label><input id="gl-acc" class="mono" placeholder="ex. 401, 6…" value="${esc(account)}"></div>
        <div><label for="gl-q">Rechercher</label><input type="search" id="gl-q" placeholder="Libellé, tiers, pièce…" value="${esc(ledgerFilter.q)}"></div>
        <div class="chip-filter">${[['', 'Tous'], ['d', 'Débits'], ['c', 'Crédits']].map(([k, l]) => `<button class="small" data-side="${k}">${l}</button>`).join('')}</div>${clearColumnsButton}
      </div>
    </div>
    <div class="card"><div class="table-wrap table-scroll"><table>
      <thead><tr><th>Date</th><th>Jnl</th><th>Mvt</th><th>Réf.</th><th>Libellé</th><th class="num">Débit</th><th class="num">Crédit</th><th class="num">Solde</th><th title="Lettrage : les lignes rapprochées portent la même lettre">Let.</th><th>Pièce</th></tr>
      ${columnFilters([['date', 'Date'], ['jnl', 'Journal'], ['mvt', 'Mvt'], ['ref', 'Réf.'], ['text', 'Libellé'], ['debit', 'Débit'], ['credit', 'Crédit'], ['net', 'Solde'], ['letter', 'Lettre'], ['doc', 'Pièce']], ledgerFilter)}</thead>
      <tbody id="gl-body"></tbody><tfoot id="gl-foot"></tfoot>
    </table></div></div>
    <div class="let-bar" id="let-bar" hidden><span class="let-info"></span><span class="spacer"></span><button class="ghost small" id="let-clear">Annuler</button><button class="primary small" id="let-go">Lettrer</button></div>`;
  bindPeriod(() => viewLedger(account));
  render();
  bindColumnFilters(ledgerFilter, render);
  bindMode(() => viewLedger(account));
  main().querySelector('#clear-party')?.addEventListener('click', () => { ledgerParty = ''; viewLedger(account); });
  const exportQuery = () => bookQuery({ account, aux, party: aux && ledgerParty, ...ledgerFilter });
  main().querySelector('#gl-pdf').onclick = (e) => downloadReport(`/api/companies/${c.id}/ledger.pdf?${exportQuery()}`, e.currentTarget, 'Grand-livre.pdf');
  if (ledgerReturn?.hash === location.hash && ledgerReturn.company === c.id) {
    main().querySelector('#gl-body').closest('.table-scroll').scrollTop = ledgerReturn.top;
    window.scrollTo(0, ledgerReturn.y);
    ledgerReturn = null;
  }
  main().querySelector('#let-clear').addEventListener('click', () => { picked.clear(); render(); letBar(); });
  main().querySelector('#let-go').addEventListener('click', async (ev) => {
    ev.currentTarget.disabled = true;
    try {
      await api(`/companies/${c.id}/lettrage`, { method: 'POST', body: { line_ids: [...picked.keys()] } });
      toast(`${picked.size} lignes lettrées`);
      viewLedger(account);
    } catch (err) { toast(err.message, 'error'); letBar(); }
  });
  main().querySelector('#gl-autolet')?.addEventListener('click', async (ev) => {
    ev.currentTarget.disabled = true;
    try {
      const { matched } = await api(`/companies/${c.id}/lettrage/auto`, { method: 'POST' });
      toast(matched ? `${matched} rapprochement(s) trouvé(s)` : 'Aucun nouveau rapprochement automatique');
      viewLedger(account);
    } catch (err) { toast(err.message, 'error'); }
  });
  const acc = main().querySelector('#gl-acc');
  autocomplete(acc, { source: () => accountItems(false) });
  await loadTiers();
  autocomplete(main().querySelector('#gl-q'), { source: tiersItems });
  acc.addEventListener('change', () => { ledgerParty = ''; location.hash = acc.value.trim() ? `#/ledger/${encodeURIComponent(acc.value.trim())}` : '#/ledger'; });
  main().querySelector('#gl-q').addEventListener('input', (ev) => { ledgerFilter.q = ev.target.value; render(); });
  main().querySelectorAll('[data-side]').forEach((b) => b.addEventListener('click', () => { ledgerFilter.side = b.dataset.side; render(); }));
  // Export au format Axeane (feuille à plat), avec les filtres affichés.
  main().querySelector('#gl-export').addEventListener('click', () => {
    const qs = exportQuery();
    const a = document.createElement('a');
    a.href = `/api/companies/${c.id}/ledger.xlsx?${qs}`;
    a.download = '';
    document.body.appendChild(a);
    a.click();
    a.remove();
  });
}

// --- TVA -----------------------------------------------------------------------

async function viewTva() {
  const c = company();
  const { months } = await api(`/companies/${c.id}/tva?year=${state.year}`);
  const monthName = (m) => new Date(`${m}-01T00:00:00`).toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' });
  let credit = 0;
  const rows = months.map((m) => {
    const net = Number(m.collectee) - Number(m.deductible) - credit;
    const due = net > 0 ? net : 0;
    credit = net < 0 ? -net : 0;
    return `<tr><td>${monthName(m.month)}</td><td class="num">${money(m.chiffre_affaires)}</td><td class="num">${money(m.collectee)}</td><td class="num">${money(m.deductible)}</td><td class="num"><b>${money(due)}</b></td><td class="num">${credit ? money(credit) : ''}</td></tr>`;
  }).join('');
  main().innerHTML = `
    <div class="page-head"><h1>TVA mensuelle</h1>
      <button id="tva-export" style="order:3">⬇ Exporter (Excel)</button>
      <select id="tva-year" style="width:auto">${yearOptions().map((y) => `<option ${y === state.year ? 'selected' : ''}>${y}</option>`).join('')}</select></div>
    <div class="alert info">En Tunisie, la TVA se déclare chaque mois (avant le 28 du mois suivant pour les sociétés). <b>TVA à payer</b> = TVA collectée sur vos ventes − TVA déductible sur vos achats. Si le résultat est négatif, c'est un crédit de TVA reporté sur le mois suivant. Montants indicatifs, à faire valider avant déclaration.</div>
    <div class="card"><div class="table-wrap"><table>
      <thead><tr><th>Mois</th><th class="num">CA HT</th><th class="num">TVA collectée</th><th class="num">TVA déductible</th><th class="num">TVA à payer</th><th class="num">Crédit reporté</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="6" class="muted">Aucune donnée pour cette année.</td></tr>'}</tbody>
    </table></div></div>`;
  main().querySelector('#tva-year').addEventListener('change', (e) => { setYear(Number(e.target.value)); viewTva(); });
  main().querySelector('#tva-export').addEventListener('click', (ev) => {
    let cr = 0;
    downloadExcel(c.id, {
      filename: `tva-${c.name}-${state.year}`, title: `TVA ${state.year}`, subtitle: 'Récapitulatif mensuel · montants en dinars',
      columns: [{ header: 'Mois', type: 'month' }, { header: 'CA HT', type: 'money' }, { header: 'TVA collectée', type: 'money' }, { header: 'TVA déductible', type: 'money' }, { header: 'TVA à payer', type: 'money' }, { header: 'Crédit reporté', type: 'money', total: false }],
      rows: months.map((m) => {
        const net = Math.round((Number(m.collectee) - Number(m.deductible) - cr) * 1000) / 1000;
        cr = net < 0 ? -net : 0;
        return [m.month, Number(m.chiffre_affaires), Number(m.collectee), Number(m.deductible), net > 0 ? net : 0, cr];
      }),
      totals: `Total ${state.year}`, filter: false,
    }, ev.currentTarget);
  });
}

// --- Déclaration mensuelle -----------------------------------------------------

function previousMonth() {
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() - 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
let declMonth = '';
const monthKey = year => `ec_dm_${state.user.id}_${state.companyId}_${year}`;
function selectDeclMonth(month) {
  declMonth = month;
  store(monthKey(month.slice(0, 4)), month);
}
const fmtMonth = (m) => new Date(`${m}-01T00:00:00`).toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' });
const prevMonthOf = (m) => { const [y, mo] = m.split('-').map(Number); return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, '0')}`; };
let declAll = false;
// Panneau « Configuration DM » (rubriques, comptes repris, vérification) ouvert ou fermé.
let declConfig = false;
const DECL_NAV = { rs: 'Retenues à la source', tfp: 'TFP', foprolos: 'FOPROLOS', dc: 'Droit de consommation', tva: 'TVA', infos: 'Autres informations', autres: 'Autres taxes', timbre: 'Timbre', hotel: 'Taxe hôtelière', cl: 'TCL', licence: 'Droit de licence' };
// Taux d'une rubrique : « 19 % », ou « 0,100 DT / kg » pour un taux par unité.
const declRateTxt = (x) => (x.rate === null || x.rate === undefined ? '—' : x.perUnit ? `${String(x.rate).replace('.', ',')} DT / ${x.unit === 'watts' ? 'W' : x.unit}` : `${String(x.rate).replace('.', ',')} %`);
// Base d'une rubrique par unité : une quantité (kg, locaux…), pas un montant.
const declQty = (x) => `${Number(x.base).toLocaleString('fr-FR', { maximumFractionDigits: 3 })} ${x.unit}`;
const declOpen = new Set();

async function viewDeclaration() {
  const c = company();
  declMonth = store(monthKey(state.year)) || '';
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(declMonth) || declMonth.slice(0, 4) !== String(state.year)) {
    // Mois déclaré : dans l'exercice choisi (le dernier mois écoulé, ou décembre d'une année passée).
    const pm = previousMonth();
    declMonth = pm.startsWith(String(state.year)) ? pm : `${state.year}-${state.year < new Date().getFullYear() ? '12' : '01'}`;
  }
  selectDeclMonth(declMonth);
  emitTab('month', { month: declMonth });
  const requested = declMonth;
  const d = await api(`/companies/${c.id}/declaration?month=${requested}`);
  if (declMonth !== requested || c.id !== state.companyId || pageKey(location.hash) !== 'declaration') return;
  const validated = d.status === 'validated';
  const editable = d.can_edit && !validated;
  const monthLabel = new Date(`${d.month}-01T00:00:00`).toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' });
  const late = new Date(`${d.deadline}T23:59:59`) < new Date();
  const checked = (id) => Boolean(d.checks?.[id]);
  const nCheck = d.to_check.length;
  const nDone = d.to_check.filter(checked).length;
  const rateTxt = declRateTxt;
  const chips = (list) => (list.length ? list.map((a) => `<span class="acc-chip${a.startsWith('-') ? ' excl' : ''}">${esc(a)}</span>`).join('') : '<span class="muted small">aucun compte</span>');
  const amt = (v) => (v === null || v === undefined ? '' : money(v));
  const hint = d.sales_vat_by_rate.filter((v) => [7, 13].includes(v.rate) && Number(v.vat) && !d.rubriques.find((x) => x.id === `tva${v.rate}`)?.amount);

  const detailRows = (x) => {
    const list = (rows, title) => (rows.length ? `
      <div class="small" style="font-weight:600;margin:6px 0 2px">${title}</div>
      <table class="mini"><thead><tr><th>Compte</th><th>Intitulé</th><th class="num">Débit</th><th class="num">Crédit</th><th class="num">Retenu</th></tr></thead>
      <tbody>${rows.map((r) => `<tr><td class="mono">${esc(r.account)}</td><td>${esc(r.label)}</td><td class="num">${money(r.debit)}</td><td class="num">${money(r.credit)}</td><td class="num">${r.pct !== undefined && Number(r.pct) !== 100 ? `<span class="small muted">${String(r.pct).replace('.', ',')} % → </span>` : ''}${money(r.amount)}</td></tr>`).join('')}</tbody></table>` : '');
    const booked = x.booked !== null && x.booked !== undefined && Math.abs(Number(x.booked) - Number(x.amount)) > 1
      ? `<div class="alert warn small" style="margin:6px 0">Comptabilisé sur ${esc(x.accounts.amount.join(', '))} : <b>${money(x.booked)}</b> ≠ calculé ${money(x.amount)}. Vérifiez l'écriture ou saisissez le montant.</div>` : '';
    return `<tr class="decl-detail" data-for="${x.id}"><td></td><td colspan="6">
      ${list(x.detail.amount, `Comptes du montant (${x.sense === 'D' ? 'débit − crédit' : 'crédit − débit'})`)}
      ${list(x.detail.base, 'Comptes de la base')}
      ${x.baseNegative ? `<div class="alert warn small" style="margin:6px 0">Base négative (${money(x.base)}) : le montant calculé est donc à zéro. Vérifiez les comptes de la base dans ⚙ Configuration DM (un compte de dettes ou de trésorerie se lit dans le sens de la rubrique) ou saisissez le montant.</div>` : ''}
      ${!x.detail.amount.length && !x.detail.base.length ? '<p class="small muted">Aucun mouvement ce mois sur les comptes de cette rubrique.</p>' : ''}
      ${booked}
      ${d.can_edit ? `<div class="decl-edit">
        <p class="small" style="margin:8px 0 0">Comptes repris par cette rubrique : <a href="#/declaration-config">modifier dans ⚙ Configuration DM</a> (pour ce client, tous les mois).</p>
        ${editable ? `<div class="small" style="font-weight:600;margin-top:10px">Montant saisi pour ${esc(monthLabel)} (remplace le calcul)</div>
        <div class="row" style="gap:8px;align-items:flex-end">
          <label class="small">${x.perUnit ? `Quantité (${esc(x.unit)})` : 'Base'}<input class="o-base" type="number" step="0.001" value="${x.manual?.base ? x.base : ''}" style="width:140px"></label>
          <label class="small">Montant<input class="o-amount" type="number" step="0.001" value="${x.manual?.amount ? x.amount : ''}" style="width:140px"></label>
          <button class="small o-save" data-id="${x.id}">Appliquer</button>
          ${x.manual?.base || x.manual?.amount ? `<button class="small ghost o-clear" data-id="${x.id}">Revenir au calcul</button>` : ''}
        </div>` : ''}
      </div>` : ''}
    </td></tr>`;
  };

  const rubRow = (x) => {
    const need = d.to_check.includes(x.id);
    const open = declOpen.has(x.id);
    return `<tr class="${need && !checked(x.id) ? 'decl-todo' : ''}">
      <td>${need ? `<input type="checkbox" class="r-check" data-id="${x.id}" ${checked(x.id) ? 'checked' : ''} ${editable ? '' : 'disabled'} aria-label="Rubrique vérifiée">` : ''}</td>
      <td class="muted">${esc(x.n)}</td>
      <td>${esc(x.fr)}<div class="small muted" dir="rtl" lang="ar">${esc(x.ar)}</div>${(d.stale || []).includes(x.id) && !validated ? '<div class="small" style="color:var(--warn)">⚠ Montant modifié depuis la vérification : à revérifier</div>' : ''}</td>
      <td>${chips(x.accounts.amount)}${x.accounts.base.length ? `<div class="small muted" style="margin-top:2px">base : ${chips(x.accounts.base)}</div>` : ''}</td>
      <td class="num">${x.perUnit && x.base !== null && x.base !== undefined ? esc(declQty(x)) : amt(x.base)}${x.manual?.base ? ' ✎' : ''}</td>
      <td class="num">${rateTxt(x)}</td>
      <td class="num"><b>${amt(x.amount)}</b>${x.manual?.amount ? ' ✎' : ''}${x.negative ? ' <span title="Montant négatif : vérifiez les écritures">⚠</span>' : ''}${x.baseNegative ? ' <span title="Base négative : montant à zéro, vérifiez les comptes de la base">⚠</span>' : ''}</td>
      <td><button class="small r-open${open ? ' open' : ''}" data-id="${x.id}" aria-expanded="${open}">${open ? '▾' : '▸'} Détail</button></td>
    </tr>${open ? detailRows(x) : ''}`;
  };

  const sectionCard = (s) => {
    const rows = d.rubriques.filter((x) => x.section === s.id && (declAll || x.active || Number(x.amount) || Number(x.base)));
    if (!rows.length && s.id !== 'tva') return '';
    const tot = d.summary.find((y) => y.section === s.id)?.amount;
    return `<div class="card decl-anchor" id="decl-sec-${s.id}">
      <div class="row"><h3 style="margin:0">${esc(s.fr)}</h3><span class="small muted" dir="rtl" lang="ar">${esc(s.ar)}</span><span class="spacer"></span><b>${money(tot)}</b></div>
      ${rows.length ? `<div class="table-wrap"><table class="decl-table">
        <thead><tr><th style="width:28px">✓</th><th>N°</th><th>Rubrique</th><th>Comptes</th><th class="num">Base</th><th class="num">Taux</th><th class="num">Montant</th><th></th></tr></thead>
        <tbody>${rows.map(rubRow).join('')}</tbody></table></div>` : ''}
      ${s.id === 'tva' ? `<div class="table-wrap" style="max-width:520px;margin-left:auto"><table><tbody>
        <tr><td>TVA collectée</td><td class="num">${money(d.tva.collectee)}</td></tr>
        <tr><td>− TVA déductible</td><td class="num">${money(d.tva.deductible)}</td></tr>
        <tr><td>− Crédit de TVA du mois précédent${d.credit_from && !d.tva.creditManual ? ` <div class="small muted">repris de la déclaration <a href="#/declaration" data-goto-month="${esc(d.credit_from)}">${esc(fmtMonth(d.credit_from))}</a> validée${d.credit_from !== prevMonthOf(d.month) ? ', puis recalculé sur les mois suivants' : ''}</div>${d.credit_from_outdated ? `<div class="small" style="color:var(--warn)">⚠ Crédit à reporter validé en ${esc(fmtMonth(d.credit_from))} : ${money(d.credit_from_outdated.validated)} DT ; recalculé aujourd'hui : ${money(d.credit_from_outdated.now)} DT. Rouvrez la déclaration de ${esc(fmtMonth(d.credit_from))} pour corriger le crédit reporté.</div>` : ''}` : ''} ${editable ? `<input id="tva-credit" type="number" step="0.001" value="${d.tva.creditManual ? d.tva.creditReporte : ''}" placeholder="${d.tva.creditReporte}" style="width:120px" title="Laissez vide pour le calcul automatique">` : ''}${d.tva.creditManual ? ' ✎' : ''}</td><td class="num">${money(d.tva.creditReporte)}</td></tr>
        <tr><td><b>TVA à payer</b></td><td class="num"><b>${money(d.tva.aPayer)}</b></td></tr>
        ${Number(d.tva.creditAReporter) ? `<tr><td>Crédit de TVA à reporter</td><td class="num">${money(d.tva.creditAReporter)}</td></tr>` : ''}
      </tbody></table></div>` : ''}
    </div>`;
  };

  // Détail de la TVA dans le récapitulatif : collectée − déductible − crédit reporté.
  const tvaHint = () => {
    const t = d.tva;
    if (!Number(t.collectee) && !Number(t.deductible) && !Number(t.creditReporte)) return '';
    const from = d.credit_from && !t.creditManual ? ` (repris de ${esc(fmtMonth(d.credit_from))} validée)` : t.creditManual ? ' (saisi)' : '';
    return `<div class="small muted">Collectée ${money(t.collectee)} − déductible ${money(t.deductible)}${Number(t.creditReporte) ? ` − crédit reporté ${money(t.creditReporte)}${from}` : ''}${Number(t.creditAReporter) ? ` → crédit à reporter ${money(t.creditAReporter)}` : ''}</div>
      ${d.credit_from_outdated ? `<div class="small" style="color:var(--warn)">⚠ Le crédit validé en ${esc(fmtMonth(d.credit_from))} (${money(d.credit_from_outdated.validated)}) ne correspond plus au calcul actuel (${money(d.credit_from_outdated.now)}) : <a href="#/declaration" data-goto-month="${esc(d.credit_from)}">rouvrir ${esc(fmtMonth(d.credit_from))}</a></div>` : ''}`;
  };
  const pdfUrl = `/api/companies/${c.id}/declaration/${d.month}/pdf`;
  main().innerHTML = `
    <div class="decl-sticky no-print">
      <div class="page-head"><h1>Déclaration mensuelle</h1>
        <input type="month" id="decl-month" value="${d.month}" style="width:auto">
        ${validated ? `<span class="badge validated">Validée${d.validated_at ? ` le ${fmtDate(String(d.validated_at).slice(0, 10))}` : ''}${d.validated_by ? ` par ${esc(d.validated_by)}` : ''}</span>` : '<span class="badge draft">Brouillon</span>'}
        <span class="decl-progress${nDone === nCheck ? ' done' : ''}" title="Rubriques vérifiées">✓ ${nDone}/${nCheck}</span>
        <span class="spacer"></span>
        <button class="small" id="decl-export">⬇ Excel</button><button class="small" id="decl-pdf">📄 Exporter PDF</button><button class="small" id="decl-print">🖨 Imprimer</button>
        ${d.can_edit ? (validated ? '<button class="small" id="decl-reopen">Rouvrir</button>' : `<button class="small primary" id="decl-validate" ${nDone < nCheck ? 'title="Cochez d\'abord toutes les rubriques"' : ''}>✓ Valider la déclaration</button>`) : ''}
      </div>
    </div>
    <div class="no-print">
      ${validated && d.outdated ? `<div class="alert warn" style="margin-bottom:12px">⚠ <b>Montants validés différents du calcul actuel.</b>
        Cette déclaration a été validée le ${d.validated_at ? fmtDate(String(d.validated_at).slice(0, 10)) : '—'} ; avec les écritures et le calcul d'aujourd'hui :
        TVA à payer <b>${money(d.outdated.tva.aPayer)}</b> DT (validée : ${money(d.tva.aPayer)}),
        crédit reporté ${money(d.outdated.tva.creditReporte)} (validé : ${money(d.tva.creditReporte)}),
        crédit à reporter <b>${money(d.outdated.tva.creditAReporter)}</b> (validé : ${money(d.tva.creditAReporter)}),
        total <b>${money(d.outdated.total)}</b> DT (validé : ${money(d.total)}).
        ${d.can_edit ? 'Rouvrez-la pour la recalculer, puis validez-la de nouveau.' : ''}
        ${d.can_edit ? '<div class="row" style="margin-top:8px"><button class="small primary" id="decl-reopen2">Rouvrir et recalculer</button></div>' : ''}</div>` : ''}
      <div class="card">
        <div class="row" style="align-items:flex-start">
          <div>
            <h2 style="margin-bottom:4px">Déclaration mensuelle — ${esc(monthLabel)}</h2>
            <div>${esc(d.company.name)}${d.company.matricule_fiscal ? ` — MF ${esc(d.company.matricule_fiscal)}` : ' — <span class="muted">matricule fiscal à renseigner dans Sociétés</span>'}</div>
            ${d.company.address ? `<div class="small muted">${esc(d.company.address)}</div>` : ''}
          </div>
          <span class="spacer"></span>
          <div style="text-align:right">
            <div class="muted small">Date limite de dépôt</div>
            <div style="font-weight:700;color:${late && !validated ? 'var(--danger)' : 'inherit'}">${fmtDate(d.deadline)}${late && !validated ? ' (dépassée)' : ''}</div>
            <div class="muted small" style="margin-top:6px">Total à payer</div>
            <div style="font-weight:700;font-size:1.3rem">${money(d.total)} DT</div>
          </div>
        </div>
        <p class="small muted" style="margin:10px 0 0">Chaque rubrique du formulaire officiel reprend des comptes. Les comptes repris par chaque rubrique se règlent une fois pour ce client dans « Configuration DM ». Chaque mois, ouvrez « Vérifier les rubriques du mois », regardez le détail, corrigez le montant si besoin, puis cochez la rubrique. Quand toutes les rubriques sont cochées, validez : la déclaration est figée et prête à imprimer.</p>
      </div>
      ${validated ? '<div class="alert ok">Déclaration validée : les montants sont figés. Les écritures saisies depuis ne la modifient plus. Rouvrez-la pour la recalculer.</div>' : ''}
      ${!validated && d.drafts ? `<div class="alert warn">${d.drafts} écriture(s) de ce mois sont encore « À vérifier » : elles sont comptées, mais validez-les avant de déclarer. <a href="#/documents">Voir les documents</a></div>` : ''}
      ${!validated && d.unmapped.length ? `<div class="alert warn"><b>Comptes fiscaux non affectés</b> : ces comptes ont bougé ce mois mais aucune rubrique ne les reprend. Ajoutez-les à la bonne rubrique dans <a href="#/declaration-config">⚙ Configuration DM</a>.
        <div class="table-wrap" style="margin-top:6px"><table class="mini"><thead><tr><th>Compte</th><th>Intitulé</th><th class="num">Débit</th><th class="num">Crédit</th></tr></thead>
        <tbody>${d.unmapped.map((u) => `<tr><td class="mono">${esc(u.account)}</td><td>${esc(u.label)}</td><td class="num">${money(u.debit)}</td><td class="num">${money(u.credit)}</td></tr>`).join('')}</tbody></table></div></div>` : ''}
      ${!validated && hint.length ? `<div class="alert info">Les factures de vente lues ce mois contiennent de la TVA à ${hint.map((v) => `<b>${v.rate} %</b> (base ${money(v.base)}, TVA ${money(v.vat)})`).join(' et ')}, mais la rubrique correspondante est vide : toute la TVA collectée est sur la ligne 19 %. Utilisez un sous-compte par taux, ou saisissez le montant de la rubrique.</div>` : ''}
      ${d.settlements_excluded ? (() => {
        const list = d.settlements_list || [];
        const vat = list.reduce((t, e) => t + Number(e.vat_collected || 0), 0);
        return `<details class="small" style="margin:6px 0"${vat ? ' open' : ''}><summary class="muted">${d.settlements_excluded} écriture(s) de paiement ou de liquidation d'impôts écartées du calcul${vat ? ` — <b style="color:var(--warn)">dont ${money(vat)} DT de TVA collectée (4367)</b>` : ''}</summary>
          <p class="muted" style="margin:6px 0">Écritures sans produit (7…) ni tiers (40… / 41…), qui touchent 437 / 4365 ou seulement des comptes 43…, 4468 et de trésorerie. Leurs lignes d'impôts ne comptent pas, pour que le paiement d'un impôt ne l'annule pas. Si l'une d'elles est une vente ou un achat, corrigez ses comptes.</p>
          <div class="table-wrap"><table><thead><tr><th>Date</th><th>Écriture</th><th>Lignes d'impôts et de trésorerie</th></tr></thead><tbody>
          ${list.map((e) => `<tr><td class="nowrap">${fmtDate(e.date)}</td><td>${esc(e.journal)} · ${esc(e.label || '')}${e.piece_ref ? ` <span class="muted">· ${esc(e.piece_ref)}</span>` : ''}</td>
            <td class="mono">${e.lines.map((l) => `${esc(l.account)} ${Number(l.debit) ? `D ${money(l.debit)}` : `C ${money(l.credit)}`}`).join('<br>')}</td></tr>`).join('')}
          </tbody></table></div></details>`;
      })() : ''}
      <div class="decl-config-row">
        <a class="btn decl-config-btn" href="#/declaration-config">⚙ Configuration DM</a>
        <div class="small muted">Comptes repris par chaque rubrique, enregistrés pour ce client · copiables vers d'autres clients</div>
        <button id="decl-config" class="small ghost" aria-expanded="${declConfig}" aria-controls="decl-config-panel">${declConfig ? '▴' : '▾'} Vérifier les rubriques du mois <span class="decl-progress${nDone === nCheck ? ' done' : ''}">✓ ${nDone}/${nCheck}</span></button>
      </div>
      <div id="decl-config-panel" ${declConfig ? '' : 'hidden'}>
        <label class="small decl-all"><input type="checkbox" id="decl-all" ${declAll ? 'checked' : ''}> Afficher toutes les rubriques du formulaire (pour affecter des comptes)</label>
        ${d.sections.map(sectionCard).join('')}
      </div>
      <div class="card decl-anchor" id="decl-recap">
        <h3 style="margin-top:0">Récapitulatif à payer</h3>
        <div class="table-wrap"><table>
          <thead><tr><th>Impôt / taxe</th><th class="num">Montant (DT)</th></tr></thead>
          <tbody>${d.summary.map((s) => `<tr><td>${esc(s.fr)} <span class="small muted" dir="rtl" lang="ar">${esc(s.ar)}</span>${s.section === 'tva' ? tvaHint() : ''}</td><td class="num">${money(s.amount)}</td></tr>`).join('')}</tbody>
          <tfoot><tr><td>Total à payer</td><td class="num">${money(d.total)}</td></tr></tfoot>
        </table></div>
      </div>
      ${d.withholding_detected.length ? `<div class="card">
        <h3 style="margin-top:0">Retenues à la source repérées sur les factures d'achat</h3>
        <p class="small muted">Elles comptent dans la déclaration seulement si elles ont été passées en écriture sur un compte 432 repris par une rubrique.</p>
        <div class="table-wrap"><table>
          <thead><tr><th>Fournisseur</th><th>Facture</th><th class="num">Retenue</th></tr></thead>
          <tbody>${d.withholding_detected.map((r) => `<tr><td><a href="#/documents/${r.document_id}">${esc(r.supplier)}</a></td><td>${esc(r.number)}</td><td class="num">${money(r.amount)}</td></tr>`).join('')}</tbody>
        </table></div></div>` : ''}
      <div class="card decl-anchor" id="decl-form">
        <div class="row"><h3 style="margin:0">Formulaire officiel de la DGI</h3><span class="small muted" dir="rtl" lang="ar">التصريح الشهري بالأداءات</span><span class="spacer"></span>
          <button class="small" id="decl-pdf2">📄 Exporter PDF</button><button class="small" id="decl-print2">🖨 Imprimer</button></div>
        <p class="small muted" style="margin:6px 0 10px">Le document officiel de l'administration, rempli avec les montants ${validated ? 'validés' : 'du brouillon'} ci-dessus.${validated ? '' : ' Validez la déclaration avant de le déposer.'}</p>
        <iframe class="decl-pdf-frame" id="decl-frame" title="Formulaire officiel rempli" loading="lazy" src="${pdfUrl}#view=FitH"></iframe>
      </div>
    </div>`;

  const reload = () => viewDeclaration();
  const act = async (fn) => { try { await fn(); await reload(); } catch (e) { toast(e.message, 'error'); } };
  const saveDraft = (patch) => api(`/companies/${c.id}/declaration/${d.month}`, { method: 'PUT', body: patch });
  const q = (sel) => main().querySelector(sel);

  main().querySelectorAll('[data-goto-month]').forEach((a) => a.addEventListener('click', (e) => {
    e.preventDefault();
    selectDeclMonth(a.dataset.gotoMonth);
    if (Number(declMonth.slice(0, 4)) !== state.year) setYear(Number(declMonth.slice(0, 4))); else viewDeclaration();
  }));
  q('#decl-month').addEventListener('change', (e) => { if (e.target.value) { selectDeclMonth(e.target.value); if (Number(declMonth.slice(0, 4)) !== state.year) setYear(Number(declMonth.slice(0, 4))); else viewDeclaration(); } });
  // Barre des rubriques : aller à la section, et suivre la section visible.
  const navBtns = [...main().querySelectorAll('[data-go]')];
  const setActive = (id) => navBtns.forEach((b) => {
    const on = b.dataset.go === id;
    b.classList.toggle('active', on);
    if (on) b.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });
  navBtns.forEach((b) => b.addEventListener('click', () => {
    setActive(b.dataset.go);
    main().querySelector(`#${b.dataset.go}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }));
  // Hauteur de la barre : les sections s'arrêtent juste en dessous quand on y va.
  const barH = q('.decl-sticky').offsetHeight;
  main().style.setProperty('--decl-bar', `${barH}px`);
  let lockSpy = 0;
  navBtns.forEach((b) => b.addEventListener('click', () => { lockSpy = Date.now() + 1200; }));
  const anchors = [...main().querySelectorAll('.decl-anchor')];
  if (anchors.length && 'IntersectionObserver' in window) {
    const seen = new Map();
    const spy = new IntersectionObserver((entries) => {
      entries.forEach((e) => seen.set(e.target.id, e.isIntersecting));
      if (Date.now() < lockSpy) return;
      const first = anchors.find((a) => seen.get(a.id));
      if (first) setActive(first.id);
    }, { rootMargin: `-${barH + 20}px 0px -55% 0px` });
    anchors.forEach((a) => spy.observe(a));
  }
  q('#decl-config').addEventListener('click', (e) => {
    declConfig = !declConfig;
    const b = e.currentTarget;
    b.setAttribute('aria-expanded', String(declConfig));
    b.firstChild.textContent = `${declConfig ? '▴' : '▾'} Vérifier les rubriques du mois `;
    q('#decl-config-panel').hidden = !declConfig;
    if (declConfig) q('#decl-config-panel').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  q('#decl-all')?.addEventListener('change', (e) => { declAll = e.target.checked; reload(); });
  main().querySelectorAll('.r-open').forEach((b) => b.addEventListener('click', () => { const id = b.dataset.id; if (declOpen.has(id)) declOpen.delete(id); else declOpen.add(id); reload(); }));
  main().querySelectorAll('.r-check').forEach((b) => b.addEventListener('change', () => act(() => saveDraft({ checks: { ...d.checks, [b.dataset.id]: b.checked } }))));
  const specOf = (v) => v.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
  main().querySelectorAll('.m-save').forEach((b) => b.addEventListener('click', () => {
    const box = b.closest('.decl-edit');
    act(async () => {
      await api(`/companies/${c.id}/declaration-mapping/${b.dataset.id}`, { method: 'PUT', body: {
        amount: specOf(box.querySelector('.m-amount').value), base: specOf(box.querySelector('.m-base').value),
        calc: box.querySelector('.m-calc').value, rate: box.querySelector('.m-rate').value,
      } });
      toast('Comptes enregistrés pour cette société');
    });
  }));
  main().querySelectorAll('.m-reset').forEach((b) => b.addEventListener('click', () => act(() => api(`/companies/${c.id}/declaration-mapping/${b.dataset.id}`, { method: 'DELETE' }))));
  const overrides = () => JSON.parse(JSON.stringify(d.overrides || {}));
  main().querySelectorAll('.o-save').forEach((b) => b.addEventListener('click', () => {
    const box = b.closest('.decl-edit');
    const o = overrides();
    const base = box.querySelector('.o-base').value;
    const amount = box.querySelector('.o-amount').value;
    o[b.dataset.id] = { ...(base !== '' ? { base: Number(base) } : {}), ...(amount !== '' ? { amount: Number(amount) } : {}) };
    act(() => saveDraft({ overrides: o }));
  }));
  main().querySelectorAll('.o-clear').forEach((b) => b.addEventListener('click', () => { const o = overrides(); delete o[b.dataset.id]; act(() => saveDraft({ overrides: o })); }));
  q('#tva-credit')?.addEventListener('change', (e) => {
    const o = overrides();
    if (e.target.value === '') delete o.tva_credit; else o.tva_credit = Number(e.target.value);
    act(() => saveDraft({ overrides: o }));
  });
  q('#decl-validate')?.addEventListener('click', () => act(async () => {
    if (nDone < nCheck) { if (!declConfig) q('#decl-config').click(); throw new Error(`Cochez d'abord les ${nCheck - nDone} rubrique(s) restante(s) dans « Vérifier les rubriques du mois ».`); }
    if (d.drafts && !confirm(`${d.drafts} écriture(s) du mois sont encore « À vérifier ». Valider quand même la déclaration ?`)) return;
    await api(`/companies/${c.id}/declaration/${d.month}/validate`, { method: 'POST' });
    toast('Déclaration validée : le formulaire officiel est prêt en bas de page');
  }));
  const reopen = () => act(async () => {
    if (!confirm('Rouvrir la déclaration ? Les montants seront recalculés à partir des écritures actuelles.')) return;
    await api(`/companies/${c.id}/declaration/${d.month}/reopen`, { method: 'POST' });
  });
  q('#decl-reopen')?.addEventListener('click', reopen);
  q('#decl-reopen2')?.addEventListener('click', reopen);
  // Formulaire officiel : téléchargement du PDF, ou impression du PDF lui-même (pas de la page).
  const exportPdf = () => {
    const a = document.createElement('a');
    a.href = `${pdfUrl}?download=1`;
    a.download = `declaration-${c.name}-${d.month}.pdf`;
    document.body.append(a);
    a.click();
    a.remove();
  };
  const frame = q('#decl-frame');
  frame.addEventListener('load', () => { frame.dataset.ready = '1'; });
  const printPdf = async () => {
    if (!frame.dataset.ready) {
      // L'aperçu se charge seulement quand on y arrive : on le charge avant d'imprimer.
      frame.loading = 'eager';
      await new Promise((ok) => { frame.addEventListener('load', ok, { once: true }); frame.src = frame.src; });
      await new Promise((ok) => setTimeout(ok, 400));
    }
    try {
      frame.contentWindow.focus();
      frame.contentWindow.print();
    } catch {
      window.open(pdfUrl, '_blank');
    }
  };
  q('#decl-pdf').addEventListener('click', exportPdf);
  q('#decl-pdf2').addEventListener('click', exportPdf);
  q('#decl-print').addEventListener('click', printPdf);
  q('#decl-print2').addEventListener('click', printPdf);
  q('#decl-export').addEventListener('click', (ev) => {
    const row = (x) => [x.n, x.perUnit ? `${x.fr} (quantité : ${declQty(x)})` : x.fr, x.accounts.amount.join(', '), x.base === null || x.perUnit ? null : Number(x.base), x.rate === null ? null : declRateTxt(x), Number(x.amount)];
    downloadExcel(c.id, {
      filename: `declaration-${c.name}-${d.month}`, title: `Déclaration mensuelle — ${monthLabel}`,
      subtitle: `${validated ? 'Validée' : 'Brouillon'} · date limite de dépôt : ${fmtDate(d.deadline)} · montants en dinars`,
      columns: [{ header: 'N°', width: 6 }, { header: 'Rubrique', width: 56 }, { header: 'Comptes', width: 18 }, { header: 'Base', type: 'money' }, { header: 'Taux', width: 12 }, { header: 'Montant', type: 'money' }],
      rows: [
        ...d.sections.flatMap((s) => {
          const rows = d.rubriques.filter((x) => x.section === s.id && (Number(x.amount) || Number(x.base)));
          return rows.length ? [{ style: 'head', cells: [s.fr] }, ...rows.map(row)] : [];
        }),
        { style: 'head', cells: ['TVA'] },
        [null, 'TVA collectée', null, null, null, Number(d.tva.collectee)],
        [null, 'TVA déductible', null, null, null, Number(d.tva.deductible)],
        [null, 'Crédit du mois précédent', null, null, null, Number(d.tva.creditReporte)],
        [null, 'TVA à payer', null, null, null, Number(d.tva.aPayer)],
        [null, 'Crédit à reporter', null, null, null, Number(d.tva.creditAReporter)],
        { style: 'head', cells: ['Récapitulatif'] },
        ...d.summary.map((s) => [null, s.fr, null, null, null, Number(s.amount)]),
        { style: 'grand', cells: [null, 'Total à payer', null, null, null, Number(d.total)] },
      ],
      filter: false,
    }, ev.currentTarget);
  });
}

// --- Téléphone -----------------------------------------------------------------

async function viewPhone() {
  if (isLocal()) return viewPhoneLocal();
  main().innerHTML = `
    <div class="page-head"><h1>Connecter mon téléphone</h1></div>
    <div class="grid-2">
      <div class="card">
        <h2>1. Scannez ce QR code</h2>
        <p class="muted">Ouvrez l'appareil photo de votre téléphone et visez le code. Le lien s'ouvre sur l'application de scan, déjà connectée à <b>${esc(company().name)}</b>. Le code est valable 10 minutes et ne sert qu'une fois.</p>
        <div id="qr-slot" class="qr-box"><span class="muted small">Génération…</span></div>
        <p class="small" id="pair-status"></p>
      </div>
      <div class="card">
        <h2>2. Installez l'application</h2>
        <p><b>Android (Chrome)</b> : menu ⋮ → « Installer l'application » ou « Ajouter à l'écran d'accueil ».</p>
        <p><b>iPhone (Safari)</b> : bouton Partager → « Sur l'écran d'accueil ».</p>
        <h2 style="margin-top:16px">3. Scannez vos documents</h2>
        <p class="muted">Photographiez chaque page à plat, bien éclairée. Les documents arrivent ici en quelques secondes et l'IA passe les écritures toute seule.</p>
        <p class="small muted">Lien direct : <a href="/scan" target="_blank">${esc(location.origin)}/scan</a></p>
      </div>
    </div>`;
  await generateQr(main().querySelector('#qr-slot'), () => {
    main().querySelector('#pair-status').innerHTML = '<span style="color:var(--ok)">✓ Téléphone connecté ! Vous pouvez scanner.</span>';
  });
}

// --- Version installée au cabinet : licence ----------------------------------------

async function viewPhoneLocal() {
  const admin = state.user.kind !== 'client';
  main().innerHTML = `
    <div class="page-head"><h1>Connecter mon téléphone</h1></div>
    <div class="grid-2">
      <div class="card">
        <h2>1. Scannez ce QR code</h2>
        <p class="muted">Ouvrez l'appareil photo du téléphone et visez le code. Le téléphone reste connecté : il envoie ses scans de partout (cabinet, domicile, chez le client), même avec la 4G.</p>
        <div id="qr-slot" class="qr-box"><span class="muted small">Génération…</span></div>
        <p class="small muted">Ce QR code connecte un téléphone à <b>vos</b> dossiers. Ne le partagez pas : générez-en un par téléphone.</p>
        <button class="ghost small" id="qr-new">Générer un autre QR code (autre téléphone)</button>
      </div>
      <div class="card">
        <h2>2. Installez l'application</h2>
        <p><b>Android (Chrome)</b> : menu ⋮ → « Installer l'application » ou « Ajouter à l'écran d'accueil ».</p>
        <p><b>iPhone (Safari)</b> : bouton Partager → « Sur l'écran d'accueil ».</p>
        <h2 style="margin-top:16px">3. Comment ça marche</h2>
        <p class="muted">Les scans passent par le serveur sécurisé de l'éditeur, puis arrivent ici dans <b>Documents</b> (en moins d'une minute quand cet ordinateur est allumé et connecté à internet). Ils sont effacés du serveur de l'éditeur dès leur arrivée au cabinet.</p>
      </div>
    </div>
    ${admin ? '<div class="card" id="phones" style="margin-top:16px"><span class="muted small">Chargement…</span></div>' : ''}`;
  const slot = main().querySelector('#qr-slot');
  generateQr(slot);
  main().querySelector('#qr-new').addEventListener('click', async () => {
    slot.innerHTML = '<span class="muted small">Génération…</span>';
    await generateQr(slot, null, { force: true });
    if (admin) localPhonesCard(main().querySelector('#phones'));
  });
  if (admin) localPhonesCard(main().querySelector('#phones'));
}

// Bandeau en haut de chaque page : licence absente, expirée, suspendue ou bientôt expirée.
function licenseBanner(page) {
  if (!isLocal() || page === 'licence' || !main()) return;
  const l = localLicense();
  const link = state.user.kind !== 'client' ? ' <a href="#/licence">Saisir la clé de licence →</a>' : '';
  let html = '';
  if (!l.ok) html = `<div class="alert error license-banner">🔒 ${esc(l.message || 'Licence non valide.')} La comptabilité reste consultable et exportable, mais rien ne peut être modifié.${link}</div>`;
  else if (l.days_left !== null && l.days_left <= 30) html = `<div class="alert warn license-banner">⏳ Licence valable encore ${l.days_left} jour${l.days_left > 1 ? 's' : ''} (jusqu'au ${fmtDate(l.expires)}). Pensez à la renouveler auprès de l'éditeur.</div>`;
  if (html) main().insertAdjacentHTML('afterbegin', html);
  updateBanner();
}

// Nouvelle version publiée par l'éditeur : fenêtre pour l'administrateur (une fois par jour) et
// bandeau pour tous les utilisateurs du cabinet (masquable jusqu'au lendemain). « Installer »
// fait tout depuis EasyCompta ; le téléchargement à la main reste possible.
function updateBanner() {
  const u = state.config?.update;
  if (!u || state.user.kind === 'client' || !main() || main().querySelector('.update-banner')) return;
  if (store('ec_update_running')) return; // installation en cours, suivie en bas de l'écran
  const key = `ec_update_hidden_${u.version}`;
  const later = () => {
    store(key, String(Date.now() + 24 * 3600 * 1000));
    main().querySelector('.update-banner')?.remove();
  };
  if (Number(store(key) || 0) > Date.now()) return;
  const admin = isCabinetAdmin();
  const pc = state.config.host ? ` (<b>${esc(state.config.host)}</b>)` : '';
  main().insertAdjacentHTML('afterbegin', `<div class="alert info license-banner update-banner" style="display:flex;gap:12px;align-items:center;flex-wrap:wrap">
    <span style="flex:1;min-width:260px">⬆ <b>Nouvelle version d'EasyCompta : ${esc(u.version)}</b> (vous avez la ${esc(state.config.version)}).
      ${!admin ? `Prévenez l'administrateur du cabinet : c'est lui qui l'installe.`
        : u.install ? 'Les données, la licence et les comptes sont gardés.'
        : `Téléchargez l'installateur, puis lancez-le sur l'ordinateur où EasyCompta est installé${pc}. Les données, la licence et les comptes sont gardés.`}</span>
    ${!admin ? '' : u.install ? '<button class="primary small" id="update-now">Installer la mise à jour</button>' : `<a class="btn primary small" href="${esc(u.url)}">⬇ Télécharger la mise à jour</a>`}
    <button class="small ghost" id="update-later">Plus tard</button></div>`);
  main().querySelector('#update-later').addEventListener('click', later);
  main().querySelector('#update-now')?.addEventListener('click', () => updateDialog(later));
  // Une page d'un onglet caché n'ouvre pas de fenêtre : elle ne serait pas vue.
  if (!admin || !u.install || window.frameElement?.hidden || document.querySelector('.modal-backdrop, [data-unsaved="true"]')) return;
  const seen = `${u.version}|${new Date().toISOString().slice(0, 10)}`;
  if (store('ec_update_seen') === seen) return;
  store('ec_update_seen', seen);
  updateDialog(later);
}

function updateDialog(later = () => {}) {
  const u = state.config.update;
  const m = openModal(`EasyCompta ${u.version} est disponible`, `<div class="modal-pad">
    <p>L'installation se fait en arrière-plan, après une sauvegarde : vous pouvez continuer à travailler. À la fin, EasyCompta redémarre (une à deux minutes pour tout le cabinet) et un message vous prévient.</p>
    ${u.auto ? '' : `<p>Cette fois, Windows demandera une autorisation : cliquez <b>Oui</b> sur l'ordinateur <b>${esc(state.config.host || 'où EasyCompta est installé')}</b>.</p>`}
    <div class="row"><span class="spacer"></span><button data-later>Plus tard</button><button class="primary" id="update-start">Installer</button></div></div>`, { width: 520 });
  const start = m.el.querySelector('#update-start');
  start.focus();
  m.el.querySelector('[data-later]').addEventListener('click', () => { m.close(); later(); });
  start.addEventListener('click', async () => {
    start.disabled = true;
    try {
      await api('/local/update', { method: 'POST', body: {} });
      store('ec_update_running', state.config.version); // version de départ
      m.close();
      main()?.querySelector('.update-banner')?.remove();
      // Suivi par la fenêtre principale : il continue quand on change d'onglet ou de dossier.
      window.top.dispatchEvent(new window.top.CustomEvent('ec-update'));
    } catch (err) {
      start.disabled = false;
      toast(err.message, 'error');
    }
  });
}

// Mise à jour en arrière-plan : petit suivi en bas de l'écran, puis un message à la fin.
let followingUpdate = false;
async function followUpdate() {
  if (followingUpdate) return;
  followingUpdate = true;
  const before = state.config.version;
  const update = state.config.update;
  const host = esc(state.config.host || 'où EasyCompta est installé');
  const box = document.createElement('div');
  box.className = 'update-follow';
  box.setAttribute('role', 'status');
  document.body.append(box);
  let shown = '';
  const draw = (html, kind = '') => {
    if (shown === html) return;
    shown = html;
    box.className = `update-follow ${kind}`;
    box.innerHTML = html;
  };
  let stopped = 0;
  while (true) {
    const cfg = await fetch('/api/config', { cache: 'no-store', signal: AbortSignal.timeout(5000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (cfg && cfg.version !== before) {
      box.remove();
      return updateDone(cfg.version);
    }
    const s = cfg ? await fetch('/api/local/update', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null) : null;
    if (s && ['error', 'idle'].includes(s.step)) {
      store('ec_update_running', '');
      followingUpdate = false;
      if (s.step === 'idle') return box.remove();
      draw(`<b>La mise à jour n'a pas été installée</b><p>${esc(s.error)}</p>
        <div class="row">${update ? `<a class="btn small" href="${esc(update.url)}">⬇ Télécharger</a><button class="small primary" data-retry>Réessayer</button>` : ''}<span class="spacer"></span><button class="small ghost" data-hide>Fermer</button></div>`, 'error');
      box.querySelector('[data-hide]').addEventListener('click', () => box.remove());
      box.querySelector('[data-retry]')?.addEventListener('click', () => { box.remove(); updateDialog(); });
      return;
    }
    if (!s) {
      stopped ||= Date.now();
      if (Date.now() - stopped < 5 * 60000) draw('<b>EasyCompta redémarre…</b><p>Une à deux minutes. Attendez le message de fin avant d\'enregistrer.</p>');
      else draw(`<b>EasyCompta n'a pas encore redémarré</b><p>Sur l'ordinateur <b>${host}</b>, ouvrez-le avec l'icône EasyCompta du bureau.</p>`, 'warn');
    } else {
      stopped = 0;
      if (s.step === 'confirm') draw(`<b>Autorisation Windows</b><p>Sur l'ordinateur <b>${host}</b>, cliquez <b>Oui</b> (« Éditeur inconnu » est normal). Fenêtre invisible ? Cliquez sur le bouclier qui clignote dans la barre des tâches.</p>`, 'warn');
      else if (s.step === 'download') draw(`Mise à jour ${esc(s.version)} : téléchargement ${s.total ? Math.floor((s.done / s.total) * 100) : 0} %`);
      else draw(`Mise à jour ${esc(s.version)} : ${s.step === 'backup' ? 'sauvegarde…' : 'installation…'}`);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

// Nouveautés de chaque version : public/nouveautes.json, à compléter avant chaque release.
// Lues sur le serveur : la page encore ouverte pendant la mise à jour est celle d'avant.
// Ce navigateur retient la dernière version présentée ; avant la 1.0.45, rien n'était retenu.
async function newsHtml(version) {
  const from = store('ec_news_seen') || '1.0.43';
  store('ec_news_seen', version);
  const num = (v) => String(v).split('.').reduce((a, n) => a * 1000 + (Number(n) || 0), 0);
  const list = await fetch('/nouveautes.json', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : [])).catch(() => []);
  return list.filter((n) => num(n.version) > num(from) && num(n.version) <= num(version)).map((n, i, all) => `
    <h3>${all.length > 1 ? `Nouveautés de la version ${esc(n.version)}` : 'Nouveautés'}</h3><ul>${n.notes.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>`).join('');
}
// Version installée autrement qu'avec le bouton (installateur, autre poste) : nouveautés au
// premier passage. Rien sur un navigateur qui n'avait jamais ouvert EasyCompta.
async function showNews() {
  const version = state.config.version;
  if (!version || state.user.kind === 'client' || store('ec_news_seen') === version) return;
  if (!store('ec_news_seen') && !usedBefore) return store('ec_news_seen', version);
  const news = await newsHtml(version);
  if (news) openModal(`EasyCompta ${version}`, `<div class="modal-pad news">${news}
    <div class="row"><span class="spacer"></span><button class="primary" data-close>OK</button></div></div>`, { width: 520 }).el.querySelector('.primary').focus();
}

async function updateDone(version, { reload = true } = {}) {
  store('ec_update_running', '');
  const news = await newsHtml(version);
  const m = openModal('Mise à jour terminée', `<div class="modal-pad">
    <p><b>EasyCompta ${esc(version)}</b> est installé. Vos données, la licence et les comptes sont gardés.</p>
    ${news ? `<div class="news">${news}</div>` : ''}
    ${reload ? '<p class="small muted">La page se recharge pour utiliser la nouvelle version. Une saisie en cours ? Fermez ce message (✕), enregistrez-la, puis actualisez la page.</p>' : ''}
    <div class="row"><span class="spacer"></span><button class="primary" id="update-ok" data-close>OK</button></div></div>`, { width: news ? 520 : 460 });
  const ok = m.el.querySelector('#update-ok');
  ok.focus();
  if (reload) ok.addEventListener('click', () => location.reload());
}

// Page rechargée ou rouverte pendant une mise à jour : le suivi (ou le message de fin) revient.
function resumeUpdate() {
  const from = store('ec_update_running');
  if (window.top !== window || !isLocal()) return;
  if (!from) return void showNews();
  if (from !== state.config.version) updateDone(state.config.version, { reload: false });
  else followUpdate();
}
if (window.top === window) window.addEventListener('ec-update', followUpdate);

// La version publiée est apprise par le serveur toutes les 10 minutes : relue ici
// régulièrement (pages ouvertes toute la journée), sans recharger la page ni perdre une saisie.
// La fenêtre principale prévient aussi les collègues qu'une nouvelle version vient d'être installée.
let versionTold = '';
setInterval(async () => {
  if (!isLocal() || !state.user) return;
  const cfg = await api('/config').catch(() => null);
  if (!cfg) return;
  if (window.top === window) {
    if (cfg.version === state.config.version || cfg.version === versionTold || followingUpdate || document.querySelector('.modal-backdrop')) return;
    versionTold = cfg.version;
    return updateDone(cfg.version);
  }
  state.config = cfg;
  updateBanner();
}, 5 * 60 * 1000);

async function refreshConfig() {
  state.config = await api('/config').catch(() => state.config);
  const keep = location.hash;
  renderShell();
  if (location.hash === keep) route();
}

// Forfait choisi par le cabinet : prix, contenu et pages IA du mois.
function packBlock(l, companies) {
  const f = l.pages;
  if (!f) return '';
  const pack = planOf(f.plan);
  const nb = (n) => new Intl.NumberFormat('fr-FR').format(n);
  const dt = (m) => `${nb(m / 1000)} DT`;
  return `<div class="pack-block">
    <div class="row"><h3 style="margin:0">${f.plan ? (f.total ? 'Compte démo' : pack ? `Pack ${esc(f.plan)}` : esc(f.plan)) : 'Forfait'}</h3><span class="spacer"></span>${pack && !f.total ? `<b>${dt(pack.subscription + pack.training)} / mois</b>` : ''}</div>
    ${pack ? `<dl class="kv">
      <dt>Sociétés</dt><dd>${nb(companies)} <span class="muted small">sur ${pack.companies} comprises</span></dd>
      ${f.total ? '' : `<dt>Forfait IA</dt><dd>${dt(pack.subscription)}</dd><dt>Apprentissage</dt><dd>${dt(pack.training)}</dd>`}
    </dl>` : ''}
    <div class="row" style="margin-top:10px"><b>Pages IA${f.total ? '' : ' ce mois'}</b><span class="spacer"></span><b>${nb(f.used)}${f.limit === null ? '' : ` / ${nb(f.limit)}`}</b></div>
    ${f.limit === null ? '<p class="small muted">Pas de limite de pages sur cette licence.</p>' : `${pagesMeter(f)}
    <p class="small muted">${nb(f.quota)} pages comprises${f.extra ? ` + ${nb(f.extra)} ajoutées par l'éditeur ce mois` : ''}. ${f.exhausted ? 'Forfait atteint : la lecture par l\'IA est arrêtée.' : `Reste ${plural(Math.max(0, f.limit - f.used), 'page')}.`}${f.total ? '' : ` Le compteur repart à zéro le ${nextMonth()}.`}</p>
    ${f.exhausted ? '<div class="alert error small">Pour continuer, contactez l\'éditeur : il ajoute des pages ou change le pack de votre licence, sans nouvelle clé.</div>' : ''}`}
  </div>`;
}

async function viewLicence() {
  if (!isLocal()) { main().innerHTML = '<div class="card"><p>La licence ne concerne que la version installée au cabinet.</p></div>'; return; }
  const { license: l, cloud_url: cloudUrl, version, companies } = await api('/local/license');
  const STATUS = { not_activated: ['review', 'À activer'], valid: ['done', 'Valide'], expired: ['error', 'Expirée'], suspended: ['error', 'Suspendue'], invalid: ['error', 'Clé non reconnue'], missing: ['review', 'Aucune licence'] };
  const [cls, label] = STATUS[l.status] || ['review', l.status];
  main().innerHTML = `
    <div class="page-head"><h1>Licence</h1><span class="muted">EasyCompta installé au cabinet · version ${esc(version)}</span></div>
    <div class="grid-2">
      <div class="card">
        <h2>État de la licence <span class="badge ${cls}" style="margin-left:6px">${esc(label)}</span></h2>
        ${l.id ? `<dl class="kv">
          <dt>Cabinet</dt><dd>${esc(l.cabinet || '')}</dd>
          <dt>Numéro</dt><dd class="mono">${esc(l.id)}</dd>
          <dt>Valable jusqu'au</dt><dd>${fmtDate(l.expires)}${l.ok && l.days_left !== null ? ` <span class="muted small">(${l.days_left} jour${l.days_left > 1 ? 's' : ''})</span>` : ''}</dd>
          <dt>Lecture IA</dt><dd>${l.ai ? '✓ comprise' : '✕ non comprise'}</dd>
          <dt>Scan par téléphone</dt><dd>${l.relay ? '✓ compris' : '✕ non compris'}</dd>
          <dt>Dernière vérification</dt><dd>${l.checked_at ? fmtDateTime(l.checked_at) : '<span class="muted">jamais (connexion internet ?)</span>'}</dd>
        </dl>` : ''}
        ${l.id && l.ai ? packBlock(l, companies) : ''}
        ${l.ok ? '' : `<div class="alert ${l.status === 'missing' ? 'info' : 'error'}" style="margin-top:12px">${esc(l.message || '')} Sans licence valide, la comptabilité reste consultable et exportable, mais rien ne peut être modifié et l'IA ne lit plus les documents.</div>`}
        <p class="small muted" style="margin-top:12px">Le renouvellement est automatique : dès que l'éditeur prolonge la licence, la nouvelle clé arrive ici toute seule (ordinateur connecté à internet).</p>
      </div>
      <div class="card">
        <h2>${l.id ? 'Remplacer la clé' : 'Saisir la clé de licence'}</h2>
        <p class="muted small">Collez la clé envoyée par l'éditeur (elle commence par <span class="mono">EC1.</span>), ou tout le contenu du fichier licence .txt.</p>
        <form id="lic-form">
          <textarea id="lic-token" rows="5" style="width:100%;font-family:var(--mono, monospace);font-size:.8rem" placeholder="EC1.…" required></textarea>
          <div class="row" style="margin-top:10px"><button class="primary">Enregistrer la licence</button>
            <label class="btn ghost small" for="lic-file" style="margin:0">📄 Ouvrir le fichier licence</label><input id="lic-file" type="file" accept=".txt,text/plain" class="hidden"></div>
          <p class="small" id="lic-msg"></p>
        </form>
        <p class="small muted" style="margin-top:14px">Serveur de l'éditeur : <span class="mono">${esc(cloudUrl)}</span> (IA, scan par téléphone et vérification de la licence).</p>
      </div>
    </div>`;
  const msg = main().querySelector('#lic-msg');
  main().querySelector('#lic-file').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    if (f) main().querySelector('#lic-token').value = await f.text();
  });
  main().querySelector('#lic-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button.primary');
    btn.disabled = true;
    msg.textContent = 'Vérification…';
    try {
      const { license } = await api('/local/license', { method: 'PUT', body: { token: main().querySelector('#lic-token').value } });
      toast(license.ok ? 'Licence enregistrée ✓' : license.message, license.ok ? undefined : 'error');
      await refreshConfig();
    } catch (err) {
      msg.innerHTML = `<span style="color:var(--danger)">${esc(err.message)}</span>`;
      btn.disabled = false;
    }
  });
}

const fileSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1).replace('.', ',')} Mo` : `${Math.max(1, Math.round(n / 1024))} Ko`);

async function viewBackups() {
  const data = await api('/local/backups');
  main().innerHTML = `
    <div class="page-head"><h1>Sauvegardes</h1><span class="muted">Toute la comptabilité de tous les dossiers</span></div>
    <div class="grid-2">
      <div class="card">
        <h2>Dossier des sauvegardes</h2>
        <p class="muted small">Une sauvegarde complète est faite automatiquement chaque jour dans ce dossier. Choisissez de préférence un disque externe, une clé USB ou un dossier synchronisé (OneDrive, Google Drive…) : une sauvegarde sur le même disque ne protège pas contre une panne ou un vol.</p>
        <form id="bk-dir" class="row" style="gap:8px;flex-wrap:wrap">
          <input id="bk-path" value="${esc(data.dir)}" style="flex:1;min-width:260px;font-family:var(--mono, monospace);font-size:.85rem" required>
          <button>Changer de dossier</button>
        </form>
        <p class="small muted" style="margin-top:8px">Dernière sauvegarde : ${data.last ? fmtDateTime(data.last) : 'aucune pour l\'instant'}</p>
        <button class="primary" id="bk-now">💾 Sauvegarder maintenant</button>
      </div>
      <div class="card">
        <h2>Restaurer</h2>
        <p class="muted small">Remet toute la comptabilité dans l'état de la sauvegarde choisie (après une panne, ou sur un nouvel ordinateur). L'état actuel est d'abord sauvegardé, par sécurité. La licence de cet ordinateur est gardée.</p>
        <p class="muted small">Pour restaurer la sauvegarde d'un autre ordinateur : copiez le fichier <span class="mono">easycompta-….tar.gz</span> dans le dossier des sauvegardes ci-contre, puis rechargez cette page.</p>
      </div>
    </div>
    <div class="card" style="margin-top:16px">
      <h2>Sauvegardes disponibles (${data.backups.length})</h2>
      ${data.backups.length ? `<div class="table-wrap"><table><thead><tr><th>Sauvegarde</th><th>Date</th><th class="num">Taille</th><th></th></tr></thead><tbody>
        ${data.backups.map((b) => `<tr><td class="mono small">${esc(b.name)}</td><td class="small">${fmtDateTime(b.at)}</td><td class="num small">${fileSize(b.size)}</td>
          <td><div class="row" style="justify-content:flex-end;gap:6px"><a class="btn ghost small" href="/api/local/backups/${encodeURIComponent(b.name)}" download>⬇ Télécharger</a><button class="small danger" data-restore="${esc(b.name)}">Restaurer</button></div></td></tr>`).join('')}
      </tbody></table></div>` : '<p class="muted small">Aucune sauvegarde dans ce dossier pour l\'instant.</p>'}
    </div>`;
  main().querySelector('#bk-now').addEventListener('click', async (e) => {
    e.target.disabled = true;
    e.target.textContent = 'Sauvegarde en cours…';
    try {
      await api('/local/backups', { method: 'POST' });
      toast('Sauvegarde terminée ✓');
    } catch (err) { toast(err.message, 'error'); }
    viewBackups();
  });
  main().querySelector('#bk-dir').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const { dir } = await api('/local/backups/dir', { method: 'PUT', body: { dir: main().querySelector('#bk-path').value } });
      toast(`Sauvegardes dans ${dir}`);
      viewBackups();
    } catch (err) { toast(err.message, 'error'); }
  });
  main().querySelectorAll('[data-restore]').forEach((b) => b.addEventListener('click', async () => {
    const name = b.dataset.restore;
    if (!confirm(`Restaurer la sauvegarde ${name} ?\n\nToute la comptabilité (tous les dossiers) revient à l'état de cette sauvegarde. Le travail fait depuis sera remplacé (l'état actuel est sauvegardé avant).`)) return;
    b.disabled = true;
    b.textContent = 'Restauration…';
    try {
      await api('/local/backups/restore', { method: 'POST', body: { name } });
      toast('Sauvegarde restaurée ✓ — reconnectez-vous');
      setTimeout(() => location.reload(), 800);
    } catch (err) {
      toast(err.message, 'error');
      viewBackups();
    }
  }));
}

// Téléphones connectés au relais (version installée au cabinet).
async function localPhonesCard(slot) {
  try {
    const { devices } = await api('/local/relay/devices');
    slot.innerHTML = `<h2>Téléphones connectés</h2>${devices.length ? `<div class="table-wrap"><table><thead><tr><th>Téléphone</th><th>Connecté le</th><th>Dernier envoi</th><th></th></tr></thead><tbody>
      ${devices.map((d) => `<tr><td>${esc(d.label)}</td><td class="small">${fmtDate(d.created_at)}</td><td class="small">${d.last_used_at ? fmtDateTime(d.last_used_at) : '—'}</td><td><button class="ghost small" data-unpair="${esc(d.id)}">Déconnecter</button></td></tr>`).join('')}
    </tbody></table></div>` : '<p class="muted small">Aucun téléphone connecté pour l\'instant.</p>'}`;
    slot.querySelectorAll('[data-unpair]').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm('Déconnecter ce téléphone ? Il ne pourra plus envoyer de documents.')) return;
      await api(`/local/relay/devices/${b.dataset.unpair}`, { method: 'DELETE' }).catch((err) => toast(err.message, 'error'));
      localPhonesCard(slot);
    }));
  } catch (err) {
    slot.innerHTML = `<h2>Téléphones connectés</h2><p class="small muted">${esc(err.message)}</p>`;
  }
}

// --- Aide ----------------------------------------------------------------------

function viewHelp() {
  main().innerHTML = `
  <div class="card help" style="max-width:860px">
    <h1>Comment ça marche ?</h1>
    <p>EasyCompta remplace la <b>saisie comptable</b> : le travail qui consiste à recopier chaque facture et chaque ligne de relevé bancaire dans la comptabilité, sous forme d'<b>écritures</b>.</p>
    <h2>Le circuit</h2>
    <ol>
      <li><b>Scan</b> : photographiez le document avec le téléphone (ou déposez un PDF sur le site).</li>
      <li><b>Lecture par l'IA</b> : en arrière-plan, l'IA identifie le type de document, le fournisseur ou le client, la date, le HT, la TVA, le timbre, le TTC, ou chaque ligne du relevé.</li>
      <li><b>Écritures automatiques</b> : le logiciel crée les écritures selon le plan comptable tunisien, toujours équilibrées (total débit = total crédit).</li>
      <li><b>Contrôle</b> : si tout est cohérent, c'est <span class="badge done by-ia">Comptabilisé avec IA</span>. Quand une personne du cabinet valide, c'est <span class="badge done">Comptabilisé par agent</span>. En cas de doute (photo floue, totaux qui ne collent pas…), le document passe <span class="badge review">À vérifier</span> avec l'explication.</li>
      <li><b>Apprentissage</b> : si vous corrigez le compte d'un fournisseur, EasyCompta le retient pour ses prochaines factures.</li>
      <li><b>Plusieurs clients</b> : chaque client a son dossier (page « Mes clients »).${CLIENT_ACCESS ? ' Invitez-le avec un lien : il envoie lui-même ses factures depuis son téléphone et ne voit que son dossier.' : ' Ses documents, son plan comptable et sa comptabilité sont séparés des autres.'}</li>
      <li><b>Lettrage</b> : chaque paiement trouvé sur un relevé bancaire est relié à sa facture. L'<b>échéancier</b> montre qui vous doit de l'argent et qui vous devez payer.</li>
      <li><b>Immobilisations</b> : un achat de matériel durable est amorti automatiquement sur plusieurs années.</li>
      <li><b>Contrôles</b> : EasyCompta signale les doublons, les relevés manquants, les factures en retard…</li>
      <li><b>Déclaration fiscale</b> : chaque mois, EasyCompta prépare la déclaration (TVA, retenues à la source, timbre, FODEC, TCL) avec le total à payer et la date limite.</li>
      <li><b>Export</b> : la balance, le grand livre et l'export Excel sont prêts pour l'expert-comptable.</li>
    </ol>
    <h2>Les exemples d'écritures</h2>
    <p><b>Facture d'achat</b> (ex. internet 1 000 HT + 190 TVA + 1 timbre = 1 191 TTC) :</p>
    <div class="table-wrap"><table><thead><tr><th>Compte</th><th>Libellé</th><th class="num">Débit</th><th class="num">Crédit</th></tr></thead><tbody>
      <tr><td class="mono">62600000</td><td>Charge : frais de télécommunications</td><td class="num">1 000,000</td><td></td></tr>
      <tr><td class="mono">43666000</td><td>TVA déductible (récupérable)</td><td class="num">190,000</td><td></td></tr>
      <tr><td class="mono">66540000</td><td>Droit de timbre</td><td class="num">1,000</td><td></td></tr>
      <tr><td class="mono">40110001</td><td>Dette envers le fournisseur (son compte à lui)</td><td></td><td class="num">1 191,000</td></tr>
    </tbody></table></div>
    <p style="margin-top:10px"><b>Paiement par banque</b> du fournisseur : débit 40110001 (la dette disparaît) / crédit 53210000 (l'argent sort de la banque).</p>
    <h2>Petit lexique</h2>
    <dl>
      <dt>Débit / Crédit</dt><dd>Les deux colonnes d'une écriture. Chaque opération est enregistrée deux fois : d'où vient l'argent et où il va.</dd>
      <dt>Journal</dt><dd>Classement des écritures : ACH (achats), VTE (ventes), BQ (banque), CAI (caisse), OD (opérations diverses).</dd>
      <dt>Plan comptable</dt><dd>La liste officielle des comptes (classe 2 immobilisations, 4 tiers, 5 trésorerie, 6 charges, 7 produits). Chaque fournisseur et chaque client a son propre compte (4011xxxx, 4111xxxx), créé automatiquement.</dd>
      <dt>Balance</dt><dd>Le total de chaque compte. Elle doit toujours être équilibrée.</dd>
      <dt>Grand livre</dt><dd>Le détail de tous les mouvements d'un compte.</dd>
      <dt>TVA collectée / déductible</dt><dd>La TVA facturée à vos clients (due à l'Etat) et celle payée à vos fournisseurs (récupérable).</dd>
      <dt>Immobilisation</dt><dd>Un bien durable (ordinateur, voiture, machine) : il n'est pas une charge de l'année mais un actif amorti sur plusieurs années.</dd>
      <dt>Retenue à la source</dt><dd>Part de certains paiements (honoraires, loyers, marchés…) retenue et versée directement à l'Etat.</dd>
    </dl>
    <p class="small muted">EasyCompta automatise la saisie. Les états de fin d'année (bilan, état de résultat, déclarations) restent à faire valider par un expert-comptable.</p>
  </div>`;
}

// --- Ouverture d'exercice (à-nouveaux) ------------------------------------------------

let yearImportNotes = null; // { companyId, year, html } : compte rendu du dernier import de balance
async function viewOuverture() {
  await loadPlan();
  const c = company();
  const [d, cl] = await Promise.all([
    api(`/companies/${c.id}/openings?year=${state.year}`),
    isClient() ? null : api(`/companies/${c.id}/closures`).catch(() => null),
  ]);
  if (cl) { c.closed_years = cl.closures.map((x) => x.year); renderSidebar(); }
  const closure = cl?.closures.find((x) => x.year === state.year);
  const closedHere = isClosedYear();
  const total = (k) => d.lines.reduce((s, l) => s + Number(l[k] || 0), 0);
  const years = yearOptions();
  const status = d.kind === 'manual'
    ? `<div class="alert info"><b>Balance d'ouverture saisie</b> par le cabinet pour ${state.year} (${d.lines.length} comptes). Elle n'est jamais modifiée automatiquement.
        <div class="row" style="margin-top:8px"><button class="small danger" id="an-delete">Supprimer et revenir au calcul automatique</button></div></div>`
    : d.kind === 'auto'
      ? `<div class="alert info"><b>À-nouveaux passés à la clôture de ${state.year - 1}</b> : soldes au 31/12/${state.year - 1} des comptes de bilan, et résultat ${state.year - 1} repris en 13. Ils ne changent plus tant que l'exercice ${state.year - 1} reste clôturé.</div>`
      : d.previous_entries
        ? `<div class="alert warn">Pas encore d'à-nouveaux pour ${state.year} : ils seront passés à la <b>clôture de l'exercice ${state.year - 1}</b>. Voici ce qui sera repris (soldes au 31/12/${state.year - 1}).
            <div class="row" style="margin-top:8px"><button class="primary small" id="an-prev">Aller à la clôture ${state.year - 1}</button></div></div>`
        : `<div class="alert warn"><b>Première année suivie dans EasyCompta ?</b> Importez ci-dessous la balance de clôture de chaque exercice de l'ancien logiciel, le plus ancien d'abord, puis clôturez-le : ses soldes passent alors en à-nouveaux de l'exercice suivant.</div>`;
  main().innerHTML = `
    <div class="page-head"><h1>Ouverture et clôture d'exercice</h1>
      <select id="an-year" style="width:auto">${years.map((y) => `<option ${y === state.year ? 'selected' : ''}>${y}</option>`).join('')}</select>
      <span class="spacer"></span>${d.lines.length && !d.preview ? '<button id="an-export">⬇ Exporter (Excel)</button>' : ''}</div>
    <p class="muted">À la <b>clôture</b> d'un exercice, les soldes des comptes de bilan (banque, caisse, clients, fournisseurs, TVA, capital, immobilisations…) sont repris au 1er janvier suivant : ce sont les <b>à-nouveaux</b> (journal AN). Les charges et produits repartent de zéro ; le résultat de l'année passe en capitaux propres.</p>
    ${status}
    ${cl ? `<div class="card closure-card ${closedHere ? 'is-closed' : ''}" style="margin-bottom:16px">
      <h2>${closedHere ? `🔒 Exercice ${state.year} clôturé` : `Clôture de l'exercice ${state.year}`}</h2>
      ${closedHere
        ? `<p class="small">Clôturé le ${fmtDateTime(closure.closed_at)}${closure.closed_by ? ` par ${esc(closure.closed_by)}` : ''}. Aucune écriture datée de ${state.year} ne peut plus être ajoutée, modifiée ni supprimée (saisie, documents scannés, imports), et ses à-nouveaux ne bougent plus. Lettrage et consultation restent possibles.</p>
           <div class="row"><a class="btn small ghost" href="#/ouverture" id="cl-next">Voir les à-nouveaux ${state.year + 1}</a>
             ${can('closure') ? `<button class="small" id="cl-reopen">🔓 Rouvrir l'exercice ${state.year}</button>` : ''}</div>`
        : `<p class="small muted">La clôture fige l'exercice : plus aucune écriture de ${state.year} ne peut être ajoutée, modifiée ni supprimée, et aucun document daté de ${state.year} n'est plus passé en écriture. Les soldes au 31/12/${state.year} sont repris aussitôt en <b>à-nouveaux ${state.year + 1}</b>. Toutes les écritures « À vérifier » de ${state.year} doivent être validées avant. L'exercice peut être rouvert si besoin.</p>
           ${can('closure') ? `<div class="row"><button class="primary" id="cl-close">🔒 Clôturer l'exercice ${state.year}</button></div>`
             : '<p class="small muted">🔐 La clôture est réservée aux utilisateurs qui en ont le droit : demandez-le à un administrateur du cabinet.</p>'}`}
      <div id="cl-result"></div>
    </div>` : ''}
    <div class="card" style="margin-bottom:16px">
      <h2>Balance de l'exercice ${state.year} (ancien logiciel)</h2>
      <p class="small muted">Importez la balance de <b>clôture ${state.year}</b> (au 31/12/${state.year}) de l'ancien logiciel : fichier Excel, CSV ou PDF avec <b>Compte</b>, <b>Intitulé</b> (facultatif), <b>Débit</b> et <b>Crédit</b> (ou <b>Solde</b>), ou le modèle au format écriture. EasyCompta passe une écriture <b>OD du 31/12/${state.year}</b> égale à « balance du fichier − soldes déjà dans EasyCompta » : bilan et résultat ${state.year} identiques au fichier, et <b>flux de trésorerie</b>, variations des capitaux propres, des immobilisations et des emprunts calculés. L'ouverture ${state.year + 1} se fait à la clôture de ${state.year}.</p>
      <p class="small muted"><b>Importez chaque exercice de l'ancien logiciel</b> (ex. 2023 et 2024, dans n'importe quel ordre) : le plus ancien part de zéro, ses flux de trésorerie ne sont donc pas significatifs ; ceux des exercices suivants sont exacts.</p>
      ${d.exercice ? `<div class="alert info"><b>Balance ${state.year} importée</b> : écriture BAL-${state.year} du 31/12/${state.year}, ${d.exercice.lines} comptes, ${money(d.exercice.total)} DT de mouvements. Un nouvel import la remplace.
        <div class="row" style="margin-top:8px"><a class="btn small ghost" href="#/journal">Voir dans le journal</a><button class="small danger" id="ex-delete">Supprimer</button></div></div>` : ''}
      <div class="row ${closedHere ? 'hidden' : ''}"><label class="btn ${d.exercice ? '' : 'primary'}" style="margin:0;${d.exercice ? '' : 'color:#fff'}">⬆ Importer la balance ${state.year}<input type="file" id="ex-file" accept=".xlsx,.xls,.xlsm,.csv,.txt,.pdf" class="hidden"></label>
        <button class="ghost small" id="ex-template">⬇ Modèle à remplir</button>
        <button class="ghost small" id="an-manual">＋ Saisir la balance d'ouverture à la main</button></div>
      <div id="ex-result">${yearImportNotes && yearImportNotes.companyId === c.id && yearImportNotes.year === state.year ? yearImportNotes.html : ''}</div>
    </div>
    <div class="card">
      <h2>${d.preview ? 'Aperçu des à-nouveaux' : `À-nouveaux ${state.year}`}</h2>
      <div class="table-wrap"><table>
        <thead><tr><th>Compte</th><th>Intitulé</th><th class="num">Débit</th><th class="num">Crédit</th></tr></thead>
        <tbody>${d.lines.map((l) => `<tr><td class="mono"><a href="#/ledger/${esc(l.account)}">${esc(l.account)}</a></td><td>${esc(accountLabelOf(l.account) || l.account_label)}${l.third_party && l.third_party !== l.account_label ? ` <span class="small muted">· ${esc(l.third_party)}</span>` : ''}</td>
          <td class="num">${Number(l.debit) ? money(l.debit) : ''}</td><td class="num">${Number(l.credit) ? money(l.credit) : ''}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">Aucun solde à reprendre.</td></tr>'}</tbody>
        ${d.lines.length ? `<tfoot><tr><td colspan="2">Total</td><td class="num">${money(total('debit'))}</td><td class="num">${money(total('credit'))}</td></tr></tfoot>` : ''}
      </table></div>
    </div>`;
  main().querySelector('#an-year').addEventListener('change', (e) => { setYear(Number(e.target.value)); viewOuverture(); });
  main().querySelector('#cl-next')?.addEventListener('click', (e) => { e.preventDefault(); setYear(state.year + 1, false); viewOuverture(); });
  main().querySelector('#cl-close')?.addEventListener('click', async (e) => {
    const y = state.year;
    if (!confirm(`Clôturer l'exercice ${y} ?\n\nPlus aucune écriture de ${y} ne pourra être ajoutée, modifiée ni supprimée, et les à-nouveaux ${y + 1} seront passés.`)) return;
    const btn = e.currentTarget;
    const box = main().querySelector('#cl-result');
    btn.disabled = true;
    const close = (force) => api(`/companies/${c.id}/closures/${y}`, { method: 'POST', body: { force } });
    try {
      let r;
      try { r = await close(false); } catch (err) {
        if (!err.data?.pending_documents || !confirm(`${err.message}\n\nClôturer quand même ?`)) throw err;
        r = await close(true);
      }
      c.closed_years = [...new Set([...(c.closed_years || []), y])];
      const an = r.opening?.skipped === 'manual'
        ? `la balance d'ouverture ${y + 1} saisie à la main est gardée telle quelle`
        : r.opening?.skipped ? `les à-nouveaux ${y + 1} n'ont pas été modifiés` : `à-nouveaux ${y + 1} passés (${r.opening?.lines || 0} comptes)`;
      toast(`Exercice ${y} clôturé : ${an}`);
      viewOuverture();
    } catch (err) {
      btn.disabled = false;
      box.innerHTML = `<div class="alert error" style="margin-top:10px">${esc(err.message)}${err.data?.drafts ? ' <a href="#/agent">Ouvrir « À vérifier »</a>' : ''}</div>`;
    }
  });
  main().querySelector('#cl-reopen')?.addEventListener('click', async () => {
    const y = state.year;
    if (!confirm(`Rouvrir l'exercice ${y} ?\n\nSes écritures redeviennent modifiables et les à-nouveaux ${y + 1} suivront de nouveau les changements.`)) return;
    try {
      await api(`/companies/${c.id}/closures/${y}`, { method: 'DELETE' });
      c.closed_years = (c.closed_years || []).filter((x) => x !== y);
      toast(`Exercice ${y} rouvert`);
      viewOuverture();
    } catch (err) { toast(err.message, 'error'); }
  });
  main().querySelector('#an-prev')?.addEventListener('click', () => { setYear(state.year - 1, false); viewOuverture(); });
  main().querySelector('#an-delete')?.addEventListener('click', async () => {
    if (!confirm(`Supprimer la balance d'ouverture ${state.year} saisie ?`)) return;
    await api(`/companies/${c.id}/openings/${state.year}/manual`, { method: 'DELETE' });
    toast('Balance d\'ouverture supprimée');
    viewOuverture();
  });
  main().querySelector('#ex-delete')?.addEventListener('click', async () => {
    if (!confirm(`Supprimer l'écriture BAL-${state.year} (balance de l'exercice ${state.year} importée) ?`)) return;
    await api(`/companies/${c.id}/openings/${state.year}/exercice`, { method: 'DELETE' });
    yearImportNotes = null;
    toast('Balance de l\'exercice supprimée');
    viewOuverture();
  });
  main().querySelector('#ex-file').addEventListener('change', (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    if (d.exercice && !confirm(`Remplacer la balance ${state.year} déjà importée ?`)) return;
    const y = state.year;
    openImportPreview({
      file, title: `Importer la balance ${y}`, base: `/companies/${c.id}/openings/${y}/exercice/preview`, view: balancePreviewHtml,
      submit: (p) => api(`/companies/${c.id}/openings/${y}/exercice`, { method: 'POST', body: { token: p.token } }),
      done: (r) => {
        toast(`Balance ${y} importée : ${r.lines} comptes mouvementés`);
        yearImportNotes = r.notes?.length ? {
          companyId: c.id, year: y,
          html: `<div class="alert info small" style="margin-top:10px"><b>À noter :</b><ul style="margin:6px 0 0 18px;padding:0">${r.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul></div>`,
        } : null;
        viewOuverture();
      },
    });
  });
  const anColumns = [{ header: 'Compte', type: 'code' }, { header: 'Intitulé', width: 40 }, { header: 'Débit', type: 'money' }, { header: 'Crédit', type: 'money' }];
  main().querySelector('#ex-template').addEventListener('click', (ev) => {
    // Modèle au format écriture comptable : une seule pièce, une ligne par compte.
    const y = state.year;
    const line = (account, label, debit, credit) => [1, `${y}-12-31`, 'BAL', `BALANCE ${y}`, account, label, debit, credit];
    downloadExcel(c.id, {
      filename: `modele-balance-${y}`, title: `Balance de clôture ${y} (modèle)`,
      subtitle: `Soldes au 31/12/${y}, classes 1 à 7 · remplacez les exemples par vos soldes · total débit = total crédit`,
      columns: [{ header: 'N° pièce comptable', type: 'int' }, { header: 'Date pièce comptable', type: 'date' }, 'Journal', { header: 'Libellé', width: 18 },
        { header: 'N° compte', type: 'code' }, { header: 'Libellé compte', width: 36 }, { header: 'Débit', type: 'money' }, { header: 'Crédit', type: 'money' }],
      rows: [
        line('10100000', 'Capital social', null, 10000),
        line('53210000', 'Banque', 12000, null),
        line('40110001', 'Fournisseur X', null, 2000),
        line('60600000', 'Achats non stockés', 3000, null),
        line('70600000', 'Prestations de services', null, 3000),
      ],
      totals: 'Total', filter: false,
    }, ev.currentTarget);
  });
  main().querySelector('#an-manual').addEventListener('click', () => openEntryModal(null, viewOuverture, {
    journal: 'AN', entry_date: `${state.year}-01-01`, label: `Balance d'ouverture ${state.year}`, piece_ref: `AN-${state.year}`,
  }));
  main().querySelector('#an-export')?.addEventListener('click', (ev) => {
    downloadExcel(c.id, {
      filename: `a-nouveaux-${c.name}-${state.year}`, title: `Balance d'ouverture (à-nouveaux) ${state.year}`, subtitle: `Soldes au 01/01/${state.year} · montants en dinars`,
      columns: anColumns,
      rows: d.lines.map((l) => [l.account, accountLabelOf(l.account) || l.account_label, Number(l.debit) || null, Number(l.credit) || null]),
      totals: `Total (${d.lines.length} comptes)`,
    }, ev.currentTarget);
  });
}

// --- Graphique et contrôles (tableau de bord) ------------------------------------

function barChart(months) {
  const data = Array.from({ length: 12 }, (_, i) => {
    const m = months.find((x) => Number(x.month) === i + 1) || {};
    return { p: Number(m.produits || 0), c: Number(m.charges || 0) };
  });
  const values = data.flatMap((d) => [d.p, d.c]);
  if (values.every((v) => v === 0)) {
    return `<div class="empty-chart">${icon('etats')}Aucune activité enregistrée pour cet exercice.</div>`;
  }
  const min = Math.min(0, ...values);
  const max = Math.max(0, ...values);
  const height = (n) => 100 * n / (max - min);
  const names = ['Jan', 'Fév', 'Mar', 'Avr', 'Mai', 'Juin', 'Juil', 'Août', 'Sep', 'Oct', 'Nov', 'Déc'];
  const axis = new Intl.NumberFormat('fr-FR', { notation: 'compact', maximumFractionDigits: 2 });
  const ticks = Array.from({ length: 5 }, (_, i) => `<span style="bottom:${i * 25}%">${axis.format(min + (max - min) * i / 4)}</span>`);
  const bar = (n) => `<i style="height:${height(Math.abs(n))}%;bottom:${height(Math.min(n, 0) - min)}%"></i>`;
  return `<div class="monthly-chart">
    <div class="axis">${ticks.join('')}</div>
    <div class="series" style="--zero:${height(-min)}%">
      ${data.map(({p, c}, i) => `<div class="month" tabindex="0">
        ${bar(p)}${bar(c)}<span>${names[i]}</span>
        <div class="month-detail">${names[i]} · CA ${money(p)} DT<br>Charges ${money(c)} DT</div>
      </div>`).join('')}
    </div>
  </div>`;
}

const CHECK_ICON = { error: '⛔', warn: '⚠️', info: 'ℹ️', ok: '✅' };
function checkItem(k) {
  return `<li class="check ${k.level}"><span>${CHECK_ICON[k.level]}</span><div><b>${esc(k.title)}</b><div class="small muted">${esc(k.detail)}</div></div>${k.link ? `<a class="btn small" href="${k.link}">Voir</a>` : ''}</li>`;
}

function yearSelect(id, value) {
  return `<select id="${id}" style="width:auto">${yearOptions().map((v) => `<option ${v === value ? 'selected' : ''}>${v}</option>`).join('')}</select>`;
}

// --- Contrôles -------------------------------------------------------------------

async function viewControles() {
  const { checks } = await api(`/companies/${company().id}/controles?year=${state.year}`);
  main().innerHTML = `
    <div class="page-head"><h1>Contrôles automatiques</h1>${yearSelect('ctrl-year', state.year)}</div>
    <p class="muted">EasyCompta vérifie le dossier à chaque document : doublons, comptes qui ne devraient pas avoir ce solde, relevés manquants, factures impayées… Corrigez ce qui est signalé en rouge en priorité.</p>
    <div class="card"><ul class="checks">${checks.map(checkItem).join('')}</ul></div>`;
  main().querySelector('#ctrl-year').addEventListener('change', (e) => { setYear(Number(e.target.value)); viewControles(); });
}

// --- Échéancier & lettrage ---------------------------------------------------------

// --- Configuration DM : comptes repris par chaque rubrique, pour ce client (tous les mois) ---
// Intitulés des comptes saisis dans la configuration DM (préfixes, « -compte » = exclu).
function cfgAccountNames(value) {
  const all = state.accountList || [];
  return value.split(/[\s,;]+/).filter(Boolean).map((tok) => {
    const ex = tok.startsWith('-');
    const code = tok.replace(/^-/, '');
    const under = all.filter((a) => a.code.startsWith(code));
    const exact = all.find((a) => a.code === code);
    const name = exact ? exact.label : accountLabelOf(code);
    const more = !exact && under.length ? ` (${under.length} compte${under.length > 1 ? 's' : ''})` : '';
    const missing = !/^\d+$/.test(code) || (!exact && !under.length);
    return `<span class="cfg-acc${ex ? ' ex' : ''}${missing ? ' missing' : ''}" title="${esc(under.slice(0, 15).map((a) => `${a.code} ${a.label}`).join('\n'))}"><b class="mono">${ex ? '−' : ''}${esc(code)}</b> ${missing ? `⚠ absent du plan comptable${/^\d+$/.test(code) ? ` <button type="button" class="link cfg-new" data-code="${esc(code)}" title="Créer ce compte dans le plan comptable du client">＋ Créer le compte</button>` : ''}` : esc(name) + more}${ex ? ' <i>exclu</i>' : ''}</span>`;
  }).join('');
}

// Calcul personnalisé d'une rubrique : chaque compte (préfixe) retenu à un pourcentage.
function persoEditor(amount, base, weights) {
  const part = (kind, title, spec) => {
    const accs = spec.filter((p) => !p.startsWith('-'));
    if (!accs.length) return '';
    const w = weights?.[kind] || {};
    const rows = accs.map((p) => `<label class="perso-term"><span class="mono">${esc(p)}</span><span class="small muted perso-lbl">${esc(accountLabelOf(p) || '')}</span>
      <span class="perso-x">×</span><input class="perso-pct" type="number" step="0.01" min="-1000" max="1000" data-kind="${kind}" data-acc="${esc(p)}" value="${w[p] ?? 100}" aria-label="Pourcentage du compte ${esc(p)}"><span>%</span></label>`).join('');
    const formula = accs.map((p, i) => { const v = Number(w[p] ?? 100); return `${i ? (v < 0 ? ' − ' : ' + ') : v < 0 ? '− ' : ''}${esc(p)} × ${String(Math.abs(v)).replace('.', ',')} %`; }).join('');
    return `<div class="perso-part"><div class="small" style="font-weight:600">${title}</div><div class="perso-terms">${rows}</div><div class="small muted perso-formula">= ${formula}</div></div>`;
  };
  const html = part('amount', 'Montant', amount) + part('base', 'Base', base);
  return html || '<span class="small muted">Saisissez d\'abord les comptes de la rubrique : un pourcentage sera proposé pour chacun.</span>';
}

async function viewDeclarationConfig() {
  const c = company();
  const [cfg] = await Promise.all([api(`/companies/${c.id}/declaration-config`), loadPlan()]);
  const others = state.companies.filter((x) => x.id !== c.id && x.role !== 'client');
  const list = (v) => v.split(/[\s,;]+/).map((t) => t.trim()).filter(Boolean);
  const used = (x) => x.custom || x.amount.length || x.base.length;
  const row = (x) => `<tr data-id="${x.id}" class="${used(x) ? '' : 'cfg-empty'}">
      <td class="muted">${esc(x.n)}</td>
      <td>${esc(x.fr)}<div class="small muted" dir="rtl" lang="ar">${esc(x.ar)}</div></td>
      <td><input class="mono c-amount c-accs" value="${esc(x.amount.join(', '))}" placeholder="aucun compte" aria-label="Comptes du montant"><div class="cfg-names">${cfgAccountNames(x.amount.join(','))}</div></td>
      <td><input class="mono c-base c-accs" value="${esc(x.base.join(', '))}" placeholder="—" aria-label="Comptes de la base"><div class="cfg-names">${cfgAccountNames(x.base.join(','))}</div></td>
      <td><select class="c-calc" aria-label="Calcul"><option value="comptes"${x.calc === 'comptes' ? ' selected' : ''}>Lu sur les comptes</option><option value="taux"${x.calc === 'taux' ? ' selected' : ''}>Base × taux</option><option value="perso"${x.calc === 'perso' ? ' selected' : ''}>Personnalisé (comptes × %)</option></select></td>
      <td><input class="c-rate" type="number" step="0.001" min="0" max="${x.perUnit ? 100000 : 100}" value="${x.rate ?? ''}" aria-label="${x.perUnit ? `Taux en DT par ${esc(x.unit)}` : 'Taux %'}">${x.perUnit ? `<div class="small muted">DT / ${esc(x.unit)}</div>` : ''}</td>
      <td class="c-state">${x.custom ? '<span class="badge review">modifiée</span> <button class="ghost small c-reset" title="Revenir aux comptes par défaut">↺ Défaut</button>' : '<span class="small muted">par défaut</span>'}</td>
    </tr>
    <tr class="cfg-perso${used(x) ? '' : ' cfg-empty'}" data-for="${x.id}"${x.calc === 'perso' ? '' : ' hidden'}><td></td><td colspan="6" class="cfg-perso-cell">${persoEditor(x.amount, x.base, x.weights)}</td></tr>`;
  const sections = cfg.sections.map((sec) => {
    const rows = cfg.rubriques.filter((x) => x.section === sec.id);
    if (!rows.length) return '';
    // Section sans aucun compte affecté : toutes ses rubriques sont affichées d'office.
    const empty = rows.filter((x) => !used(x)).length;
    return `<div class="card decl-anchor${empty === rows.length ? ' open-all' : ''}" id="cfg-sec-${sec.id}">
      <div class="row"><h3 style="margin:0">${esc(sec.fr)}</h3><span class="small muted" dir="rtl" lang="ar">${esc(sec.ar)}</span><span class="spacer"></span>
        ${empty && empty < rows.length ? `<button class="ghost small cfg-open-all" type="button">＋ ${empty} rubrique(s) sans compte</button>` : ''}</div>
      <div class="table-wrap"><table class="decl-table cfg-table">
        <thead><tr><th>N°</th><th>Rubrique</th><th>Comptes du montant</th><th>Comptes de la base</th><th>Calcul</th><th>Taux</th><th></th></tr></thead>
        <tbody>${rows.map(row).join('')}</tbody></table></div></div>`;
  }).join('');
  const nCustom = cfg.rubriques.filter((x) => x.custom).length;
  main().innerHTML = `
    <div class="decl-sticky no-print">
      <div class="page-head"><a class="btn small" href="#/declaration">← Déclaration</a><h1>⚙ Configuration DM</h1>
        <span class="cfg-dirty small" hidden>● Modifications non enregistrées</span>
        <span class="spacer"></span>
        <button class="small" id="cfg-newacc" title="Ajouter un compte au plan comptable de ce client">＋ Nouveau compte</button>
        ${others.length ? '<button class="small" id="cfg-copy">📋 Dupliquer vers d\'autres clients</button>' : ''}
        <button class="small primary" id="cfg-save">💾 Enregistrer la configuration</button>
      </div>
      <nav class="tabs etat-tabs decl-nav" aria-label="Sections">${cfg.sections.filter((sec) => cfg.rubriques.some((x) => x.section === sec.id)).map((sec, i) => `<button data-go="cfg-sec-${sec.id}" class="${i === 0 ? 'active' : ''}">${esc(DECL_NAV[sec.id] || sec.fr)}</button>`).join('')}</nav>
    </div>
    <div class="card">
      <h2 style="margin:0 0 4px">${esc(c.name)}</h2>
      <p class="small muted" style="margin:0">Chaque rubrique de la déclaration mensuelle reprend ces comptes. La configuration est <b>enregistrée pour ce client</b> et sert à toutes ses déclarations, tous les mois, tant que vous ne la changez pas.
        ${nCustom ? `${nCustom} rubrique(s) modifiée(s)` : 'Configuration par défaut'}${cfg.saved_at ? ` · enregistrée le ${new Date(cfg.saved_at).toLocaleString('fr-FR')}` : ''}.</p>
      <p class="small muted" style="margin:6px 0 0">Préfixes de comptes séparés par des virgules (ex. <span class="mono">4321, 4323</span>) ; « <span class="mono">-436712</span> » exclut un compte. Dès le premier chiffre ou la première lettre, les comptes du plan comptable sont proposés ; leur intitulé s'affiche sous la saisie. « Base × taux » calcule le montant à partir de la base ; « Personnalisé » retient chaque compte à un pourcentage choisi (ex. 4366 × 50 %, négatif pour déduire).</p>
      <label class="small decl-all"><input type="checkbox" id="cfg-all" ${declAll ? 'checked' : ''}> Afficher aussi les rubriques sans compte</label>
    </div>
    <div class="cfg-wrap${declAll ? ' show-all' : ''}">${sections}</div>`;

  const q = (sel) => main().querySelector(sel);
  let dirty = false;
  const markDirty = () => { dirty = true; q('.cfg-dirty').hidden = false; };
  main().querySelectorAll('.cfg-table input, .cfg-table select').forEach((el) => el.addEventListener('input', markDirty));
  // Calcul personnalisé : un pourcentage par compte de la rubrique, recalculé quand les comptes changent.
  const persoRow = (tr) => main().querySelector(`tr.cfg-perso[data-for="${tr.dataset.id}"]`);
  const persoWeights = (tr) => {
    const w = { amount: {}, base: {} };
    persoRow(tr).querySelectorAll('.perso-pct').forEach((i) => { w[i.dataset.kind][i.dataset.acc] = i.value; });
    return w;
  };
  const refreshPerso = (tr, force = false) => {
    const p = persoRow(tr);
    p.hidden = tr.querySelector('.c-calc').value !== 'perso';
    if (p.hidden) return;
    const amount = list(tr.querySelector('.c-amount').value);
    const base = list(tr.querySelector('.c-base').value);
    const key = JSON.stringify([amount, base]);
    if (!force && p.dataset.key === key) return; // mêmes comptes : on garde la saisie en cours
    p.dataset.key = key;
    p.querySelector('.cfg-perso-cell').innerHTML = persoEditor(amount, base, persoWeights(tr));
  };
  main().querySelectorAll('.cfg-table tr[data-id]').forEach((tr) => {
    tr.querySelector('.c-calc').addEventListener('change', () => refreshPerso(tr));
    tr.querySelectorAll('.c-accs').forEach((inp) => inp.addEventListener('input', () => refreshPerso(tr)));
  });
  q('.cfg-wrap').addEventListener('input', (e) => {
    if (!e.target.classList.contains('perso-pct')) return;
    markDirty();
    const cell = e.target.closest('.perso-part');
    const terms = [...cell.querySelectorAll('.perso-pct')];
    cell.querySelector('.perso-formula').textContent = `= ${terms.map((t, i) => { const v = Number(t.value || 0); return `${i ? (v < 0 ? ' − ' : ' + ') : v < 0 ? '− ' : ''}${t.dataset.acc} × ${String(Math.abs(v)).replace('.', ',')} %`; }).join('')}`;
  });
  // Comptes : intitulé du plan comptable sous la saisie, suggestions dès le 1er caractère.
  const showNames = (inp) => { inp.nextElementSibling.innerHTML = cfgAccountNames(inp.value); };
  main().querySelectorAll('.c-accs').forEach((inp) => {
    inp.addEventListener('input', () => showNames(inp));
    bindAccountRevert(inp);
    inp.addEventListener('focus', () => autocomplete(inp, { source: () => accountItems(false), minChars: 1, multi: true }), { once: true });
  });
  // Compte absent du plan comptable : création sur place (numéro + intitulé), sans quitter la page.
  const newAccount = (code = '') => {
    const m = openModal('＋ Nouveau compte', `<div class="modal-pad">
      <p class="small muted" style="margin-top:0">Le compte est ajouté au plan comptable de <b>${esc(c.name)}</b>.</p>
      <div class="field"><label for="na-code">Numéro</label><input id="na-code" class="mono" inputmode="numeric" value="${esc(code)}" placeholder="ex. 43671000"></div>
      <div class="field"><label for="na-label">Intitulé</label><input id="na-label" placeholder="ex. TVA due"></div>
      <div class="field"><label for="na-nature">Type</label><select id="na-nature"><option value="C">Détail</option><option value="R">Regroupement</option></select></div>
      <div class="small muted" id="na-hint"></div>
      <div class="row" style="margin-top:14px"><span class="spacer"></span><button class="ghost" data-close>Annuler</button><button class="primary" id="na-go">Créer le compte</button></div></div>`, { width: 480 });
    const el = m.el;
    const codeIn = el.querySelector('#na-code');
    const hint = () => {
      const v = codeIn.value.trim();
      const parent = v ? accountLabelOf(v.slice(0, -1)) : '';
      el.querySelector('#na-hint').textContent = state.plan?.accounts?.[v] ? `Le compte ${v} existe déjà.` : parent ? `Rattaché à : ${parent}` : '';
    };
    codeIn.addEventListener('input', hint);
    hint();
    (code ? el.querySelector('#na-label') : codeIn).focus();
    el.querySelector('#na-go').addEventListener('click', async () => {
      try {
        const body = { code: codeIn.value.trim(), label: el.querySelector('#na-label').value, nature: el.querySelector('#na-nature').value };
        await api(`/companies/${c.id}/accounts`, { method: 'POST', body });
        await loadPlan(true);
        m.close();
        toast(`Compte ${body.code} ajouté au plan comptable`);
        main().querySelectorAll('.c-accs').forEach(showNames);
      } catch (e) { toast(e.message, 'error'); }
    });
    el.querySelector('#na-label').addEventListener('keydown', (e) => { if (e.key === 'Enter') el.querySelector('#na-go').click(); });
  };
  q('#cfg-newacc').addEventListener('click', () => newAccount());
  q('.cfg-wrap').addEventListener('click', (e) => { const b = e.target.closest('.cfg-new'); if (b) newAccount(b.dataset.code); });
  main().querySelectorAll('.cfg-open-all').forEach((b) => b.addEventListener('click', () => {
    const card = b.closest('.card');
    card.classList.toggle('open-all');
    b.textContent = card.classList.contains('open-all') ? '− Masquer les rubriques sans compte' : b.dataset.label || b.textContent;
  }));
  main().querySelectorAll('.cfg-open-all').forEach((b) => { b.dataset.label = b.textContent; });
  q('#cfg-all').addEventListener('change', (e) => { declAll = e.target.checked; q('.cfg-wrap').classList.toggle('show-all', declAll); });
  main().querySelectorAll('.c-reset').forEach((b) => b.addEventListener('click', () => {
    const tr = b.closest('tr');
    const def = cfg.rubriques.find((x) => x.id === tr.dataset.id).default;
    tr.querySelector('.c-amount').value = def.amount.join(', ');
    tr.querySelector('.c-base').value = def.base.join(', ');
    tr.querySelectorAll('.c-accs').forEach(showNames);
    tr.querySelector('.c-calc').value = def.calc;
    tr.querySelector('.c-rate').value = def.rate ?? '';
    persoRow(tr).querySelector('.cfg-perso-cell').innerHTML = persoEditor(def.amount, def.base, null);
    refreshPerso(tr, true);
    tr.querySelector('.c-state').innerHTML = '<span class="small muted">par défaut (à enregistrer)</span>';
    markDirty();
  }));
  const navBtns = [...main().querySelectorAll('[data-go]')];
  main().style.setProperty('--decl-bar', `${q('.decl-sticky').offsetHeight}px`);
  navBtns.forEach((b) => b.addEventListener('click', () => {
    navBtns.forEach((x) => x.classList.toggle('active', x === b));
    q(`#${b.dataset.go}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }));
  const save = async () => {
    const rubriques = {};
    main().querySelectorAll('.cfg-table tr[data-id]').forEach((tr) => {
      rubriques[tr.dataset.id] = {
        amount: list(tr.querySelector('.c-amount').value), base: list(tr.querySelector('.c-base').value),
        calc: tr.querySelector('.c-calc').value, rate: tr.querySelector('.c-rate').value,
      };
      if (rubriques[tr.dataset.id].calc === 'perso') rubriques[tr.dataset.id].weights = persoWeights(tr);
    });
    await api(`/companies/${c.id}/declaration-config`, { method: 'PUT', body: { rubriques } });
  };
  q('#cfg-save').addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    try { await save(); toast(`Configuration DM enregistrée pour ${c.name}`); viewDeclarationConfig(); } catch (e) { toast(e.message, 'error'); btn.disabled = false; }
  });
  q('#cfg-copy')?.addEventListener('click', () => {
    const m = openModal('Dupliquer la configuration DM', `<div class="modal-pad">
      <p class="small muted" style="margin-top:0">La configuration de <b>${esc(c.name)}</b> remplace celle des clients cochés.${dirty ? ' Vos modifications en cours seront d\'abord enregistrées.' : ''}</p>
      <div class="row" style="gap:8px;margin-bottom:8px"><input type="search" id="cp-q" placeholder="Rechercher un client…" style="flex:1"><button class="small ghost" id="cp-all">Tout cocher</button></div>
      <div class="cp-list">${others.map((o) => `<label class="cp-item"><input type="checkbox" value="${o.id}"> <span>${esc(o.name)}</span>${o.matricule_fiscal ? ` <span class="small muted">${esc(o.matricule_fiscal)}</span>` : ''}</label>`).join('')}</div>
      <div class="row" style="margin-top:14px"><span class="small muted" id="cp-n">0 client coché</span><span class="spacer"></span><button class="ghost" data-close>Annuler</button><button class="primary" id="cp-go" disabled>Copier la configuration</button></div></div>`, { width: 560 });
    const el = m.el;
    const boxes = [...el.querySelectorAll('.cp-item input')];
    const count = () => {
      const n = boxes.filter((b) => b.checked).length;
      el.querySelector('#cp-n').textContent = `${n} client${n > 1 ? 's' : ''} coché${n > 1 ? 's' : ''}`;
      el.querySelector('#cp-go').disabled = !n;
    };
    boxes.forEach((b) => b.addEventListener('change', count));
    el.querySelector('#cp-q').addEventListener('input', (e) => {
      const t = e.target.value.trim().toLowerCase();
      el.querySelectorAll('.cp-item').forEach((it) => { it.hidden = Boolean(t) && !it.textContent.toLowerCase().includes(t); });
    });
    el.querySelector('#cp-all').addEventListener('click', () => { const vis = boxes.filter((b) => !b.closest('.cp-item').hidden); const all = vis.every((b) => b.checked); vis.forEach((b) => { b.checked = !all; }); count(); });
    el.querySelector('#cp-go').addEventListener('click', async (ev) => {
      const to = boxes.filter((b) => b.checked).map((b) => Number(b.value));
      if (!confirm(`Remplacer la configuration DM de ${to.length} client(s) par celle de ${c.name} ?`)) return;
      ev.currentTarget.disabled = true;
      try {
        if (dirty) await save();
        const r = await api(`/companies/${c.id}/declaration-config/copy`, { method: 'POST', body: { to } });
        m.close();
        toast(`Configuration copiée vers ${r.companies} client(s)`);
        if (dirty) viewDeclarationConfig();
      } catch (e) { toast(e.message, 'error'); ev.currentTarget.disabled = false; }
    });
  });
}

const echFilter = { from: '', to: '', piece: '', tiers: '' };
let echTab = 'encaisser';
const echOpen = new Set(); // groupes dépliés (tiers, lettrages)

async function viewEcheancier() {
  const c = company();
  await loadPlan();
  const [{ items }, { lines }] = await Promise.all([api(`/companies/${c.id}/echeancier`), api(`/companies/${c.id}/lettrage`)]);
  const tiersOf = (l) => l.third_party || l.partner || state.plan?.accounts?.[l.account] || l.account_label || accountLabelOf(l.account) || '';
  // Filtres : période, pièce, tiers (nom ou compte).
  const has = (v, t) => String(v || '').toLowerCase().includes(t);
  const keep = (date, piece, tiers, account) => {
    const f = echFilter;
    if (f.from && date < f.from) return false;
    if (f.to && date > f.to) return false;
    if (f.piece && !has(piece, f.piece.trim().toLowerCase())) return false;
    if (f.tiers) { const t = f.tiers.trim().toLowerCase(); if (!has(tiers, t) && !has(account, t)) return false; }
    return true;
  };
  const echActive = () => Object.values(echFilter).some(Boolean);
  const shownItems = () => items.filter((i) => keep(i.date, i.piece_ref, i.partner, i.account));
  const groups = {};
  for (const l of lines) if (l.lettrage) (groups[l.lettrage] ||= []).push(l);
  const shownGroups = () => Object.entries(groups).filter(([, ls]) => ls.some((l) => keep(l.date, l.piece_ref, tiersOf(l), l.account)));
  const sumOf = (list, f) => list.reduce((t, x) => t + Number(x[f] || 0), 0);
  const caret = (key) => `<span class="ech-caret">${echOpen.has(key) ? '▾' : '▸'}</span>`;
  const empty = (msg) => `<p class="muted" style="padding:14px 4px;margin:0">${echActive() ? 'Rien pour ces filtres.' : msg}</p>`;

  // --- Échéancier (à encaisser / à payer) : une ligne par tiers, ses factures dépliables.
  const dueTab = (type) => {
    const list = shownItems().filter((i) => i.type === type);
    if (!list.length) return empty(type === 'a_encaisser' ? 'Aucune facture client en attente.' : 'Aucune facture fournisseur en attente.');
    const byTiers = new Map();
    for (const i of list) { const k = `${type}|${i.account}|${i.partner}`; (byTiers.get(k) || byTiers.set(k, []).get(k)).push(i); }
    const rows = [...byTiers.entries()].sort((a, b) => sumOf(b[1], 'amount') - sumOf(a[1], 'amount')).map(([k, inv]) => {
      const late = inv.filter((i) => i.late);
      const open = echOpen.has(k) || Boolean(echFilter.tiers);
      return `<tr class="ech-tiers" data-toggle="${esc(k)}"><td>${open ? '<span class="ech-caret">▾</span>' : caret(k)} <b>${esc(inv[0].partner || '—')}</b> <span class="small muted mono">${esc(inv[0].account || '')}</span></td>
          <td class="num">${inv.length}</td><td class="num">${money(sumOf(inv, 'total'))}</td><td class="num">${sumOf(inv, 'paid') ? money(sumOf(inv, 'paid')) : ''}</td>
          <td class="num"><b>${money(sumOf(inv, 'amount'))}</b></td><td>${late.length ? `<span class="badge error">${money(sumOf(late, 'amount'))} en retard</span>` : ''}</td></tr>
        ${open ? inv.map((i) => `<tr class="ech-sub"><td>${i.document_id ? `<a href="#/documents/${i.document_id}">${esc(i.piece_ref || 'pièce')}</a>` : esc(i.piece_ref || '—')} <span class="small muted">· ${fmtDate(i.date)} · échéance ${fmtDate(i.due_date)}</span>${i.withholding ? ' <span class="badge review">retenue à la source</span>' : i.partial ? ' <span class="badge review">réglée en partie</span>' : ''}</td>
          <td></td><td class="num">${money(i.total)}</td><td class="num">${Number(i.paid) ? money(i.paid) : ''}</td><td class="num">${money(i.amount)}</td><td>${i.late ? `<span class="badge error">${i.days_late} j</span>` : ''}</td></tr>`).join('') : ''}`;
    }).join('');
    return `<div class="table-wrap"><table class="ech-table"><thead><tr><th>Tiers <span class="small muted">(cliquez pour voir ses factures)</span></th><th class="num">Factures</th><th class="num">Montant</th><th class="num">Réglé</th><th class="num">Reste dû</th><th>Retard</th></tr></thead>
      <tbody>${rows}</tbody><tfoot><tr><td>Total</td><td class="num">${list.length}</td><td class="num">${money(sumOf(list, 'total'))}</td><td class="num">${money(sumOf(list, 'paid'))}</td><td class="num">${money(sumOf(list, 'amount'))}</td><td></td></tr></tfoot></table></div>`;
  };

  // --- Par compte de tiers : solde, part lettrée, lignes avec leur lettre.
  const accountsTab = () => {
    const byAcc = new Map();
    for (const l of lines) if (keep(l.date, l.piece_ref, tiersOf(l), l.account)) (byAcc.get(l.account) || byAcc.set(l.account, []).get(l.account)).push(l);
    if (!byAcc.size) return empty('Aucune ligne sur les comptes de tiers.');
    const rows = [...byAcc.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([acc, ls]) => {
      const k = `acc|${acc}`;
      const d = sumOf(ls, 'debit'), cr = sumOf(ls, 'credit');
      const done = ls.filter((l) => l.lettrage && !l.lettre_partiel).length;
      const pct = Math.round((done / ls.length) * 100);
      const names = [...new Set(ls.map(tiersOf).filter(Boolean))];
      return `<tr class="ech-tiers" data-toggle="${esc(k)}"><td>${caret(k)} <span class="mono">${esc(acc)}</span></td><td>${esc(names[0] || accountLabelOf(acc))}${names.length > 1 ? ` <span class="small muted">+${names.length - 1}</span>` : ''}</td>
          <td class="num">${money(d)}</td><td class="num">${money(cr)}</td><td class="num"><b>${money(Math.abs(d - cr))}</b> <span class="small muted">${d > cr ? 'D' : d < cr ? 'C' : ''}</span></td>
          <td><div class="ech-bar" title="${done} ligne(s) lettrée(s) sur ${ls.length}"><span style="width:${pct}%"></span></div><span class="small muted">${done}/${ls.length}</span></td>
          <td><a class="small" href="#/ledger/${encodeURIComponent(acc)}" title="Lettrer à la main dans le grand livre">Grand livre →</a></td></tr>
        ${echOpen.has(k) ? ls.slice().sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id).map((l) => `<tr class="ech-sub"><td>${fmtDate(l.date)}</td><td>${esc(l.label)}${l.piece_ref ? ` <span class="small muted">· ${esc(l.piece_ref)}</span>` : ''}</td>
          <td class="num">${Number(l.debit) ? money(l.debit) : ''}</td><td class="num">${Number(l.credit) ? money(l.credit) : ''}</td>
          <td class="num">${l.lettrage ? `<b class="lettre mono${l.lettre_partiel ? ' partial' : ''}" title="${l.lettre_partiel ? 'Lettrage partiel' : 'Lettré'}">${esc(l.lettre)}</b>` : '<span class="small muted">non lettrée</span>'}</td><td colspan="2"></td></tr>`).join('') : ''}`;
    }).join('');
    return `<div class="table-wrap"><table class="ech-table"><thead><tr><th>Compte</th><th>Tiers</th><th class="num">Débit</th><th class="num">Crédit</th><th class="num">Solde</th><th>Lettré</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`;
  };

  // --- Rapprochements : une ligne par lettre (compte, tiers, période, montants, statut).
  const lettersTab = () => {
    const list = shownGroups().sort((a, b) => a[1][0].account.localeCompare(b[1][0].account) || String(a[1][0].lettre).length - String(b[1][0].lettre).length || String(a[1][0].lettre).localeCompare(String(b[1][0].lettre)));
    if (!list.length) return empty('Aucun rapprochement pour l\'instant.');
    const rows = list.map(([code, ls]) => {
      const k = `let|${code}`;
      const first = ls[0];
      const d = sumOf(ls, 'debit'), cr = sumOf(ls, 'credit');
      const dates = ls.map((l) => l.date).sort();
      const partial = first.lettre_partiel;
      return `<tr class="ech-tiers" data-toggle="${esc(k)}"><td>${caret(k)} <b class="lettre mono${partial ? ' partial' : ''}">${esc(first.lettre || code)}</b></td>
          <td><span class="mono small">${esc(first.account)}</span> ${esc(tiersOf(first))}</td><td class="small">${fmtDate(dates[0])}${dates.length > 1 && dates.at(-1) !== dates[0] ? ` → ${fmtDate(dates.at(-1))}` : ''}</td>
          <td class="num">${ls.length}</td><td class="num">${money(d)}</td><td class="num">${money(cr)}</td>
          <td>${partial ? `<span class="badge review">partiel · reste ${money(Math.abs(d - cr))}</span>` : '<span class="badge done">soldé</span>'}</td>
          <td>${!code.startsWith('F') ? `<button class="ghost small" data-unletter="${esc(code)}" title="Les lignes redeviennent non lettrées">Défaire</button>` : '<span class="small muted" title="Lettrage partiel automatique, recalculé à chaque règlement">auto</span>'}</td></tr>
        ${echOpen.has(k) ? ls.map((l) => `<tr class="ech-sub"><td></td><td>${esc(l.label)}${l.piece_ref ? ` <span class="small muted">· ${esc(l.piece_ref)}</span>` : ''}</td><td class="small">${fmtDate(l.date)} ${l.journal}</td><td></td>
          <td class="num">${Number(l.debit) ? money(l.debit) : ''}</td><td class="num">${Number(l.credit) ? money(l.credit) : ''}</td><td colspan="2"></td></tr>`).join('') : ''}`;
    }).join('');
    return `<div class="table-wrap"><table class="ech-table"><thead><tr><th>Lettre</th><th>Compte · tiers</th><th>Période</th><th class="num">Lignes</th><th class="num">Débit</th><th class="num">Crédit</th><th>Statut</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`;
  };

  const TABS = [['encaisser', 'À encaisser (clients)'], ['payer', 'À payer (fournisseurs)'], ['comptes', 'Par compte de tiers'], ['lettres', 'Rapprochements']];
  main().innerHTML = `
    <div class="page-head"><h1>Échéancier & lettrage</h1><span class="spacer"></span><button id="ech-export">⬇ Exporter (Excel)</button><button class="primary" id="auto-lettrage">↻ Lettrage automatique</button></div>
    <div class="kpis" id="ech-kpis"></div>
    <div class="card ech-filters"><div class="filters">
      <div><label for="ech-from">Du</label><input type="date" id="ech-from" value="${esc(echFilter.from)}"></div>
      <div><label for="ech-to">Au</label><input type="date" id="ech-to" value="${esc(echFilter.to)}"></div>
      <div><label for="ech-piece">Pièce</label><input type="search" id="ech-piece" placeholder="N° de pièce ou réf." value="${esc(echFilter.piece)}"></div>
      <div><label for="ech-tiers">Tiers</label><input type="search" id="ech-tiers" placeholder="Nom ou compte (2 lettres)" value="${esc(echFilter.tiers)}"></div>
      <div><button class="small ghost" id="ech-clear" ${echActive() ? '' : 'hidden'}>✕ Effacer les filtres</button></div>
    </div></div>
    <nav class="tabs ech-tabs" aria-label="Vues">${TABS.map(([k, l]) => `<button data-tab="${k}" class="${echTab === k ? 'active' : ''}">${l} <span class="count-chip" data-n="${k}"></span></button>`).join('')}</nav>
    <div class="card ech-body" id="ech-body"></div>
    <p class="small muted">Les lignes rapprochées portent la même lettre (A, B…) ici, dans le grand livre et dans son export Excel. Une lettre <i class="lettre partial">en italique</i> : facture réglée en partie. Pour lettrer à la main, cochez les lignes dans le grand livre du compte.</p>`;

  const render = () => {
    const list = shownItems();
    const enc = list.filter((i) => i.type === 'a_encaisser'), pay = list.filter((i) => i.type === 'a_payer');
    const lateOf = (l) => sumOf(l.filter((i) => i.late), 'amount');
    const grp = shownGroups();
    const tiersLines = lines.filter((l) => keep(l.date, l.piece_ref, tiersOf(l), l.account));
    const unlet = tiersLines.filter((l) => !l.lettrage).length;
    main().querySelector('#ech-kpis').innerHTML = `
      <div class="card kpi"><div class="label">À encaisser (clients)</div><div class="value">${money(sumOf(enc, 'amount'))}</div><div class="small muted">${enc.length} facture${enc.length > 1 ? 's' : ''}${lateOf(enc) ? ` · <b style="color:var(--danger)">${money(lateOf(enc))} en retard</b>` : ''}</div></div>
      <div class="card kpi"><div class="label">À payer (fournisseurs)</div><div class="value">${money(sumOf(pay, 'amount'))}</div><div class="small muted">${pay.length} facture${pay.length > 1 ? 's' : ''}${lateOf(pay) ? ` · <b style="color:var(--danger)">${money(lateOf(pay))} en retard</b>` : ''}</div></div>
      <div class="card kpi"><div class="label">Rapprochements</div><div class="value">${grp.length}</div><div class="small muted">dont ${grp.filter(([, ls]) => ls[0].lettre_partiel).length} partiel(s)</div></div>
      <div class="card kpi"><div class="label">Lignes de tiers non lettrées</div><div class="value">${unlet}</div><div class="small muted">sur ${tiersLines.length} ligne${tiersLines.length > 1 ? 's' : ''}</div></div>`;
    const n = { encaisser: enc.length, payer: pay.length, comptes: new Set(tiersLines.map((l) => l.account)).size, lettres: grp.length };
    main().querySelectorAll('[data-n]').forEach((x) => { x.textContent = n[x.dataset.n]; });
    main().querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === echTab));
    const body = main().querySelector('#ech-body');
    body.innerHTML = echTab === 'encaisser' ? dueTab('a_encaisser') : echTab === 'payer' ? dueTab('a_payer') : echTab === 'comptes' ? accountsTab() : lettersTab();
    body.querySelectorAll('[data-toggle]').forEach((tr) => tr.addEventListener('click', (e) => {
      if (e.target.closest('a, button')) return;
      const k = tr.dataset.toggle;
      if (echOpen.has(k)) echOpen.delete(k); else echOpen.add(k);
      render();
    }));
    body.querySelectorAll('[data-unletter]').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm('Défaire ce lettrage ? Ses lignes redeviendront non lettrées.')) return;
      await api(`/companies/${c.id}/lettrage/${encodeURIComponent(b.dataset.unletter)}`, { method: 'DELETE' });
      viewEcheancier();
    }));
    main().querySelector('#ech-clear').hidden = !echActive();
  };
  render();
  main().querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => { echTab = b.dataset.tab; render(); }));

  const bind = (id, key, ev = 'input') => main().querySelector(id).addEventListener(ev, (e) => { echFilter[key] = e.target.value; render(); });
  bind('#ech-from', 'from', 'change');
  bind('#ech-to', 'to', 'change');
  bind('#ech-piece', 'piece');
  bind('#ech-tiers', 'tiers');
  // Suggestions de tiers dès 2 caractères : noms et comptes des factures et des rapprochements.
  const tiersList = new Map();
  for (const i of items) if (i.partner) tiersList.set(`${i.account}|${i.partner}`, { value: i.account || '', label: i.partner, fill: i.partner });
  for (const l of lines) { const t = tiersOf(l); if (t) tiersList.set(`${l.account}|${t}`, { value: l.account, label: t, fill: t }); }
  autocomplete(main().querySelector('#ech-tiers'), { source: () => [...tiersList.values()], minChars: 2 });
  main().querySelector('#ech-clear').addEventListener('click', () => { Object.assign(echFilter, { from: '', to: '', piece: '', tiers: '' }); viewEcheancier(); });

  main().querySelector('#ech-export').addEventListener('click', (ev) => {
    const list = shownItems();
    const rows = [];
    for (const [type, label] of [['a_encaisser', 'À encaisser (clients)'], ['a_payer', 'À payer (fournisseurs)']]) {
      const part = list.filter((i) => i.type === type);
      if (!part.length) continue;
      rows.push({ style: 'head', cells: [label] });
      rows.push(...part.map((i) => [i.partner, i.account, i.piece_ref, i.date, i.due_date, Number(i.days_late) > 0 ? Number(i.days_late) : null, Number(i.total), Number(i.paid) || null, Number(i.amount)]));
      const sum = (k) => Math.round(part.reduce((t, i) => t + Number(i[k]), 0) * 1000) / 1000;
      rows.push({ style: 'sub', cells: [`Total ${label.split(' (')[0].toLowerCase()}`, null, null, null, null, null, sum('total'), sum('paid') || null, sum('amount')] });
    }
    const lettRows = shownGroups().flatMap(([code, ls]) => ls.map((l) => [l.lettre || code, l.date, l.account, tiersOf(l), l.label, Number(l.debit) || null, Number(l.credit) || null]));
    const f = echFilter;
    const sub = [f.from || f.to ? `du ${f.from ? fmtDate(f.from) : '…'} au ${f.to ? fmtDate(f.to) : '…'}` : '', f.piece ? `pièce « ${f.piece} »` : '', f.tiers ? `tiers « ${f.tiers} »` : ''].filter(Boolean).join(' · ');
    downloadExcel(c.id, {
      filename: `echeancier-${c.name}`, title: 'Échéancier', subtitle: `Factures non réglées${sub ? ` · ${sub}` : ''} · montants en dinars`,
      sheets: [
        {
          name: 'Échéancier',
          columns: [{ header: 'Tiers', width: 32 }, { header: 'Compte', type: 'code' }, 'Pièce', { header: 'Date', type: 'date' }, { header: 'Échéance', type: 'date' }, { header: 'Jours de retard', type: 'int' }, { header: 'Montant', type: 'money' }, { header: 'Réglé', type: 'money' }, { header: 'Reste', type: 'money' }],
          rows, filter: false,
        },
        {
          name: 'Lettrage',
          columns: [{ header: 'Lettre', type: 'text' }, { header: 'Date', type: 'date' }, { header: 'Compte', type: 'code' }, { header: 'Tiers', width: 30 }, { header: 'Libellé', width: 40 }, { header: 'Débit', type: 'money' }, { header: 'Crédit', type: 'money' }],
          rows: lettRows,
        },
      ],
    }, ev.currentTarget);
  });
  main().querySelector('#auto-lettrage').addEventListener('click', async () => {
    const { matched } = await api(`/companies/${c.id}/lettrage/auto`, { method: 'POST' });
    toast(matched ? `${matched} rapprochement(s) trouvé(s)` : 'Aucun nouveau rapprochement');
    viewEcheancier();
  });
}

// --- États financiers (système comptable tunisien, NC 01) ---------------------------

const ETAT_TABS = [['bilan', 'Bilan'], ['resultat', 'État de résultat'], ['flux', 'Flux de trésorerie'], ['sig', 'Soldes de gestion'], ['notes', 'Notes']];
let etatTab = 'bilan';

// Présentation comptable : négatifs entre parenthèses, zéro en tiret.
function etatAmount(v) {
  if (v === null || v === undefined) return '';
  const n = Number(v);
  if (!n) return '–';
  return n < 0 ? `(${money(-n)})` : money(n);
}

async function viewEtats() {
  const c = company();
  const d = await api(`/companies/${c.id}/etats-financiers?year=${state.year}`);
  if (d.year !== state.year || c.id !== state.companyId || pageKey(location.hash) !== 'etats') return;
  const N = d.year;
  const P = N - 1;
  const two = d.with_prev;
  const head = (first, notes) => `<thead><tr><th>${first}</th>${notes ? '<th class="etat-note">Notes</th>' : ''}<th class="num">${N}</th>${two ? `<th class="num">${P}</th>` : ''}</tr></thead>`;
  const noteCell = (l) => `<td class="etat-note">${l.note ? `<a href="#" data-note="${l.note}">${l.note}</a>` : ''}</td>`;
  const row = (l, notes) => (l.kind === 'head'
    ? `<tr class="etat-head lvl${l.level}"><td colspan="${(two ? 3 : 2) + (notes ? 1 : 0)}">${esc(l.label)}</td></tr>`
    : `<tr class="etat-${l.kind} lvl${l.level}"><td>${esc(l.label)}</td>${notes ? noteCell(l) : ''}<td class="num">${etatAmount(l.amount)}</td>${two ? `<td class="num">${etatAmount(l.prev)}</td>` : ''}</tr>`);
  const table = (lines, first, notes = false) => `<div class="table-wrap"><table class="etat">${head(first, notes)}<tbody>${lines.map((l) => row(l, notes)).join('')}</tbody></table></div>`;
  const title = (name, sub) => `<div class="etat-title">
      <div class="small"><b>${esc(d.company.name)}</b>${d.company.matricule_fiscal ? ` · MF ${esc(d.company.matricule_fiscal)}` : ''}</div>
      <h2>${name}</h2><div class="small muted">${sub} · montants en dinars tunisiens</div></div>`;
  const warn = (ecart, what) => (Number(ecart) ? `<p class="alert warn small">⚠ Écart de ${money(ecart)} DT dans ${what} : une écriture n'est pas équilibrée, vérifiez le journal.</p>` : '');
  const imm = d.notes.immobilisations;
  const immCols = [['brutDebut', 'Brut début'], ['acquisitions', 'Acquisitions'], ['cessions', 'Cessions'], ['brutFin', 'Brut fin'], ['amortDebut', 'Amort. début'], ['dotations', 'Dotations'], ['reprises', 'Reprises'], ['amortFin', 'Amort. fin'], ['vnc', 'VNC']];
  const cpCols = [['capital', 'Capital'], ['reserves', 'Réserves'], ['autresCP', 'Autres CP'], ['reportes', 'Résultats reportés'], ['resultat', 'Résultat'], ['total', 'Total']];

  const immoTable = () => (imm.rows.length ? `<div class="table-wrap"><table class="etat etat-wide"><thead><tr><th>Rubrique</th>${immCols.map(([, l]) => `<th class="num">${l}</th>`).join('')}</tr></thead>
        <tbody>${imm.rows.map((r) => `<tr class="etat-line"><td><span class="mono">${esc(r.group)}</span> ${esc(r.label)}</td>${immCols.map(([k]) => `<td class="num">${etatAmount(r[k])}</td>`).join('')}</tr>`).join('')}
        <tr class="etat-grand"><td>Total</td>${immCols.map(([k]) => `<td class="num">${etatAmount(imm.total[k])}</td>`).join('')}</tr></tbody></table></div>`
    : '<p class="muted">Aucune immobilisation.</p>');
  const cpTable = () => `<div class="table-wrap"><table class="etat etat-wide"><thead><tr><th></th>${cpCols.map(([, l]) => `<th class="num">${l}</th>`).join('')}</tr></thead>
        <tbody>${d.notes.capitaux.map((r) => `<tr class="${r.key === 'debut' || r.key === 'fin' ? 'etat-sub' : 'etat-line'}"><td>${esc(r.label)}</td>${cpCols.map(([k]) => `<td class="num">${etatAmount(r[k])}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  const noteBody = (nt) => {
    if (nt.type === 'immo') return immoTable();
    if (nt.type === 'cp_var') return cpTable();
    const span = two ? 4 : 3;
    return `<div class="table-wrap"><table class="etat"><thead><tr><th>Compte</th><th>Intitulé</th><th class="num">${N}</th>${two ? `<th class="num">${P}</th>` : ''}</tr></thead><tbody>
      ${nt.sections.map((sec) => `${sec.title ? `<tr class="etat-head lvl1"><td colspan="${span}">${esc(sec.title)}</td></tr>` : ''}
        ${sec.rows.map((r) => `<tr class="etat-line"><td class="mono">${esc(r.account)}</td><td>${esc(r.label)}</td><td class="num">${etatAmount(r.amount)}</td>${two ? `<td class="num">${etatAmount(r.prev)}</td>` : ''}</tr>`).join('')}`).join('')}
      <tr class="etat-total"><td colspan="2">Total</td><td class="num">${etatAmount(nt.total)}</td>${two ? `<td class="num">${etatAmount(nt.prev)}</td>` : ''}</tr></tbody></table></div>`;
  };
  // Le dernier rang est commun aux deux côtés, même si les libellés se replient.
  const bilan = () => {
    const sides = [d.bilan.actif, d.bilan.passif];
    const count = Math.max(...sides.map(lines => lines.length));
    const span = two ? 4 : 3;
    const cells = (lines, i) => {
      const l = i === count - 1 ? lines.at(-1) : i < lines.length - 1 ? lines[i] : null;
      if (!l) return `<td colspan="${span}"></td>`;
      const cls = `b-${l.kind} lvl${l.level}`;
      if (l.kind === 'head') return `<td class="${cls}" colspan="${span}">${esc(l.label)}</td>`;
      return `<td class="${cls}">${esc(l.label)}</td>${noteCell(l)}<td class="num ${cls}">${etatAmount(l.amount)}</td>${two ? `<td class="num ${cls}">${etatAmount(l.prev)}</td>` : ''}`;
    };
    return `<div class="table-wrap"><table class="etat bilan-pair"><thead><tr>
      ${['Actifs', 'Capitaux propres et passifs'].map(label => `<th>${label}</th><th class="etat-note">Notes</th><th class="num">${N}</th>${two ? `<th class="num">${P}</th>` : ''}`).join('<th class="gutter"></th>')}
      </tr></thead><tbody>${Array.from({length: count}, (_, i) => `<tr class="${i === count-1 ? 'etat-grand' : ''}">${sides.map(lines => cells(lines, i)).join('<td class="gutter"></td>')}</tr>`).join('')}</tbody></table></div>`;
  };
  const sections = {
    bilan: `${title('Bilan', `Arrêté au 31/12/${N}`)}
      ${bilan()}${warn(d.bilan.ecart, 'le bilan')}`,
    resultat: `${title('État de résultat', `Période du 01/01/${N} au 31/12/${N} · modèle de référence`)}${table(d.resultat, 'Rubriques', true)}`,
    flux: `${title('État des flux de trésorerie — modèle de référence', `Exercice ${N} · méthode directe : encaissements et décaissements classés selon leur contrepartie`)}${table(d.flux.direct, 'Rubriques')}${warn(d.flux.direct_ecart, 'les flux')}${Number(d.flux.attente) ? `<p class="alert warn small no-print">⚠ ${money(Math.abs(Number(d.flux.attente)))} DT de mouvements bancaires sont encore en compte d'attente (46) : imputez-les au bon compte (client, fournisseur, salaires…) pour qu'ils soient classés dans la bonne rubrique. <a href="#/agent">Voir « À vérifier »</a></p>` : ''}${d.flux.imported ? `<p class="alert info small no-print">Les mouvements ${N} viennent de la balance de l'exercice importée (écriture BAL-${N}) : une seule écriture pour l'année, donc les encaissements et décaissements sont classés par catégorie de comptes. Le modèle autorisé (méthode indirecte) ci-dessous est exact.</p>` : ''}
      <div class="etat-second">${title('État des flux de trésorerie — modèle autorisé', `Exercice ${N} · méthode indirecte : à partir du résultat net`)}${table(d.flux.lines, 'Rubriques')}${warn(d.flux.ecart, 'les flux')}</div>`,
    sig: `${title('Soldes intermédiaires de gestion', `Exercice ${N}`)}${table(d.sig, 'Soldes')}`,
    notes: `${title('Notes aux états financiers', `Exercice ${N}`)}
      ${d.notes.list.map((nt) => `<div class="etat-note-block" id="note-${nt.num}"><h3>Note ${nt.num} — ${esc(nt.title)}</h3>${noteBody(nt)}</div>`).join('')}`,
  };

  main().innerHTML = `
    <div class="page-head financial-head no-print"><h1>États financiers</h1><label class="row">Exercice ${yearSelect('etats-year', state.year)}</label>
      <div class="financial-actions">
      <button id="etats-pdf" class="primary" title="Bilan, résultat, flux, notes et tableau d’amortissement de ${esc(c.name)} pour ${N}">${icon('documents')} Exporter les états financiers (PDF)</button>
      <button id="etats-export">Exporter (Excel)</button><button id="print-one">Imprimer cet état</button><button id="print-all">Tout imprimer</button></div></div>
    <p class="muted no-print">Établis automatiquement selon le système comptable des entreprises (NC 01), à partir de toutes les écritures${two ? `, avec l'exercice ${P} en comparaison` : ''}. À relire et compléter par l'expert-comptable avant dépôt (notes détaillées, engagements, événements postérieurs).</p>
    ${d.drafts ? `<p class="alert warn no-print">⚠ ${d.drafts} écriture${d.drafts > 1 ? 's' : ''} de ${N} ${d.drafts > 1 ? 'sont' : 'est'} encore à vérifier : ces états sont provisoires. <a href="#/agent">Voir « À vérifier »</a></p>` : ''}
    <div class="tabs etat-tabs no-print" role="tablist">${ETAT_TABS.map(([k, l]) => `<button role="tab" data-etat="${k}" class="${k === etatTab ? 'active' : ''}">${l}</button>`).join('')}</div>
    ${ETAT_TABS.map(([k]) => `<section class="card etat-section${k === etatTab ? ' active' : ''}" data-section="${k}">${sections[k]}</section>`).join('')}`;

  const show = (k) => {
    etatTab = k;
    main().querySelectorAll('[data-etat]').forEach((b) => b.classList.toggle('active', b.dataset.etat === k));
    main().querySelectorAll('.etat-section').forEach((s) => s.classList.toggle('active', s.dataset.section === k));
  };
  main().querySelectorAll('[data-etat]').forEach((b) => b.addEventListener('click', () => show(b.dataset.etat)));
  main().querySelectorAll('[data-note]').forEach((a) => a.addEventListener('click', (ev) => {
    ev.preventDefault();
    show('notes');
    main().querySelector(`#note-${a.dataset.note}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }));
  main().querySelector('#etats-year').addEventListener('change', (e) => {
    main().querySelector('#etats-pdf').disabled = true;
    setYear(Number(e.target.value));
  });
  main().querySelector('#etats-pdf').onclick = async (ev) => {
    const button = ev.currentTarget;
    const caption = button.innerHTML;
    button.textContent = 'Préparation du PDF…';
    try {
      await downloadReport(`/api/companies/${c.id}/etats-financiers.pdf?year=${N}`,button,`ETATS FINANCIERS - ${c.name} - ${N}.pdf`);
    } finally { button.innerHTML = caption; }
  };
  main().querySelector('#print-one').addEventListener('click', () => window.print());
  main().querySelector('#print-all').addEventListener('click', () => {
    document.body.classList.add('print-all-etats');
    window.print();
    setTimeout(() => document.body.classList.remove('print-all-etats'), 500);
  });
  main().querySelector('#etats-export').addEventListener('click', (ev) => {
    // Un onglet Excel par état, avec les mêmes titres, sous-totaux et totaux qu'à l'écran.
    const amountCols = [{ header: String(N), type: 'money' }, ...(two ? [{ header: String(P), type: 'money' }] : [])];
    const lineRows = (ls, notes = false) => ls.map((l) => (l.kind === 'head'
      ? { style: 'head', level: l.level, cells: [l.label] }
      : { style: l.kind === 'line' ? 'line' : l.kind, level: l.level, cells: [l.label, ...(notes ? [l.note ? String(l.note) : null] : []), Number(l.amount), ...(two ? [Number(l.prev)] : [])] }));
    const etat = (name, title, subtitle, first, ls, extra = [], notes = false) => ({
      name, title, subtitle: `${subtitle} · montants en dinars tunisiens`, negative: 'paren', filter: false,
      columns: [{ header: first, width: 55 }, ...(notes ? [{ header: 'Notes', width: 7 }] : []), ...amountCols], rows: [...lineRows(ls, notes), ...extra],
    });
    // Toutes les notes détaillées sur un onglet, dans l'ordre des numéros.
    const noteRows = [];
    for (const nt of d.notes.list.filter((x) => x.type === 'detail')) {
      if (noteRows.length) noteRows.push({ style: 'blank' });
      noteRows.push({ style: 'head', cells: [`Note ${nt.num} — ${nt.title}`] });
      for (const sec of nt.sections) {
        if (sec.title) noteRows.push({ style: 'sub', level: 2, cells: [sec.title] });
        noteRows.push(...sec.rows.map((r) => [r.account, r.label, Number(r.amount), ...(two ? [Number(r.prev)] : [])]));
      }
      noteRows.push({ style: 'total', cells: ['Total', null, Number(nt.total), ...(two ? [Number(nt.prev)] : [])] });
    }
    const immoNote = d.notes.list.find((x) => x.type === 'immo');
    const cpNote = d.notes.list.find((x) => x.type === 'cp_var');
    const sheets = [
      etat('Bilan', 'Bilan', `Arrêté au 31/12/${N}`, 'Actifs', d.bilan.actif,
        [{ style: 'blank' }, { style: 'colhead', cells: ['Capitaux propres et passifs', 'Notes', N, ...(two ? [P] : [])] }, ...lineRows(d.bilan.passif, true)], true),
      etat('État de résultat', 'État de résultat', `Période du 01/01/${N} au 31/12/${N}`, 'Rubriques', d.resultat, [], true),
      etat('Flux - modèle de référence', 'État des flux de trésorerie — modèle de référence', `Exercice ${N} · méthode directe`, 'Rubriques', d.flux.direct),
      etat('Flux - modèle autorisé', 'État des flux de trésorerie — modèle autorisé', `Exercice ${N} · méthode indirecte`, 'Rubriques', d.flux.lines),
      etat('SIG', 'Soldes intermédiaires de gestion', `Exercice ${N}`, 'Soldes', d.sig),
      {
        name: 'Notes', title: 'Notes aux états financiers', subtitle: `Exercice ${N} · détail des comptes par rubrique · montants en dinars tunisiens`, negative: 'paren', filter: false,
        columns: [{ header: 'Compte', type: 'code' }, { header: 'Intitulé', width: 48 }, ...amountCols], rows: noteRows,
      },
      ...(immoNote ? [{
        name: `Note ${immoNote.num} Immobilisations`, title: `Note ${immoNote.num} — Immobilisations et amortissements`, subtitle: `Exercice ${N} · montants en dinars tunisiens`, negative: 'paren', filter: false,
        columns: [{ header: 'Rubrique', width: 40 }, ...immCols.map(([, l]) => ({ header: l, type: 'money' }))],
        rows: [...imm.rows.map((r) => [`${r.group} ${r.label}`, ...immCols.map(([k]) => Number(r[k]))]),
          { style: 'grand', cells: ['Total', ...immCols.map(([k]) => Number(imm.total[k]))] }],
      }] : []),
      {
        name: `Note ${cpNote.num} Var. capitaux propres`, title: `Note ${cpNote.num} — Tableau de variation des capitaux propres`, subtitle: `Exercice ${N} · montants en dinars tunisiens`, negative: 'paren', filter: false,
        columns: [{ header: '', width: 40 }, ...cpCols.map(([, l]) => ({ header: l, type: 'money' }))],
        rows: d.notes.capitaux.map((r) => ({ style: r.key === 'debut' || r.key === 'fin' ? 'sub' : 'line', cells: [r.label, ...cpCols.map(([k]) => Number(r[k]))] })),
      },
    ];
    downloadExcel(c.id, { filename: `etats-financiers-${c.name}-${N}`, title: `États financiers ${N}`, sheets }, ev.currentTarget);
  });
}

// --- Immobilisations -----------------------------------------------------------------

async function viewImmobilisations() {
  const c = company();
  const { items } = await api(`/companies/${c.id}/immobilisations?year=${state.year}`);
  const total = (k) => items.reduce((s, i) => s + Number(i[k]), 0);
  main().innerHTML = `
    <div class="page-head"><h1>Immobilisations</h1>${yearSelect('immo-year', state.year)}<span class="spacer"></span>
      ${items.length ? '<button id="immo-export">⬇ Exporter (Excel)</button>' : ''}
      ${items.length ? `<button class="primary" id="dotations">Passer les dotations ${state.year}</button>` : ''}</div>
    <p class="muted">Quand l'IA lit l'achat d'un bien durable (ordinateur, véhicule, mobilier, machine, logiciel), il est ajouté ici automatiquement. Son coût est réparti sur plusieurs années : c'est l'<b>amortissement</b>. Le taux proposé est le taux usuel ; modifiez-le si votre comptable le demande.</p>
    <div class="card"><div class="table-wrap"><table>
      <thead><tr><th>Bien</th><th>Compte</th><th>Acquis le</th><th class="num">Valeur</th><th class="num">Taux %</th><th class="num">Amorti avant ${state.year}</th><th class="num">Dotation ${state.year}</th><th class="num">Valeur restante</th></tr></thead>
      <tbody>${items.map((i) => `<tr>
        <td>${i.document_id ? `<a href="#/documents/${i.document_id}">${esc(i.label)}</a>` : esc(i.label)}</td>
        <td><span class="mono">${esc(i.account)}</span><div class="small muted">${esc(i.account_label)}</div></td>
        <td>${fmtDate(i.acquisition_date)}</td><td class="num">${money(i.value)}</td>
        <td class="num"><input class="num" style="width:80px" data-rate="${i.id}" value="${Number(i.rate)}" inputmode="decimal" aria-label="Taux"></td>
        <td class="num">${money(i.cumul_avant)}</td><td class="num">${money(i.dotation)}</td><td class="num">${money(i.vnc)}</td></tr>`).join('') || '<tr><td colspan="8" class="muted">Aucune immobilisation : elles apparaîtront dès qu\'une facture d\'achat de matériel sera scannée.</td></tr>'}</tbody>
      ${items.length ? `<tfoot><tr><td colspan="3">Total</td><td class="num">${money(total('value'))}</td><td></td><td class="num">${money(total('cumul_avant'))}</td><td class="num">${money(total('dotation'))}</td><td class="num">${money(total('vnc'))}</td></tr></tfoot>` : ''}
    </table></div></div>`;
  main().querySelector('#immo-year').addEventListener('change', (e) => { setYear(Number(e.target.value)); viewImmobilisations(); });
  main().querySelector('#immo-export')?.addEventListener('click', (ev) => {
    downloadExcel(c.id, {
      filename: `immobilisations-${c.name}-${state.year}`, title: `Tableau des immobilisations ${state.year}`, subtitle: 'Amortissements linéaires · montants en dinars',
      columns: [{ header: 'Bien', width: 34 }, { header: 'Compte', type: 'code' }, { header: 'Intitulé', width: 28 }, { header: 'Acquis le', type: 'date' }, { header: 'Valeur', type: 'money' }, { header: 'Taux %', type: 'percent' },
        { header: `Amorti avant ${state.year}`, type: 'money' }, { header: `Dotation ${state.year}`, type: 'money' }, { header: 'Valeur restante', type: 'money' }],
      rows: items.map((i) => [i.label, i.account, i.account_label, i.acquisition_date, Number(i.value), Number(i.rate), Number(i.cumul_avant), Number(i.dotation), Number(i.vnc)]),
      totals: 'Total',
    }, ev.currentTarget);
  });
  main().querySelectorAll('[data-rate]').forEach((inp) => inp.addEventListener('change', async () => {
    try {
      await api(`/companies/${c.id}/immobilisations/${inp.dataset.rate}`, { method: 'PUT', body: { rate: inp.value.replace(',', '.') } });
      viewImmobilisations();
    } catch (err) { toast(err.message, 'error'); }
  }));
  main().querySelector('#dotations')?.addEventListener('click', async () => {
    const r = await api(`/companies/${c.id}/immobilisations/dotations`, { method: 'POST', body: { year: state.year } });
    toast(`Écriture de dotations ${state.year} : ${money(r.total)} DT (journal OD, 31/12)`);
  });
}

// --- Plan comptable ---------------------------------------------------------------------

const planFilter = { q: '', cls: '', only: '' };
async function viewPlanComptable() {
  await loadPlan(true);
  const c = company();
  const all = state.accountList;
  const render = () => {
    const q = planFilter.q.trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
    const list = all.filter((a) => (!planFilter.cls || a.code.startsWith(planFilter.cls))
      && (!planFilter.only || (planFilter.only === 'aux' ? a.auxiliary : planFilter.only === 'used' ? a.used > 0 : true))
      && (!q || a.code.startsWith(q) || a.label.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').includes(q)));
    const shown = list.slice(0, 400);
    main().querySelector('#plan-body').innerHTML = shown.map((a) => {
      const lvl = a.nature === 'R' ? (a.code.length <= 1 ? 'lvl1' : '') : '';
      return `<tr class="${a.nature === 'R' ? `acc-group ${lvl}` : ''}" data-code="${esc(a.code)}">
        <td class="mono">${esc(a.code)}</td>
        <td><span class="lbl">${esc(a.label)}</span>
          ${a.auxiliary ? ` <span class="badge pending" style="animation:none">${a.code.startsWith('411') ? 'client' : 'fournisseur'}</span>` : ''}</td>
        <td class="small muted">${a.nature === 'R' ? 'Regroupement' : 'Détail'}</td>
        <td class="small">${esc(a.sens)}</td>
        <td class="num small">${a.used ? `<a href="#/ledger/${esc(a.code)}">${a.used}</a>` : ''}</td>
        <td style="white-space:nowrap;text-align:right"><button class="ghost small" data-edit title="Renommer">✎</button>${a.used ? '' : '<button class="ghost small danger" data-del title="Supprimer">✕</button>'}</td>
      </tr>`;
    }).join('') || '<tr><td colspan="6" class="muted">Aucun compte ne correspond.</td></tr>';
    main().querySelector('#plan-count').textContent = `${list.length} compte(s)${list.length > shown.length ? ` — ${shown.length} affichés, affinez la recherche` : ''}`;
    main().querySelectorAll('[data-cls]').forEach((b) => b.classList.toggle('active', b.dataset.cls === planFilter.cls));
    main().querySelectorAll('[data-only]').forEach((b) => b.classList.toggle('active', b.dataset.only === planFilter.only));
    main().querySelectorAll('#plan-body [data-edit]').forEach((b) => b.addEventListener('click', async () => {
      const code = b.closest('tr').dataset.code;
      const acc = all.find((a) => a.code === code);
      const label = prompt(`Nouvel intitulé du compte ${code}`, acc.label);
      if (!label || label === acc.label) return;
      try { await api(`/companies/${c.id}/accounts/${code}`, { method: 'PUT', body: { label } }); toast('Compte renommé'); viewPlanComptable(); } catch (err) { toast(err.message, 'error'); }
    }));
    main().querySelectorAll('#plan-body [data-del]').forEach((b) => b.addEventListener('click', async () => {
      const code = b.closest('tr').dataset.code;
      if (!confirm(`Supprimer le compte ${code} ?`)) return;
      try { await api(`/companies/${c.id}/accounts/${code}`, { method: 'DELETE' }); toast('Compte supprimé'); viewPlanComptable(); } catch (err) { toast(err.message, 'error'); }
    }));
    return list;
  };
  const classes = [['', 'Toutes'], ['1', '1 Capitaux'], ['2', '2 Immobilisations'], ['3', '3 Stocks'], ['4', '4 Tiers'], ['5', '5 Financiers'], ['6', '6 Charges'], ['7', '7 Produits']];
  main().innerHTML = `
    <div class="page-head"><h1>Plan comptable</h1><span class="muted">${all.length} comptes</span><span class="spacer"></span>
      <label class="btn" style="margin:0">⬆ Importer (Excel)<input type="file" id="plan-file" accept=".xlsx,.csv" class="hidden"></label>
      <button id="plan-export">⬇ Exporter (Excel)</button></div>
    <p class="muted">Le plan comptable tunisien est installé par défaut. L'IA s'en sert pour chaque écriture et ouvre automatiquement un compte pour chaque nouveau fournisseur (4011xxxx) ou client (4111xxxx). Vous pouvez importer votre propre plan (colonnes <b>Code</b>, <b>Libellé</b>, et si possible <b>Nature</b> et <b>Sens</b>) : les comptes sont ajoutés ou mis à jour, aucun n'est supprimé.</p>
    <div id="plan-import-result"></div>
    <div class="grid-2" style="margin-bottom:16px">
      <div class="card">
        <div class="filters">
          <div style="flex:1"><label for="plan-q">Rechercher un compte</label><input type="search" id="plan-q" placeholder="Numéro ou intitulé (ex. 6066, télécom, STEG)" value="${esc(planFilter.q)}"></div>
        </div>
        <div class="chip-filter" style="margin-top:12px">${classes.map(([k, l]) => `<button class="small" data-cls="${k}">${l}</button>`).join('')}</div>
        <div class="chip-filter" style="margin-top:8px">${[['', 'Tous'], ['aux', 'Fournisseurs et clients'], ['used', 'Utilisés']].map(([k, l]) => `<button class="small" data-only="${k}">${l}</button>`).join('')}</div>
      </div>
      <div class="card">
        <h3>Ajouter un compte</h3>
        <form id="plan-add" class="filters">
          <div style="min-width:130px"><label for="pa-code">Numéro</label><input id="pa-code" class="mono" inputmode="numeric" placeholder="ex. 60610000" required></div>
          <div style="flex:1"><label for="pa-label">Intitulé</label><input id="pa-label" placeholder="ex. Achats de carburant" required></div>
          <div><label for="pa-nature">Type</label><select id="pa-nature"><option value="C">Détail</option><option value="R">Regroupement</option></select></div>
          <button class="primary">Ajouter</button>
        </form>
        <div class="row" style="margin-top:10px"><button class="small" data-new="401">＋ Nouveau fournisseur</button><button class="small" data-new="411">＋ Nouveau client</button></div>
      </div>
    </div>
    <div class="card">
      <div class="small muted" id="plan-count" style="margin-bottom:8px"></div>
      <div class="table-wrap"><table>
        <thead><tr><th>Compte</th><th>Intitulé</th><th>Type</th><th>Sens</th><th class="num">Lignes</th><th></th></tr></thead>
        <tbody id="plan-body"></tbody>
      </table></div>
    </div>`;
  let shown = render();
  const qInput = main().querySelector('#plan-q');
  qInput.addEventListener('input', () => { planFilter.q = qInput.value; shown = render(); });
  autocomplete(qInput, { source: () => accountItems(false) });
  main().querySelectorAll('[data-cls]').forEach((b) => b.addEventListener('click', () => { planFilter.cls = b.dataset.cls; shown = render(); }));
  main().querySelectorAll('[data-only]').forEach((b) => b.addEventListener('click', () => { planFilter.only = b.dataset.only; shown = render(); }));
  main().querySelectorAll('[data-new]').forEach((b) => b.addEventListener('click', async () => {
    const { code } = await api(`/companies/${c.id}/accounts/next/${b.dataset.new}`);
    main().querySelector('#pa-code').value = code;
    main().querySelector('#pa-label').value = '';
    main().querySelector('#pa-label').placeholder = b.dataset.new === '411' ? 'Nom du client' : 'Nom du fournisseur';
    main().querySelector('#pa-label').focus();
  }));
  main().querySelector('#plan-add').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api(`/companies/${c.id}/accounts`, { method: 'POST', body: { code: main().querySelector('#pa-code').value, label: main().querySelector('#pa-label').value, nature: main().querySelector('#pa-nature').value } });
      toast('Compte ajouté');
      viewPlanComptable();
    } catch (err) { toast(err.message, 'error'); }
  });
  main().querySelector('#plan-file').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const form = new FormData();
    form.append('file', file);
    const box = main().querySelector('#plan-import-result');
    box.innerHTML = '<div class="alert info">Import en cours…</div>';
    try {
      const r = await api(`/companies/${c.id}/accounts/import`, { method: 'POST', form });
      await loadPlan(true);
      viewPlanComptable().then(() => {
        main().querySelector('#plan-import-result').innerHTML = `<div class="alert info">✓ ${r.imported} compte(s) importé(s) dont ${r.auxiliaries} fournisseur(s)/client(s).
          ${r.conflicts.length ? `<br>${r.conflicts.length} compte(s) déjà utilisé(s) dans vos écritures ont gardé leur intitulé actuel : ${r.conflicts.slice(0, 8).map((x) => `${esc(x.code)} « ${esc(x.current)} » (fichier : « ${esc(x.imported)} »)`).join(', ')}${r.conflicts.length > 8 ? '…' : ''}` : ''}</div>`;
      });
    } catch (err) {
      box.innerHTML = `<div class="alert error">${esc(err.message)}</div>`;
    }
  });
  main().querySelector('#plan-export').addEventListener('click', (ev) => {
    downloadExcel(c.id, {
      filename: `plan-comptable-${c.name}`, title: 'Plan comptable', subtitle: `${shown.length} comptes`,
      columns: [{ header: 'Code', type: 'code' }, { header: 'Libellé', width: 50 }, 'Nature', 'Sens'],
      rows: shown.map((a) => ({ style: a.nature === 'R' ? 'sub' : 'line', cells: [a.code, a.label, a.nature === 'R' ? 'Regroupement' : 'Comptable', a.sens] })),
    }, ev.currentTarget);
  });
}

// --- Fenêtre générique -----------------------------------------------------------------

// `strict` : ne se ferme que par ses boutons (un clic à côté ne perd pas une lecture par l'IA).
function openModal(title, html, { width = 720, strict = false } = {}) {
  const wrap = document.createElement('div');
  wrap.className = 'modal-backdrop';
  wrap.innerHTML = `<div class="modal" role="dialog" aria-modal="true" aria-label="${esc(title)}" style="max-width:${width}px">
    <header><h2>${esc(title)}</h2><span class="spacer"></span><button class="ghost" data-close aria-label="Fermer">✕</button></header>
    <div class="modal-body">${html}</div></div>`;
  document.body.appendChild(wrap);
  const close = () => { wrap.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape' && !strict) close(); };
  document.addEventListener('keydown', onKey);
  wrap.addEventListener('click', (e) => { if ((e.target === wrap && !strict) || e.target.closest('[data-close]')) close(); });
  return { el: wrap, close };
}

// --- Mes clients (cabinet) ---------------------------------------------------------------

const SALES_LABEL = { services: 'Prestations de services (705)', marchandises: 'Vente de marchandises (707)', produits: 'Vente de produits fabriqués (701)' };
// Accès du client à son dossier (lien d'invitation) : masqué pour l'instant. Les liens déjà
// envoyés continuent de fonctionner. Passer à true pour le remettre.
const CLIENT_ACCESS = false;
const clientsFilter = { q: '', only: '' };

function sinceText(date) {
  if (!date) return 'Aucun document';
  const days = Math.floor((Date.now() - new Date(date).getTime()) / 86400000);
  if (days <= 0) return 'Dernier document aujourd\'hui';
  if (days === 1) return 'Dernier document hier';
  return `Dernier document il y a ${days} j`;
}

let portfolioMonth = '';
let portfolioSeq = 0;
async function viewClients() {
  const seq = ++portfolioSeq;
  if (!portfolioMonth.startsWith(state.year + '-')) {
    const now = new Date();
    portfolioMonth = state.year + '-' + (state.year === now.getFullYear() ? String(now.getMonth()+1).padStart(2,'0') : state.year < now.getFullYear() ? '12' : '01');
  }
  const modeKey = 'ec_portfolio_' + state.user.id;
  let mode = portfolioModes.includes(store(modeKey)) ? store(modeKey) : 'cards';
  const month = portfolioMonth;
  const [, data] = await Promise.all([refreshCompanyCounts(), api('/portfolio?month=' + month).catch(() => null)]);
  if (seq !== portfolioSeq || !['clients','dossiers'].includes(pageKey(location.hash))) return;
  const monthly = new Map(data?.rows.map((r) => [r.id, r]));
  if (!data) mode = 'cards';
  const list = state.companies;
  const cabinet = list.filter((c) => c.role !== 'client');
  const total = (k) => cabinet.reduce((sum, c) => sum + (c[k] || 0), 0);
  const quiet = cabinet.filter((c) => !c.last_30_days).length;
  const render = () => {
    const q = clientsFilter.q.trim().toLowerCase();
    const shown = cabinet
      .filter((c) => !q || [c.name, c.matricule_fiscal, c.activity].join(' ').toLowerCase().includes(q))
      .filter((c) => !clientsFilter.only || (clientsFilter.only === 'todo' ? c.to_review || c.errors : !c.last_30_days))
      .sort((a, b) => (b.to_review + b.errors) - (a.to_review + a.errors) || a.name.localeCompare(b.name));
    const grid = main().querySelector('#client-grid');
    grid.className = mode === 'cards' ? 'client-grid' : 'tracking';
    grid.innerHTML = shown.length && mode !== 'cards' ? portfolioView(shown, monthly, mode) : shown.map((c) => `
      <div class="card client-card hoverable ${c.id === state.companyId ? 'current' : ''}">
        <div class="row" style="align-items:flex-start;flex-wrap:nowrap">
          <div class="client-avatar" aria-hidden="true">${esc(c.name.trim().slice(0, 2).toUpperCase())}</div>
          <div style="flex:1;min-width:0">
            <h3 style="margin:0">${esc(c.name)}</h3>
            <div class="small muted">${esc(c.matricule_fiscal || 'Matricule fiscal non renseigné')}${c.activity ? ` · ${esc(c.activity)}` : ''}</div>
          </div>
          ${c.access === 'read' ? '' : `<button class="ghost small client-edit" data-edit="${c.id}" title="Modifier" aria-label="Modifier ${esc(c.name)}">${icon('edit')}</button>`}
        </div>
        <div class="row small" style="margin:12px 0 4px;gap:6px">
          ${c.access === 'read' ? '<span class="badge pending">👁 Lecture seule</span>' : c.role === 'staff' ? '<span class="badge pending">Collaborateur</span>' : ''}
          ${c.to_review ? `<span class="badge review">${c.to_review} à vérifier</span>` : ''}
          ${c.in_progress ? `<span class="badge processing">${c.in_progress} en cours</span>` : ''}
          ${c.errors ? `<span class="badge error">${c.errors} en erreur</span>` : ''}
          ${!c.to_review && !c.in_progress && !c.errors && c.documents ? '<span class="badge done">À jour</span>' : ''}
          <span class="muted">${c.documents} document${c.documents > 1 ? 's' : ''}</span>
        </div>
        <div class="small muted">${sinceText(c.last_document)}${!CLIENT_ACCESS ? '' : c.client_users ? ` · ${c.client_users} accès client` : ' · Client pas encore invité'}</div>
        ${data ? cardProgress(c, monthly.get(c.id)) : ''}
        <div class="client-actions">
          <button class="primary small" data-open="${c.id}">Ouvrir ${icon('arrow')}</button>
          <button class="small" data-side="${c.id}" title="Ouvrir à côté du dossier actuel">${icon('split')} À côté</button>
          ${CLIENT_ACCESS ? `<button class="small" data-invite="${c.id}" title="Gérer les accès client">${icon('clients')} Accès</button>` : ''}
        </div>
      </div>`).join('') || `<div class="card muted">${cabinet.length ? 'Aucun client ne correspond.' : 'Aucun client pour l\'instant : ajoutez le premier.'}</div>`;
    main().querySelectorAll('[data-only]').forEach((b) => {
      const selected = b.dataset.only === clientsFilter.only;
      b.classList.toggle('active', selected);
      b.setAttribute('aria-pressed', String(selected));
    });
    grid.querySelectorAll('[data-task]').forEach((b) => b.onclick = () => {
      const task = Number(b.dataset.task);
      emitTab('open', { id: Number(b.dataset.company), hash: task === 2 ? '#/declaration' : '#/journal',
        month, action: ['saisie','bank','declaration'][task] });
    });
    main().querySelectorAll('[data-open]').forEach((b) => b.addEventListener('click', () => {
      if (tabFrame) return emitTab('open', { id: Number(b.dataset.open), hash: '#/dashboard', folder: true });
      state.companyId = Number(b.dataset.open);
      store('ec_company', String(state.companyId));
      location.hash = '#/dashboard';
    }));
    main().querySelectorAll('[data-side]').forEach((b) => b.addEventListener('click', () => openPeek({ companyId: Number(b.dataset.side) })));
    main().querySelectorAll('[data-invite]').forEach((b) => b.addEventListener('click', () => openAccessModal(list.find((c) => c.id === Number(b.dataset.invite)))));
    main().querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => openClientModal(list.find((c) => c.id === Number(b.dataset.edit)))));
  };
  main().innerHTML = `
    <div class="page-head"><h1>Mes clients</h1><span class="spacer"></span>
      ${can('clients_create') ? `<button class="primary" id="new-client">${icon('plus')} Nouveau client</button>` : ''}</div>
    <div class="kpis portfolio" style="margin-bottom:16px">
      <div class="card kpi hero"><div class="label"><span class="symbol clients">${icon('clients')}</span>Clients</div><div class="value" data-count="${cabinet.length}">${cabinet.length}</div></div>
      <div class="card kpi"><div class="label"><span class="symbol review">${icon('agent')}</span>Documents à vérifier</div><div class="value" style="color:var(--warn)" data-count="${total('to_review')}">${total('to_review')}</div></div>
      <div class="card kpi"><div class="label"><span class="symbol reading">${icon('clock')}</span>En cours de lecture</div><div class="value" data-count="${total('in_progress')}">${total('in_progress')}</div></div>
      <div class="card kpi"><div class="label"><span class="symbol match">${icon('echeancier')}</span>Sans dépôt depuis 30 j</div><div class="value" data-count="${quiet}">${quiet}</div></div>
    </div>
    <div class="client-toolbar"><div class="filters">
      <div class="input-icon">${icon('search')}<input aria-label="Rechercher un client" type="search" id="client-q" placeholder="Nom, matricule fiscal ou activité…" value="${esc(clientsFilter.q)}"></div>
      <div class="chip-filter">${[['', 'Tous'], ['todo', 'À traiter'], ['quiet', 'Sans document récent']].map(([k, l]) => `<button class="small" data-only="${k}">${l}</button>`).join('')}</div>
    </div></div>
    ${data ? portfolioToolbar(state.year,month,mode) : '<p class="alert warn">Suivi mensuel indisponible. <button id="portfolio-refresh">Réessayer</button></p>'}
    <div class="client-grid" id="client-grid"></div>`;
  main().querySelector('#portfolio-month')?.addEventListener('change', (e) => {
    portfolioMonth = e.target.value;
    viewClients();
  });
  main().querySelector('#portfolio-refresh').onclick = () => viewClients();
  main().querySelectorAll('[data-mode]').forEach((button) => button.onclick = () => {
    mode = button.dataset.mode;
    store(modeKey, mode);
    main().querySelectorAll('[data-mode]').forEach((b) => {
      b.classList.toggle('active', b === button);
      b.setAttribute('aria-pressed', String(b === button));
    });
    render();
  });
  render();
  const qi = main().querySelector('#client-q');
  qi.addEventListener('input', () => { clientsFilter.q = qi.value; render(); });
  autocomplete(qi, { source: () => cabinet.map((c) => ({ value: '', label: c.name, hint: c.matricule_fiscal || '', fill: c.name })) });
  main().querySelectorAll('[data-only]').forEach((b) => b.addEventListener('click', () => { clientsFilter.only = b.dataset.only; render(); }));
  main().querySelector('#new-client')?.addEventListener('click', () => openClientModal(null));
}

function openClientModal(c) {
  const isNew = !c;
  c = c || {};
  const m = openModal(isNew ? 'Nouveau client' : `Modifier ${c.name}`, `
    <form id="client-form" style="padding:18px 20px">
      <div class="grid-2">
        <div class="field"><label for="cf-name">Raison sociale</label><input id="cf-name" name="name" value="${esc(c.name)}" required></div>
        <div class="field"><label for="cf-mf">Matricule fiscal</label><input id="cf-mf" name="matricule_fiscal" value="${esc(c.matricule_fiscal)}" placeholder="1234567/A/M/000"></div>
        <div class="field" style="grid-column:1/-1"><label for="cf-address">Adresse fiscale</label><input id="cf-address" name="address" maxlength="120" value="${esc(c.address)}" placeholder="Rue, code postal, ville"></div>
        <div class="field"><label for="cf-act">Activité</label><input id="cf-act" name="activity" value="${esc(c.activity)}" placeholder="ex. pharmacie, commerce de détail…"></div>
        <div class="field"><label for="cf-sales">Ce que vend la société</label><select id="cf-sales" name="sales_type">${Object.entries(SALES_LABEL).map(([k, l]) => `<option value="${k}" ${c.sales_type === k ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
      </div>
      <p class="small muted">Chaque client a son propre dossier : ses documents, son plan comptable et sa comptabilité sont séparés des autres.</p>
      <div class="row"><span class="spacer"></span>
        ${!isNew && (c.cabinet_id ? can('clients_delete') : c.role === 'owner') ? '<button type="button" class="danger ghost" id="cf-delete">Supprimer le dossier</button>' : ''}
        <button type="button" data-close>Annuler</button><button class="primary">${isNew ? 'Créer le dossier' : 'Enregistrer'}</button></div>
    </form>`, { width: 760 });
  m.el.querySelector('#client-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(e.target));
    try {
      const res = isNew ? await api('/companies', { method: 'POST', body }) : await api(`/companies/${c.id}`, { method: 'PUT', body });
      if (isNew) { state.companyId = res.company.id; store('ec_company', String(res.company.id)); }
      m.close();
      toast(isNew ? 'Dossier client créé' : 'Client enregistré');
      if (isNew && CLIENT_ACCESS) openAccessModal(res.company, true);
      viewClients();
    } catch (err) { toast(err.message, 'error'); }
  });
  m.el.querySelector('#cf-delete')?.addEventListener('click', async () => {
    if (!confirm(`Supprimer le dossier ${c.name}, tous ses documents et toutes ses écritures ?`)) return;
    await api(`/companies/${c.id}`, { method: 'DELETE' });
    m.close();
    if (state.companyId === c.id) state.companyId = null;
    await loadCompanies();
    renderSidebar();
    viewClients();
  });
}

// Accès au dossier : inviter le client, voir et retirer les accès.
async function openAccessModal(c, justCreated = false) {
  const m = openModal(`Accès au dossier ${c.name}`, '<div style="padding:18px 20px" id="access-body">Chargement…</div>', { width: 820 });
  const body = m.el.querySelector('#access-body');
  let lastResult = null;
  const load = async () => {
    const { owner, members, invitations } = await api(`/companies/${c.id}/members`);
    const roleLabel = { owner: 'Cabinet (propriétaire)', staff: 'Collaborateur', client: 'Client' };
    body.innerHTML = `
      ${justCreated ? '<div class="alert info">Dossier créé ✓ Invitez maintenant votre client : il pourra scanner et envoyer ses documents lui-même, depuis son téléphone.</div>' : ''}
      <div class="grid-2">
        <div>
          <h3>Inviter</h3>
          <p class="small muted" style="margin:6px 0 10px">Le client envoie ses documents et suit leur traitement.</p>
          <div class="field"><label for="inv-label">Nom (facultatif)</label><input id="inv-label" placeholder="ex. M. Ben Salah, gérant"></div>
          <button class="primary" id="inv-create">Créer le lien</button>
          <div id="inv-result"></div>
        </div>
        <div>
          <h3>Personnes ayant accès</h3>
          <ul class="checks">
            ${owner ? `<li class="check"><span>🏢</span><div><b>${esc(owner.name || owner.email)}</b><div class="small muted">${esc(owner.email)} · ${roleLabel.owner}</div></div></li>` : ''}
            ${members.map((u) => `<li class="check"><span>${u.role === 'client' ? '👤' : '🧑‍💼'}</span><div><b>${esc(u.name || u.email || 'Client')}</b><div class="small muted">${u.link ? 'Accès par lien' : esc(u.email)} · ${roleLabel[u.role] || u.role}</div></div>
              <button class="ghost small danger" data-revoke="${u.id}">Retirer</button></li>`).join('')}
          </ul>
          ${invitations.length ? `<h3 style="margin-top:14px">Liens d'accès et invitations</h3><ul class="checks">${invitations.map((i) => `<li class="check"><span>${i.access_link ? '🔗' : '✉️'}</span><div><b>${esc(i.label || roleLabel[i.role])}</b>
            <div class="small muted">${i.access_link ? `Lien d'accès client permanent${i.used_at ? ' · déjà ouvert' : ''}` : `${roleLabel[i.role]} · valable jusqu'au ${fmtDate(i.expires_at)}`}</div></div>
            <button class="ghost small" data-copy="${esc(i.url)}">Copier</button><button class="ghost small danger" data-cancel="${esc(i.token)}">Annuler</button></li>`).join('')}</ul>` : ''}
        </div>
      </div>`;
    body.querySelector('#inv-create').addEventListener('click', async () => {
      const r = await api(`/companies/${c.id}/invitations`, { method: 'POST', body: { label: body.querySelector('#inv-label').value } });
      lastResult = { url: r.url, html: `
        <div class="invite-box">
          <div class="qr-box">${r.qr}</div>
          <input readonly value="${esc(r.url)}" id="inv-url" aria-label="Lien d'accès">
          <div class="row" style="margin-top:8px"><button class="small primary" id="inv-copy">📋 Copier le lien</button></div>
          <p class="small muted" style="margin:8px 0 0">${r.access_link
            ? 'Lien permanent : le client l\'ouvre sur son téléphone (ou scanne le QR code) et arrive directement sur son dossier, sans mot de passe. Annulez le lien pour lui retirer l\'accès.'
            : 'Lien à usage unique, valable 14 jours.'}</p>
        </div>` };
      await load();
    });
    if (lastResult) {
      body.querySelector('#inv-result').innerHTML = lastResult.html;
      body.querySelector('#inv-copy').addEventListener('click', () => copyText(lastResult.url));
    }
    body.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', () => copyText(b.dataset.copy)));
    body.querySelectorAll('[data-cancel]').forEach((b) => b.addEventListener('click', async () => {
      await api(`/companies/${c.id}/invitations/${encodeURIComponent(b.dataset.cancel)}`, { method: 'DELETE' });
      load();
    }));
    body.querySelectorAll('[data-revoke]').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm('Retirer l\'accès de cette personne au dossier ?')) return;
      await api(`/companies/${c.id}/members/${b.dataset.revoke}`, { method: 'DELETE' });
      toast('Accès retiré');
      load();
    }));
  };
  try { await load(); } catch (err) { body.innerHTML = `<div class="alert error">${esc(err.message)}</div>`; }
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast('Lien copié'); } catch { prompt('Copiez le lien :', text); }
}

// --- Espace client ---------------------------------------------------------------------

async function viewClientHome(seq = routeSeq) {
  const c = company();
  const { documents } = await api(`/companies/${c.id}/documents?limit=15`);
  const month = new Date().toISOString().slice(0, 7);
  const thisMonth = documents.filter((d) => String(d.created_at).startsWith(month)).length;
  const inProgress = documents.filter((d) => d.status === 'pending' || d.status === 'processing').length;
  const done = documents.filter((d) => d.status === 'done').length;
  if (seq !== routeSeq) return;
  main().innerHTML = `
    <div class="page-head"><h1>Bonjour ${esc(state.user.name || '')} 👋</h1><span class="muted">${esc(c.name)}</span></div>
    <div class="alert info">Envoyez ici toutes vos pièces : factures d'achat et de vente, tickets, relevés bancaires. Votre comptable les reçoit immédiatement et l'IA en fait la saisie.</div>
    <div class="kpis">
      <div class="card kpi hero"><div class="label">Envoyés ce mois-ci</div><div class="value" data-count="${thisMonth}">${thisMonth}</div></div>
      <div class="card kpi hoverable"><div class="label">En cours de lecture</div><div class="value" data-count="${inProgress}">${inProgress}</div></div>
      <div class="card kpi hoverable"><div class="label">Traités</div><div class="value" style="color:var(--ok)" data-count="${done}">${done}</div></div>
    </div>
    <div class="dash-grid" style="margin-top:16px">
      <div class="stack">
        ${uploadCard()}
        <div class="card"><div class="row" style="margin-bottom:8px"><h2 style="margin:0">Mes derniers envois</h2><span class="spacer"></span><a href="#/documents">Tout voir →</a></div>${documentsTable(documents)}</div>
      </div>
      <div class="card">
        <h2>📱 Scanner avec mon téléphone</h2>
        <p class="muted small">Scannez ce QR code avec l'appareil photo de votre téléphone : vous pourrez photographier vos factures directement.</p>
        <div id="qr-slot" class="qr-box"><span class="muted small">Génération…</span></div>
      </div>
    </div>`;
  bindUpload(() => viewClientHome());
  bindDocRows();
  generateQr(main().querySelector('#qr-slot'));
  if (inProgress) startPolling(viewClientHome, 5000);
  else stopPolling();
}

function viewClientDocument({ document: doc, pages }) {
  const x = doc.extracted || {};
  const inv = x.invoice || {};
  const preview = pages.map((p) => (p.mime === 'application/pdf' || isSheetMime(p.mime)
    ? `<iframe src="/api/documents/${doc.id}/pages/${p.page_no}" title="Page ${p.page_no}"></iframe>`
    : `<img src="/api/documents/${doc.id}/pages/${p.page_no}" alt="Page ${p.page_no}" loading="lazy">`)).join('');
  const statusText = {
    pending: 'Votre document est dans la file : l\'IA va le lire dans un instant.',
    processing: 'L\'IA est en train de lire votre document.',
    done: 'Document lu et transmis à votre comptable ✓',
    review: 'Document lu ; votre comptable va vérifier quelques points.',
    duplicate: 'Ce document avait déjà été envoyé : il n\'est pas compté deux fois.',
    error: 'Le document n\'a pas pu être lu. Votre comptable est prévenu ; vous pouvez aussi le renvoyer avec une photo plus nette.',
  };
  main().innerHTML = `
    <div class="page-head"><a href="#/documents" class="btn">← Mes documents</a><h1>${esc(doc.summary || doc.original_name)}</h1>${badge(doc.status)}</div>
    <div class="doc-grid">
      <div class="card preview">${preview}</div>
      <div class="stack">
        <div class="alert ${doc.status === 'error' ? 'error' : doc.status === 'done' ? 'info' : 'warn'}">${statusText[doc.status] || ''}</div>
        ${doc.extracted && x.doc_type !== 'releve_bancaire' ? `<div class="card"><h2>Ce que l'IA a lu</h2><dl class="kv">
          <dt>Type</dt><dd>${esc(DOC_TYPE_LABELS[x.doc_type] || x.doc_type)}</dd>
          <dt>Fournisseur</dt><dd>${esc(inv.supplier_name)}</dd>
          <dt>Client</dt><dd>${esc(inv.customer_name)}</dd>
          <dt>N° / date</dt><dd>${esc(inv.number)} — ${fmtDate(inv.date)}</dd>
          <dt>Total TTC</dt><dd class="mono">${money(inv.total_ttc)} DT</dd></dl></div>` : ''}
        ${x.doc_type === 'releve_bancaire' ? `<div class="card"><h2>Relevé bancaire</h2><p>${x.bank?.transactions?.length || 0} mouvement(s) lus, du ${fmtDate(x.bank?.period_start)} au ${fmtDate(x.bank?.period_end)}.</p></div>` : ''}
        <p class="small muted">Envoyé le ${fmtDateTime(doc.created_at)} ${doc.source === 'mobile' ? 'depuis le téléphone' : 'depuis le site'}.</p>
      </div>
    </div>`;
  if (doc.status === 'pending' || doc.status === 'processing') {
    clearInterval(pollTimer);
    const seq = routeSeq;
    pollTimer = setInterval(async () => {
      if (seq !== routeSeq) return clearInterval(pollTimer);
      const d = await api(`/documents/${doc.id}`).catch(() => null);
      if (d && seq === routeSeq && d.document.status !== doc.status) { clearInterval(pollTimer); viewClientDocument(d); }
    }, 4000);
  }
}

// --- Mon cabinet : équipe, affectation des dossiers et activité --------------------------------
// Chaque cabinet est un espace séparé : ses utilisateurs voient tous ses dossiers
// et le travail des uns et des autres. Un autre cabinet ne voit rien.

// --- Agent : file « À vérifier » -------------------------------------------------------
// Ce que l'agent n'a pas validé seul, avec sa question et ses propositions. Chaque réponse
// est apprise : le même tiers ou libellé passera tout seul la prochaine fois.
const AGENT_SOURCES = { facture: '🧾 Facture', historique: '🕘 Historique', ia: '✨ IA' };
let agentFilter = '';

async function viewAgent() {
  if (isClient()) { location.hash = '#/dashboard'; return; }
  const seq = routeSeq;
  const year = state.year;
  const [q] = await Promise.all([api(`/companies/${state.companyId}/queue?year=${year}`), loadPlan()]);
  if (seq !== routeSeq) return;
  const { items, dossiers, stats } = q;
  const c = company();
  if (c) { c.to_check = items.length; renderSidebar(); }
  const totalYear = stats.agent + stats.human + stats.draft;
  const pct = totalYear ? Math.round((stats.agent / totalYear) * 100) : 0;
  const groups = new Map();
  for (const it of items) if (it.group) groups.set(it.group, (groups.get(it.group) || 0) + 1);

  main().innerHTML = `
    <div class="page-head"><h1>🤖 À vérifier</h1><span class="spacer"></span><span class="muted">${esc(c?.name || '')} · exercice ${year}</span></div>
    <p class="muted" style="margin-top:-6px">L'agent valide seul ce qui est sûr. Ici, seulement ce qui demande votre avis : répondez une fois, il s'en souviendra pour les prochains documents.</p>
    <div class="kpis" style="margin-bottom:16px">
      <div class="card kpi"><div class="label">Validées par l'agent en ${year}</div><div class="value">${stats.agent}</div><div class="small muted">${pct} % des écritures des documents</div></div>
      <div class="card kpi"><div class="label">Validées par l'équipe en ${year}</div><div class="value">${stats.human}</div></div>
      <div class="card kpi"><div class="label">À vérifier en ${year}</div><div class="value">${items.length}</div></div>
    </div>
    ${dossiers.filter((d) => d.id !== state.companyId).length ? `<div class="row" style="margin-bottom:12px;flex-wrap:wrap;gap:6px">
      <span class="small muted">Autres dossiers à vérifier en ${year} :</span>
      ${dossiers.filter((d) => d.id !== state.companyId).map((d) => `<button class="small" data-dossier="${d.id}">${esc(d.name)} <span class="count-chip">${d.n}</span></button>`).join('')}
    </div>` : ''}
    ${items.length ? `<div class="card">
      <div class="row bank-actions">
        <label class="small" style="display:flex;align-items:center;gap:6px;margin:0"><input type="checkbox" id="aq-all"> Tout sélectionner</label>
        <span class="small muted" id="aq-count">0 sélectionnée</span>
        <span class="spacer"></span>
        <input type="search" id="aq-search" placeholder="Filtrer : libellé, tiers, compte, montant…" value="${esc(agentFilter)}" style="width:260px" aria-label="Filtrer">
        <button id="aq-accept" disabled title="Prend la première proposition de l'agent pour chaque écriture sélectionnée qui en a une">✨ Accepter les propositions</button>
        <button class="primary" id="aq-validate" disabled>✓ Valider la sélection</button>
      </div>
      <div class="table-wrap"><table class="agent-table">
        <thead><tr><th></th><th>Date</th><th>Opération et question de l'agent</th><th class="num">Montant</th><th>Compte</th><th></th></tr></thead>
        <tbody>${items.map((it) => agentRowHtml(it, groups)).join('')}</tbody>
      </table></div>
    </div>` : `<div class="card empty-state" style="text-align:center;padding:40px">
      <div style="font-size:42px">✅</div><h2>Rien à vérifier en ${year}</h2>
      <p class="muted">L'agent a tout traité dans cet exercice. Les nouveaux documents passeront ici seulement s'ils posent une question.</p></div>`}
    `;


  main().querySelectorAll('[data-dossier]').forEach((b) => b.addEventListener('click', () => {
    state.companyId = Number(b.dataset.dossier);
    store('ec_company', String(state.companyId));
    viewAgent();
  }));
  if (items.length) bindAgentTable(items);
}

function agentRowHtml(it, groups) {
  const amount = it.sens === 'entree' ? `<span class="pos">+ ${money(it.amount)}</span>` : it.sens === 'sortie' ? `<span class="neg">− ${money(it.amount)}</span>` : money(it.amount);
  const similar = (groups.get(it.group) || 1) - 1;
  return `<tr data-id="${it.id}" data-group="${esc(it.group || '')}" data-search="${esc(`${it.label} ${it.partner} ${it.account} ${it.account_label} ${it.amount}`.toLowerCase())}">
    <td><input type="checkbox" class="aq-sel" aria-label="Sélectionner"></td>
    <td class="small nowrap">${fmtDate(it.date)}</td>
    <td><b>${esc(it.label)}</b>${it.partner ? ` <span class="small muted">· ${esc(it.partner)}</span>` : ''}
      ${it.note ? `<div class="agent-note">🤖 ${esc(it.note)}</div>` : ''}
      ${it.suggestions.length ? `<div class="agent-sugs">${it.suggestions.map((s, i) => `<button class="small sug" data-sug="${i}" title="${esc(s.reason)}">${AGENT_SOURCES[s.source] || ''} ${esc(s.account)} — ${esc(s.account_label || '')}<span class="small muted"> · ${esc(s.reason)}</span></button>`).join('')}</div>` : ''}
      <div class="small"><a href="#/documents/${it.document_id}">Voir le document</a>${similar > 0 ? ` · <span class="muted">${similar} semblable${similar > 1 ? 's' : ''} dans la liste</span>` : ''}</div></td>
    <td class="num nowrap">${amount}</td>
    <td style="min-width:240px">${it.editable
      ? `<input class="aq-acc" value="${esc(it.account)}" data-orig="${esc(it.account)}" aria-label="Compte">
         <input class="aq-lab small" value="${esc(it.account_label)}" placeholder="Intitulé (nouveau compte)" aria-label="Intitulé du compte">`
      : `<span class="small">${esc(it.account)} ${esc(it.account_label)}</span><div class="small muted">${it.lines} lignes : modifier dans le document</div>`}</td>
    <td class="nowrap"><button class="small primary aq-ok">✓ Valider</button></td>
  </tr>`;
}

function bindAgentTable(items) {
  const byId = new Map(items.map((it) => [String(it.id), it]));
  const tbody = main().querySelector('.agent-table tbody');
  const rows = () => [...tbody.querySelectorAll('tr[data-id]')];
  const visible = () => rows().filter((tr) => !tr.classList.contains('hidden'));
  const selected = () => visible().filter((tr) => tr.querySelector('.aq-sel').checked);
  const refresh = () => {
    const sel = selected();
    main().querySelector('#aq-count').textContent = `${sel.length} sélectionnée${sel.length > 1 ? 's' : ''}`;
    main().querySelector('#aq-validate').disabled = !sel.length;
    main().querySelector('#aq-accept').disabled = !sel.some((tr) => byId.get(tr.dataset.id).suggestions.length && byId.get(tr.dataset.id).editable);
  };
  const applyFilter = () => {
    const t = agentFilter.trim().toLowerCase();
    rows().forEach((tr) => tr.classList.toggle('hidden', Boolean(t) && !tr.dataset.search.includes(t)));
    refresh();
  };
  const labelOf = (code) => state.plan?.accounts?.[code] || '';
  const setAccount = (tr, code, label, thirdParty, source = '') => {
    const acc = tr.querySelector('.aq-acc');
    if (!acc) return;
    acc.value = code;
    tr.querySelector('.aq-lab').value = label || labelOf(code);
    tr.dataset.tp = thirdParty ?? '';
    tr.dataset.src = source;
    tr.classList.toggle('changed', code !== acc.dataset.orig);
  };
  const payload = (tr) => {
    const it = byId.get(tr.dataset.id);
    const item = { entry_id: it.id };
    const acc = tr.querySelector('.aq-acc');
    if (acc && acc.value.trim() && acc.value.trim() !== acc.dataset.orig) {
      item.account = acc.value.trim();
      item.account_label = tr.querySelector('.aq-lab').value.trim();
      if (tr.dataset.tp) item.third_party = tr.dataset.tp;
      if (tr.dataset.src === 'facture') item.learn = false;
    }
    return item;
  };
  const send = async (trs) => {
    const list = trs.map(payload);
    if (list.some((i) => i.account && i.account.startsWith('461'))
      && !confirm('Certaines écritures restent en compte d\'attente 461. Les valider quand même ?')) return;
    if (!confirmNewAccounts(list)) return;
    try {
      const r = await api(`/companies/${state.companyId}/queue/resolve`, { method: 'POST', body: { items: list } });
      await afterAccountsSync(r);
      trs.forEach((tr) => tr.remove());
      const c = company();
      if (c) { c.to_check = Math.max(0, (c.to_check || 0) - trs.length); renderSidebar(); }
      toast(`${trs.length} écriture${trs.length > 1 ? 's' : ''} validée${trs.length > 1 ? 's' : ''} ✓${r.updated ? ' — l\'agent s\'en souviendra' : ''}`);
      if (!rows().length) viewAgent(); else refresh();
    } catch (err) { toast(err.message, 'error'); }
  };

  tbody.addEventListener('focusin', (e) => {
    const t = e.target;
    if (t.matches('.aq-acc')) autocomplete(t, { source: () => accountItems(true), onPick: () => { setAccount(t.closest('tr'), t.value, ''); } });
  });
  tbody.addEventListener('change', (e) => {
    const tr = e.target.closest('tr');
    if (e.target.matches('.aq-acc')) setAccount(tr, e.target.value.trim(), labelOf(e.target.value.trim()) || tr.querySelector('.aq-lab').value);
    if (e.target.matches('.aq-sel')) refresh();
  });
  tbody.addEventListener('click', (e) => {
    const tr = e.target.closest('tr');
    if (!tr) return;
    const sug = e.target.closest('[data-sug]');
    if (sug) {
      const s = byId.get(tr.dataset.id).suggestions[Number(sug.dataset.sug)];
      setAccount(tr, s.account, s.account_label, s.third_party || '', s.source);
      tr.querySelectorAll('[data-sug]').forEach((b) => b.classList.toggle('primary', b === sug));
      // Mêmes libellés dans la liste : proposer d'appliquer le même compte.
      const same = s.source === 'facture' ? [] : rows().filter((o) => o !== tr && o.dataset.group && o.dataset.group === tr.dataset.group);
      if (same.length && confirm(`Appliquer aussi le compte ${s.account} aux ${same.length} opération(s) semblable(s) de la liste ?`)) {
        same.forEach((o) => { setAccount(o, s.account, s.account_label, s.third_party || '', s.source); o.querySelector('.aq-sel').checked = true; });
        tr.querySelector('.aq-sel').checked = true;
        refresh();
      }
      return;
    }
    if (e.target.closest('.aq-ok')) send([tr]);
  });
  main().querySelector('#aq-all').addEventListener('change', (e) => { visible().forEach((tr) => { tr.querySelector('.aq-sel').checked = e.target.checked; }); refresh(); });
  main().querySelector('#aq-search').addEventListener('input', (e) => { agentFilter = e.target.value; applyFilter(); });
  main().querySelector('#aq-validate').addEventListener('click', () => send(selected()));
  main().querySelector('#aq-accept').addEventListener('click', () => {
    const sel = selected().filter((tr) => byId.get(tr.dataset.id).suggestions.length && byId.get(tr.dataset.id).editable);
    sel.forEach((tr) => {
      const s = byId.get(tr.dataset.id).suggestions[0];
      setAccount(tr, s.account, s.account_label, s.third_party || '', s.source);
      tr.querySelector('[data-sug="0"]')?.classList.add('primary');
    });
    toast(`${sel.length} proposition(s) appliquée(s) : vérifiez puis « Valider la sélection »`);
  });
  applyFilter();
}

const CAB_ROLES = { admin: 'Administrateur', member: 'Collaborateur' };
let cabinetActivityUser = '';

function activityText(a) {
  if (a.kind === 'document') return `a importé <b>${esc(a.label)}</b>${a.n > 1 ? ` <span class="muted">(${a.n} pages)</span>` : ''}`;
  return `a validé <b>${a.n} écriture${a.n > 1 ? 's' : ''}</b> · ${esc(a.label)}`;
}

async function viewCabinet() {
  if (state.user.kind === 'client') { location.hash = '#/dashboard'; return; }
  const seq = routeSeq;
  const [data, act, lv] = await Promise.all([
    api('/cabinet'),
    api(`/cabinet/activity?limit=80${cabinetActivityUser ? `&user=${cabinetActivityUser}` : ''}`),
    api('/agent/levels').catch(() => null),
  ]);
  if (seq !== routeSeq) return;
  const { cabinet, me, members, permissions = {} } = data;
  const levels = lv?.levels;
  const level = cabinet.agent_level || 'auto';
  const admin = me.role === 'admin';
  const write = me.perms?.cabinet === 'write'; // administrateur, ou collaborateur avec accès en modification
  const roleChoices = Object.entries(CAB_ROLES).filter(([k]) => admin || k !== 'admin');
  const sum = (k) => members.reduce((a, m) => a + (m[k] || 0), 0);
  const nameOf = (m) => esc(m.name || m.email);
  const CAB_ACCESS = { none: 'Aucun accès', read: 'Lecture', write: 'Lecture et modification' };
  const permCols = Object.entries(permissions);
  const staff = members.filter((m) => m.role !== 'admin');
  const permCell = (m, k, p) => {
    const v = m.perms[k];
    if (p.values) {
      return admin ? `<select class="cab-perm" data-perm="${k}" aria-label="${esc(p.label)} : ${nameOf(m)}">${p.values.map((x) => `<option value="${x}" ${v === x ? 'selected' : ''}>${CAB_ACCESS[x] || x}</option>`).join('')}</select>`
        : esc(CAB_ACCESS[v] || v);
    }
    return admin ? `<input type="checkbox" class="cab-perm" data-perm="${k}" aria-label="${esc(p.label)} : ${nameOf(m)}" ${v ? 'checked' : ''}>`
      : (v ? '<span class="pos">✓</span>' : '<span class="muted">—</span>');
  };
  main().innerHTML = `
    <div class="page-head"><h1>🏢 ${esc(cabinet.name)}</h1><span class="spacer"></span>
      ${write ? '<button id="cab-rename">✎ Renommer le cabinet</button>' : ''}</div>
    ${write ? '' : '<div class="alert info small" style="margin-bottom:12px">👁 Accès en lecture seule à « Mon cabinet ».</div>'}
    <p class="muted" style="margin-top:-6px">Espace privé du cabinet : les administrateurs voient tous les dossiers, un collaborateur ceux qui lui sont affectés. Aucun autre cabinet n'y a accès.</p>
    <div class="kpis" style="margin-bottom:16px">
      <div class="card kpi"><div class="label">Utilisateurs</div><div class="value">${members.length}</div></div>
      <div class="card kpi"><div class="label">Dossiers clients</div><div class="value">${cabinet.dossiers}</div></div>
      <div class="card kpi"><div class="label">Documents importés ce mois</div><div class="value">${sum('documents_month')}</div><div class="small muted">${sum('pages_month')} page(s)</div></div>
      <div class="card kpi"><div class="label">Écritures validées ce mois</div><div class="value">${sum('validated_month')}</div></div>
    </div>
    <div class="card" style="margin-bottom:16px">
      <h2>Équipe</h2>
      <div class="table-wrap"><table>
        <thead><tr><th>Utilisateur</th><th>Rôle</th><th class="num">Documents ce mois</th><th class="num">Écritures validées ce mois</th><th>Dernière activité</th><th></th></tr></thead>
        <tbody>${members.map((m) => `<tr data-member="${m.id}">
          <td><b>${nameOf(m)}</b>${m.id === me.id ? ' <span class="badge auto">vous</span>' : ''}<div class="small muted">${esc(m.email)}</div></td>
          <td>${admin && m.id !== me.id
            ? `<select class="cab-role" aria-label="Rôle de ${nameOf(m)}">${Object.entries(CAB_ROLES).map(([k, l]) => `<option value="${k}" ${m.role === k ? 'selected' : ''}>${l}</option>`).join('')}</select>`
            : CAB_ROLES[m.role] || m.role}</td>
          <td class="num">${m.documents_month}<div class="small muted">${m.pages_month} page(s)</div></td>
          <td class="num">${m.validated_month}</td>
          <td class="small">${m.last_activity ? fmtDateTime(m.last_activity) : '<span class="muted">—</span>'}</td>
          <td class="nowrap">
            <button class="small" data-act-user="${m.id}">Voir son activité</button>
            ${m.id === me.id ? '<button class="small" id="my-password">🔑 Changer mon mot de passe</button>' : ''}
            ${admin && m.id !== me.id ? `<button class="small" data-reset="${m.id}" title="Créer un lien pour choisir un nouveau mot de passe">🔑 Mot de passe</button>
              <button class="small danger" data-remove="${m.id}">Retirer</button>` : ''}
          </td>
        </tr>`).join('')}</tbody>
      </table></div>
    </div>
    ${permCols.length ? `<div class="card" style="margin-bottom:16px">
      <h2>Droits des collaborateurs</h2>
      <p class="small muted">Les administrateurs ont tous les droits. ${admin ? 'Cochez ce que chaque collaborateur peut faire : c\'est enregistré tout de suite.' : 'Seul un administrateur peut les changer.'}</p>
      ${staff.length ? `<div class="table-wrap"><table class="perm-table">
        <thead><tr><th>Collaborateur</th>${permCols.map(([, p]) => `<th class="${p.values ? '' : 'center'}">${esc(p.label)}</th>`).join('')}</tr></thead>
        <tbody>${staff.map((m) => `<tr data-perm-user="${m.id}"><td><b>${nameOf(m)}</b>${m.id === me.id ? ' <span class="badge auto">vous</span>' : ''}</td>
          ${permCols.map(([k, p]) => `<td class="${p.values ? '' : 'center'}">${permCell(m, k, p)}</td>`).join('')}</tr>`).join('')}</tbody>
      </table></div>` : '<p class="small muted">Aucun collaborateur pour l\'instant : seuls des administrateurs dans le cabinet.</p>'}
    </div>` : ''}
    ${admin && staff.length ? `<div class="card" style="margin-bottom:16px" id="cab-access"></div>` : ''}
    ${write && levels ? `<details class="card" style="margin-bottom:16px">
      <summary><b>⚙️ Réglages de l'agent IA</b> <span class="small muted">(pour tous les dossiers du cabinet) · ${esc(levels[level]?.label || '')}</span></summary>
      <div style="margin-top:12px">
        ${Object.entries(levels).map(([k, l]) => `<label class="agent-level"><input type="radio" name="agent-level" value="${k}" ${k === level ? 'checked' : ''}>
          <span><b>${esc(l.label)}</b><br><span class="small muted">${esc(l.help)}</span></span></label>`).join('')}
        <label class="agent-level"><input type="checkbox" id="agent-ai" ${cabinet.agent_ai !== false ? 'checked' : ''}>
          <span><b>Suggestions de l'IA pour les mouvements inconnus</b><br><span class="small muted">Un court appel à l'IA par relevé, seulement s'il reste des mouvements sans piste. Toujours une simple proposition.</span></span></label>
        <button class="primary" id="agent-save" style="margin-top:8px">Enregistrer</button>
      </div>
    </details>` : ''}
    ${write ? `<div class="card" style="margin-bottom:16px">
      <h2>Créer le compte d'un collaborateur</h2>
      <p class="small muted">Donnez-lui ensuite son email et ce mot de passe : il pourra le changer (« 🔑 Mon mot de passe » en bas du menu). Il ne voit que les dossiers que l'administrateur lui affecte.</p>
      <form id="cab-new-user" class="row" style="flex-wrap:wrap;gap:8px">
        <input name="name" placeholder="Nom" style="max-width:200px" required>
        <input name="email" type="email" placeholder="Email" style="max-width:240px" required>
        <input name="password" type="text" minlength="8" placeholder="Mot de passe (8 caractères min.)" style="max-width:240px" required autocomplete="off">
        <select name="role" style="width:auto">${roleChoices.map(([k, l]) => `<option value="${k}" ${k === 'member' ? 'selected' : ''}>${l}</option>`).join('')}</select>
        <button class="primary">Créer le compte</button>
      </form>
    </div>` : ''}
    <div class="card">
      <div class="row" style="margin-bottom:10px"><h2 style="margin:0">Activité de l'équipe</h2><span class="spacer"></span>
        <select id="cab-act-user" style="width:auto" aria-label="Filtrer l'activité par utilisateur">
          <option value="">Toute l'équipe</option>
          ${members.map((m) => `<option value="${m.id}" ${String(m.id) === String(cabinetActivityUser) ? 'selected' : ''}>${nameOf(m)}</option>`).join('')}
        </select>
        <select id="cab-act-days" style="width:auto" aria-label="Période à exporter">
          <option value="30">30 derniers jours</option><option value="90" selected>90 derniers jours</option><option value="365">12 derniers mois</option><option value="0">Toutes les dates</option>
        </select>
        <button id="cab-act-export" title="Journal des activités en Excel, pour l'utilisateur et la période choisis">⬇ Exporter en Excel</button></div>
      ${act.activity.length ? `<div class="table-wrap"><table class="activity-table"><tbody>${act.activity.map((a) => `<tr class="${a.document_id ? 'clickable' : ''}" ${a.document_id ? `data-open-doc="${a.document_id}" data-company="${a.company_id}"` : ''}>
          <td class="small nowrap">${fmtDateTime(a.at)}</td>
          <td><b>${esc(a.who_name)}</b> ${activityText(a)}</td>
          <td class="small"><span class="muted">Dossier</span> ${esc(a.company_name)}</td>
        </tr>`).join('')}</tbody></table></div>` : '<p class="muted">Aucune activité sur les 90 derniers jours.</p>'}
    </div>`;

  main().querySelectorAll('.cab-perm').forEach((el) => el.addEventListener('change', async () => {
    const tr = el.closest('tr');
    const perms = {};
    tr.querySelectorAll('.cab-perm').forEach((x) => { perms[x.dataset.perm] = x.type === 'checkbox' ? x.checked : x.value; });
    try {
      await api(`/cabinet/members/${tr.dataset.permUser}/permissions`, { method: 'PUT', body: { perms } });
      toast(`Droits de ${tr.querySelector('b').textContent} enregistrés`);
    } catch (err) { toast(err.message, 'error'); viewCabinet(); }
  }));
  main().querySelector('#cab-act-export').addEventListener('click', (e) => downloadReport(
    `/api/cabinet/activity/export.xlsx?days=${main().querySelector('#cab-act-days').value}${cabinetActivityUser ? `&user=${cabinetActivityUser}` : ''}`,
    e.currentTarget, 'journal-activites.xlsx'));
  main().querySelector('#agent-save')?.addEventListener('click', async () => {
    try {
      await api('/cabinet/agent', { method: 'PUT', body: { level: main().querySelector('input[name=agent-level]:checked')?.value, ai: main().querySelector('#agent-ai').checked } });
      toast('Réglages de l\'agent enregistrés : ils s\'appliquent aux prochains documents');
      viewCabinet();
    } catch (err) { toast(err.message, 'error'); }
  });
  main().querySelector('#cab-rename')?.addEventListener('click', async () => {
    const name = prompt('Nom du cabinet :', cabinet.name);
    if (!name || !name.trim()) return;
    try {
      await api('/cabinet', { method: 'PUT', body: { name } });
      state.user.cabinet_name = name.trim();
      const link = root.querySelector('.cabinet-link');
      if (link) link.textContent = `🏢 ${name.trim()}`;
      toast('Cabinet renommé');
      viewCabinet();
    } catch (err) { toast(err.message, 'error'); }
  });
  main().querySelectorAll('.cab-role').forEach((sel) => sel.addEventListener('change', async () => {
    const id = sel.closest('tr').dataset.member;
    try {
      await api(`/cabinet/members/${id}`, { method: 'PUT', body: { role: sel.value } });
      toast('Rôle modifié');
    } catch (err) { toast(err.message, 'error'); viewCabinet(); }
  }));
  main().querySelectorAll('[data-remove]').forEach((b) => b.addEventListener('click', async () => {
    const m = members.find((x) => String(x.id) === b.dataset.remove);
    if (!confirm(`Retirer ${m.name || m.email} du cabinet ?\n\nIl perdra l'accès à tous les dossiers du cabinet, y compris ceux qu'il a créés. Son travail (documents, écritures validées) reste dans les dossiers.`)) return;
    try {
      await api(`/cabinet/members/${b.dataset.remove}`, { method: 'DELETE' });
      toast('Utilisateur retiré du cabinet');
      viewCabinet();
    } catch (err) { toast(err.message, 'error'); }
  }));
  main().querySelector('#my-password')?.addEventListener('click', openPasswordModal);
  const accessCard = main().querySelector('#cab-access');
  if (accessCard) renderAccess(accessCard, staff).catch((err) => toast(err.message, 'error'));
  main().querySelector('#cab-new-user')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(e.target));
    try {
      const { user, url } = await api('/cabinet/members', { method: 'POST', body });
      accessUser = user.id;
      await viewCabinet();
      main().querySelector('#cab-access')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      const { el } = openModal(`Compte créé : ${user.name || user.email}`, `<div style="padding:18px 20px">
        <p style="margin-top:0">Envoyez ce lien à <b>${esc(user.name || user.email)}</b> pour se connecter à EasyCompta.</p>
        <input readonly value="${esc(url)}" aria-label="Lien de connexion">
        <div class="row" style="margin-top:8px"><button class="small primary" id="nu-copy">📋 Copier le lien</button></div>
        <p class="small muted" style="margin:10px 0 0">Son email est déjà rempli : donnez-lui aussi le mot de passe que vous avez choisi.${isLocal() ? ' Le lien marche sur les ordinateurs du même réseau que ce serveur.' : ''}</p></div>`, { width: 560 });
      el.querySelector('#nu-copy').addEventListener('click', () => copyText(url));
    } catch (err) { toast(err.message, 'error'); }
  });
  main().querySelectorAll('[data-reset]').forEach((b) => b.addEventListener('click', async () => {
    const m = members.find((x) => String(x.id) === b.dataset.reset);
    if (!confirm(`Créer un lien de réinitialisation du mot de passe pour ${m.name || m.email} ?\n\nTransmettez-le uniquement à cette personne : il permet d'entrer dans son compte.`)) return;
    try {
      const r = await api(`/cabinet/members/${m.id}/reset-link`, { method: 'POST' });
      const msg = `Bonjour${m.name ? ` ${m.name}` : ''}, voici le lien pour choisir un nouveau mot de passe EasyCompta (valable 24 h, une seule fois) : ${r.url}`;
      const { el } = openModal(`Mot de passe de ${m.name || m.email}`, `<div style="padding:18px 20px">
        <p style="margin-top:0">Envoyez ce lien à <b>${esc(m.name || m.email)}</b> : il choisira lui-même son nouveau mot de passe.</p>
        <input readonly value="${esc(r.url)}" aria-label="Lien de réinitialisation">
        <div class="row" style="margin-top:8px">
          <button class="small" id="rs-copy">📋 Copier le lien</button>
          <a class="btn small" target="_blank" rel="noopener" href="https://wa.me/?text=${encodeURIComponent(msg)}">WhatsApp</a>
          <a class="btn small" href="mailto:${encodeURIComponent(m.email)}?subject=${encodeURIComponent('EasyCompta : nouveau mot de passe')}&body=${encodeURIComponent(msg)}">E-mail</a>
        </div>
        <p class="small muted" style="margin:10px 0 0">Lien à usage unique, valable 24 h (jusqu'au ${fmtDateTime(r.expires_at)}). Ne le partagez qu'avec cette personne.</p></div>`, { width: 560 });
      el.querySelector('#rs-copy').addEventListener('click', () => copyText(r.url));
    } catch (err) { toast(err.message, 'error'); }
  }));
  main().querySelectorAll('[data-act-user]').forEach((b) => b.addEventListener('click', () => {
    cabinetActivityUser = b.dataset.actUser;
    viewCabinet().then(() => main().querySelector('.activity-table, #cab-act-user')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  }));
  main().querySelector('#cab-act-user').addEventListener('change', (e) => { cabinetActivityUser = e.target.value; viewCabinet(); });
  main().querySelectorAll('[data-open-doc]').forEach((tr) => tr.addEventListener('click', () => {
    const id = Number(tr.dataset.company);
    if (id !== state.companyId) { state.companyId = id; store('ec_company', String(id)); }
    location.hash = `#/documents/${tr.dataset.openDoc}`;
  }));
}

// Affectation des dossiers (administrateur) : pour chaque collaborateur, ce qu'il peut faire
// dans chaque dossier. Chaque choix est enregistré tout de suite.
const ACCESS_LEVELS = { write: 'Lecture et modification', read: 'Lecture seule', none: 'Non visible' };
let accessUser = null;
async function renderAccess(card, staff) {
  const { companies, access } = await api('/cabinet/access');
  const levels = new Map(access.map((a) => [`${a.user_id}-${a.company_id}`, a.level]));
  const user = staff.find((m) => m.id === accessUser) || staff[0];
  accessUser = user.id;
  const levelOf = (id) => levels.get(`${accessUser}-${id}`) || 'none';
  const options = (v) => Object.entries(ACCESS_LEVELS).map(([k, l]) => `<option value="${k}" ${k === v ? 'selected' : ''}>${l}</option>`).join('');
  card.innerHTML = `
    <h2>Affectation des dossiers</h2>
    <p class="small muted">Choisissez un collaborateur, puis son accès à chaque dossier : c'est enregistré tout de suite. Un nouveau dossier reste invisible pour lui tant que vous ne l'affectez pas.</p>
    <div class="row" style="margin-bottom:10px">
      <select id="acc-user" style="width:auto" aria-label="Collaborateur">${staff.map((m) => `<option value="${m.id}" ${m.id === accessUser ? 'selected' : ''}>${esc(m.name || m.email)}</option>`).join('')}</select>
      <input type="search" id="acc-q" placeholder="Rechercher un dossier…" style="max-width:240px" aria-label="Rechercher un dossier">
      <span class="small muted" id="acc-count"></span><span class="spacer"></span>
      <select id="acc-all" style="width:auto" aria-label="Même accès pour tous les dossiers affichés"><option value="">Tous les dossiers affichés…</option>${options()}</select>
    </div>
    <div class="table-wrap" style="max-height:420px;overflow:auto"><table><thead><tr><th>Dossier</th><th style="width:240px">Accès</th></tr></thead>
      <tbody>${companies.map((c) => `<tr data-company="${c.id}"><td><b>${esc(c.name)}</b>${c.matricule_fiscal ? `<div class="small muted">${esc(c.matricule_fiscal)}</div>` : ''}</td>
        <td><select class="acc-level" aria-label="Accès à ${esc(c.name)}">${options(levelOf(c.id))}</select></td></tr>`).join('') || '<tr><td colspan="2" class="muted">Aucun dossier pour l\'instant.</td></tr>'}</tbody></table></div>`;
  const rows = [...card.querySelectorAll('[data-company]')];
  const count = () => { card.querySelector('#acc-count').textContent = `${companies.filter((c) => levelOf(c.id) !== 'none').length} dossier(s) affecté(s) sur ${companies.length}`; };
  const save = async (list, level) => {
    try {
      await api('/cabinet/access', { method: 'PUT', body: { user_id: accessUser, company_ids: list.map((tr) => Number(tr.dataset.company)), level } });
      list.forEach((tr) => { levels.set(`${accessUser}-${tr.dataset.company}`, level); tr.querySelector('.acc-level').value = level; });
      count();
      toast(`${ACCESS_LEVELS[level]} : ${list.length > 1 ? `${list.length} dossiers` : list[0].querySelector('b').textContent}`);
    } catch (err) { toast(err.message, 'error'); renderAccess(card, staff); }
  };
  count();
  card.querySelector('#acc-user').addEventListener('change', (e) => { accessUser = Number(e.target.value); renderAccess(card, staff); });
  card.querySelector('#acc-q').addEventListener('input', (e) => {
    const t = e.target.value.trim().toLowerCase();
    rows.forEach((tr) => { tr.hidden = Boolean(t) && !tr.cells[0].textContent.toLowerCase().includes(t); });
  });
  card.querySelector('#acc-all').addEventListener('change', (e) => {
    const level = e.target.value;
    const shown = rows.filter((tr) => !tr.hidden);
    e.target.value = '';
    if (!level || !shown.length) return;
    const who = staff.find((m) => m.id === accessUser);
    if (confirm(`${ACCESS_LEVELS[level]} pour ${who.name || who.email} sur ${shown.length} dossier(s) ?`)) save(shown, level);
  });
  rows.forEach((tr) => tr.querySelector('.acc-level').addEventListener('change', (e) => save([tr], e.target.value)));
}

function openPasswordModal() {
  const { el, close } = openModal('Changer mon mot de passe', `<form id="pw-form" style="padding:18px 20px">
      <div class="field"><label for="pw-cur">Mot de passe actuel</label><input id="pw-cur" type="password" autocomplete="current-password" required></div>
      <div class="field"><label for="pw-new">Nouveau mot de passe</label><input id="pw-new" type="password" minlength="8" autocomplete="new-password" required></div>
      <div class="field"><label for="pw-new2">Confirmez le nouveau mot de passe</label><input id="pw-new2" type="password" minlength="8" autocomplete="new-password" required></div>
      <p class="small muted" style="margin-top:-4px">8 caractères minimum. Vos autres appareils connectés (téléphone…) devront se reconnecter.</p>
      <div id="pw-error" class="alert error hidden"></div>
      <div class="row"><span class="spacer"></span><button type="button" data-close>Annuler</button><button class="primary">Enregistrer</button></div>
    </form>`, { width: 480 });
  el.querySelector('#pw-cur').focus();
  el.querySelector('#pw-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = el.querySelector('#pw-error');
    const password = el.querySelector('#pw-new').value;
    if (password !== el.querySelector('#pw-new2').value) {
      err.textContent = 'Les deux nouveaux mots de passe ne sont pas identiques.';
      err.classList.remove('hidden');
      return;
    }
    try {
      await api('/auth/password', { method: 'POST', body: { current: el.querySelector('#pw-cur').value, password } });
      close();
      toast('Mot de passe modifié ✓');
    } catch (ex) {
      err.textContent = ex.message;
      err.classList.remove('hidden');
    }
  });
}

// --- Invitation (lien reçu par le client ou un collaborateur) --------------------------------

async function renderInvite(token, mode = 'new', error = '') {
  let info;
  try { info = await api(`/invitations/${encodeURIComponent(token || '')}`); } catch (err) { info = { error: err.message }; }
  // Lien d'accès client : on entre directement dans le dossier et l'exercice, sans connexion.
  if (info.access && !error) {
    root.innerHTML = `<div class="auth-wrap"><div class="auth-side"><div class="card auth-card" style="text-align:center">${logo()}<p style="margin-top:16px">Ouverture de <b>${esc(info.company_name)}</b>…</p></div></div></div>`;
    try {
      const r = await api(`/invitations/${encodeURIComponent(token)}/open`, { method: 'POST' });
      store('ec_company', String(r.company_id));
      store('ec_year', String(r.year));
      location.replace('/#/dashboard');
    } catch (err) { renderInvite(token, mode, err.message || 'Lien invalide'); }
    return;
  }
  if (info.access && error) info = { error };
  root.innerHTML = `
  <div class="auth-wrap">
    <section class="auth-hero">
      <div class="blob b1"></div><div class="blob b2"></div><div class="blob b3"></div>
      ${logo('', true)}
      <h1>${info.error ? 'Invitation' : `${esc(info.inviter_name || 'Votre comptable')} vous invite sur EasyCompta`}</h1>
      <p class="lead">${info.error ? '' : `Envoyez vos factures et relevés bancaires de <b>${esc(info.company_name)}</b> en les photographiant : votre comptable les reçoit tout de suite.`}</p>
    </section>
    <div class="auth-side"><div class="card auth-card">
      <div style="text-align:center">${logo()}</div>
      ${info.error ? `<div class="alert error" style="margin-top:14px">${esc(info.error)}</div><a class="btn primary" href="/connexion" style="width:100%">Aller à la connexion</a>` : `
      <div class="tabs" role="tablist">
        <button data-mode="new" class="${mode === 'new' ? 'active' : ''}">Créer mon accès</button>
        <button data-mode="existing" class="${mode === 'existing' ? 'active' : ''}">J'ai déjà un compte</button>
      </div>
      <form id="invite-form">
        ${mode === 'new' ? '<div class="field"><label for="iv-name">Votre nom</label><input id="iv-name" name="name" autocomplete="name" required></div>' : ''}
        <div class="field"><label for="iv-email">Email</label><input id="iv-email" name="email" type="email" autocomplete="email" required></div>
        <div class="field"><label for="iv-pass">Mot de passe</label><input id="iv-pass" name="password" type="password" minlength="8" autocomplete="${mode === 'new' ? 'new-password' : 'current-password'}" required></div>
        ${error ? `<div class="alert error">${esc(error)}</div>` : ''}
        <button class="primary" style="width:100%;min-height:46px">${mode === 'new' ? 'Créer mon accès' : 'Me connecter et rejoindre'}</button>
      </form>`}
    </div></div>
  </div>`;
  root.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => renderInvite(token, b.dataset.mode)));
  root.querySelector('#invite-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const r = await api(`/invitations/${encodeURIComponent(token)}/accept`, { method: 'POST', body: Object.fromEntries(new FormData(e.target)) });
      store('ec_company', String(r.company_id));
      location.href = '/#/dashboard';
    } catch (err) {
      renderInvite(token, mode, err.message);
    }
  });
}

boot();
