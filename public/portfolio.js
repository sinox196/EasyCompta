import { esc } from './common.js';
import { icon } from './interface.js';

export const portfolioModes = ['cards','table','kanban'];
export function portfolioToolbar(year, month, mode) {
  const months = Array.from({length:12}, (_, i) => {
    const value = year + '-' + String(i+1).padStart(2,'0');
    const date = new Date(year,i,1).toLocaleDateString('fr-FR',{month:'long',year:'numeric'});
    return `<option value="${value}" ${value === month ? 'selected' : ''}>${date}</option>`;
  });
  return `<div class="row portfolio-head">
    <h2>Suivi mensuel</h2>
    <select id="portfolio-month" aria-label="Mois du suivi">${months.join('')}</select>
    <button id="portfolio-refresh" class="ghost" aria-label="Actualiser le suivi" title="Actualiser le suivi">${icon('refresh')}</button>
    <span class="spacer"></span>
    <div class="chip-filter view-switch">${portfolioModes.map((key,i) => `<button class="small ${key === mode ? 'active' : ''}" data-mode="${key}" aria-pressed="${key === mode}">${icon(['dashboard','plan','split'][i])}${['Cartes','Tableau','Kanban'][i]}</button>`).join('')}</div>
  </div>
  <details class="progress-key"><summary>Comment lire l’avancement ?</summary>
    Chaque indicateur vaut un tiers. Pour la saisie (hors banque et à-nouveaux) et la banque (journal BQ), il faut au moins une écriture et toutes les écritures du mois doivent être validées. Pour la déclaration mensuelle, seule la validation dans EasyCompta est comptée. Le dépôt fiscal et le rapprochement bancaire ne sont pas vérifiés. Les compteurs de documents en haut de page couvrent toutes les dates.
  </details>`;
}

export function progress(row = {}) {
  const journal = (name) => {
    const n = Number(row[name] || 0), ok = Number(row[name + '_ok'] || 0);
    return { done: n > 0 && n === ok, started: n > 0, text: n ? `${ok}/${n} validées` : 'Sans écriture' };
  };
  const tasks = [journal('saisie'), journal('banque'), {
    done: row.declaration === 'validated', started: !!row.declaration,
    text: row.declaration === 'validated' ? 'Validée' : row.declaration ? 'Brouillon' : 'Non préparée',
  }];
  const n = tasks.filter((x) => x.done).length;
  return { tasks, percent: Math.round(100*n/3), stage: n === 3 ? 2 : tasks.some((x) => x.started) ? 1 : 0 };
}

const labels = ['Saisie','Banque','Déclaration'];
function taskLink(c, task, i, short = false) {
  return `<button class="task-link ${task.done ? 'ready' : task.started ? 'started' : ''}" data-task="${i}" data-company="${c.id}" title="${labels[i]} · ${task.text}" aria-label="${esc(c.name)} · ${labels[i]} · ${task.text}">${icon(task.done ? 'check' : task.started ? 'clock' : 'arrow')}${short ? labels[i] : task.text}</button>`;
}
function meter(percent) {
  return `<div class="task-progress"><progress max="100" value="${percent}" aria-label="Avancement du mois"></progress><b>${percent} %</b></div>`;
}
export function cardProgress(c, row) {
  const {tasks,percent} = progress(row);
  return `<div class="card-progress">${meter(percent)}<div>${tasks.map((t,i)=>taskLink(c,t,i,true)).join('')}</div></div>`;
}
export function portfolioView(list, rows, mode) {
  const details = list.map((c) => ({c, ...progress(rows.get(c.id))}));
  if (mode === 'table') return `<div class="card table-wrap"><table class="tracking-table">
    <thead><tr><th>Dossier</th><th>Saisie</th><th>Banque</th><th>Déclaration</th><th>Avancement</th><th></th></tr></thead>
    <tbody>${details.map(({c,tasks,percent})=>`<tr><td><button class="ghost" data-open="${c.id}">${esc(c.name)}</button></td>
      ${tasks.map((t,i)=>`<td>${taskLink(c,t,i)}</td>`).join('')}
      <td>${meter(percent)}</td><td><button class="ghost small" data-side="${c.id}" title="Ouvrir à côté">${icon('split')} À côté</button></td></tr>`).join('')}</tbody>
    </table></div>`;
  return `<div class="tracking-board">${['À démarrer','En cours','3 indicateurs validés'].map((title,i)=>{
    const group = details.filter((d)=>d.stage === i);
    return `<section><h3>${title} <span class="count-chip">${group.length}</span></h3>
      ${group.map(({c})=>`<div class="card"><button class="ghost" data-open="${c.id}">${esc(c.name)} ${icon('arrow')}</button>
        ${cardProgress(c,rows.get(c.id))}</div>`).join('') || '<p class="muted small">Aucun dossier</p>'}</section>`;
  }).join('')}</div>`;
}
