// Prix de l'API Claude (dollars par million de jetons, tarif public de l'éditeur du modèle).
// Sert à afficher le coût de la lecture IA par licence sur la page /licences.
// À mettre à jour si les prix changent : https://www.anthropic.com/pricing
const PRICES = [
  // [motif du modèle, entrée, sortie, { au-delà de N jetons d'entrée par requête : entrée, sortie }]
  [/haiku-5-5/, 0.1, 0.5, { over: 100000, input: 0.5, output: 2.5 }],
  [/haiku-4-5/, 1, 5],
  [/sonnet-5/, 2, 10],
  [/sonnet-4-6/, 3, 15],
  [/opus-5-5/, 4, 20],
  [/opus/, 5, 25],
  [/fable-5-2|mythos-5-2/, 8, 40],
  [/fable|mythos/, 10, 50],
];

/** Prix appliqué à une requête : { input, output } en $ par million de jetons, ou null. */
export function priceOf(model, inputTokens = 0) {
  const p = PRICES.find(([re]) => re.test(String(model || '')));
  if (!p) return null;
  const [, input, output, big] = p;
  return big && inputTokens > big.over ? { input: big.input, output: big.output } : { input, output };
}

/** Coût en dollars. `big` : requêtes au-delà du seuil (prix majoré, modèles concernés). */
export function costOf(model, inputTokens, outputTokens, { big = false } = {}) {
  const pr = priceOf(model, big ? Infinity : 0);
  if (!pr) return null;
  return (Number(inputTokens) * pr.input + Number(outputTokens) * pr.output) / 1e6;
}
