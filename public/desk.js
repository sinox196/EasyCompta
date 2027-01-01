import { api, esc, toast } from './common.js';
import { icon } from './interface.js';

const normal = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
const pageOf = (hash) => hash.split('/')[1] || 'dashboard';
// Pages du cabinet, communes à tous les dossiers : leur onglet reste affiché partout.
const COMMON = ['clients', 'dossiers', 'cabinet', 'aide', 'licence', 'sauvegardes'];
const AWAKE = 4; // dossiers récents dont les pages restent chargées ; les autres se rechargent au retour
const themes = ['auto', 'light', 'dark'];
export function applyTheme(mode) {
  // Les mêmes règles s'appliquent au bureau, aux onglets et au dossier à côté.
  for (const sheet of document.styleSheets) {
    if (!sheet.href?.startsWith(location.origin + '/')) continue;
    for (const rule of sheet.cssRules) {
      if (rule instanceof CSSMediaRule && (rule.media.mediaText === '(prefers-color-scheme: dark)' || rule.ecTheme)) {
        rule.ecTheme = true;
        rule.media.mediaText = mode === 'auto' ? '(prefers-color-scheme: dark)' : mode === 'dark' ? 'all' : 'not all';
      }
    }
  }
  document.documentElement.dataset.theme = mode;
}

export function deskHeader(user) {
  return `<header class="desk-head">
    <button class="ghost" id="menu-btn" aria-label="Menu" aria-controls="sidebar" aria-expanded="false">${icon('menu')}</button>
    <button class="ghost" id="collapse-nav" aria-label="Réduire la barre latérale" title="Réduire ou agrandir le menu">${icon('split')}</button>
    <button id="choose-folder" class="ghost" title="Changer de dossier">${icon('cabinet')}<span></span>⌄</button>
    <select id="year-select" aria-label="Exercice comptable"></select>
    <button id="global-search" aria-label="Recherche globale">${icon('search')}<span>Rechercher…</span><kbd>Ctrl K</kbd></button>
    <button class="primary" id="quick-create" aria-label="Créer">${icon('plus')}<span>Créer</span></button>
    <button class="ghost" id="notifications" aria-label="Notifications" title="Notifications">${icon('bell')}<b hidden></b></button>
    <details class="profile">
      <summary aria-label="Mon profil" title="${esc(user.email)}">${esc((user.name || user.email).trim().slice(0, 2).toUpperCase())}</summary>
      <div class="profile-menu">
        <strong>${esc(user.name || 'Mon compte')}</strong><small>${esc(user.email)}</small>
        <label for="desk-theme">Apparence</label>
        <select id="desk-theme"><option value="auto">Système</option><option value="light">Clair</option><option value="dark">Sombre</option></select>
        <button class="ghost small" id="side-password">${icon('lock')} Mon mot de passe</button>
        <button class="ghost small" id="logout">${icon('logout')} Se déconnecter</button>
      </div>
    </details>
  </header>
  <div class="tab-strip no-print"><div id="desk-tabs" aria-label="Onglets ouverts"></div>
    <button class="ghost" id="add-tab" aria-label="Nouvel onglet" title="Nouvel onglet">${icon('plus')}</button>
    <button class="ghost" id="reload-tab" aria-label="Actualiser l’onglet" title="Actualiser l’onglet">${icon('refresh')}</button>
  </div>
  <main id="main" class="desk-pages"></main>`;
}

export function createDesk({ state, items, company, can, isClient, store, redraw, openPeek, logout, menu, home }) {
  const $ = (id) => document.getElementById(id);
  const key = (name) => `ec_${state.user.id}_${name}`;
  const read = (name) => { try { return JSON.parse(store(key(name)) || '[]'); } catch { return []; } };
  const favorites = new Set(read('favorites'));
  const folded = new Set(read('folded'));
  let recent = read('recent');
  // Les onglets de tous les dossiers ouverts ; la barre n'affiche que ceux du dossier choisi.
  const tabs = [];
  let active;
  const visits = new Map(); // dossier → dernier onglet consulté, du plus ancien au plus récent
  const common = (t) => COMMON.includes(pageOf(t.hash));
  const shown = (t) => common(t) || t.id === state.companyId;
  const access = (id) => state.companies.find((c) => c.id === id);
  const setCompact = (on) => {
    document.body.classList.toggle('compact-nav', on);
    if (active) redraw();
    $('collapse-nav').setAttribute('aria-pressed', String(on));
    $('collapse-nav').setAttribute('aria-label', on ? 'Agrandir la barre latérale' : 'Réduire la barre latérale');
    store(key('compact'), on ? '1' : '0');
  };
  setCompact(store(key('compact')) === '1');
  $('collapse-nav').onclick = () => setCompact(!document.body.classList.contains('compact-nav'));
  const theme = $('desk-theme');
  theme.value = themes.includes(store('ec_theme')) ? store('ec_theme') : 'auto';
  theme.onchange = () => {
    store('ec_theme', theme.value);
    applyTheme(theme.value);
    for (const tab of tabs) tab.frame?.dispatchEvent(new Event('ec-theme'));
    $('peek-frame')?.dispatchEvent(new Event('ec-theme'));
  };
  const profile = document.querySelector('.desk-head .profile');
  document.querySelector('.desk').addEventListener('click', (e) => {
    if (!profile.contains(e.target) || e.target.closest('button')) profile.open = false;
  });
  const label = (tab) => {
    const page = pageOf(tab.hash);
    let name = ({ ledger: 'Grand livre', licence: 'Licence', sauvegardes: 'Sauvegardes', dossiers: 'Mes clients' })[page]
      || tab.label || page;
    const detail = tab.hash.split('/')[2];
    if (page === 'ledger' && detail) name = `Compte ${detail}`;
    if (page === 'journal' && detail) name = `Écriture n° ${detail}`;
    if (page === 'documents' && detail) name = `Document n° ${detail}`;
    if (!detail && tab.context && ['journal','declaration'].includes(page)) {
      const section = page === 'declaration' ? 'Déclaration' : tab.action === 'bank' ? 'Banque' : 'Saisie';
      name = `${section} · ${tab.context.slice(5)}/${tab.context.slice(0,4)}`;
    }
    const folder = common(tab) ? '' : access(tab.id)?.name;
    const showYear = tabs.some((other) => other.hash === tab.hash && other.id === tab.id && other.year !== tab.year);
    return [name, showYear && tab.year, folder].filter(Boolean).join(' · ');
  };
  function drawTabs() {
    const closable = tabs.filter(shown).length > 1;
    $('desk-tabs').innerHTML = tabs.map((t, i) => {
      if (!shown(t)) return '';
      const title = label(t);
      if (t.frame) t.frame.title = title;
      return `<div class="desk-tab ${t === active ? 'selected' : ''}">
        <button data-tab="${i}" aria-pressed="${t === active}" title="${esc(title)} · ${t.year}">${icon(t.symbol)}<span>${esc(title)}</span></button>
        ${closable ? `<button data-close-tab="${i}" aria-label="Fermer ${esc(title)}">${icon('close')}</button>` : ''}
      </div>`;
    }).join('');
    $('desk-tabs').querySelector('.selected')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  const resize = new ResizeObserver(() => {
    $('desk-tabs')?.querySelector('.selected')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });
  resize.observe($('desk-tabs'));
  function activate(t) {
    if (!t || !tabs.includes(t)) return;
    const changed = active !== t;
    active = t;
    profile.open = false;
    menu(false);
    if (!t.frame) mount(t, { month: t.context, action: t.context && t.action });
    for (const tab of tabs) if (tab.frame) tab.frame.hidden = t !== tab;
    // Une page du cabinet ne change pas le dossier choisi.
    if (!common(t)) state.companyId = t.id;
    state.year = t.year;
    if (state.companyId) {
      const last = common(t) ? visits.get(state.companyId) : t;
      visits.delete(state.companyId);
      visits.set(state.companyId, last);
      rest();
    }
    if (state.companyId) store('ec_company', String(state.companyId));
    store('ec_year', String(t.year));
    const page = pageOf(t.hash);
    t.label = items().find(([id]) => id === page)?.[1];
    t.symbol = t.label ? page : page === 'ledger' ? 'balance' : 'documents';
    if (t.label) {
      recent = [page, ...recent.filter((x) => x !== page)].slice(0, 5);
      store(key('recent'), JSON.stringify(recent));
    }
    if (location.hash !== t.hash) history.replaceState(null, '', t.hash);
    drawTabs();
    waiting();
    redraw();
    if (changed) t.frame.dispatchEvent(new Event('ec-active'));
  }
  // Dossiers laissés de côté depuis longtemps : pages déchargées, onglets gardés. Une saisie
  // en cours n'est jamais déchargée.
  function rest() {
    const recentFolders = new Set([...visits.keys()].slice(-AWAKE));
    for (const t of tabs) {
      if (!t.frame || t === active || common(t) || recentFolders.has(t.id) || busy(t)) continue;
      t.frame.remove();
      t.frame = null;
    }
  }
  // Revenir à un dossier : ses onglets réapparaissent, sur le dernier consulté.
  function openFolder(id, hash) {
    const last = visits.get(id);
    const own = tabs.filter((t) => t.id === id && !common(t));
    const back = own.includes(last) ? last : own.at(-1);
    if (back) activate(back);
    else open(hash, { id });
  }
  function open(hash, opts = {}) {
    if (opts.folder) return openFolder(opts.id, hash);
    const id = opts.id ?? state.companyId;
    const year = opts.year || state.year;
    if (id && !access(id)) return toast('Dossier indisponible', 'error');
    if (!/^#\/[\w-]+(\/[\w.-]*)?$/.test(hash)) hash = '#/' + home();
    if (hash === '#/declaration' && !opts.month && !opts.duplicate) {
      const saved = store(`ec_dm_${state.user.id}_${id}_${year}`);
      const existing = tabs.find(t => t.hash === hash && (t.id === id || common(t)) && t.year === year && t.context === saved);
      if (existing) return activate(existing);
    }
    const found = tabs.find((t) => t.hash === hash && (t.id === id || common(t)) && t.year === year && t.context === (opts.month || ''));
    if (found && !opts.duplicate && !opts.action && !opts.status) return activate(found);
    const tab = { hash, id, year, context: opts.month || '', action: opts.action };
    tabs.push(tab);
    mount(tab, opts);
    activate(tab);
  }
  const waiting = () => $('main').classList.toggle('waiting', !active?.ready);
  // Recharge la page d'un onglet, avec une adresse neuve.
  function reload(tab, change = () => {}) {
    const url = new URL(tab.frame.src);
    change(url);
    url.searchParams.set('refresh', Date.now());
    url.hash = tab.hash;
    tab.ready = false;
    delete tab.frame.dataset.started;
    tab.frame.src = url.href;
    if (tab === active) waiting();
  }
  // Une page peut ne pas démarrer (fichier perdu en route, réponse qui ne vient pas) : l'onglet
  // resterait vide. Elle est alors rechargée d'elle-même, de moins en moins souvent.
  function watch(tab, frame) {
    let tries = 0;
    let timer;
    const again = (ms) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (tab.frame !== frame || tab.ready) return;
        tries++;
        console.warn(`Onglet ${tab.hash} : page non démarrée, nouvel essai (${tries})`);
        reload(tab);
        again(8000 * 2 ** tries);
      }, Math.min(ms, 60000));
    };
    tab.retry = again;
    again(8000);
    frame.addEventListener('ec-ready', () => {
      clearTimeout(timer);
      tries = 0;
      tab.ready = true;
      waiting();
    });
    frame.addEventListener('load', () => {
      const page = frame.contentWindow?.location;
      let blank = false;
      try { blank = page?.href === 'about:blank'; } catch { /* page d'erreur du navigateur */ }
      if (!blank && !tab.ready && !frame.dataset.started) again(400 * 4 ** tries);
    });
  }
  function mount(tab, opts = {}) {
    const frame = document.createElement('iframe');
    frame.className = 'desk-frame';
    tab.frame = frame;
    tab.ready = false;
    const query = new URLSearchParams({ tab: '1', company: tab.id || '', year: tab.year });
    for (const k of ['action','month','status']) if (opts[k]) query.set(k, opts[k]);
    frame.src = `/?${query}${tab.hash}`;
    frame.addEventListener('ec-context', ({ detail }) => {
      if (!tabs.includes(tab) || tab.frame !== frame) return;
      if (detail.user !== state.user.id) return logout();
      if (detail.companies && active === tab) {
        state.companies = detail.companies;
        for (const old of [...tabs]) {
          if (old !== tab && !common(old) && old.id && !access(old.id)) remove(old);
        }
      }
      if (detail.hash !== tab.hash || detail.year !== tab.year) tab.context = '';
      const moved = detail.id !== tab.id;
      Object.assign(tab, { id: detail.id, year: detail.year, hash: detail.hash });
      // Page du cabinet : le dossier choisi ne suit que s'il change dans la page (client créé)
      // ou s'il n'existe plus.
      if (active === tab && common(tab) && (moved || !access(state.companyId))) state.companyId = detail.id;
      if (active === tab) activate(tab);
    });
    frame.addEventListener('ec-month', ({ detail }) => {
      tab.context = detail.month;
      drawTabs();
    });
    frame.addEventListener('ec-open', ({detail}) => open(detail.hash, detail));
    frame.addEventListener('ec-search', () => palette());
    frame.addEventListener('ec-logout', logout);
    frame.addEventListener('ec-peek', ({detail}) => openPeek(detail));
    frame.addEventListener('ec-content', () => { profile.open = false; });
    watch(tab, frame);
    $('main').append(frame);
  }
  function remove(t) {
    const i = tabs.indexOf(t);
    if (i < 0) return;
    tabs.splice(i, 1);
    t.frame?.remove();
  }
  const busy = (t) => t.frame?.contentDocument?.querySelector('.modal-backdrop, [data-unsaved="true"]');
  function safe(t) {
    return !busy(t) ||
      confirm('Cette page contient une saisie en cours. Quitter cet onglet et perdre les modifications non enregistrées ?');
  }
  $('desk-tabs').onclick = (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.hasAttribute('data-tab')) return activate(tabs[button.dataset.tab]);
    const i = Number(button.dataset.closeTab);
    const t = tabs[i];
    const strip = tabs.filter(shown);
    if (!t || strip.length < 2 || !safe(t)) return;
    const next = strip[strip.indexOf(t) + 1] || strip[strip.indexOf(t) - 1];
    remove(t);
    if (active === t) activate(next);
    else drawTabs();
  };
  $('reload-tab').onclick = () => {
    if (!safe(active)) return;
    reload(active, ({ searchParams }) => {
      searchParams.set('company', active.id || '');
      searchParams.set('year', active.year);
      searchParams.delete('action');
      if (active.context) searchParams.set('month', active.context);
      else searchParams.delete('month');
    });
    active.retry(8000);
  };
  function nav(current, counts, sections) {
    const list = items();
    const link = ([id, name], pin = true) => `<div class="nav-row">
      <a href="#/${id}" title="${esc(name)}" aria-label="${esc(name)}" ${id === current ? 'class="active" aria-current="page"' : ''}>
        ${icon(id)}<span>${esc(name)}</span>${counts[id] ? `<span class="count">${Number(counts[id])}</span>` : ''}
      </a>
      ${pin ? `<button data-pin="${id}" aria-label="Favori · ${esc(name)}" aria-pressed="${favorites.has(id)}" title="Ajouter ou retirer des favoris">${icon('star')}</button>` : ''}
    </div>`;
    const groups = new Map();
    let group = 'Mon espace';
    for (const item of list) {
      if (!isClient() && sections[item[0]]) group = sections[item[0]];
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(item);
    }
    const pins = list.filter(([id]) => favorites.has(id));
    $('nav').innerHTML = (pins.length ? `<div class="pinned"><span class="nav-section">Favoris</span>${pins.map((x) => link(x,false)).join('')}</div>` : '') +
      [...groups].map(([title, links]) => `<details class="nav-group" ${folded.has(title) && !document.body.classList.contains('compact-nav') ? '' : 'open'}>
        <summary class="nav-section">${title}</summary><div>${links.map((x) => link(x)).join('')}</div></details>`).join('');
    $('nav').querySelectorAll('details').forEach((d) => {
      d.ontoggle = () => {
        if (!d.isConnected || document.body.classList.contains('compact-nav')) return;
        const title = d.querySelector('summary').textContent;
        if (d.open) folded.delete(title); else folded.add(title);
        store(key('folded'), JSON.stringify([...folded]));
      };
    });
    $('choose-folder').querySelector('span').textContent = company()?.name || 'Dossiers';
    const count = (company()?.to_review || 0) + (company()?.errors || 0) + (company()?.to_check || 0);
    const badge = $('notifications').querySelector('b');
    badge.hidden = !count;
    badge.textContent = count;
    $('notifications').hidden = isClient() || !company();
  }
  $('nav').onclick = (e) => {
    const id = e.target.closest('[data-pin]')?.dataset.pin;
    if (id) {
      favorites.has(id) ? favorites.delete(id) : favorites.add(id);
      store(key('favorites'), JSON.stringify([...favorites]));
      redraw();
      return;
    }
    const a = e.target.closest('a');
    if (a) {
      e.preventDefault();
      open(a.hash, { duplicate: e.shiftKey || e.ctrlKey || e.metaKey });
    }
  };

  function palette(mode = 'search') {
    if ($('palette')) return;
    menu(false);
    profile.open = false;
    const title = { search: 'Recherche globale', new: 'Nouvel onglet', folders: 'Changer de dossier', create: 'Créer', notices: 'Notifications' }[mode];
    const simple = ['create','notices'].includes(mode);
    const dialog = document.createElement('dialog');
    dialog.id = 'palette';
    dialog.setAttribute('aria-label', title);
    dialog.innerHTML = `<div class="palette-title"><b>${title}</b><button class="ghost" aria-label="Fermer">${icon('close')}</button></div>
      ${simple ? '' : `<div class="input-icon">${icon('search')}<input type="search" aria-label="Rechercher" placeholder="${mode === 'folders' ? 'Nom, activité ou matricule fiscal' : 'Page, dossier, compte, pièce ou écriture…'}"></div>`}
      <div class="palette-results"></div>
      ${simple ? '' : '<footer>↑ ↓ Parcourir　 Entrée Ouvrir　 Échap Fermer</footer>'}`;
    document.body.append(dialog);
    const box = dialog.querySelector('.palette-results');
    const input = dialog.querySelector('input');
    let rows = [], pos = 0, timer, seq = 0;
    const go = (hash, opts) => () => open(hash, { duplicate: mode === 'new', ...opts });
    const add = (group, symbol, name, run) => rows.push({group,symbol,name,run});
    function paint(note = '') {
      box.innerHTML = rows.map(({group,symbol,name},i) =>
        `${i && rows[i - 1].group === group ? '' : `<h3>${esc(group)}</h3>`}
        <button data-result="${i}" class="${pos === i ? 'picked' : ''}">${icon(symbol)}<span>${esc(name)}</span></button>`).join('') +
        (note || !rows.length ? `<p class="muted" role="status">${esc(note || 'Aucun résultat.')}</p>` : '');
    }
    function update() {
      const token = ++seq;
      clearTimeout(timer);
      const q = normal(input?.value);
      const c = company();
      const group = c?.name || 'Mon espace';
      rows = []; pos = 0;
      if (mode === 'create') {
        if (c) add(group,'upload','Importer des documents',go('#/documents',{action:'import'}));
        if (c && !isClient() && !c.closed_years?.includes(state.year)) add(group,'journal','Nouvelle écriture',go('#/journal',{action:'entry'}));
        if (can('clients_create') && !isClient()) add('Cabinet','clients','Nouveau client',go('#/clients',{action:'client'}));
        return paint();
      }
      if (mode === 'notices') {
        if (c.to_check) add(group,'agent',`${c.to_check} écriture(s) à vérifier`, go('#/agent'));
        if (c.to_review) add(group,'documents',`${c.to_review} document(s) à vérifier`, go('#/documents',{status:'review'}));
        if (c.errors) add(group,'documents',`${c.errors} document(s) en erreur`, go('#/documents',{status:'error'}));
        return paint(rows.length ? '' : 'Aucune alerte pour ce dossier.');
      }
      if (mode !== 'folders') {
        if (!q) for (const id of recent) {
          const item = items().find(([k]) => id === k);
          if (item) add('Pages récentes',id,item[1],go('#/'+id));
        }
        for (const [id,name] of items()) if (normal(name + ' ' + id).includes(q)) add('Pages',id,name,go('#/'+id));
      }
      for (const client of state.companies) {
        if (!normal([client.name,client.activity,client.matricule_fiscal].join(' ')).includes(q)) continue;
        const page = mode === 'folders' && !['clients','dossiers','cabinet','aide','ledger'].includes(pageOf(active.hash)) && client.role !== 'client' ? pageOf(active.hash) : 'dashboard';
        add('Dossiers','cabinet',[client.name,client.matricule_fiscal].filter(Boolean).join(' · '),() => openFolder(client.id, '#/' + page));
      }
      if (q.length < 2 || !c || isClient() || mode === 'folders') return paint();
      paint('Recherche dans ' + group + '…');
      timer = setTimeout(async () => {
        try {
          const data = await api(`/companies/${c.id}/search?year=${state.year}&q=${encodeURIComponent(input.value.trim())}`);
          if (seq !== token || !dialog.open) return;
          for (const x of data.accounts) add(group+' · Comptes','balance',x.code+' · '+x.label,go('#/ledger/'+x.code));
          for (const x of data.entries) add(group+' · Écritures '+state.year,'journal',[x.date,x.journal,x.piece_ref,x.label].filter(Boolean).join(' · '),go('#/journal/'+x.id));
          for (const x of data.documents) add(group+' · Documents','documents',x.label,go('#/documents/'+x.id));
          paint();
        } catch { if (seq === token) paint('Recherche comptable indisponible.'); }
      }, 200);
    }
    const choose = (i) => { if (rows[i]) { dialog.close(); rows[i].run(); } };
    dialog.addEventListener('close', () => { clearTimeout(timer); dialog.remove(); });
    dialog.querySelector('.ghost').onclick = () => dialog.close();
    dialog.onclick = (e) => { if (e.target === dialog) dialog.close(); };
    box.onclick = (e) => choose(e.target.closest('button')?.dataset.result);
    if (input) input.oninput = update;
    dialog.onkeydown = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); dialog.close(); return; }
      if (e.key === 'Enter' && e.target === input) { e.preventDefault(); choose(pos); }
      if (!rows.length || !['ArrowUp','ArrowDown'].includes(e.key)) return;
      e.preventDefault();
      pos = (pos + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
      box.querySelector('.picked')?.classList.remove('picked');
      const selected = box.querySelectorAll('button')[pos];
      selected.classList.add('picked');
      selected.scrollIntoView({block:'nearest'});
      if (!input || e.target !== input) selected.focus();
    };
    update();
    dialog.showModal();
    (input || box.querySelector('button'))?.focus();
  }
  $('choose-folder').onclick = () => palette('folders');
  $('notifications').onclick = () => palette('notices');
  $('global-search').onclick = () => palette();
  $('quick-create').onclick = () => palette('create');
  $('add-tab').onclick = () => palette('new');
  return { open, nav, palette };
}
