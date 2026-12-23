import {company,cases,dt,total} from './features.js';

const money=v=>dt(v)+' DT';
const rows=values=>values.map(v=>`<tr>${v.map(x=>`<td>${x}</td>`).join('')}</tr>`).join('');
const table=(headers,values)=>`<table><thead><tr>${headers.map(x=>`<th>${x}</th>`).join('')}</tr></thead><tbody>${rows(values)}</tbody></table>`;
const imprint='<div class="imprint">SPÉCIMEN &nbsp; • &nbsp; DONNÉES FICTIVES &nbsp; • &nbsp; SANS VALEUR COMPTABLE</div>';
const paper=(type,body)=>`<div class="sheet ${type}"><div class="print">${body}${imprint}</div></div>`;
const masthead=(title,reference,firm=company)=>`<div class="mast"><div><strong>${firm.name}</strong><br>${firm.address}<br>M.F. &nbsp; ${firm.mf}</div><div><strong>${title}</strong><br>${reference}<br>Montants en TND</div></div>`;

export function invoice(d=cases[0]) {
  const sale=d.type==='Vente',sender=sale?company:d.partner,buyer=sale?d.partner:company;
  const gross=d.ht+d.vat;
  const lines=d.lines.map(([ref,label,q,unit])=>[ref,label,q,dt(unit),'19 %',dt(q*unit)]);
  return paper('invoice',`<div class="letterhead">
    <div class="monogram">${sender.mark}</div><div><strong>${sender.name}</strong><br>${sender.address}<br>M.F. &nbsp; ${sender.mf}</div>
    <div class="invoiceTitle">FACTURE<small>N° ${d.ref}</small></div></div>
    <div class="billTo"><div>Le <b>${d.date}</b><br>Échéance &nbsp; ${d.due}<br>Règlement &nbsp; Virement<br>Bon de livraison &nbsp; BL-${d.ref.slice(-3)}</div>
    <div><small>CLIENT</small><strong>${buyer.name}</strong>${buyer.contact}<br>${buyer.address}<br>M.F. &nbsp; ${buyer.mf}</div></div>
    ${table(['Réf.','Désignation','Qté','P.U. HT','TVA','Montant HT'],lines)}
    <div class="settle"><div><b>Récapitulatif TVA</b>${table(['Base HT','Taux','TVA'],[[dt(d.ht),'19 %',dt(d.vat)]])}
    <p>Arrêtée la présente facture à la somme de</p><strong>${d.words}.</strong></div>
    <table><tbody>${rows([['Total HT',dt(d.ht)],['TVA',dt(d.vat)],['Total TTC',dt(gross)],['Timbre fiscal',dt(d.stamp)],['Net à payer',money(d.printed||total(d))]])}</tbody></table></div>
    <div class="signatures"><div>Réception client<br><b>${buyer.contact}</b></div><div>Service facturation<div class="inkStamp">${sender.name}<br>SPÉCIMEN</div></div></div>
    <div class="supplier">${sender.name} &nbsp; • &nbsp; ${sender.address} &nbsp; • &nbsp; ${sender.contact}</div>`);
}

function journal(d) {
  const sale=d.type==='Vente',value=dt(total(d));
  const entries=sale?[['41110000',d.partner.name,value,'—'],['70700000','Ventes','—',dt(d.ht)],['43671000','TVA collectée','—',dt(d.vat)],['43678000','Timbre fiscal','—',dt(d.stamp)]]
    :[['60600000','Fournitures de bureau',dt(d.ht),'—'],['43666000','TVA déductible',dt(d.vat),'—'],['66540000','Timbre fiscal',dt(d.stamp),'—'],['40110000',d.partner.name,'—',value]];
  return paper('wide ledger',masthead(sale?'Journal des ventes':'Journal des achats',d.date+' · '+d.ref)+
    `<div class="folio">Pièce &nbsp; ${d.ref} &nbsp; / &nbsp; ${d.partner.name} <span>${sale?'VT':'AC'} · Décembre 2026</span></div>`+
    table(['Compte','Libellé de la ligne','Débit','Crédit'],entries)+
    `<div class="rollup">Total du mouvement <b>${value}</b><b>${value}</b></div><p>Préparé par Amel Kammoun &nbsp; · &nbsp; Proposition à valider</p>`);
}
function bank(d,missing,matching) {
  const sale=d.type==='Vente',value=total(d);
  const movement=['16/12','16/12','VIR. '+cases[0].partner.name,dt(total(cases[0])),'—'];
  const payment=d===cases[0]?'16/12':d.due.slice(0,5);
  const lines=matching?[[payment,payment,'VIR. '+d.partner.name,sale?'—':dt(value),sale?dt(value):'—']]:
    [['01/12','','Solde précédent','—','5 000,000'],['08/12','08/12','VIR. reçu • Walid Ayari','—','2 500,000'],movement,['31/12','','Solde créditeur','—','6 309,000']];
  return paper('wide statement'+(missing?' omitted':''),`<div class="mast"><div><strong>Banque du Jasmin</strong><br>Agence Sfax Centre · 3000<br>Banque fictive</div>
    <div><strong>${matching?'Avis de virement':'Relevé de compte'}</strong><br>${matching?d.ref:'Du 01/12/2026 au 31/12/2026'}<br>Compte courant • TND</div></div>
    <div class="folio">${company.name}<span>RIB &nbsp; XX XXX XXXXXXXXXXXXX XX</span></div>
    ${table(['Date','Valeur','Libellé','Débit','Crédit'],lines)}
    <p>${matching?'Référence facture &nbsp; '+d.ref+' &nbsp; • &nbsp; '+money(value):'Extrait mensuel &nbsp; • &nbsp; Page 1 / 1'} &nbsp; · &nbsp; Titulaire &nbsp; ${company.contact}</p>`);
}
const due=()=>paper('wide ledger',masthead('Échéancier clients','Au 16/12/2026')+table(['Échéance','Client','Facture','Reste dû'],[
  ['17/12/26','Décor Trabelsi SUARL','VT-2026-083','893,500'],['21/12/26','Café Mahjoub','VT-2026-084','840,000'],['27/12/26','Studio Ben Amor','VT-2026-085','500,000'],['','Total à encaisser','','2 233,500']]));
function assets(key,cost) {
  const annual=cost/4;
  const titles={asset:'Fiche immobilisation',depreciate:'Plan d’amortissement',net:'État des immobilisations'};
  const line=['Ordinateur','01/01/2026',dt(cost),dt(annual),dt(cost-annual)];
  const body=key==='asset'?table(['N° inventaire','Désignation','Mise en service','Valeur brute'],[['IM-2026-001','Ordinateur de bureau','01/01/2026',dt(cost)]])+`<p>Fournisseur &nbsp; Informatique Bouaziz • Sfax</p><p>Affectation &nbsp; Bureau de ${company.contact} &nbsp; / &nbsp; Durée simulée &nbsp; 4 ans</p>`:
    key==='net'?table(['Désignation','Acquisition','Valeur brute','Amort. cumulé','VCN'],[line,['Total','',...line.slice(2)]])+`<p>Valeur comptable nette au 31/12/2026 &nbsp; <b>${money(cost-annual)}</b></p>`:
    table(['Exercice','Valeur brute','Dotation','Cumul','VCN'],[1,2,3,4].map(i=>[2025+i,dt(cost),dt(annual),dt(annual*i),dt(cost-annual*i)]));
  return paper('wide assetSheet',masthead(titles[key],'Exercice 2026 · IM-2026-001')+'<div class="folio">2283 &nbsp; Matériel informatique <span>Linéaire · 25 %</span></div>'+body);
}

// Extraits du modèle de src/assets/dgi, avec la même grille A4 que declaration-pdf.js.
// Seuls les montants du scénario évoluent. Les spécimens restent dans le navigateur.
const printed=(id,label,ink='')=>`<div class="sheet facsimile"><img alt="${label} · spécimen" src="/vitrine/pieces/${id}.webp" width="1429" height="2020">${ink}</div>`;
const field=(x,y,s)=>`<span class="fieldValue" style="right:${100-x/595.32*100}%;top:${y/841.92*100}%">${s}</span>`;
export function taxPages(vat=1900000){
  const net=vat-760000, balance=net-240000, owed=Math.max(0,balance);
  const line=(y,v)=>[378,229,91].map(x=>field(x,y,dt(v))).join('');
  const lift=(x,y,v)=>field(x,y,dt(Math.abs(v)));
  const form=(page,name,ink)=>({name,html:printed('dgi'+page,'Déclaration mensuelle · '+name,ink)});
  return [
    form(1,'1 · Identité',''),
    form(5,'5 · TVA', lift(335,292.7,Math.round(vat*100/19))+lift(205,292.7,vat)+
      lift(337,449.6,4000000)+lift(108,449.6,760000)+lift(203,656,vat)+lift(108,656,760000)+
      field(300,682,net<0?'ف':'ب')+lift(206,684.2,net)+lift(207,698.7,240000)),
    form(6,'6 · Solde',field(236,116,balance<0?'ف':'ب')+lift(184,117.9,balance)),
    form(9,'9 · Récap.',line(519.7,60000)+(owed?line(598.9,owed):'')+line(731,owed+60000)),
  ];
}
function office(pending) {
  const clients=[
    ['Ateliers Gharbi & Fils','Amel Kammoun','Reçue','Pointée','Validée'],
    ['Décor Trabelsi','Youssef Ben Ali','Reçue','Pointée','À revoir'],
    ['Papeterie Ben Salem','Rim Chaabane','Reçue','En attente','À faire']];
  return paper('wide ledger',masthead('Suivi des dossiers','Décembre 2026',{name:'Cabinet Ben Romdhane',address:'Sfax • Tunisie',mf:'0000000R/A/M/000'})+
    table(['Dossier','Collaborateur','Saisie','Banque','Déclaration'],pending?clients.slice(1):clients)+'<p>Responsable &nbsp; Leïla Ben Romdhane &nbsp; · &nbsp; Document de travail interne</p>');
}
const report=()=>[{name:'Couverture',html:printed('ef1','États financiers · Ateliers Gharbi & Fils')},{name:'Résultat',html:printed('ef4','État de résultat · 2026 et 2025')}];
export function materials(key,d=cases[0],params={}) {
  const {missing=false,vat=1900000,cost=4000000,pending=false}=params;
  const balance=vat-1000000,value=money(total(d));
  const single=(name,html,caption,more={})=>({pages:[{name,html}],caption,...more});
  switch(key){
    case 'journal':case 'grid':return single('Écriture · '+d.ref,journal(d),d.type+' · Débit = crédit · '+value);
    case 'bank':return single('Relevé · Décembre 2026',bank(d,missing,false),missing?'Solde calculé 7 500,000 · Écart de 1 191,000 DT':'Solde vérifié · 6 309,000 DT',{warning:missing});
    case 'match':return single('Virement · '+d.ref,bank(d,false,true),'Paiement rapproché · '+value);
    case 'due':return single('Échéancier clients',due(),'À encaisser · 2 233,500 DT');
    case 'tax':case 'withholding':case 'declaration':
      return {pages:taxPages(vat),start:({tax:0,withholding:0,declaration:3})[key],tax:true,
        caption:key==='tax'?'TVA collectée '+dt(vat)+' · '+(balance<0?'Crédit simulé':'Solde simulé')+' '+money(Math.abs(balance)):
        key==='withholding'?'Honoraires · 2 000,000 DT · Retenue 60,000 DT':'TVA + retenues · '+money(Math.max(0,balance)+60000)};
    case 'asset':case 'depreciate':case 'net':
      return single('Matériel informatique · 2026',assets(key,cost),({asset:'Valeur brute · '+money(cost),depreciate:'Dotation · '+money(cost/4),net:'Valeur nette · '+money(cost*3/4)})[key]);
    case 'pdf':case 'compare':case 'chart':return {pages:report(),start:key==='pdf'?0:1,caption:key==='pdf'?'Ateliers Gharbi & Fils · 2026':'Résultat net · 32 000,000 DT'};
    case 'portfolio':case 'review':case 'search':return single('Suivi du cabinet',office(pending),'Décembre 2026 · Cabinet Ben Romdhane');
    default:return single('Facture · '+d.ref,invoice(d),d.partner.name+' · '+money(d.printed||total(d)));
  }
}

export function preview(key,d,params,compact=false) {
  const {pages,start=0,tax,caption,warning}=materials(key,d,params);
  const choices=pages.length<2?'':`<div class="docTabs" aria-label="Extraits du document">${pages.map(({name},i)=>`<button data-page="${i}" aria-pressed="${i===start}">${name}</button>`).join('')}</div>`;
  const pane=`<div class="desk">${pages.map(({html},i)=>`<div class="leaf" ${i!==start?'hidden':''}>${html}</div>`).join('')}
    ${key==='scan'?'<span class="beam"></span>':''}
    <button class="openPage" aria-label="Agrandir le document"><span>⤢ &nbsp; Agrandir</span></button></div>`;
  return `<div class="sample${compact?' mini':''}" data-title="${tax?'Déclaration mensuelle · Décembre 2026':pages[start].name}">
    ${compact?'':choices}${pane}${compact?'<button class="readPage">'+pages[start].name+' ↗</button>':`<div class="caption${warning?' problem':''}">${caption}</div>`}</div>`;
}
