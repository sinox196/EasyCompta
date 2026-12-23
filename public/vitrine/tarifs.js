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
  section.querySelector('#plans').innerHTML=plans.map(plan=>`
    <article>
      <h3 class="planName">${plan.name}</h3>
      <span class="planFee"><b>${dinars(monthlyQuote(plan.companies,plan.pages).total)}</b> / mois</span>
      <span class="planCap">${glyph('cabinet')} Jusqu’à ${plan.companies} sociétés</span>
      <span class="planCap">${glyph('documents')} ${number.format(plan.pages)} pages IA incluses</span>
      <span class="planCap unlimited">${glyph('clients')} Utilisateurs illimités</span>
      <span class="planSetup"><span>Forfait IA <b>${dinars(plan.subscription)}</b></span>
        <span>Apprentissage <b>${dinars(plan.training)}</b></span></span>
      <a class="planPick" href="#demande" data-plan="${plan.name}">Choisir ${plan.name} ${glyph('arrow')}</a>
    </article>`).join('');
}
