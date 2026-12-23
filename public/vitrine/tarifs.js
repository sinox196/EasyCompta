import { glyph } from './visuals.js';

// Montants mensuels en millimes, y compris l’apprentissage.
export const plans = [
  { name:'Starter',  companies:50,  pages:1000, training:100000, subscription:100000 },
  { name:'Pro',      companies:100, pages:2000, training:150000, subscription:200000 },
  { name:'Business', companies:150, pages:3000, training:200000, subscription:300000 },
  { name:'Premium',  companies:200, pages:4000, training:250000, subscription:400000 },
];
export const extraRate = 100;
const number = new Intl.NumberFormat('fr-FR');
const amount = new Intl.NumberFormat('fr-FR',{minimumFractionDigits:3,maximumFractionDigits:3});
export const dinars = value => (value%1000 ? amount : number).format(value/1000)+' DT';
const count = (n,label) => number.format(n)+' '+label+(n===1?'':'s');

export function monthlyQuote(companies,pages) {
  if (!Number.isSafeInteger(companies) || companies<1 || !Number.isSafeInteger(pages) || pages<0) {
    throw new RangeError('Volumes invalides');
  }
  const plan=plans.find(item=>companies<=item.companies);
  if (!plan) return null;
  const extraPages=Math.max(0,pages-plan.pages);
  const extra=extraPages*extraRate;
  const total=plan.training+plan.subscription+extra;
  if(!Number.isSafeInteger(total)) throw new RangeError('Montant hors limites');
  return {plan,extraPages,extra,total};
}

export function mountPricing(section) {
  const get=selector=>section.querySelector(selector);
  const companies=get('#companies'),pages=get('#pages');
  const output=get('#calculation'),hint=get('#priceHint');
  const copy=get('#copyQuote'),copyLabel=copy.querySelector('span'),fallback=get('#quoteText');
  const selectors=get('#plans');
  let summary='',timer;
  selectors.innerHTML=plans.map(plan=>`
    <button type="button" aria-pressed="false" aria-controls="calculation">
      <span class="planName">${plan.name}</span>
      <span class="planFee"><b>${dinars(plan.training+plan.subscription)}</b> / mois</span>
      <span class="planCap">${glyph('cabinet')} Jusqu’à ${plan.companies} sociétés</span>
      <span class="planCap">${glyph('documents')} ${number.format(plan.pages)} pages IA incluses</span>
      <span class="planSetup"><span>Forfait IA <b>${dinars(plan.subscription)}</b></span>
        <span>Apprentissage <b>${dinars(plan.training)}</b></span></span>
    </button>`).join('');
  const cards=[...selectors.querySelectorAll('button')];
  const fields=[companies,pages].map(input=>{
    const slider=get('#'+input.id+'Range');
    const max=Number(slider.max);
    slider.addEventListener('input',()=>{input.value=slider.value;render();});
    input.addEventListener('input',render);
    return {input,slider,max};
  });
  const row=(label,value,style='')=>`<div class="priceRow ${style}"><span>${label}</span><b>${value}</b></div>`;
  function render(){
    clearTimeout(timer);
    fallback.hidden=true;
    copyLabel.textContent='Copier l’estimation';
    const valid=fields.every(({input})=>input.validity.valid);
    for(const {input,slider,max} of fields){
      if(!input.validity.valid)continue;
      // Le champ accepte aussi les volumes supérieurs à l’échelle initiale.
      if(slider!==document.activeElement)slider.max=Math.max(max,input.valueAsNumber);
      slider.value=input.value;
      slider.style.setProperty('--fill',100*(+slider.value-slider.min)/(+slider.max-slider.min)+'%');
    }
    const clients=companies.valueAsNumber, volume=pages.valueAsNumber;
    const quote=valid?monthlyQuote(clients,volume):null;
    cards.forEach((button,i)=>button.setAttribute('aria-pressed',String(plans[i]===quote?.plan)));
    copy.disabled=!valid;
    if(!valid){
      output.innerHTML='<p class="over">Estimation mensuelle</p><h3>Vérifiez les quantités</h3>';
      hint.textContent='Entrez un nombre entier de sociétés (au moins 1) et de pages (0 ou plus).';
      summary='';
      return;
    }
    const volumes=count(clients,'société')+' · '+count(volume,'page')+' IA par mois';
    if(!quote){
      output.innerHTML='<p class="over">Enterprise</p><h3>Sur devis</h3><p>'+volumes+'</p><p>Au-delà de 200 sociétés, le forfait IA et l’apprentissage font l’objet d’un devis personnalisé.</p>';
      hint.textContent='Copiez votre demande pour la transmettre à votre interlocuteur EasyCompta.';
      copyLabel.textContent='Copier la demande de devis';
      summary='Bonjour, je souhaite un devis EasyCompta pour mon cabinet.\n'+volumes+'.\nMerci de préciser le coût mensuel du forfait IA et de l’apprentissage.';
      return;
    }
    const {plan,extraPages,extra,total}=quote;
    const included=number.format(plan.pages)+' pages';
    const over=extraPages ? number.format(extraPages)+' × '+extraRate+' millimes' : 'Aucune page supplémentaire';
    hint.textContent='L’apprentissage et le forfait IA sont facturés chaque mois. '+
      (extraPages ? count(extraPages,'page')+' au-delà du forfait.' :
        volume===plan.pages?'Toutes les pages incluses sont utilisées.':
          count(plan.pages-volume,'page')+(plan.pages-volume===1?' reste disponible.':' restent disponibles.'));
    output.innerHTML=`<p class="over">Estimation mensuelle · ${plan.name}</p>
      ${row('Forfait IA · '+included,dinars(plan.subscription))}
      ${row('Apprentissage de l’IA',dinars(plan.training))}
      ${row('Pages supplémentaires',dinars(extra))}
      <small>${over}</small>
      ${row('Total par mois',dinars(total),'monthlyTotal')}`;
    summary=['EasyCompta — Estimation mensuelle · '+plan.name,volumes,
      'Forfait IA ('+included+') — '+dinars(plan.subscription),
      'Apprentissage mensuel — '+dinars(plan.training),
      'Pages supplémentaires ('+over+') — '+dinars(extra),
      'Total mensuel — '+dinars(total)].join('\n');
  }
  function select(clients,volume){
    companies.value=clients;
    pages.value=volume;
    render();
    const budget=get('.budget');
    if(budget.getBoundingClientRect().bottom>innerHeight || budget.getBoundingClientRect().top<0){
      budget.scrollIntoView({block:'nearest'});
    }
  }
  cards.forEach((button,index)=>button.onclick=()=>select(plans[index].companies,plans[index].pages));
  get('#customPlan').onclick=()=>select(companies.valueAsNumber>200?companies.valueAsNumber:201,
    pages.validity.valid?pages.valueAsNumber:plans.at(-1).pages);
  copy.onclick=async()=>{
    const text=summary,original=companies.valueAsNumber>200?'Copier la demande de devis':'Copier l’estimation';
    if(!text)return;
    try{
      await navigator.clipboard.writeText(text);
      if(summary!==text)return;
      copyLabel.textContent='Copié !';
      clearTimeout(timer);
      timer=setTimeout(()=>{copyLabel.textContent=original;},2200);
    }catch{
      if(summary!==text)return;
      fallback.value=text;
      fallback.hidden=false;
      fallback.focus();
      fallback.select();
      copyLabel.textContent='Copier le texte ci-dessous';
    }
  };
  render();
}
