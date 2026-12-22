import { toast } from './common.js';

const columns = ['account','label','debit','credit'];
const fields = [...columns,'account_label','third_party'];
const headerFields = ['journal','e_month','e_day','piece_ref','label'];
const heading = ['Compte','Libellé','Débit','Crédit'];
const firstLine = (str) => str.trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
export function amountText(text) {
  const value = text.trim().replace(/[\u202f\u00a0 ]/g, '').replace(',', '.');
  if (value && !/^(?:\d+(?:\.\d{0,3})?|\.\d{1,3})$/.test(value)) throw Error('Montant invalide. Exemple accepté : 1 250,750');
  return value;
}

// Valider tout le rectangle avant de changer une seule cellule.
export function parseRange(text, offset = 0) {
  const rows = text.replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n').map((r) => r.split('\t'));
  if (rows[0].every((v,i) => heading[offset+i] && firstLine(v) === firstLine(heading[offset+i]))) rows.shift();
  if (!rows.length || rows.length > 500) throw Error('Collez entre 1 et 500 lignes à la fois.');
  return rows.map((r, index) => {
    if (r.length !== rows[0].length || r.length + offset > 4) throw Error('Colonnes attendues : Compte, Libellé, Débit, Crédit.');
    return r.map((v,i) => {
      const col = i + offset;
      if (col === 0 && v.trim() && !/^\d{2,10}$/.test(v.trim())) throw Error(`Ligne ${index+1} : compte invalide.`);
      if (col === 1 && v.length > 250) throw Error(`Ligne ${index+1} : libellé trop long.`);
      return col >= 2 ? amountText(v) : v.trim();
    });
  });
}

export function bindGrid(wrap, { makeRow, recompute, setAccount, sync, draftKey }) {
  const body = wrap.querySelector('tbody');
  const table = body.closest('table');
  const head = wrap.querySelector('.head');
  const field = (el, key) => el.querySelector(`[name="${key}"]`);
  const cells = () => [...body.rows];
  const read = (el, keys) => Object.fromEntries(keys.map((k) => [k,field(el,k).value]));
  const write = (el, values, keys) => keys.forEach((k) => { field(el,k).value = values[k] || ''; });
  const snapshot = () => JSON.stringify({
    header: read(head,headerFields),
    rows: cells().map((r) => ({ ...read(r,fields), side: r.dataset.side })),
  });
  const bar = document.createElement('div');
  bar.className = 'grid-tools';
  bar.innerHTML = `<button class="small" data-undo title="Annuler (Ctrl+Z)">↶ Annuler</button>
    <button class="small" data-redo title="Rétablir (Ctrl+Y)">↷ Rétablir</button>
    <button class="small" data-copy>Copier</button>
    <details><summary>Colonnes</summary><div>${heading.map((h,i)=>`<label><input type="checkbox" checked data-col="${i}">${h}</label>`).join('')}</div></details>
    <span class="muted small grid-help">Coller depuis Excel · Maj + flèches pour sélectionner</span>
    <span class="spacer"></span><span class="draft-state small" role="status"></span>`;
  table.parentElement.before(bar);
  table.classList.add('sheet');
  const status = bar.querySelector('.draft-state');
  const undo = [], redo = [];
  let current = snapshot();
  const initial = current;
  let anchor, end;
  const clear = () => {
    body.querySelectorAll('.range').forEach((c) => c.classList.remove('range'));
    anchor = end = null;
  };
  const range = () => {
    if (!anchor || !end) return null;
    return [Math.min(anchor.r,end.r), Math.max(anchor.r,end.r), Math.min(anchor.c,end.c), Math.max(anchor.c,end.c)];
  };
  const highlight = () => {
    const [r1,r2,c1,c2] = range();
    cells().forEach((tr,r) => columns.forEach((k,c) => field(tr,k).classList.toggle('range',r >= r1 && r <= r2 && c >= c1 && c <= c2)));
  };
  const point = (el) => ({r:el.closest('tr').sectionRowIndex, c:columns.indexOf(el.name)});
  const select = (r,c,extend) => {
    const input = field(body.rows[r],columns[c]);
    const start = anchor;
    input.focus();
    input.select();
    if (extend) {
      anchor = start;
      end = {r,c};
      highlight();
    }
  };
  const buttons = () => {
    bar.querySelector('[data-undo]').disabled = !undo.length;
    bar.querySelector('[data-redo]').disabled = !redo.length;
  };
  const persist = () => {
    buttons();
    wrap.dataset.unsaved = String(current !== initial);
    if (!draftKey) return;
    try {
      if (current === initial) sessionStorage.removeItem(draftKey);
      else sessionStorage.setItem(draftKey, current);
      status.textContent = current === initial ? '' : 'Brouillon local · session';
    } catch { status.textContent = 'Brouillon local indisponible'; }
  };
  const record = () => {
    if (!wrap.isConnected) return;
    const next = snapshot();
    if (current === next) return;
    undo.push(current);
    if (undo.length > 50) undo.shift();
    redo.length = 0;
    current = next;
    persist();
  };
  const restore = (text) => {
    const data = JSON.parse(text);
    clear();
    write(head,data.header,headerFields);
    field(head,'e_month').dispatchEvent(new Event('input'));
    body.replaceChildren();
    for (const row of data.rows) {
      const tr = makeRow(row);
      write(tr,row,fields);
      tr.querySelector('.acc-label').dispatchEvent(new Event('input'));
    }
    sync();
    recompute();
    current = snapshot();
    persist();
  };
  const move = (from,to) => {
    if (!from.length) return;
    const focused = document.activeElement;
    const pos = body.contains(focused) ? point(focused) : null;
    to.push(current);
    restore(from.pop());
    if (pos && pos.c >= 0) select(Math.min(pos.r,body.rows.length-1),pos.c,false);
  };
  bar.querySelector('[data-undo]').onclick = () => move(undo,redo);
  bar.querySelector('[data-redo]').onclick = () => move(redo,undo);
  wrap.addEventListener('input', (e) => {
    if (head.contains(e.target) || body.contains(e.target)) record();
  });
  wrap.addEventListener('click', (e) => {
    if (e.target.closest('[data-add],[data-remove],[data-balance],.tpl-chip')) queueMicrotask(record);
  });
  const visible = (i) => !table.classList.contains('hide-col-'+i);
  const checkboxes = [...bar.querySelectorAll('[data-col]')];
  checkboxes.forEach((box,i) => {
    box.onchange = () => {
      if (!checkboxes.some((x) => x.checked)) box.checked = true;
      table.classList.toggle('hide-col-'+i,!box.checked);
      clear();
    };
    const th = table.tHead.rows[0].cells[i];
    const handle = document.createElement('span');
    handle.className = 'resize-column';
    handle.title = 'Glisser pour redimensionner';
    th.append(handle);
    handle.onpointerdown = (e) => {
      e.preventDefault();
      const x = e.clientX, width = th.offsetWidth;
      const headers = [...th.parentElement.cells];
      const actionsWidth = headers.pop().offsetWidth;
      const widths = headers.map((el) => el.offsetWidth);
      handle.setPointerCapture(e.pointerId);
      handle.onpointermove = (event) => {
        widths[i] = Math.max(90,width+event.clientX-x);
        // Garder les proportions quand le menu change la largeur disponible.
        const total = widths.reduce((a,b) => a+b, 0);
        widths.forEach((w,j) => {
          if (!w) return;
          const ratio = w / total;
          headers[j].style.width = `max(90px, calc(${100*ratio}% - ${actionsWidth*ratio}px))`;
        });
      };
      handle.onlostpointercapture = () => { handle.onpointermove = null; };
    };
  });
  let dragging = false;
  body.addEventListener('pointerdown',(e) => {
    if (!columns.includes(e.target.name)) return clear();
    if (!e.shiftKey || !anchor) { clear(); anchor = point(e.target); }
    else { end = point(e.target); highlight(); }
    dragging = e.pointerType === 'mouse';
  });
  body.addEventListener('pointerover',(e) => {
    if (!dragging || !e.buttons || !columns.includes(e.target.name) || !anchor) return;
    const p = point(e.target);
    if (p.r !== anchor.r || p.c !== anchor.c) { end = p; highlight(); }
  });
  body.addEventListener('pointerup',()=>{ dragging = false; });
  const copy = () => {
    const [r1,r2,c1,c2] = range() || [0,body.rows.length-1,0,3];
    return cells().slice(r1,r2+1).map((tr) => columns.slice(c1,c2+1).map((k) => {
      const v = field(tr,k).value;
      return k === 'label' && /^[=+@-]/.test(v) ? "'" + v : v;
    }).join('\t')).join('\n');
  };
  body.addEventListener('copy',(e) => {
    if (!range()) return;
    e.preventDefault();
    e.clipboardData.setData('text/plain',copy());
  });
  bar.querySelector('[data-copy]').onclick = async () => {
    try { await navigator.clipboard.writeText(copy()); toast('Cellules copiées'); }
    catch { toast('Sélectionnez les cellules et utilisez Ctrl+C.', 'error'); }
  };
  body.addEventListener('paste',(event) => {
    const text = event.clipboardData.getData('text/plain');
    if (!/[\t\r\n]/.test(text)) return;
    event.preventDefault();
    const {r,c} = point(event.target);
    if (c < 0) return toast('Collez dans la colonne Compte ou Libellé.', 'error');
    try {
      const data = parseRange(text,c);
      if (checkboxes.some((x,i) => i >= c && i < c + data[0].length && !x.checked)) throw Error('Affichez les colonnes concernées avant de coller.');
      data.forEach((row,i) => {
        const tr = body.rows[r+i] || makeRow({});
        row.forEach((v,j) => {
          const name = columns[c+j];
          const input = field(tr,name);
          if (name === 'account' && input.value !== v) {
            input.value = v;
            setAccount(tr);
            field(tr,'third_party').value = '';
          }
          input.value = v;
        });
      });
      if (!field(head,'label').value) field(head,'label').value = field(body.rows[r],'label').value;
      sync();
      recompute();
      record();
      anchor = {r,c};
      end = {r:r+data.length-1,c:c+data[0].length-1};
      highlight();
    } catch (err) { toast(err.message,'error'); }
  });
  wrap.addEventListener('keydown',(e) => {
    if (e.defaultPrevented || e.isComposing) return;
    const key = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && ['z','y'].includes(key) && (body.contains(e.target) || head.contains(e.target))) {
      e.preventDefault();
      if (key === 'y' || e.shiftKey) move(redo,undo); else move(undo,redo);
      return;
    }
    if (!body.contains(e.target) || !columns.includes(e.target.name)) return;
    if (key === 'escape' && range()) { clear(); e.stopPropagation(); return; }
    if (key === 'delete' && range()) {
      e.preventDefault();
      const [r1,r2,c1,c2] = range();
      cells().slice(r1,r2+1).forEach((tr) => {
        for (let i=c1; i<=c2; i++) if (visible(i)) field(tr,columns[i]).value = '';
        if (c1 === 0 && visible(0)) { setAccount(tr); field(tr,'third_party').value = ''; }
      });
      clear(); sync(); recompute(); record();
      return;
    }
    if (!key.startsWith('arrow') || e.ctrlKey || e.metaKey || e.altKey) return;
    const start = point(e.target);
    let {r,c} = start;
    const dx = key === 'arrowright' ? 1 : key === 'arrowleft' ? -1 : 0;
    if (dx && !e.shiftKey && e.target.selectionStart === e.target.selectionEnd &&
        (dx === 1 ? e.target.selectionEnd < e.target.value.length : e.target.selectionStart > 0)) return;
    e.preventDefault();
    if (dx) do { c += dx; } while (c>=0 && c<4 && !visible(c));
    else r += key === 'arrowdown' ? 1 : -1;
    if (r < 0 || r >= body.rows.length || c < 0 || c >= 4) return;
    if (!e.shiftKey) { clear(); anchor = {r,c}; }
    if (!anchor) anchor = start;
    select(r,c,e.shiftKey);
  });
  buttons();
  if (draftKey) {
    try {
      const draft = sessionStorage.getItem(draftKey);
      if (draft) {
        const resume = document.createElement('button');
        resume.className = 'small';
        resume.textContent = 'Reprendre le brouillon';
        resume.onclick = () => { undo.push(current); restore(draft); resume.remove(); };
        bar.prepend(resume);
        wrap.addEventListener('input', () => resume.remove(), {once:true});
      }
    } catch { status.textContent = 'Brouillon local indisponible'; }
  }
  return {
    discard() {
      if (!draftKey) return;
      try { if (sessionStorage.getItem(draftKey) === current) sessionStorage.removeItem(draftKey); } catch { /* stockage désactivé */ }
    },
    validate() {
      for (const el of body.querySelectorAll('input.num')) {
        try { amountText(el.value); }
        catch (err) { el.focus(); toast(err.message,'error'); return false; }
      }
      return true;
    },
  };
}
