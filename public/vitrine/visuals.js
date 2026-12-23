import {icon} from '../interface.js';
import {cases} from './features.js';

const custom = {
  down:'M12 3v18m-7-7 7 7 7-7',chevron:'M5 9l7 7 7-7',external:'M6 18L18 6M6 6h12v12',back:'M20 12H4m7 7-7-7 7-7',
  scan:'M3 8V4a1 1 0 0 1 1-1h4m8 0h4a1 1 0 0 1 1 1v4m0 8v4a1 1 0 0 1-1 1h-4M8 21H4a1 1 0 0 1-1-1v-4M2 12h20M7 7h10M7 17h7',
  pause:'M9 5v14M15 5v14',play:'M22 12A10 10 0 1 1 2 12a10 10 0 1 1 20 0M10 8l6 4-6 4z',
  stars:'M10 3Q10.7 11.1 19 12Q10.7 12.9 10 21Q9.3 12.9 1 12Q9.3 11.1 10 3ZM19 1Q19.2 4.8 23 5Q19.2 5.2 19 9Q18.8 5.2 15 5Q18.8 4.8 19 1Z',
  alert:'M12 3L1.5 21h21L12 3Zm0 6v5m0 3v.2',download:'M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5',
  link:'M10 14l4-4m-5-1-1 1a4 4 0 0 0 6 6l2-2m-1 1 1-1a4 4 0 0 0-6-6l-2 2',
};
export function glyph(key) {
  return custom[key] ? `<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${key==='pause'?3:1.9}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${custom[key]}"/></svg>` : icon(key);
}
const nf = new Intl.NumberFormat('fr-FR',{minimumFractionDigits:3,maximumFractionDigits:3});
export const dt = m => nf.format(m/1000);
const badge = (s,alert=false) => `<span class="badge${alert?' alert':''}">${glyph(alert?'alert':'check')}${s}</span>`;
const list = (rows) => `<div class="lines">${rows.map(([a,b,c],i)=>`<div style="--n:${i}"><span>${a}</span><b>${b}</b>${c==null?'':`<b>${c}</b>`}</div>`).join('')}</div>`;
const amount=(label,v)=>`<div class="sumline"><span>${label}</span><strong>${v} DT</strong></div>`;
const chip = (k,txt) => `<div class="chip">${glyph(k)}${txt}</div>`;
const graph=(values,labels,selected)=>`<div class="graph">${values.map((v,i)=>`<span class="${i===selected?'highlight':''}"><b style="height:${v}%;--n:${i}"></b><small>${labels[i]}</small></span>`).join('')}</div>`;
export function visual(key,d=cases[0],params={}) {
  const {missing=false,vat=1900000,cost=4000000,month=5,pending=false}=params;
  const months=['Juil.','Août','Sept.','Oct.','Nov.','Déc.'];
  const revenue=[4300,8200,6700,10100,8600,12800];
  const balance=vat-760000-240000;
  const sum = d.ht+d.vat;
  const sale = d.type==='Vente';
  const money=dt(sum);
  const rows=[['Total HT',dt(d.ht)],['TVA · 19 %',dt(d.vat)]];
  const data={
    scan:()=>`<div class="scanner"><div><b>${glyph('documents')} FACTURE</b><small>${d.ref} · ${d.date}</small><strong>${d.party}</strong>${list(rows)}${amount('Total TTC',dt(d.printed||sum))}</div><span class="beam"></span></div>`,
    extract:()=>chip('stars','Champs détectés')+list([[sale?'Client':'Fournisseur',d.party],['Date',d.date],...rows])+amount('Total TTC',dt(d.printed||sum))+
      (d.printed?badge('Écart de '+dt(d.printed-sum)+' DT à vérifier',true):badge('Total cohérent')),
    duplicate:()=>chip('alert','Doublon possible')+list([['PDF · '+d.ref,'12 déc.'],['Photo · '+d.ref,'13 déc.']])+`<p class="hint">Même fournisseur, même numéro. Vérifiez les deux pièces avant de continuer.</p>`+badge('À vérifier',true),
    journal:()=>chip('journal',sale?'Journal des ventes':'Journal des achats')+list([['Compte','Débit','Crédit'],
      ...(sale?[['411 · Client',money,'—'],['707 · Vente','—',dt(d.ht)],['4367 · TVA','—',dt(d.vat)]]:[['606 · Achats',dt(d.ht),'—'],['4366 · TVA',dt(d.vat),'—'],['401 · Fournisseur','—',money]]),
      ['Total',money,money]])+badge('Écriture équilibrée'),
    learn:()=>chip('agent','Correction du cabinet')+list([['Fournisseur','Papeterie du Cap'],['Compte choisi','60600000']])+`<div class="connector">${glyph('down')}</div>`+badge('Compte proposé au prochain achat'),
    grid:()=>chip('journal','Saisie au clavier')+list([['Compte','Débit','Crédit'],['60600000','1 000,000','—'],['43666000','190,000','—'],['40110000','—','<mark>1 190,000</mark>']])+`<p class="hint"><kbd>+</kbd> Équilibrer　<kbd>Ctrl Z</kbd> Annuler</p>`,
    bank:()=>chip('bank','Relevé · Décembre')+list([['Solde initial','5 000,000'],['Encaissement','+ 2 500,000'],['Virement fournisseur',missing?'Omis':'− 1 190,000'],['Solde du relevé','6 310,000']])+amount('Solde calculé',missing?'7 500,000':'6 310,000')+(missing?badge('Écart de 1 190,000 DT',true):badge('Solde du relevé cohérent')),
    match:()=>chip('bank',sale?'Virement reçu':'Virement émis')+list([['Banque',money+' DT']])+`<div class="connector">${glyph('link')}</div>`+list([[d.ref,money+' DT']])+badge('Correspondance trouvée'),
    due:()=>chip('echeancier','Échéancier')+list([['Atelier Jasmin','17 déc.','892,500'],['Café du Port','21 déc.','840,000'],['Studio Mer','27 déc.','500,000']])+amount('À encaisser','2 232,500'),
    tax:()=>chip('tva','Suivi de TVA')+list([['TVA collectée',dt(vat)],['TVA déductible','− 760,000'],['Crédit reporté','− 240,000']])+amount(balance<0?'Crédit simulé':'Solde simulé',dt(Math.abs(balance))),
    withholding:()=>chip('documents','Facture d’achat')+list([['Total TTC','2 000,000'],['Retenue indiquée','− 30,000']])+amount('Net à payer','1 970,000')+badge('Net imprimé cohérent'),
    declaration:()=>chip('declaration','Déclaration mensuelle')+list([['TVA',badge('Vérifiée')],['Retenues',badge('Vérifiées')],['Autres rubriques',badge('À revoir',true)]])+`<p class="hint">Brouillon de décembre · Révision en cours</p>`,
    asset:()=>`<div class="device">${glyph('web')}</div>`+list([['Matériel informatique','Ordinateur'],['Date d’acquisition','01/01/2026']])+amount('Valeur brute',dt(cost)),
    depreciate:()=>chip('immobilisations','Valeur en début d’année')+graph([92,69,46,23],['2026','2027','2028','2029'])+list([['Taux d’exemple','25 %'],['Dotation 2026',dt(cost/4)+' DT']]),
    net:()=>chip('etats','Matériel informatique')+list([['Valeur brute',dt(cost)],['Amortissements cumulés',dt(cost/4)]])+amount('Valeur nette',dt(cost*3/4)),
    chart:()=>chip('etats','Chiffre d’affaires')+graph(revenue.map(v=>v/160),months,month)+amount(['Juillet','Août','Septembre','Octobre','Novembre','Décembre'][month],dt(revenue[month]*1000)),
    compare:()=>chip('balance','État de résultat')+list([['Exercice','2026','2025'],['Produits','82 000','69 000'],['Charges','50 000','46 000'],['Résultat en DT','32 000','23 000']]),
    pdf:()=>`<div class="report"><small>Atelier Jasmin</small><b>ÉTATS FINANCIERS<br>31 DÉCEMBRE 2026</b><span>Bilan · Résultat · Flux<br>Notes et amortissements</span></div>`+badge('Rapport prêt'),
    portfolio:()=>chip('clients','Suivi · Décembre')+`<div class="portfolio">${[['Atelier Jasmin',100],['Bureau du Sud',67],['Papeterie du Cap',33]].filter(([,v])=>!pending||v<100).map(([n,v])=>`<div>${n}<strong>${v} %</strong><span><b style="width:${v}%"></b></span></div>`).join('')}</div>`,
    search:()=>chip('search','Recherche globale')+`<div class="query"><kbd>Ctrl K</kbd>　Papeterie<span></span></div>`+list([['Dossier','Papeterie du Cap'],['Facture',d.ref],['Page','Écritures']]),
    review:()=>chip('stars','Validation prudente')+list([['Fournisseur connu',badge('Validé')],['Montant douteux',badge('À vérifier',true)],['Tiers inconnu',badge('À vérifier',true)]]),
    phone:()=>`<div class="device">${glyph('telephone')}</div>`+list([['Facture PDF',badge('Reçue')],['Photo du ticket',badge('Reçue')]])+`<p class="hint">2 pièces transmises au cabinet</p>`,
  };
  return `<div class="mock" data-view="${key}">${data[key]()}</div>`;
}
