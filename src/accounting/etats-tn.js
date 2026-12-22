// États financiers selon le système comptable des entreprises tunisien (NC 01) :
// bilan, état de résultat (modèle de référence), état des flux de trésorerie (modèle de
// référence, méthode directe, et modèle autorisé, méthode indirecte), soldes intermédiaires de gestion et notes
// (immobilisations, capitaux propres). Fonctions pures, montants en millimes.
//
// Entrées : soldes par compte {account, debit, credit}
//   cumul : toutes les écritures jusqu'au 31/12 (à-nouveaux compris s'ils ouvrent l'historique)
//   year  : écritures de l'exercice (pour les classes 6 et 7)
//   moves : mouvements de l'exercice, hors à-nouveaux (flux et notes)

const starts = (acc, list) => list.some((p) => acc.startsWith(p));
const pick = (bal, inc, exc = []) => bal.filter((a) => starts(a.account, inc) && !starts(a.account, exc));
const net = (bal, inc, exc) => pick(bal, inc, exc).reduce((s, a) => s + a.debit - a.credit, 0); // > 0 : débiteur
const debitSide = (bal, inc, exc) => pick(bal, inc, exc).reduce((s, a) => s + Math.max(0, a.debit - a.credit), 0);
const creditSide = (bal, inc, exc) => pick(bal, inc, exc).reduce((s, a) => s + Math.max(0, a.credit - a.debit), 0);
const debits = (bal, inc, exc) => pick(bal, inc, exc).reduce((s, a) => s + a.debit, 0);
const credits = (bal, inc, exc) => pick(bal, inc, exc).reduce((s, a) => s + a.credit, 0);

const MARCH = ['607', '6033', '6037'];

// Ligne d'état : kind = head (titre), line, sub (sous-total), total, grand (total général).
const L = (key, label, amount, kind = 'line', level = 1) => ({ key, label, amount, kind, level });

/** Résultat net de l'exercice (produits − charges) à partir des soldes de l'année. */
export const netResult = (year) => -net(year, ['6', '7']);

export function bilanTN(cumul, year) {
  const R = netResult(year);
  const prior = -net(cumul, ['6', '7']) - R; // résultats antérieurs non repris en à-nouveaux
  const v = {
    incorp: net(cumul, ['21']),
    amortIncorp: net(cumul, ['281', '291']),
    corp: net(cumul, ['20', '22', '23', '24']),
    amortCorp: net(cumul, ['28', '29'], ['281', '291', '295', '296', '297']),
    fin: net(cumul, ['25', '26']),
    provFin: net(cumul, ['295', '296']),
    anc: net(cumul, ['27', '297']),
    stocks: net(cumul, ['3'], ['39']),
    provStocks: net(cumul, ['39']),
    clients: debitSide(cumul, ['41']),
    provClients: net(cumul, ['491']),
    autresAC: debitSide(cumul, ['40', '42', '43', '44', '45', '46', '47', '48']) + net(cumul, ['49'], ['491']),
    placements: debitSide(cumul, ['50', '51', '52']) + net(cumul, ['59']),
    liquidites: debitSide(cumul, ['53', '54', '55', '56', '57', '58']),
    capital: -net(cumul, ['10']),
    reserves: -net(cumul, ['11']),
    autresCP: -net(cumul, ['14']),
    reportes: -net(cumul, ['12', '13']) + prior,
    emprunts: -net(cumul, ['16']),
    autresPF: -net(cumul, ['17', '18', '19']),
    provisions: -net(cumul, ['15']),
    fournisseurs: creditSide(cumul, ['40']),
    autresPC: creditSide(cumul, ['41', '42', '43', '44', '45', '46', '47', '48']),
    concours: creditSide(cumul, ['50', '51', '52', '53', '54', '55', '56', '57', '58']),
  };
  const immobilises = v.incorp + v.amortIncorp + v.corp + v.amortCorp + v.fin + v.provFin;
  const anc = immobilises + v.anc;
  const ac = v.stocks + v.provStocks + v.clients + v.provClients + v.autresAC + v.placements + v.liquidites;
  const cpAvant = v.capital + v.reserves + v.autresCP + v.reportes;
  const cp = cpAvant + R;
  const pnc = v.emprunts + v.autresPF + v.provisions;
  const pc = v.fournisseurs + v.autresPC + v.concours;
  const actif = [
    L('h_anc', 'Actifs non courants', null, 'head', 0),
    L('h_ai', 'Actifs immobilisés', null, 'head', 1),
    L('incorp', 'Immobilisations incorporelles', v.incorp, 'line', 2),
    L('amort_incorp', 'Moins : amortissements', v.amortIncorp, 'line', 2),
    L('net_incorp', '', v.incorp + v.amortIncorp, 'sub', 2),
    L('corp', 'Immobilisations corporelles', v.corp, 'line', 2),
    L('amort_corp', 'Moins : amortissements', v.amortCorp, 'line', 2),
    L('net_corp', '', v.corp + v.amortCorp, 'sub', 2),
    L('fin', 'Immobilisations financières', v.fin, 'line', 2),
    L('prov_fin', 'Moins : provisions', v.provFin, 'line', 2),
    L('net_fin', '', v.fin + v.provFin, 'sub', 2),
    L('t_ai', 'Total des actifs immobilisés', immobilises, 'sub', 1),
    L('anc_autres', 'Autres actifs non courants', v.anc, 'line', 1),
    L('t_anc', 'Total des actifs non courants', anc, 'total', 0),
    L('h_ac', 'Actifs courants', null, 'head', 0),
    L('stocks', 'Stocks', v.stocks, 'line', 1),
    L('prov_stocks', 'Moins : provisions', v.provStocks, 'line', 1),
    L('net_stocks', '', v.stocks + v.provStocks, 'sub', 1),
    L('clients', 'Clients et comptes rattachés', v.clients, 'line', 1),
    L('prov_clients', 'Moins : provisions', v.provClients, 'line', 1),
    L('net_clients', '', v.clients + v.provClients, 'sub', 1),
    L('autres_ac', 'Autres actifs courants', v.autresAC, 'line', 1),
    L('placements', 'Placements et autres actifs financiers', v.placements, 'line', 1),
    L('liquidites', 'Liquidités et équivalents de liquidités', v.liquidites, 'line', 1),
    L('t_ac', 'Total des actifs courants', ac, 'total', 0),
    L('t_actif', 'Total des actifs', anc + ac, 'grand', 0),
  ];
  const passif = [
    L('h_cp', 'Capitaux propres', null, 'head', 0),
    L('capital', 'Capital social', v.capital, 'line', 1),
    L('reserves', 'Réserves', v.reserves, 'line', 1),
    L('autres_cp', 'Autres capitaux propres', v.autresCP, 'line', 1),
    L('reportes', 'Résultats reportés', v.reportes, 'line', 1),
    L('t_cp_avant', 'Total des capitaux propres avant résultat de l\'exercice', cpAvant, 'sub', 1),
    L('resultat', 'Résultat de l\'exercice', R, 'line', 1),
    L('t_cp', 'Total des capitaux propres avant affectation', cp, 'total', 0),
    L('h_p', 'Passifs', null, 'head', 0),
    L('h_pnc', 'Passifs non courants', null, 'head', 1),
    L('emprunts', 'Emprunts', v.emprunts, 'line', 2),
    L('autres_pf', 'Autres passifs financiers', v.autresPF, 'line', 2),
    L('provisions', 'Provisions', v.provisions, 'line', 2),
    L('t_pnc', 'Total des passifs non courants', pnc, 'sub', 1),
    L('h_pc', 'Passifs courants', null, 'head', 1),
    L('fournisseurs', 'Fournisseurs et comptes rattachés', v.fournisseurs, 'line', 2),
    L('autres_pc', 'Autres passifs courants', v.autresPC, 'line', 2),
    L('concours', 'Concours bancaires et autres passifs financiers', v.concours, 'line', 2),
    L('t_pc', 'Total des passifs courants', pc, 'sub', 1),
    L('t_passifs', 'Total des passifs', pnc + pc, 'total', 0),
    L('t_passif', 'Total des capitaux propres et des passifs', cp + pnc + pc, 'grand', 0),
  ];
  return { actif, passif, totalActif: anc + ac, totalPassif: cp + pnc + pc, ecart: anc + ac - (cp + pnc + pc), equity: { ...v, resultat: R } };
}

export function resultatTN(year) {
  const c = (inc, exc) => net(year, inc, exc); // charge (débit positif)
  const p = (inc, exc) => -net(year, inc, exc); // produit (crédit positif)
  const revenus = p(['70']);
  const autresPE = p(['74', '79']);
  const prodImmo = p(['72']);
  const pe = revenus + autresPE + prodImmo;
  const varStocks = c(['71']);
  const march = c(MARCH);
  const appro = c(['60'], MARCH);
  const personnel = c(['64']);
  const dotations = c(['68', '78'], ['686', '786']);
  const autresCE = c(['61', '62', '66']);
  const ce = varStocks + march + appro + personnel + dotations + autresCE;
  const rex = pe - ce;
  const fin = c(['65', '686', '75', '76', '786']);
  const gains = p(['73']);
  const pertes = c(['63']);
  const raoAvant = rex - fin + gains - pertes;
  const impot = c(['69']);
  const raoApres = raoAvant - impot;
  const extra = p(['77', '67']);
  return [
    L('h_pe', 'Produits d\'exploitation', null, 'head', 0),
    L('revenus', 'Revenus', revenus),
    L('autres_pe', 'Autres produits d\'exploitation', autresPE),
    L('prod_immo', 'Production immobilisée', prodImmo),
    L('t_pe', 'Total des produits d\'exploitation', pe, 'sub', 0),
    L('h_ce', 'Charges d\'exploitation', null, 'head', 0),
    L('var_stocks', 'Variation des stocks des produits finis et des encours', varStocks),
    L('march', 'Achats de marchandises consommés', march),
    L('appro', 'Achats d\'approvisionnements consommés', appro),
    L('personnel', 'Charges de personnel', personnel),
    L('dotations', 'Dotations aux amortissements et aux provisions', dotations),
    L('autres_ce', 'Autres charges d\'exploitation', autresCE),
    L('t_ce', 'Total des charges d\'exploitation', ce, 'sub', 0),
    L('rex', 'Résultat d\'exploitation', rex, 'total', 0),
    L('fin', 'Charges financières nettes', fin),
    L('gains', 'Autres gains ordinaires', gains),
    L('pertes', 'Autres pertes ordinaires', pertes),
    L('rao_avant', 'Résultat des activités ordinaires avant impôt', raoAvant, 'total', 0),
    L('impot', 'Impôt sur les bénéfices', impot),
    L('rao_apres', 'Résultat des activités ordinaires après impôt', raoApres, 'total', 0),
    L('extra', 'Éléments extraordinaires (gains − pertes)', extra),
    L('net', 'Résultat net de l\'exercice', raoApres + extra, 'grand', 0),
  ];
}

export function sigTN(year) {
  const c = (inc, exc) => net(year, inc, exc);
  const p = (inc, exc) => -net(year, inc, exc);
  const ventesM = p(['707', '7097']);
  const coutM = c(MARCH);
  const marge = ventesM - coutM;
  const prodVendue = p(['70'], ['707', '7097']);
  const prodStockee = p(['71']);
  const prodImmo = p(['72']);
  const production = prodVendue + prodStockee + prodImmo;
  const appro = c(['60'], MARCH);
  const services = c(['61', '62']);
  const conso = appro + services;
  const va = marge + production - conso;
  const subv = p(['74']);
  const impots = c(['66']);
  const personnel = c(['64']);
  const ebe = va + subv - impots - personnel;
  const autresP = p(['73', '75', '76', '78', '79']);
  const autresC = c(['63', '65', '68']);
  const impot = c(['69']);
  const rao = ebe + autresP - autresC - impot;
  const extra = p(['77', '67']);
  return [
    L('ventes_m', 'Ventes de marchandises', ventesM),
    L('cout_m', 'Coût d\'achat des marchandises vendues', -coutM),
    L('marge', 'Marge commerciale', marge, 'total', 0),
    L('prod_vendue', 'Revenus et autres produits (hors marchandises)', prodVendue),
    L('prod_stockee', 'Production stockée', prodStockee),
    L('prod_immo', 'Production immobilisée', prodImmo),
    L('production', 'Production de l\'exercice', production, 'sub', 0),
    L('appro', 'Achats consommés (matières et approvisionnements)', -appro),
    L('services', 'Services extérieurs et autres consommations', -services),
    L('conso', 'Consommation de l\'exercice', -conso, 'sub', 0),
    L('va', 'Valeur ajoutée brute', va, 'total', 0),
    L('subv', 'Subventions d\'exploitation', subv),
    L('impots', 'Impôts et taxes', -impots),
    L('personnel', 'Charges de personnel', -personnel),
    L('ebe', 'Excédent brut (ou insuffisance) d\'exploitation', ebe, 'total', 0),
    L('autres_p', 'Autres produits ordinaires, produits financiers, reprises et transferts', autresP),
    L('autres_c', 'Autres charges ordinaires, charges financières, dotations', -autresC),
    L('impot', 'Impôt sur le résultat ordinaire', -impot),
    L('rao', 'Résultat des activités ordinaires', rao, 'total', 0),
    L('extra', 'Gains et pertes extraordinaires', extra),
    L('net', 'Résultat net de l\'exercice', rao + extra, 'grand', 0),
  ];
}

// --- Notes aux états financiers -----------------------------------------------------
// Une note par rubrique du bilan et de l'état de résultat, avec le détail des comptes qui la
// composent (exercice N et N-1). Les comptes sont pris exactement comme dans bilanTN et
// resultatTN : le total de chaque note égale le montant de la rubrique.
//   mode net    : débit − crédit (actif, charges)       neg    : crédit − débit (passif, produits)
//        debit  : solde débiteur seulement (actif)      credit : solde créditeur seulement (passif)
const amountOf = (a, mode) => {
  const s = a.debit - a.credit;
  if (mode === 'neg') return -s;
  if (mode === 'debit') return Math.max(0, s);
  if (mode === 'credit') return Math.max(0, -s);
  return s;
};
const TIERS = ['40', '42', '43', '44', '45', '46', '47', '48'];
const NOTE_SPECS = [
  { key: 'immo', type: 'immo', state: 'bilan', keys: ['incorp', 'corp', 'fin'], title: 'Immobilisations et amortissements' },
  { key: 'anc_autres', state: 'bilan', keys: ['anc_autres'], title: 'Autres actifs non courants', parts: [{ inc: ['27', '297'], mode: 'net' }] },
  { key: 'stocks', state: 'bilan', keys: ['stocks', 'prov_stocks'], title: 'Stocks', parts: [{ inc: ['3'], exc: ['39'], mode: 'net' }, { title: 'Moins : provisions', inc: ['39'], mode: 'net' }] },
  { key: 'clients', state: 'bilan', keys: ['clients', 'prov_clients'], title: 'Clients et comptes rattachés', parts: [{ inc: ['41'], mode: 'debit' }, { title: 'Moins : provisions', inc: ['491'], mode: 'net' }] },
  { key: 'autres_ac', state: 'bilan', keys: ['autres_ac'], title: 'Autres actifs courants', parts: [{ inc: TIERS, mode: 'debit' }, { title: 'Moins : provisions', inc: ['49'], exc: ['491'], mode: 'net' }] },
  { key: 'placements', state: 'bilan', keys: ['placements'], title: 'Placements et autres actifs financiers', parts: [{ inc: ['50', '51', '52'], mode: 'debit' }, { title: 'Moins : provisions', inc: ['59'], mode: 'net' }] },
  { key: 'liquidites', state: 'bilan', keys: ['liquidites'], title: 'Liquidités et équivalents de liquidités', parts: [{ inc: ['53', '54', '55', '56', '57', '58'], mode: 'debit' }] },
  { key: 'cp', state: 'bilan', keys: ['capital', 'reserves', 'autres_cp', 'reportes'], title: 'Capitaux propres', parts: [{ inc: ['10', '11', '12', '13', '14'], mode: 'neg' }], prior: true },
  { key: 'cp_var', type: 'cp_var', state: 'bilan', keys: [], title: 'Tableau de variation des capitaux propres' },
  { key: 'emprunts', state: 'bilan', keys: ['emprunts'], title: 'Emprunts', parts: [{ inc: ['16'], mode: 'neg' }] },
  { key: 'autres_pf', state: 'bilan', keys: ['autres_pf'], title: 'Autres passifs financiers', parts: [{ inc: ['17', '18', '19'], mode: 'neg' }] },
  { key: 'provisions', state: 'bilan', keys: ['provisions'], title: 'Provisions', parts: [{ inc: ['15'], mode: 'neg' }] },
  { key: 'fournisseurs', state: 'bilan', keys: ['fournisseurs'], title: 'Fournisseurs et comptes rattachés', parts: [{ inc: ['40'], mode: 'credit' }] },
  { key: 'autres_pc', state: 'bilan', keys: ['autres_pc'], title: 'Autres passifs courants', parts: [{ inc: ['41', ...TIERS.slice(1)], mode: 'credit' }] },
  { key: 'concours', state: 'bilan', keys: ['concours'], title: 'Concours bancaires et autres passifs financiers', parts: [{ inc: ['50', '51', '52', '53', '54', '55', '56', '57', '58'], mode: 'credit' }] },
  { key: 'revenus', state: 'resultat', keys: ['revenus'], title: 'Revenus', parts: [{ inc: ['70'], mode: 'neg' }] },
  { key: 'autres_pe', state: 'resultat', keys: ['autres_pe'], title: 'Autres produits d\'exploitation', parts: [{ inc: ['74', '79'], mode: 'neg' }] },
  { key: 'prod_immo', state: 'resultat', keys: ['prod_immo'], title: 'Production immobilisée', parts: [{ inc: ['72'], mode: 'neg' }] },
  { key: 'var_stocks', state: 'resultat', keys: ['var_stocks'], title: 'Variation des stocks des produits finis et des encours', parts: [{ inc: ['71'], mode: 'net' }] },
  { key: 'march', state: 'resultat', keys: ['march'], title: 'Achats de marchandises consommés', parts: [{ inc: MARCH, mode: 'net' }] },
  { key: 'appro', state: 'resultat', keys: ['appro'], title: 'Achats d\'approvisionnements consommés', parts: [{ inc: ['60'], exc: MARCH, mode: 'net' }] },
  { key: 'personnel', state: 'resultat', keys: ['personnel'], title: 'Charges de personnel', parts: [{ inc: ['64'], mode: 'net' }] },
  { key: 'dotations', state: 'resultat', keys: ['dotations'], title: 'Dotations aux amortissements et aux provisions', parts: [{ inc: ['68', '78'], exc: ['686', '786'], mode: 'net' }] },
  { key: 'autres_ce', state: 'resultat', keys: ['autres_ce'], title: 'Autres charges d\'exploitation', parts: [{ inc: ['61', '62', '66'], mode: 'net' }] },
  { key: 'fin', state: 'resultat', keys: ['fin'], title: 'Charges financières nettes', parts: [{ inc: ['65', '686', '75', '76', '786'], mode: 'net' }] },
  { key: 'gains', state: 'resultat', keys: ['gains'], title: 'Autres gains ordinaires', parts: [{ inc: ['73'], mode: 'neg' }] },
  { key: 'pertes', state: 'resultat', keys: ['pertes'], title: 'Autres pertes ordinaires', parts: [{ inc: ['63'], mode: 'net' }] },
  { key: 'impot', state: 'resultat', keys: ['impot'], title: 'Impôt sur les bénéfices', parts: [{ inc: ['69'], mode: 'net' }] },
  { key: 'extra', state: 'resultat', keys: ['extra'], title: 'Éléments extraordinaires', parts: [{ inc: ['77', '67'], mode: 'neg' }] },
];

/**
 * Notes détaillées, numérotées dans l'ordre (seules les notes non vides reçoivent un numéro).
 * @returns {{ list: object[], refs: {bilan: Record<string, number>, resultat: Record<string, number>} }}
 *   list : { num, key, type: 'detail'|'immo'|'cp_var', title, sections: [{title, rows: [{account, label, amount, prev}]}], total, prev }
 */
export function detailNotes({ cumul, year, cumulPrev = null, yearPrev = null, labelOf = () => '', hasImmo = false }) {
  const list = [];
  const refs = { bilan: {}, resultat: {} };
  const two = cumulPrev !== null;
  let num = 0;
  for (const spec of NOTE_SPECS) {
    let note;
    if (spec.type === 'immo') {
      if (!hasImmo) continue;
      note = { key: spec.key, type: 'immo', title: spec.title };
    } else if (spec.type === 'cp_var') {
      note = { key: spec.key, type: 'cp_var', title: spec.title };
    } else {
      const [cur, prev] = spec.state === 'bilan' ? [cumul, cumulPrev] : [year, yearPrev];
      const sections = spec.parts.map((part) => {
        const accounts = new Map();
        for (const [i, bal] of [[0, cur], [1, prev || []]]) {
          for (const a of pick(bal, part.inc, part.exc)) {
            const v = amountOf(a, part.mode);
            if (!v) continue;
            const row = accounts.get(a.account) || { account: a.account, label: labelOf(a.account) || '', amount: 0, prev: 0 };
            if (i === 0) row.amount += v; else row.prev += v;
            accounts.set(a.account, row);
          }
        }
        return { title: part.title || '', rows: [...accounts.values()].sort((x, y) => x.account.localeCompare(y.account)) };
      });
      if (spec.prior) {
        // Résultats d'exercices antérieurs encore en charges et produits (pas d'à-nouveaux).
        const prior = (c, y) => (c ? -net(c, ['6', '7']) - netResult(y) : 0);
        const p = { account: '', label: 'Résultats antérieurs non repris en à-nouveaux', amount: prior(cumul, year), prev: two ? prior(cumulPrev, yearPrev) : 0 };
        if (p.amount || p.prev) sections[0].rows.push(p);
      }
      if (!sections.some((s) => s.rows.length)) continue;
      const sum = (k) => sections.reduce((t, s) => t + s.rows.reduce((u, r) => u + r[k], 0), 0);
      note = { key: spec.key, type: 'detail', title: spec.title, sections: sections.filter((s) => s.rows.length), total: sum('amount'), prev: two ? sum('prev') : null };
    }
    note.num = ++num;
    for (const k of spec.keys) refs[spec.state][k] = note.num;
    list.push(note);
  }
  return { list, refs };
}

// Flux : chaque compte de bilan est rangé dans une rubrique ; l'effet sur la trésorerie
// est l'opposé de son mouvement (débit − crédit). Toute écriture étant équilibrée, la
// somme des flux égale exactement la variation de la trésorerie.
const TREASURY = ['53', '54', '55', '56', '57', '58', '506'];
const FLOW_GROUPS = [
  ['amort_prov', ['28', '29', '39', '49', '59', '15']],
  ['immo_corp', ['20', '21', '22', '23', '24', '404']],
  ['immo_fin', ['25', '26', '27', '51', '52']],
  ['stocks', ['3']],
  ['clients', ['41']],
  ['fournisseurs', ['40']],
  ['capitaux', ['10', '11', '12', '13', '14']],
  ['associes', ['44']],
  ['emprunts', ['16', '17', '18', '19', '50']],
];
function flowGroup(account) {
  if (starts(account, ['6', '7'])) return 'resultat';
  if (starts(account, TREASURY)) return 'tresorerie';
  for (const [key, inc, exc = []] of FLOW_GROUPS) if (starts(account, inc) && !starts(account, exc)) return key;
  return 'autres';
}

export function fluxTN(moves, cashStart, onPart) {
  const g = {};
  for (const a of moves) {
    const add = (k, v) => {
      g[k] = (g[k] || 0) + v;
      onPart?.(k, a.account, v);
    };
    const k = flowGroup(a.account);
    if (k === 'immo_corp' && !a.account.startsWith('404')) {
      add('acquisitions', -a.debit);
      add('cessions', a.credit);
    } else if (k === 'immo_corp') {
      add('acquisitions', a.credit - a.debit); // fournisseurs d'immobilisations : achats pas encore payés
    } else if (k === 'emprunts') {
      add('emprunts_in', a.credit);
      add('emprunts_out', -a.debit);
    } else {
      add(k, a.credit - a.debit);
    }
  }
  const v = (k) => g[k] || 0;
  const exp = v('resultat') + v('amort_prov') + v('stocks') + v('clients') + v('fournisseurs') + v('autres');
  const inv = v('acquisitions') + v('cessions') + v('immo_fin');
  const fin = v('capitaux') + v('associes') + v('emprunts_in') + v('emprunts_out');
  const variation = exp + inv + fin;
  return {
    lines: [
      L('h_exp', 'Flux de trésorerie liés à l\'exploitation', null, 'head', 0),
      L('resultat', 'Résultat net', v('resultat')),
      L('amort_prov', 'Ajustements : amortissements et provisions', v('amort_prov')),
      L('stocks', 'Variation des stocks', v('stocks')),
      L('clients', 'Variation des créances clients', v('clients')),
      L('fournisseurs', 'Variation des fournisseurs', v('fournisseurs')),
      L('autres', 'Variation des autres actifs et passifs courants', v('autres')),
      L('t_exp', 'Flux de trésorerie provenant de (affectés à) l\'exploitation', exp, 'total', 0),
      L('h_inv', 'Flux de trésorerie liés aux activités d\'investissement', null, 'head', 0),
      L('acquisitions', 'Décaissements pour l\'acquisition d\'immobilisations corporelles et incorporelles', v('acquisitions')),
      L('cessions', 'Encaissements provenant de la cession d\'immobilisations (valeur d\'origine)', v('cessions')),
      L('immo_fin', 'Immobilisations financières et placements (net)', v('immo_fin')),
      L('t_inv', 'Flux de trésorerie provenant des (affectés aux) activités d\'investissement', inv, 'total', 0),
      L('h_fin', 'Flux de trésorerie liés aux activités de financement', null, 'head', 0),
      L('capitaux', 'Apports en capital et distributions', v('capitaux')),
      L('associes', 'Comptes courants des associés et du groupe', v('associes')),
      L('emprunts_in', 'Encaissements provenant des emprunts', v('emprunts_in')),
      L('emprunts_out', 'Remboursements d\'emprunts', v('emprunts_out')),
      L('t_fin', 'Flux de trésorerie provenant des (affectés aux) activités de financement', fin, 'total', 0),
      L('variation', 'Variation de trésorerie', variation, 'grand', 0),
      L('debut', 'Trésorerie au début de l\'exercice', cashStart, 'line', 0),
      L('fin_tresorerie', 'Trésorerie à la clôture de l\'exercice', cashStart + variation, 'grand', 0),
    ],
    variation,
    treasuryMove: -v('tresorerie'),
  };
}

// État des flux de trésorerie — modèle de référence (méthode directe).
// Chaque écriture qui touche la trésorerie est ventilée selon ses comptes de contrepartie :
// une ligne non financière crédit − débit = sa part du mouvement de trésorerie (l'écriture
// étant équilibrée, ces parts additionnées donnent exactement la variation de trésorerie).
// entries : [{ lines: [{account, debit, credit}], synthetic? }], hors à-nouveaux.
// Écriture « balance de l'exercice importée » (synthetic) : une seule écriture regroupe toute
// l'année, l'État (43) y est donc classé en impôts et non selon les autres comptes de l'écriture.
function directGroup(account, c, entryHas, synthetic = false) {
  const s = (list) => starts(account, list);
  if (synthetic && s(['43'])) return 'impots';
  if (s(['655', '755'])) return 'change';
  if (s(['651'])) return 'interets';
  if (s(['66', '69'])) return 'impots';
  if (s(['43'])) return entryHas('7') ? 'clients' : entryHas('6') ? 'fournisseurs' : 'impots';
  if (s(['20', '21', '22', '23', '24', '404'])) return c < 0 || s(['404']) ? 'acq_corp' : 'cess_corp';
  if (s(['452', '736'])) return 'cess_corp';
  if (s(['25', '26', '27', '51', '52'])) return c < 0 ? 'acq_fin' : 'cess_fin';
  if (s(['455', '757'])) return 'cess_fin';
  if (s(['14'])) return 'subventions';
  if (s(['10', '11'])) return c > 0 ? 'emission' : 'dividendes';
  if (s(['12', '13', '447'])) return 'dividendes';
  if (s(['44'])) return 'associes';
  if (s(['16', '17', '18', '19', '50'])) return c > 0 ? 'emprunts_in' : 'emprunts_out';
  if (s(['46'])) return 'attente';
  if (s(['41', '70', '71', '72', '73', '74'])) return 'clients';
  if (s(['40', '42', '453', '60', '61', '62', '63', '64', '67', '3'])) return 'fournisseurs';
  return 'autres_exp';
}

export function fluxDirectTN(entries, cashStart) {
  const g = {};
  for (const e of entries) {
    const treasuryNet = e.lines.filter((l) => starts(l.account, TREASURY)).reduce((t, l) => t + l.debit - l.credit, 0);
    if (!treasuryNet) continue; // virement entre comptes de trésorerie
    const others = e.lines.filter((l) => !starts(l.account, TREASURY));
    const entryHas = (cls) => others.some((l) => l.account.startsWith(cls));
    for (const l of others) {
      const c = l.credit - l.debit;
      if (!c) continue;
      const k = directGroup(l.account, c, entryHas, e.synthetic);
      g[k] = (g[k] || 0) + c;
    }
  }
  const v = (k) => g[k] || 0;
  const exp = v('clients') + v('fournisseurs') + v('interets') + v('impots') + v('autres_exp') + v('attente');
  const inv = v('acq_corp') + v('cess_corp') + v('acq_fin') + v('cess_fin');
  const fin = v('emission') + v('dividendes') + v('subventions') + v('associes') + v('emprunts_in') + v('emprunts_out');
  const variation = exp + inv + fin + v('change');
  return {
    lines: [
      L('h_exp', 'Flux de trésorerie liés à l\'exploitation', null, 'head', 0),
      L('clients', 'Encaissements reçus des clients', v('clients')),
      L('fournisseurs', 'Sommes versées aux fournisseurs et au personnel', v('fournisseurs')),
      L('interets', 'Intérêts payés', v('interets')),
      L('impots', 'Impôts et taxes payés', v('impots')),
      L('autres_exp', 'Autres flux liés à l\'exploitation', v('autres_exp')),
      L('attente', 'Mouvements en attente d\'imputation (comptes d\'attente 46)', v('attente')),
      L('t_exp', 'Flux de trésorerie provenant de (affectés à) l\'exploitation', exp, 'total', 0),
      L('h_inv', 'Flux de trésorerie liés aux activités d\'investissement', null, 'head', 0),
      L('acq_corp', 'Décaissements provenant de l\'acquisition d\'immobilisations corporelles et incorporelles', v('acq_corp')),
      L('cess_corp', 'Encaissements provenant de la cession d\'immobilisations corporelles et incorporelles', v('cess_corp')),
      L('acq_fin', 'Décaissements provenant de l\'acquisition d\'immobilisations financières', v('acq_fin')),
      L('cess_fin', 'Encaissements provenant de la cession d\'immobilisations financières', v('cess_fin')),
      L('t_inv', 'Flux de trésorerie provenant des (affectés aux) activités d\'investissement', inv, 'total', 0),
      L('h_fin', 'Flux de trésorerie liés aux activités de financement', null, 'head', 0),
      L('emission', 'Encaissements suite à l\'émission d\'actions', v('emission')),
      L('dividendes', 'Dividendes et autres distributions', v('dividendes')),
      L('subventions', 'Encaissements provenant des subventions d\'investissement', v('subventions')),
      L('associes', 'Comptes courants des associés et du groupe', v('associes')),
      L('emprunts_in', 'Encaissements provenant des emprunts', v('emprunts_in')),
      L('emprunts_out', 'Remboursements d\'emprunts', v('emprunts_out')),
      L('t_fin', 'Flux de trésorerie provenant des (affectés aux) activités de financement', fin, 'total', 0),
      L('change', 'Incidences des variations des taux de change sur les liquidités et équivalents de liquidités', v('change'), 'line', 0),
      L('variation', 'Variation de trésorerie', variation, 'grand', 0),
      L('debut', 'Trésorerie au début de l\'exercice', cashStart, 'line', 0),
      L('fin_tresorerie', 'Trésorerie à la clôture de l\'exercice', cashStart + variation, 'grand', 0),
    ],
    variation,
    attente: v('attente'),
  };
}

/** Trésorerie (liquidités − concours bancaires) d'un ensemble de soldes. */
export const treasury = (bal) => net(bal, TREASURY);

/** Soldes d'ouverture de l'exercice : cumul au 31/12 moins les mouvements de l'année. */
export function openingBalances(cumul, moves) {
  const map = new Map(cumul.map((a) => [a.account, { account: a.account, debit: a.debit, credit: a.credit }]));
  for (const m of moves) {
    const a = map.get(m.account) || { account: m.account, debit: 0, credit: 0 };
    a.debit -= m.debit;
    a.credit -= m.credit;
    map.set(m.account, a);
  }
  return [...map.values()];
}

// Note : tableau des immobilisations et des amortissements, par rubrique (3 chiffres).
// Amortissement 28XY… et provision 29XY… se rattachent à l'immobilisation 2XY….
export function immobilisationsNote(cumul, moves, labelOf) {
  const rows = new Map();
  const row = (grp) => {
    if (!rows.has(grp)) rows.set(grp, { group: grp, label: labelOf(grp) || grp, brutDebut: 0, acquisitions: 0, cessions: 0, brutFin: 0, amortDebut: 0, dotations: 0, reprises: 0, amortFin: 0 });
    return rows.get(grp);
  };
  const mv = new Map(moves.map((m) => [m.account, m]));
  const accounts = new Set([...cumul.map((a) => a.account), ...moves.map((m) => m.account)]);
  const cum = new Map(cumul.map((a) => [a.account, a]));
  for (const acc of accounts) {
    if (!acc.startsWith('2')) continue;
    const c = cum.get(acc) || { debit: 0, credit: 0 };
    const m = mv.get(acc) || { debit: 0, credit: 0 };
    const end = c.debit - c.credit;
    const start = end - (m.debit - m.credit);
    if (starts(acc, ['28', '29'])) {
      const r = row(`2${acc.slice(2)}`.slice(0, 3));
      r.amortDebut -= start;
      r.dotations += m.credit;
      r.reprises += m.debit;
      r.amortFin -= end;
    } else {
      const r = row(acc.slice(0, 3));
      r.brutDebut += start;
      r.acquisitions += m.debit;
      r.cessions += m.credit;
      r.brutFin += end;
    }
  }
  const list = [...rows.values()]
    .filter((r) => r.brutDebut || r.brutFin || r.acquisitions || r.cessions || r.amortDebut || r.amortFin || r.dotations || r.reprises)
    .sort((a, b) => a.group.localeCompare(b.group))
    .map((r) => ({ ...r, vnc: r.brutFin - r.amortFin }));
  const total = { group: '', label: 'Total' };
  for (const k of ['brutDebut', 'acquisitions', 'cessions', 'brutFin', 'amortDebut', 'dotations', 'reprises', 'amortFin', 'vnc']) total[k] = list.reduce((s, r) => s + r[k], 0);
  return { rows: list, total };
}

// Note : tableau de variation des capitaux propres.
// start / end : equity de bilanTN au début et à la fin ; prevResult : résultat N-1.
export function capitauxNote(start, end, prevResult) {
  const cols = ['capital', 'reserves', 'autresCP', 'reportes', 'resultat'];
  const debut = { capital: start.capital, reserves: start.reserves, autresCP: start.autresCP, reportes: start.reportes - prevResult, resultat: prevResult };
  const fin = { capital: end.capital, reserves: end.reserves, autresCP: end.autresCP, reportes: end.reportes, resultat: end.resultat };
  const affectation = { capital: 0, reserves: 0, autresCP: 0, reportes: prevResult, resultat: -prevResult };
  const resultat = { capital: 0, reserves: 0, autresCP: 0, reportes: 0, resultat: end.resultat };
  const autres = Object.fromEntries(cols.map((k) => [k, fin[k] - debut[k] - affectation[k] - resultat[k]]));
  const withTotal = (o) => ({ ...o, total: cols.reduce((s, k) => s + o[k], 0) });
  return [
    { key: 'debut', label: 'Capitaux propres au début de l\'exercice', ...withTotal(debut) },
    { key: 'affectation', label: 'Affectation du résultat de l\'exercice précédent', ...withTotal(affectation) },
    { key: 'autres', label: 'Autres mouvements (apports, distributions, réserves)', ...withTotal(autres) },
    { key: 'resultat', label: 'Résultat de l\'exercice', ...withTotal(resultat) },
    { key: 'fin', label: 'Capitaux propres à la clôture de l\'exercice', ...withTotal(fin) },
  ];
}
