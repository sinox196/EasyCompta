import {icon} from '../interface.js';
import {cases,dt,total} from './features.js';
import {preview} from './documents.js';

const custom = {
  down:'M12 3v18m-7-7 7 7 7-7',chevron:'M5 9l7 7 7-7',external:'M6 18L18 6M6 6h12v12',back:'M20 12H4m7 7-7-7 7-7',
  scan:'M3 8V4a1 1 0 0 1 1-1h4m8 0h4a1 1 0 0 1 1 1v4m0 8v4a1 1 0 0 1-1 1h-4M8 21H4a1 1 0 0 1-1-1v-4M2 12h20M7 7h10M7 17h7',
  pause:'M9 5v14M15 5v14',play:'M22 12A10 10 0 1 1 2 12a10 10 0 1 1 20 0M10 8l6 4-6 4z',
  stars:'M10 3Q10.7 11.1 19 12Q10.7 12.9 10 21Q9.3 12.9 1 12Q9.3 11.1 10 3ZM19 1Q19.2 4.8 23 5Q19.2 5.2 19 9Q18.8 5.2 15 5Q18.8 4.8 19 1Z',
  shield:'M12 2.8l7.5 2.7v5.7c0 4.6-3.1 8.2-7.5 10-4.4-1.8-7.5-5.4-7.5-10V5.5L12 2.8Zm-3.6 9 2.5 2.5 4.7-4.8',alert:'M12 3L1.5 21h21L12 3Zm0 6v5m0 3v.2',download:'M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5',
  link:'M10 14l4-4m-5-1-1 1a4 4 0 0 0 6 6l2-2m-1 1 1-1a4 4 0 0 0-6-6l-2 2',
};
export function glyph(key) {
  return custom[key] ? `<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${key==='pause'?3:1.9}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${custom[key]}"/></svg>` : icon(key);
}
const badge = (s,alert=false) => `<span class="badge${alert?' alert':''}">${glyph(alert?'alert':'check')}${s}</span>`;
const list = (rows) => `<div class="lines">${rows.map(([a,b,c],i)=>`<div style="--n:${i}"><span>${a}</span><b>${b}</b>${c==null?'':`<b>${c}</b>`}</div>`).join('')}</div>`;
const amount=(label,v)=>`<div class="sumline"><span>${label}</span><strong>${v} DT</strong></div>`;
const chip = (k,txt) => `<div class="chip">${glyph(k)}${txt}</div>`;
const graph=(values,labels,selected)=>`<div class="graph">${values.map((v,i)=>`<span class="${i===selected?'highlight':''}"><b style="height:${v}%;--n:${i}"></b><small>${labels[i]}</small></span>`).join('')}</div>`;
export function visual(key,d=cases[0],params={}) {
  const {month=5,pending=false}=params;
  const months=['Juil.','Août','Sept.','Oct.','Nov.','Déc.'];
  const revenue=[4300,8200,6700,10100,8600,12800];

  const sum=total(d);
  const sale = d.type==='Vente';

  const rows=[['Total HT',dt(d.ht)],['TVA · 19 %',dt(d.vat)],['Timbre fiscal',dt(d.stamp)]];
  const data={
    extract:()=>chip('stars','Champs détectés')+list([[sale?'Client':'Fournisseur',d.partner.name],['Date',d.date],...rows])+amount('Net à payer',dt(d.printed||sum))+
      (d.printed?badge('Écart de '+dt(d.printed-sum)+' DT à vérifier',true):badge('Total cohérent')),
    duplicate:()=>chip('alert','Doublon possible')+list([['PDF · '+d.ref,'12 déc.'],['Photo · '+d.ref,'13 déc.']])+`<p class="hint">Même fournisseur, même numéro. Vérifiez les deux pièces avant de continuer.</p>`+badge('À vérifier',true),
    learn:()=>chip('agent','Correction du cabinet')+list([['Fournisseur',cases[0].partner.name],['Compte choisi','60600000']])+`<div class="connector">${glyph('down')}</div>`+badge('Compte proposé au prochain achat'),
    grid:()=>chip('journal','Saisie au clavier')+list([['Compte','Débit','Crédit'],['60600000','1 000,000','—'],['43666000','190,000','—'],['66540000','1,000','—'],['40110000','—','<mark>1 191,000</mark>']])+`<p class="hint"><kbd>+</kbd> Équilibrer　<kbd>Ctrl Z</kbd> Annuler</p>`,
    chart:()=>chip('etats','Chiffre d’affaires')+graph(revenue.map(v=>v/160),months,month)+amount(['Juillet','Août','Septembre','Octobre','Novembre','Décembre'][month],dt(revenue[month]*1000)),
    portfolio:()=>chip('clients','Suivi · Décembre')+`<div class="portfolio">${[['Ateliers Gharbi & Fils',100],['Décor Trabelsi',67],[cases[0].partner.name,33]].filter(([,v])=>!pending||v<100).map(([n,v])=>`<div>${n}<strong>${v} %</strong><span><b style="width:${v}%"></b></span></div>`).join('')}</div>`,
    search:()=>chip('search','Recherche globale')+`<div class="query"><kbd>Ctrl K</kbd>　Papeterie<span></span></div>`+list([['Dossier',cases[0].partner.name],['Facture',d.ref],['Page','Écritures']]),
    review:()=>chip('stars','Validation prudente')+list([['Fournisseur connu',badge('Validé')],['Montant douteux',badge('À vérifier',true)],['Tiers inconnu',badge('À vérifier',true)]]),
    phone:()=>`<div class="device">${glyph('telephone')}</div>`+list([['Facture PDF',badge('Reçue')],['Photo du ticket',badge('Reçue')]])+`<p class="hint">2 pièces transmises au cabinet</p>`,
  };
  const details=data[key]?.()||'';
  return `<div class="mock${details?'':' documentOnly'}" data-view="${key}">${details}${preview(key,d,params,!!details)}</div>`;
}
