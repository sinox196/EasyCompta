import { glyph } from './visuals.js';
import { plans } from '../packs.js';
export { plans };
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
