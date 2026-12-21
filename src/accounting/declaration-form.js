// Déclaration mensuelle des impôts (formulaire officiel « التصريح الشهري بالأداءات »).
//
// Chaque rubrique du formulaire est reliée à des comptes du plan comptable (comme dans les
// logiciels de comptabilité tunisiens) : les comptes « montant » donnent l'impôt, les comptes
// « base » donnent l'assiette. La correspondance par défaut suit les comptes utilisés par
// EasyCompta ; le cabinet peut la modifier pour chaque société, puis valide chaque rubrique
// avant de valider la déclaration du mois.
//
// Comptes : liste de préfixes ; un préfixe précédé de « - » exclut les comptes qui commencent par lui.
// Sens : 'C' = crédit − débit (dettes envers l'Etat, ventes), 'D' = débit − crédit (charges, TVA déductible).
// Calcul : 'comptes' = montant lu sur les comptes (la base vient des comptes base, sinon montant ÷ taux) ;
//          'taux'    = montant = base × taux (les comptes montant servent alors de contrôle) ;
//          'perso'   = comme 'comptes', mais chaque compte (préfixe) est retenu à un pourcentage
//                      choisi (weights.amount / weights.base : { préfixe: % }, 100 % par défaut,
//                      négatif pour déduire un compte).
// Montants en millimes. Taux en pourcentage.

const SAL = ['640', '642', '644'];

export const SECTIONS = [
  { id: 'rs', ar: 'الخصم من المورد', fr: 'Retenues à la source' },
  { id: 'tfp', ar: 'الأداء على التكوين المهني', fr: 'Taxe de formation professionnelle (TFP)' },
  { id: 'foprolos', ar: 'المساهمة في صندوق النهوض بالمسكن لفائدة الأجراء', fr: 'FOPROLOS' },
  { id: 'dc', ar: 'المعلوم على الاستهلاك', fr: 'Droit de consommation' },
  { id: 'tva', ar: 'الأداء على القيمة المضافة', fr: 'TVA' },
  { id: 'autres', ar: 'معاليم أخرى', fr: 'Autres taxes (FODEC…)' },
  { id: 'timbre', ar: 'معلوم الطابع الجبائي', fr: 'Droit de timbre' },
  { id: 'cl', ar: 'المعلوم على المؤسسات ذات الصبغة الصناعية أو التجارية أو المهنية', fr: 'Taxe sur les établissements (TCL)' },
];

const r = (id, section, n, ar, fr, rate, amount = [], extra = {}) => ({
  id, section, n, ar, fr, rate,
  amount, base: [], sense: 'C', calc: 'comptes', ...extra,
});

// Rubriques du formulaire, dans l'ordre du document officiel.
export const RUBRIQUES = [
  // --- Retenues à la source --------------------------------------------------------------
  r('rs1', 'rs', '1', 'المرتبات والأجور والجرايات والإيرادات العمرية التي تحمّلت خصما من المورد طبقا للقانون العام',
    'Salaires, traitements et pensions (barème, droit commun)', null, ['4321'], { base: SAL, baseSense: 'D' }),
  r('rs2', 'rs', '2', 'المرتبات والأجور والمكافآت والمنح والامتيازات المدفوعة للأجانب',
    'Salaires et avantages versés aux étrangers', 20),
  r('rs3', 'rs', '3', 'المساهمة الاجتماعية التضامنية المستوجبة على المرتبات والأجور والمنح والجرايات والإيرادات العمرية',
    'Contribution sociale de solidarité (CSS) sur salaires', null, ['43230'], { base: SAL, baseSense: 'D' }),
  r('rs4a', 'rs', '4', 'العمولات وأجور الوساطة والأكرية ومكافآت الأنشطة غير التجارية المدفوعة للمقيمين — أشخاص طبيعيون',
    'Commissions, courtages, loyers — résidents, personnes physiques', 10, ['4326']),
  r('rs4b', 'rs', '4', 'العمولات وأجور الوساطة والأكرية ومكافآت الأنشطة غير التجارية المدفوعة للمقيمين — أشخاص معنويون',
    'Commissions, courtages, loyers — résidents, personnes morales', 10),
  r('rs5', 'rs', '5', 'الأتعاب المدفوعة للأشخاص الطبيعيين غير الخاضعين للضريبة على الدخل حسب النظام الحقيقي',
    'Honoraires — personnes physiques hors régime réel', 10),
  r('rs6', 'rs', '6', 'الأتعاب المدفوعة للأشخاص المعنويين الخاضعين للضريبة على الشركات وللأشخاص الطبيعيين الخاضعين حسب النظام الحقيقي',
    'Honoraires — sociétés et personnes au régime réel', 3, ['4322', '43231']),
  r('rs7', 'rs', '7', 'المكافآت المدفوعة إلى الفنانين والمبدعين', 'Rémunérations des artistes et créateurs', 5),
  r('rs8', 'rs', '8', 'أكرية النزل المدفوعة للأشخاص المعنويين وللأشخاص الطبيعيين الخاضعين حسب النظام الحقيقي', 'Loyers des hôtels', 5),
  r('rs9', 'rs', '9', 'المكافآت المدفوعة مقابل النجاعة في إسداء الخدمات', 'Rémunérations de la performance (prestations)', 10),
  r('rs10', 'rs', '10', 'فوائد الإيداعات والحسابات الخاصة للادخار وفوائد القروض الرقاعية ورقاع الخزينة',
    'Intérêts des dépôts, de l\'épargne et des obligations', 20, ['4325']),
  r('rs11', 'rs', '11', 'مداخيل رؤوس الأموال المنقولة الأخرى', 'Autres revenus de capitaux mobiliers', 20),
  r('rs12', 'rs', '12', 'حصص الأسهم', 'Dividendes', 10),
  r('rs13', 'rs', '13', 'المكافآت والمنح المسندة لأعضاء المجالس والهيئات واللجان', 'Jetons de présence', 20),
  r('rs14', 'rs', '14', 'التأجيرات المدفوعة مقابل عمل وقتي أو ظرفي خارج النشاط الأصلي', 'Rémunérations occasionnelles', 15),
  r('rs16', 'rs', '16', 'سعر التفويت في العقارات وفي الحقوق المتعلقة بها', 'Prix de cession d\'immeubles', 2.5),
  r('rs17a', 'rs', '17', 'الاقتناءات التي تساوي أو تفوق 1000 دينار — لدى المؤسسات الخاضعة للضريبة على الشركات بنسبة 20%',
    'Acquisitions ≥ 1 000 DT — sociétés à l\'IS 20 %', 1, ['4324', '4327']),
  r('rs17b', 'rs', '17', 'الاقتناءات التي تساوي أو تفوق 1000 دينار — لدى المؤسسات الخاضعة للضريبة على الشركات بنسبة 10%',
    'Acquisitions ≥ 1 000 DT — sociétés à l\'IS 10 %', 0.5),
  r('rs17c', 'rs', '17', 'الاقتناءات التي تساوي أو تفوق 1000 دينار — لدى المؤسسات الفردية المنتفعة بطرح ثلثي المداخيل',
    'Acquisitions ≥ 1 000 DT — entreprises individuelles (déduction des 2/3)', 0.5),
  r('rs17d', 'rs', '17', 'الاقتناءات التي تساوي أو تفوق 1000 دينار — لدى المؤسسات الأخرى',
    'Acquisitions ≥ 1 000 DT — autres entreprises', 1.5),
  r('rs18', 'rs', '18', 'الخصم من المورد بعنوان الأداء على القيمة المضافة الموظف على المبالغ التي تساوي أو تفوق 1000 دينار',
    'Retenue de TVA (25 %) sur montants ≥ 1 000 DT', 25),
  r('rs19', 'rs', '19', 'الخصم من المورد بعنوان الأداء على القيمة المضافة المتعلق بالعمليات المنجزة مع غير المقيمين',
    'Retenue de TVA (100 %) — opérations avec des non-résidents', 100),
  r('rs25', 'rs', '25', 'المكافآت الأخرى المدفوعة إلى غير المقيمين غير المستقرين', 'Autres rémunérations versées aux non-résidents', 15),

  // --- TFP / FOPROLOS -------------------------------------------------------------------------
  r('tfp1', 'tfp', '', 'الصناعات المعملية', 'TFP — industries manufacturières', 1, [], { sense: 'D', calc: 'taux', baseSense: 'D' }),
  r('tfp2', 'tfp', '', 'الأنشطة الأخرى', 'TFP — autres activités', 2, ['6611'], { sense: 'D', calc: 'taux', base: SAL, baseSense: 'D' }),
  r('fop', 'foprolos', '', 'المساهمة في صندوق النهوض بالمسكن لفائدة الأجراء', 'FOPROLOS', 1, ['6612'], { sense: 'D', calc: 'taux', base: SAL, baseSense: 'D' }),

  // --- TVA ---------------------------------------------------------------------------------
  r('tva7', 'tva', '1', 'رقم المعاملات الخاضع للأداء على القيمة المضافة — 7%', 'Chiffre d\'affaires taxable à 7 %', 7, [], { kind: 'collectee' }),
  r('tva13', 'tva', '1', 'رقم المعاملات الخاضع للأداء على القيمة المضافة — 13%', 'Chiffre d\'affaires taxable à 13 %', 13, [], { kind: 'collectee' }),
  r('tva19', 'tva', '1', 'رقم المعاملات الخاضع للأداء على القيمة المضافة — 19%', 'Chiffre d\'affaires taxable à 19 %', 19, ['43671'], { kind: 'collectee' }),
  r('ded_immeubles', 'tva', '2', 'الشراءات التي تخوّل حق الطرح — شراء عقارات', 'TVA déductible — acquisitions d\'immeubles', null, [], { sense: 'D', kind: 'deductible' }),
  r('ded_equip_local', 'tva', '2', 'الشراءات التي تخوّل حق الطرح — شراء معدّات محلية', 'TVA déductible — équipements, local', null, ['43662'], { sense: 'D', kind: 'deductible' }),
  r('ded_equip_import', 'tva', '2', 'الشراءات التي تخوّل حق الطرح — شراء معدّات موردة', 'TVA déductible — équipements, importés', null, [], { sense: 'D', kind: 'deductible' }),
  r('ded_autres_local', 'tva', '2', 'الشراءات التي تخوّل حق الطرح — شراءات أخرى محلية', 'TVA déductible — autres achats, local', null, ['43666', '43663'], { sense: 'D', kind: 'deductible' }),
  r('ded_autres_import', 'tva', '2', 'الشراءات التي تخوّل حق الطرح — شراءات أخرى موردة', 'TVA déductible — autres achats, importés', null, [], { sense: 'D', kind: 'deductible' }),
  r('ded_rs', 'tva', '3', 'طروحات أخرى: أ.ق.م المستوجب على المبالغ التي تساوي أو تفوق 1000 دينار ومبلغ الخصم من المورد',
    'Autres déductions : TVA retenue à la source par les clients', null, [], { sense: 'D', kind: 'deductible' }),
  r('ded_regul', 'tva', '4', 'التعديلات: طرح إضافي بعنوان عمليات الفسخ والإلغاء وعمليات أخرى', 'Régularisations (résiliations, annulations…)', null, [], { sense: 'D', kind: 'deductible' }),

  // --- Autres taxes, timbre, TCL -----------------------------------------------------------------
  r('fodec', 'autres', '1', 'استخلاصات لفائدة صندوق تنمية القدرة التنافسية في قطاعات الصناعة والخدمات والصناعات التقليدية',
    'FODEC (1 %)', 1, ['4468']),
  r('timbre', 'timbre', '1', 'المعلوم المستوجب على المبالغ المفوترة والمبالغ المستخلصة', 'Droit de timbre sur les factures', null, ['43678']),
  r('tcl_local', 'cl', '', 'رقم المعاملات المحلي الخام المحقق', 'TCL — chiffre d\'affaires local brut (TTC)', 0.2, ['6652'], { calc: 'taux', sense: 'D', base: ['70', '43671'], baseSense: 'C' }),
  r('tcl_export', 'cl', '', 'رقم المعاملات المتأتي من التصدير', 'TCL — chiffre d\'affaires à l\'export', 0.1, [], { calc: 'taux', baseSense: 'C' }),
];

export const RUBRIQUE_IDS = new Set(RUBRIQUES.map((x) => x.id));

// Comptes surveillés : un compte de ces familles mouvementé dans le mois et repris dans aucune
// rubrique est signalé (« compte non affecté »).
const WATCHED = ['432', '4366', '4367', '4468', '6611', '6612'];

export const CALCS = new Set(['comptes', 'taux', 'perso']);

// Pourcentages d'un calcul personnalisé : un par préfixe (non exclu) de la liste, entre −1000 et 1000 %.
export function cleanWeights(input, spec) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const p of spec) {
    if (p.startsWith('-') || input[p] === undefined || input[p] === null || input[p] === '') continue;
    const v = Number(String(input[p]).replace(',', '.'));
    if (Number.isFinite(v) && v >= -1000 && v <= 1000 && v !== 100) out[p] = Math.round(v * 1000) / 1000;
  }
  return out;
}

// Règle effective : défaut du formulaire + personnalisation de la société.
export function effectiveRubriques(custom = {}) {
  return RUBRIQUES.map((d) => {
    const c = custom[d.id];
    if (!c) return { ...d, custom: false };
    return {
      ...d,
      amount: Array.isArray(c.amount) ? c.amount : d.amount,
      base: Array.isArray(c.base) ? c.base : d.base,
      calc: CALCS.has(c.calc) ? c.calc : d.calc,
      rate: Number.isFinite(c.rate) && c.rate >= 0 ? c.rate : d.rate,
      weights: c.calc === 'perso' ? { amount: c.weights?.amount || {}, base: c.weights?.base || {} } : null,
      custom: true,
    };
  });
}

export function matches(account, spec) {
  let hit = false;
  for (const p of spec) {
    if (p.startsWith('-')) { if (account.startsWith(p.slice(1))) return false; }
    else if (account.startsWith(p)) hit = true;
  }
  return hit;
}

export function cleanSpec(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map((s) => String(s).trim()).filter((s) => /^-?\d{1,10}$/.test(s)))].slice(0, 30);
}

// Préfixe le plus long de la liste qui couvre le compte (c'est son pourcentage qui s'applique).
function prefixOf(account, spec) {
  let best = null;
  for (const p of spec) if (!p.startsWith('-') && account.startsWith(p) && (!best || p.length > best.length)) best = p;
  return best;
}

function sumAccounts(balances, spec, sense, weights = null) {
  const detail = [];
  let total = 0;
  if (!spec.length) return { total, detail };
  for (const b of balances) {
    if (!matches(b.account, spec)) continue;
    const sd = typeof sense === 'function' ? sense(b.account) : sense;
    const raw = sd === 'D' ? b.debit - b.credit : b.credit - b.debit;
    if (!raw && !b.debit && !b.credit) continue;
    const w = weights ? weights[prefixOf(b.account, spec)] ?? 100 : 100;
    const v = w === 100 ? raw : Math.round((raw * w) / 100);
    detail.push({ account: b.account, label: b.label, debit: b.debit, credit: b.credit, amount: v, ...(weights ? { pct: w } : {}) });
    total += v;
  }
  return { total, detail };
}

// Sens de lecture d'un compte de la base : une charge ou une immobilisation (classes 6, 2, 3)
// se lit au débit, un produit (classe 7) au crédit, quel que soit le sens de la rubrique.
// Ex. RS sur loyers : montant 4328 (crédit) mais base 614 (charge, débit).
function baseSenseOf(d) {
  const fallback = d.baseSense || d.sense;
  return (account) => (/^[236]/.test(account) ? 'D' : account.startsWith('7') ? 'C' : fallback);
}

const pct = (v, rate) => Math.round((v * rate) / 100);

/**
 * Calcule la déclaration.
 * @param {object} p
 * @param {{account:string,label:string,debit:number,credit:number}[]} p.balances  mouvements du mois par compte (millimes)
 * @param {object} [p.custom]       personnalisation des rubriques { id: {amount, base, calc, rate} }
 * @param {object} [p.overrides]    montants saisis { id: {base?, amount?}, tva_credit?: number }
 * @param {number} [p.creditReporte] crédit de TVA du mois précédent (millimes)
 */
export function computeForm({ balances, custom = {}, overrides = {}, creditReporte = 0 }) {
  const rubriques = effectiveRubriques(custom).map((d) => {
    const amt = sumAccounts(balances, d.amount, d.sense, d.weights?.amount);
    const bas = sumAccounts(balances, d.base, baseSenseOf(d), d.weights?.base);
    let base = d.base.length ? bas.total : null;
    let amount;
    let booked = null;
    if (d.calc === 'taux' && d.rate) {
      amount = base === null ? 0 : pct(Math.max(0, base), d.rate);
      booked = d.amount.length ? amt.total : null;
    } else {
      amount = amt.total;
      if (base === null && d.rate && amount) base = Math.round((amount * 100) / d.rate);
    }
    const o = overrides[d.id] || {};
    const manual = {};
    if (Number.isFinite(o.base)) { base = o.base; manual.base = true; if (d.calc === 'taux' && d.rate && !Number.isFinite(o.amount)) amount = pct(Math.max(0, base), d.rate); }
    if (Number.isFinite(o.amount)) { amount = o.amount; manual.amount = true; }
    const used = d.amount.length || d.base.length;
    return {
      id: d.id, section: d.section, n: d.n, ar: d.ar, fr: d.fr, rate: d.rate, kind: d.kind || null,
      calc: d.calc, sense: d.sense, accounts: { amount: d.amount, base: d.base }, weights: d.weights || null, custom: d.custom,
      base, amount, booked, manual,
      detail: { amount: amt.detail, base: bas.detail },
      negative: amount < 0,
      // Base négative en « base × taux » : le montant tombe à zéro (souvent un compte lu dans le mauvais sens).
      baseNegative: d.calc === 'taux' && base !== null && base < 0,
      active: Boolean(used || manual.amount || manual.base),
    };
  });

  const byId = Object.fromEntries(rubriques.map((x) => [x.id, x]));
  const sectionTotal = (id) => rubriques.filter((x) => x.section === id && x.kind === null).reduce((s, x) => s + Math.max(0, x.amount), 0);

  // TVA : collectée − déductible − crédit du mois précédent.
  const collectee = rubriques.filter((x) => x.kind === 'collectee').reduce((s, x) => s + x.amount, 0);
  const deductible = rubriques.filter((x) => x.kind === 'deductible').reduce((s, x) => s + x.amount, 0);
  const credit = Number.isFinite(overrides.tva_credit) ? overrides.tva_credit : creditReporte;
  const net = collectee - deductible - credit;
  const tva = {
    collectee, deductible, creditReporte: credit, creditManual: Number.isFinite(overrides.tva_credit),
    aPayer: Math.max(0, net), creditAReporter: Math.max(0, -net),
  };

  const summary = SECTIONS.map((s) => ({
    section: s.id, ar: s.ar, fr: s.fr,
    amount: s.id === 'tva' ? tva.aPayer : sectionTotal(s.id),
  }));
  const total = summary.reduce((s, x) => s + x.amount, 0);

  // Comptes fiscaux mouvementés mais repris dans aucune rubrique.
  const allSpecs = rubriques.flatMap((x) => [x.accounts.amount, x.accounts.base]);
  const unmapped = balances
    .filter((b) => (b.debit || b.credit) && WATCHED.some((w) => b.account.startsWith(w)))
    .filter((b) => !allSpecs.some((spec) => spec.length && matches(b.account, spec)))
    .map((b) => ({ account: b.account, label: b.label, debit: b.debit, credit: b.credit }));

  return { rubriques, byId, tva, summary, total, unmapped };
}

/** Rubriques à valider : celles qui ont un montant, une base ou des comptes mouvementés. */
export function needsCheck(x) {
  return Boolean(x.amount || x.base || x.detail.amount.length || x.detail.base.length);
}
