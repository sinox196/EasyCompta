// Forfaits mensuels d'EasyCompta : page de présentation, licences de l'éditeur et page
// Licence du cabinet. Montants en millimes, y compris l'apprentissage.
export const plans = [
  { name:'Starter',  companies:50,  pages:1000, training:100000, subscription:100000 },
  { name:'Pro',      companies:100, pages:2000, training:150000, subscription:200000 },
  { name:'Business', companies:150, pages:3000, training:200000, subscription:300000 },
  { name:'Premium',  companies:200, pages:4000, training:250000, subscription:400000 },
];
// Compte démo : pages IA comptées au total (pas par mois) et nombre de dossiers bloqué.
// Hors de la page de présentation ; l'éditeur passe ensuite la même licence à un pack.
export const demoPlan = { name:'Démo', companies:50, pages:100, training:0, subscription:0, total:true };
export const planOf = (name) => [...plans, demoPlan].find((p) => p.name === name) || null;
