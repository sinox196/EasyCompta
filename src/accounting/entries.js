import { toMillimes, fromMillimes, sumMillimes } from './money.js';
import { EXPENSE_CATEGORIES, BANK_CATEGORIES, accountLabel, salesAccount, DOC_TYPES } from './plan-comptable.js';

// Transforme les données extraites par l'IA en écritures comptables équilibrées.
// Toute la logique comptable est ici, de façon déterministe : l'IA ne fait que lire
// le document, elle ne décide jamais seule d'un montant au débit ou au crédit.

const MIN_CONFIDENCE = Number(process.env.AI_MIN_CONFIDENCE || 0.75);

// Retenues à la source sur les achats (règles du cabinet, modifiables dans l'écriture) :
// 1 % des factures d'achat ou de service dont le TTC atteint 1 000 DT, 3 % des honoraires
// quel que soit le montant.
export const WITHHOLDING = {
  standard: { rate: 0.01, threshold: 1000000, account: '43241', label: 'Retenue à la source 1 % (achats ≥ 1 000 DT)' },
  honoraires: { rate: 0.03, threshold: 0, account: '43231', label: 'Retenue à la source 3 % (honoraires)' },
};

const LOCAL_CURRENCIES = ['', 'TND', 'DT', 'DTN', 'TD'];
export function isForeignCurrency(currency) {
  return !LOCAL_CURRENCIES.includes(String(currency || '').trim().toUpperCase());
}

// Condition SQL : document extrait en dinars (pas en devise). alias = table documents.
export function localCurrencySql(alias = 'd') {
  return `upper(trim(COALESCE(${alias}.extracted->'invoice'->>'currency', ''))) IN (${LOCAL_CURRENCIES.map((c) => `'${c}'`).join(', ')})`;
}

export function partnerKey(scope, name) {
  const norm = String(name || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\b(sarl|suarl|sa|ste|societe|ets|etablissements?)\b/g, '')
    .replace(/[^a-z0-9؀-ۿ]+/g, '');
  return norm ? `${scope}:${norm}` : '';
}

// Signature d'un libellé bancaire (sans chiffres, dates ni références) : « PRLV STEG
// 12345 » et « PRLV STEG 67890 » donnent la même. Sert à reconnaître les mouvements
// semblables et à réutiliser le compte choisi la fois précédente. Trop vague (un seul
// mot, comme « CHQ ») : pas de signature.
export function bankLabelKey(label) {
  const words = String(label || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z؀-ۿ]+/g, ' ')
    .split(' ')
    .filter((w) => w.length > 1);
  const sig = words.slice(0, 6).join(' ');
  if (words.length < 2 || sig.replace(/ /g, '').length < 7) return '';
  return `banquelib:${sig}`;
}

function validDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : s;
}

function line(account, label, thirdParty, debit, credit, accountLabelOverride) {
  return {
    account,
    account_label: accountLabelOverride || accountLabel(account),
    // Intitulé à donner au compte s'il faut le créer dans le plan de la société.
    account_label_hint: accountLabelOverride || '',
    label: String(label || '').slice(0, 250),
    third_party: String(thirdParty || '').slice(0, 200),
    debit: Math.max(0, debit),
    credit: Math.max(0, credit),
  };
}

// Inverse débit/crédit (pour les avoirs).
function reverse(lines) {
  return lines.map((l) => ({ ...l, debit: l.credit, credit: l.debit }));
}

function compact(lines) {
  return lines.filter((l) => l.debit !== 0 || l.credit !== 0);
}

export function isBalanced(lines) {
  return sumMillimes(lines.map((l) => l.debit)) === sumMillimes(lines.map((l) => l.credit));
}

/**
 * @param {object} data       réponse de l'IA (EXTRACTION_SCHEMA)
 * @param {object} company    { name, sales_type }
 * @param {Map<string,{account:string,account_label:string}>} rules  règles apprises par tiers
 * @returns {{ entries: object[], warnings: string[], needsReview: boolean, reviewReasons: string[], summary: string }}
 *   needsReview / reviewReasons : doute sur tout le document (montants, lisibilité...).
 *   Chaque écriture porte aussi ses propres doutes (e.review) et l'origine de son compte
 *   (e.source : regle = appris du cabinet, categorie = nature lue par l'IA, inconnu).
 */
export function buildEntries(data, company, rules = new Map()) {
  const warnings = [];
  const reviewReasons = [];
  let needsReview = false;
  const flag = (msg, review = true) => {
    warnings.push(msg);
    if (review) {
      needsReview = true;
      reviewReasons.push(msg);
    }
  };

  if (!data || typeof data !== 'object') {
    return { entries: [], warnings: ['Aucune donnée extraite'], needsReview: true, reviewReasons: ['Aucune donnée extraite'], summary: '' };
  }
  if (data.readable === false) flag('Document peu lisible : vérifiez les montants ou rescannez-le.');
  if (typeof data.confidence === 'number' && data.confidence < MIN_CONFIDENCE) {
    flag(`Confiance de l'IA faible (${Math.round(data.confidence * 100)} %).`);
  }
  if (data.notes) warnings.push(`Note IA : ${data.notes}`);

  let result;
  switch (data.doc_type) {
    case 'facture_achat':
    case 'avoir_achat':
    case 'ticket_caisse':
      result = buildPurchase(data, rules, flag);
      break;
    case 'facture_vente':
    case 'avoir_vente':
      result = buildSale(data, company, rules, flag);
      break;
    case 'releve_bancaire':
      result = buildBank(data, rules, flag);
      break;
    default:
      flag('Type de document non reconnu : aucune écriture générée.');
      result = { entries: [], summary: DOC_TYPES.autre };
  }

  for (const e of result.entries) {
    if (!isBalanced(e.lines)) {
      // Ne devrait jamais arriver : chaque constructeur équilibre ses écritures.
      flag(`Écriture "${e.label}" déséquilibrée.`);
    }
  }
  for (const e of result.entries) {
    e.review = e.review || [];
    e.source = e.source || 'categorie';
  }
  return { entries: result.entries, warnings, needsReview, reviewReasons, summary: result.summary };
}

// Taux de conversion d'une facture en devise (inv.fx = { currency, rate, date, source }).
function fxRate(inv, flag) {
  const currency = String(inv.currency || '').trim().toUpperCase();
  if (!isForeignCurrency(currency)) return 1;
  const rate = Number(inv.fx?.rate) || 0;
  if (rate > 0) {
    flag(`Facture en ${currency} convertie en dinars au taux de ${rate} (${inv.fx?.source || 'taux saisi'}${inv.fx?.date ? ` du ${inv.fx.date}` : ''}) : vérifiez le taux, il est modifiable.`);
    return rate;
  }
  flag(`Facture en devise (${currency}) : taux de change introuvable, saisissez-le pour convertir en dinars.`);
  return 1;
}

function invoiceAmounts(inv, flag) {
  const rate = fxRate(inv, flag);
  const tnd = (v) => toMillimes(Number(v || 0) * rate);
  const breakdown = Array.isArray(inv.vat_breakdown) ? inv.vat_breakdown : [];
  let ht = sumMillimes(breakdown.map((b) => tnd(b.base_ht)));
  let vat = sumMillimes(breakdown.map((b) => tnd(b.vat)));
  if (ht === 0) ht = tnd(inv.total_ht);
  if (vat === 0) vat = tnd(inv.total_vat);
  const fodec = tnd(inv.fodec);
  const stamp = tnd(inv.stamp_duty);
  let ttc = tnd(inv.total_ttc);
  const computed = ht + fodec + vat + stamp;

  if (ttc === 0 && computed === 0) {
    flag('Aucun montant lisible sur la facture.');
  } else if (ttc === 0) {
    ttc = computed;
  } else if (ht === 0) {
    // Seul le TTC est connu : on considère qu'il n'y a pas de TVA identifiable.
    ht = ttc - vat - fodec - stamp;
    flag('Montant HT non trouvé : déduit du TTC.');
  }

  // Écart d'arrondi entre le total imprimé et la somme des composants.
  const gap = ttc - (ht + fodec + vat + stamp);
  if (gap !== 0) {
    const big = Math.abs(gap) > 1000 * Math.max(1, Math.ceil(rate));
    flag(`Écart de ${fromMillimes(gap)} DT entre le TTC et HT + TVA + taxes ; reporté sur le HT.`, big);
    ht += gap;
  }
  return { ht, vat, fodec, stamp, ttc, rate };
}

function entryDate(inv, flag) {
  const d = validDate(inv.date);
  if (d) return d;
  flag('Date du document illisible : date du jour utilisée.');
  return new Date().toISOString().slice(0, 10);
}

function buildPurchase(data, rules, flag) {
  const inv = data.invoice || {};
  const supplier = inv.supplier_name || 'Fournisseur';
  const { ht, vat, fodec, stamp, ttc } = invoiceAmounts(inv, flag);
  const date = entryDate(inv, flag);

  const category = EXPENSE_CATEGORIES[inv.expense_category] || EXPENSE_CATEGORIES.autre;
  const learned = rules.get(partnerKey('achat', supplier));
  const chargeAccount = learned?.account || category.account;
  const chargeLabel = learned?.account_label || accountLabel(chargeAccount) || category.label;
  if (!learned && (inv.expense_category === 'autre' || !EXPENSE_CATEGORIES[inv.expense_category])) {
    flag('Nature de la dépense incertaine : vérifiez le compte de charge.');
  }

  const isAsset = chargeAccount.startsWith('2');
  const isCash = data.doc_type === 'ticket_caisse' || inv.paid_in_cash === true;
  const isCredit = data.doc_type === 'avoir_achat';
  const counterAccount = isCash ? '5411' : isAsset ? '404' : '401';
  const journal = isCash ? 'CAI' : 'ACH';
  const piece = inv.number || '';
  const label = `${isCredit ? 'Avoir' : isCash ? 'Ticket' : 'Fact.'} ${supplier}${piece ? ` n° ${piece}` : ''}`.trim();

  // Retenue à la source : retenue par la société sur le paiement du fournisseur,
  // qui ne reçoit que TTC - retenue ; la retenue est due à l'État (déclaration mensuelle).
  // Facture en devise (fournisseur étranger) : pas de retenue à la source.
  const foreign = isForeignCurrency(inv.currency);
  const rs = isCredit || foreign || data.doc_type === 'ticket_caisse' ? null : withholdingFor(inv, ttc, flag);
  if (foreign && !isCredit) flag(`Facture en ${String(inv.currency).trim().toUpperCase()} : pas de retenue à la source.`, false);
  const rsAmount = rs?.amount || 0;
  if (rsAmount) checkNet(inv, ttc - rsAmount, flag);

  // Même libellé sur toutes les lignes de la facture.
  let lines = compact([
    // Le FODEC payé à l'achat n'est pas récupérable : il s'ajoute au coût.
    line(chargeAccount, label, supplier, ht + fodec, 0, chargeLabel),
    // TVA sur immobilisations (43662) ou sur autres biens et services (43666).
    line(isAsset ? '43662' : '43666', label, supplier, vat, 0),
    line('6654', label, supplier, stamp, 0),
    line(counterAccount, label, supplier, 0, ttc - rsAmount),
    line(rs?.account || '43241', label, supplier, 0, rsAmount, rs?.label),
  ]);
  if (isCredit) lines = reverse(lines);

  return {
    entries: [{ journal, date, piece_ref: piece, label, lines, partner: supplier, partner_scope: 'achat', source: learned ? 'regle' : 'categorie' }],
    summary: `${label} — ${fromMillimes(ttc)} DT TTC`,
  };
}

// « Net à payer » imprimé différent de TTC − retenue : erreur de calcul sur la facture.
function checkNet(inv, net, flag) {
  const printed = toMillimes(Number(inv.net_to_pay || 0));
  if (printed > 0 && printed !== net) {
    flag(`Net à payer imprimé ${fromMillimes(printed)} DT ≠ TTC − retenue = ${fromMillimes(net)} DT : erreur de calcul sur la facture, vérifiez le montant réellement payé.`);
  }
}

function withholdingFor(inv, ttc, flag) {
  const rule = inv.expense_category === 'honoraires' ? WITHHOLDING.honoraires : WITHHOLDING.standard;
  if (ttc <= 0 || ttc < rule.threshold) return null;
  const computed = Math.round(ttc * rule.rate);
  const printed = toMillimes(Number(inv.withholding_tax || 0) * (Number(inv.fx?.rate) || 1));
  // Montant imprimé sur la facture s'il est plausible, sinon le taux du cabinet.
  const amount = printed > 0 && printed < ttc ? printed : computed;
  flag(`Retenue à la source de ${fromMillimes(amount)} DT (${Math.round(rule.rate * 100)} % du TTC) au compte ${rule.account} : le fournisseur sera payé ${fromMillimes(ttc - amount)} DT. Ligne modifiable.`, false);
  return { amount, account: rule.account, label: rule.label };
}

function buildSale(data, company, rules, flag) {
  const inv = data.invoice || {};
  const customer = inv.customer_name || 'Client';
  const { ht, vat, fodec, stamp, ttc } = invoiceAmounts(inv, flag);
  const date = entryDate(inv, flag);
  const learned = rules.get(partnerKey('vente', customer));
  const revenueAccount = learned?.account || salesAccount(company?.sales_type);
  const isCredit = data.doc_type === 'avoir_vente';
  const piece = inv.number || '';
  const label = `${isCredit ? 'Avoir' : 'Fact.'} ${customer}${piece ? ` n° ${piece}` : ''}`.trim();

  // Retenue à la source imprimée sur la facture (honoraires, marchés…) : retenue par le
  // client sur son paiement. Le client ne doit que le net à payer ; la retenue est une
  // créance sur l'État (4341, imputable sur l'impôt). Pas pour une facture en devise.
  const printedRs = isCredit || isForeignCurrency(inv.currency) ? 0 : toMillimes(Number(inv.withholding_tax || 0));
  const rs = printedRs > 0 && printedRs < ttc ? printedRs : 0;
  if (rs) flag(`Retenue à la source subie de ${fromMillimes(rs)} DT (imprimée sur la facture) au compte 4341 : le client paiera ${fromMillimes(ttc - rs)} DT. Ligne modifiable.`, false);
  if (rs) checkNet(inv, ttc - rs, flag);

  // Même libellé sur toutes les lignes de la facture.
  let lines = compact([
    line('411', label, customer, ttc - rs, 0),
    line('4341', label, customer, rs, 0, 'Etat, retenue à la source'),
    line(revenueAccount, label, customer, 0, ht, learned?.account_label),
    line('43671', label, customer, 0, vat),
    line('4468', label, customer, 0, fodec),
    line('43678', label, customer, 0, stamp),
  ]);
  if (isCredit) lines = reverse(lines);

  return {
    entries: [{ journal: 'VTE', date, piece_ref: piece, label, lines, partner: customer, partner_scope: 'vente', source: learned ? 'regle' : 'categorie' }],
    summary: `${label} — ${fromMillimes(ttc)} DT TTC`,
  };
}

function buildBank(data, rules, flag) {
  const bank = data.bank || {};
  const txs = Array.isArray(bank.transactions) ? bank.transactions : [];
  const bankName = bank.bank_name || 'Banque';
  const entries = [];
  let totalIn = 0;
  let totalOut = 0;
  // Relevé en devise : chaque mouvement est converti en dinars au taux de sa date
  // (ou au taux unique saisi par l'utilisateur), sur le compte bancaire en devises.
  const currency = String(bank.currency || '').trim().toUpperCase();
  const foreign = isForeignCurrency(currency);
  const fx = bank.fx || {};
  // Compte du plan choisi à l'envoi (ou déduit du dossier) ; sinon la racine par défaut.
  const bankAccount = bank.account_code || (foreign ? '5324' : '5321');
  if (bank.account_missing) {
    flag('Ce dossier a plusieurs comptes bancaires : choisissez le compte de ce relevé (carte « Compte bancaire »).');
  } else if (bank.account_guess) {
    flag(`Compte bancaire ${bank.account_code} choisi d'après le relevé (${bank.account_guess}) : vérifiez-le.`, false);
  }
  const missingRate = [];
  const rateFor = (date) => {
    if (!foreign) return 1;
    const r = Number(fx.rate) || Number(fx.rates?.[date]) || Number(fx.default) || 0;
    if (!r) missingRate.push(date);
    return r || 1;
  };
  const toTnd = (amount, rate) => (foreign ? toMillimes(fromMillimes(amount) * rate) : amount);
  const unknown = [];

  if (txs.length === 0) flag('Aucun mouvement trouvé sur le relevé.');

  txs.forEach((tx, i) => {
    const amountIn = toMillimes(tx.amount_in);
    const amountOut = toMillimes(tx.amount_out);
    totalIn += amountIn;
    totalOut += amountOut;
    if (amountIn - amountOut === 0) return;

    const review = [];
    let date = validDate(tx.date);
    if (!date) {
      date = validDate(bank.period_end) || new Date().toISOString().slice(0, 10);
      // Doute limité à ce mouvement : les autres lignes du relevé restent fiables.
      flag(`Ligne ${i + 1} : date illisible.`, false);
      review.push('Date illisible sur le relevé : vérifiez-la.');
    }
    const net = toTnd(amountIn - amountOut, rateFor(date));
    const category = BANK_CATEGORIES[tx.category] || BANK_CATEGORIES.autre;
    const partner = tx.counterparty || '';
    const learned = (partner ? rules.get(partnerKey('banque', partner)) : null) || rules.get(bankLabelKey(tx.label)) || null;
    const counterAccount = learned?.account || category.account;
    if (!learned && counterAccount === '461') {
      unknown.push(i + 1);
      review.push('Nature du mouvement inconnue : mis en compte d\'attente 461.');
    }

    const label = String(tx.label || category.label).slice(0, 200);
    const lines =
      net > 0
        ? [line(bankAccount, label, bankName, net, 0), line(counterAccount, label, partner, 0, net, learned?.account_label)]
        : [line(counterAccount, label, partner, -net, 0, learned?.account_label), line(bankAccount, label, bankName, 0, -net)];
    entries.push({
      journal: 'BQ', date, piece_ref: `${bankName} L${i + 1}`, label, lines, partner, partner_scope: 'banque',
      review, source: learned ? 'regle' : counterAccount === '461' ? 'inconnu' : 'categorie', category: tx.category || '',
    });
  });

  if (unknown.length) {
    // Chaque mouvement inconnu est signalé sur sa ligne (file « À vérifier ») ; les autres
    // mouvements du relevé ne sont pas bloqués pour autant.
    flag(unknown.length === 1
      ? `Ligne ${unknown[0]} : nature inconnue, mise en compte d'attente 461 (à classer).`
      : `${unknown.length} mouvements de nature inconnue mis en compte d'attente 461 (à classer) : lignes ${unknown.slice(0, 15).join(', ')}${unknown.length > 15 ? '…' : ''}.`, false);
  }
  const unit = foreign ? currency : 'DT';
  const opening = toMillimes(bank.opening_balance);
  const closing = toMillimes(bank.closing_balance);
  if (opening !== 0 || closing !== 0) {
    // Contrôle dans la devise du relevé (avant conversion).
    const expected = opening + totalIn - totalOut;
    if (expected !== closing) {
      flag(
        `Contrôle du relevé : solde initial + mouvements = ${fromMillimes(expected)} ${unit} mais solde final imprimé = ${fromMillimes(closing)} ${unit}. Une ligne a peut-être été mal lue.`
      );
    }
  }
  if (foreign) {
    if (missingRate.length) {
      flag(`Relevé en ${currency} : taux de change introuvable pour ${[...new Set(missingRate)].length} date(s) ; saisissez un taux pour convertir en dinars.`);
    } else if (entries.length) {
      flag(Number(fx.rate)
        ? `Relevé en ${currency} converti en dinars au taux unique de ${fx.rate} (taux saisi) : modifiable.`
        : `Relevé en ${currency} : chaque mouvement est converti en dinars au taux de sa date (${fx.source || 'taux de marché'}), compte bancaire en devises. Taux modifiable.`);
    }
  }

  return {
    entries,
    summary: `Relevé ${bankName}${foreign ? ` en ${currency}` : ''}${bank.period_start ? ` du ${bank.period_start} au ${bank.period_end}` : ''} — ${entries.length} mouvement(s)`,
  };
}
