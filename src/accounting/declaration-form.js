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
// Taux « par unité » (perUnit) : montant = quantité × taux en dinars (ex. 0,100 DT / kg) ; la base
// est alors une quantité (unit : kg, passagers, locaux…), saisie ou lue sur les comptes de la base.
// deduct : rubrique déduite du total de sa section (droit de consommation déductible).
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
  { id: 'hotel', ar: 'المعلوم على النزل', fr: 'Taxe hôtelière' },
  { id: 'cl', ar: 'المعلوم على المؤسسات ذات الصبغة الصناعية أو التجارية أو المهنية', fr: 'Taxe sur les établissements (TCL)' },
  { id: 'licence', ar: 'معلوم الإجازة', fr: 'Droit de licence (débits de boissons)' },
  // Informations sans impôt à payer : hors récapitulatif et hors total (en dernier, comme Axeane).
  { id: 'infos', ar: 'إرشادات أخرى', fr: 'Autres informations (TVA)', info: true },
];

// Taux par unité : montant = quantité × taux (dinars par unité).
const unit = (u) => ({ perUnit: true, unit: u, calc: 'taux' });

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

  // --- Droit de consommation : dû sur le chiffre d'affaires, déductible sur les achats ----------
  r('dc_ca1', 'dc', '1', 'رقم المعاملات دون اعتبار المعلوم على الاستهلاك والأداء على القيمة المضافة', 'Chiffre d\'affaires HT hors droit de consommation — taux 1', null, [], { calc: 'taux' }),
  r('dc_ca2', 'dc', '1', 'رقم المعاملات دون اعتبار المعلوم على الاستهلاك والأداء على القيمة المضافة', 'Chiffre d\'affaires HT hors droit de consommation — taux 2', null, [], { calc: 'taux' }),
  r('dc_ca3', 'dc', '1', 'رقم المعاملات دون اعتبار المعلوم على الاستهلاك والأداء على القيمة المضافة', 'Chiffre d\'affaires HT hors droit de consommation — taux 3', null, [], { calc: 'taux' }),
  r('dc_local', 'dc', '2', 'الشراءات — شراءات محلية', 'Droit de consommation déductible — achats locaux', null, [], { calc: 'taux', sense: 'D', baseSense: 'D', deduct: true }),
  r('dc_import', 'dc', '2', 'الشراءات — شراءات موردة', 'Droit de consommation déductible — achats importés', null, [], { calc: 'taux', sense: 'D', baseSense: 'D', deduct: true }),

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

  // --- Autres informations (montants hors taxes, sans impôt à payer) -------------------------------
  r('info_susp', 'infos', '', 'شراءات بتوقيف العمل بالأداء على القيمة المضافة', 'Achats en suspension de TVA', null, [], { kind: 'info', sense: 'D' }),
  r('info_susp_marches', 'infos', '', 'شراءات بتوقيف العمل بالأداء على القيمة المضافة بعنوان المواد والتجهيزات التي تدخل ضمن مكونات إنجاز صفقات بالخارج تساوي أو تفوق 3 مليون دينار',
    'Achats en suspension de TVA — biens et équipements des marchés à l\'étranger (≥ 3 MD)', null, [], { kind: 'info', sense: 'D' }),
  r('info_exoneres', 'infos', '', 'شراءات معفاة', 'Achats exonérés', null, [], { kind: 'info', sense: 'D' }),
  r('info_non_assujettis', 'infos', '', 'شراءات لدى غير الخاضعين للأداء على القيمة المضافة', 'Achats auprès de non assujettis à la TVA', null, [], { kind: 'info', sense: 'D' }),
  r('info_non_deductible', 'infos', '', 'شراءات أخرى خاضعة للأداء على القيمة المضافة دون اعتبار الأداء ولا تنتفع بحق الطرح',
    'Autres achats HT soumis à la TVA sans droit à déduction', null, [], { kind: 'info', sense: 'D' }),
  r('info_export', 'infos', '', 'تصدير بضائع وخدمات', 'Exportations de marchandises et de services', null, [], { kind: 'info' }),
  r('info_ventes_susp', 'infos', '', 'بيوعات بتوقيف العمل بالأداء على القيمة المضافة', 'Ventes en suspension de TVA', null, [], { kind: 'info' }),
  r('info_ca_exonere', 'infos', '', 'رقم المعاملات المعفى من الأداء على القيمة المضافة', 'Chiffre d\'affaires exonéré de TVA', null, [], { kind: 'info' }),
  r('info_quai', 'infos', '', 'التفويت على الرصيف', 'Cessions à quai', null, [], { kind: 'info' }),

  // --- Autres taxes (ordre du formulaire), timbre, taxe hôtelière, TCL, licence -------------------
  r('fodec', 'autres', '1', 'استخلاصات لفائدة صندوق تنمية القدرة التنافسية في قطاعات الصناعة والخدمات والصناعات التقليدية — المعلوم المهني',
    'FODEC — redevance professionnelle (1 %)', 1, ['4468']),
  r('fodec_conserves', 'autres', '1', 'المعلوم على المصبرات الغذائية', 'FODEC — conserves alimentaires', 1),
  r('agri_peche', 'autres', '2', 'صندوق تنمية القدرة التنافسية في القطاع الفلاحي والصيد البحري — المعلوم الموظف على منتجات الصيد البحري',
    'Fonds compétitivité agriculture et pêche — produits de la pêche', 2),
  r('agri_legumineuses', 'autres', '2', 'المعلوم على القطانية والصوجا', 'Fonds compétitivité agriculture — légumineuses et soja', 2.5),
  r('agri_legumes', 'autres', '2', 'المعلوم على الخضر والغلال', 'Fonds compétitivité agriculture — légumes et fruits', 2),
  r('agri_viandes', 'autres', '2', 'المعلوم على اللحوم', 'Fonds compétitivité agriculture — viandes', 0.05, [], unit('kg')),
  r('tour_etab', 'autres', '3', 'صندوق تنمية القدرة التنافسية في قطاع السياحة — المعلوم الموظف على مستغلي المؤسسات السياحية والمطاعم السياحية المصنفة',
    'Fonds compétitivité tourisme — établissements et restaurants touristiques classés', 1),
  r('tour_vols1', 'autres', '3', 'الرحلات الجوية والبحرية من صنف الدرجة الأولى أو صنف الأعمال', 'Fonds tourisme — voyages 1re classe ou classe affaires', 60, [], unit('passagers')),
  r('tour_vols2', 'autres', '3', 'الرحلات الأخرى', 'Fonds tourisme — autres voyages', 40, [], unit('passagers')),
  r('tic', 'autres', '4', 'الأتاوة لفائدة صندوق تنمية المواصلات وتكنولوجيات المعلومات والاتصال', 'Redevance au fonds des télécommunications et TIC', 5),
  r('emploi_the', 'autres', '5', 'الصندوق الوطني للتشغيل — المعلوم على البيوعات المحلية للشاي والقهوة', 'Fonds national de l\'emploi — ventes locales de thé et café', 0.15, [], unit('kg')),
  r('emploi_ciment_comp', 'autres', '5', 'المعلوم التعويضي على الإسمنت', 'Fonds national de l\'emploi — droit compensatoire sur le ciment', 2, [], unit('tonnes')),
  r('emploi_ciment', 'autres', '5', 'المعلوم على بيع الإسمنت', 'Fonds national de l\'emploi — vente de ciment', 1, [], unit('tonnes')),
  r('tomates_prod', 'autres', '6', 'المعلوم الموظف على الطماطم المعدة للتحويل — مساهمة منتجي الطماطم', 'Tomates destinées à la transformation — producteurs', 0.005, [], unit('kg')),
  r('tomates_transf', 'autres', '6', 'مساهمة مستغلي وحدات التحويل', 'Tomates destinées à la transformation — unités de transformation', 0.028, [], unit('kg')),
  r('environnement', 'autres', '7', 'المعلوم للمحافظة على البيئة لفائدة صندوق مقاومة التلوث', 'Taxe pour la protection de l\'environnement (fonds de dépollution)', 7),
  r('energie_clim', 'autres', '8', 'صندوق الانتقال الطاقي — معلوم على أجهزة تكييف الهواء', 'Fonds de transition énergétique — climatiseurs (10 DT / 1000 W)', 0.01, [], unit('watts')),
  r('energie_lampes', 'autres', '8', 'معلوم على المصابيح والأنابيب', 'Fonds de transition énergétique — lampes et tubes', 60),
  r('energie_produits', 'autres', '8', 'معلوم على المنتجات الطاقية المستهلكة', 'Fonds de transition énergétique — produits énergétiques consommés', null),
  r('jeux', 'autres', '9', 'معلوم على الألعاب والمسابقات التي تتم المشاركة فيها من خلال مختلف وسائل تكنولوجيات الاتصال', 'Jeux et concours par les moyens de communication', 40),
  r('creation', 'autres', '10', 'معلوم لفائدة صندوق التشجيع على الإبداع الأدبي والفني', 'Fonds d\'encouragement à la création littéraire et artistique', 1),
  r('repos_bio', 'autres', '11', 'معلوم لفائدة صندوق تمويل الراحة البيولوجية في قطاع الصيد البحري', 'Fonds de financement du repos biologique (pêche)', 1),
  r('soutien_hebergement', 'autres', '12', 'أتاوة الدعم لفائدة الصندوق العام للتعويض — المؤسسات السياحية التي تقدم خدمات إيواء والحانات والمطاعم والمقاهي',
    'Redevance de soutien (fonds de compensation) — hébergement, bars, restaurants, cafés', 3),
  r('soutien_nuit', 'autres', '12', 'الأتاوة الموظفة على الملاهي والنوادي الليلية والكباريهات ومحلات صنع المرطبات',
    'Redevance de soutien — discothèques, cabarets, pâtisseries', 5),
  r('calam_legumes', 'autres', '13', 'معلوم تضامني لفائدة صندوق تعويض الأضرار الفلاحية الناجمة عن الجوائح الطبيعية — الخضر والغلال',
    'Fonds d\'indemnisation des dommages agricoles — légumes et fruits', 1),
  r('calam_cereales', 'autres', '13', 'الحبوب المجمعة من قبل ديوان الحبوب', 'Fonds d\'indemnisation agricole — céréales collectées par l\'Office des céréales', 1),
  r('calam_olives', 'autres', '13', 'الزيتون', 'Fonds d\'indemnisation agricole — olives', 1),
  r('calam_peche', 'autres', '13', 'منتجات الصيد البحري', 'Fonds d\'indemnisation agricole — produits de la pêche maritime', 1),
  r('sejour', 'autres', '14', 'معلوم الإقامة بالمؤسسات السياحية', 'Taxe de séjour dans les établissements touristiques', null),
  r('sante', 'autres', '15', 'معلوم لفائدة صندوق دعم الصحة العمومية', 'Fonds de soutien à la santé publique', 1),
  r('sucre', 'autres', '16', 'المعلوم على السكر', 'Droit sur le sucre', 0.1, [], unit('kg')),
  r('lait1', 'autres', '17', 'المعلوم على مشتقات الحليب — القوتة', 'Dérivés du lait — « القوتة »', 1.5, [], unit('kg')),
  r('lait2', 'autres', '17', 'القشدة', 'Dérivés du lait — crème', 2, [], unit('kg')),
  r('lait3', 'autres', '17', 'الأجبان الأخرى والأجبان المبشورة وغيرها باستثناء المطبوخة والطازجة', 'Dérivés du lait — autres fromages et fromages râpés (hors fondus et frais)', 3, [], unit('kg')),
  r('social_recharge', 'autres', '18', 'حساب تنويع مصادر الضمان الاجتماعي — 0,100 دينار على كل عملية شحن لرصيد الهاتف الجوال تساوي أو تفوق 5 دنانير',
    'Diversification des ressources sociales — 0,100 DT par recharge mobile ≥ 5 DT', 0.1, [], unit('recharges')),
  r('social_voitures', 'autres', '18', 'اقتطاع دينارين من السعر اليومي لكراء السيارات عن كل سيارة', 'Diversification des ressources sociales — 2 DT par jour de location de voiture', 2, [], unit('jours')),
  r('handicapes', 'autres', '19', 'اقتطاع لفائدة صندوق النهوض بالأشخاص ذوي الإعاقة', 'Fonds de promotion des personnes handicapées', 1),
  r('timbre', 'timbre', '1', 'المعلوم المستوجب على المبالغ المفوترة والمبالغ المستخلصة', 'Droit de timbre sur les factures', null, ['43678']),
  r('tcl_local', 'cl', '', 'رقم المعاملات المحلي الخام المحقق', 'TCL — chiffre d\'affaires local brut (TTC)', 0.2, ['6652'], { calc: 'taux', sense: 'D', base: ['70', '43671'], baseSense: 'C', baseDebit: true }),
  r('tcl_export', 'cl', '', 'رقم المعاملات المتأتي من التصدير', 'TCL — chiffre d\'affaires à l\'export', 0.1, [], { calc: 'taux', baseSense: 'C', baseDebit: true }),
  r('hotel', 'hotel', '', 'رقم المعاملات الخام', 'Taxe hôtelière — chiffre d\'affaires brut', 2, [], { calc: 'taux', baseSense: 'C' }),
  r('licence1', 'licence', '1', 'معلوم الإجازة الموظف على محلات بيع المشروبات — صنف 1', 'Droit de licence — catégorie 1 (25 DT par local)', 25, [], unit('locaux')),
  r('licence2', 'licence', '2', 'معلوم الإجازة الموظف على محلات بيع المشروبات — صنف 2', 'Droit de licence — catégorie 2 (150 DT par local)', 150, [], unit('locaux')),
  r('licence3', 'licence', '3', 'معلوم الإجازة الموظف على محلات بيع المشروبات — صنف 3', 'Droit de licence — catégorie 3 (300 DT par local)', 300, [], unit('locaux')),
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
    const raw = sd === 'TD' ? b.debit : sd === 'D' ? b.debit - b.credit : b.credit - b.debit;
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
// TCL (baseDebit) : un compte de la base, en pratique 411 clients, compte pour son total débit
// (les ventes TTC facturées), pas pour son solde que les règlements viennent réduire. Les
// produits (7…) et les taxes (43…) restent lus au crédit.
function baseSenseOf(d) {
  const fallback = d.baseSense || d.sense;
  if (d.baseDebit) return (account) => (/^(7|43)/.test(account) ? 'C' : 'TD');
  return (account) => (/^[236]/.test(account) ? 'D' : account.startsWith('7') ? 'C' : fallback);
}

const pct = (v, rate) => Math.round((v * rate) / 100);
// Montant d'une base : base × taux %, ou quantité × dinars par unité (base en millimes d'unité).
const applyRate = (d, v) => (d.perUnit ? Math.round(v * d.rate) : pct(v, d.rate));
const baseOf = (d, amount) => (d.perUnit ? Math.round(amount / d.rate) : Math.round((amount * 100) / d.rate));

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
      amount = base === null ? 0 : applyRate(d, Math.max(0, base));
      booked = d.amount.length ? amt.total : null;
    } else {
      amount = amt.total;
      if (base === null && d.rate && amount) base = baseOf(d, amount);
    }
    const o = overrides[d.id] || {};
    const manual = {};
    if (Number.isFinite(o.base)) { base = o.base; manual.base = true; if ((d.calc === 'taux' || !d.amount.length) && d.rate && !Number.isFinite(o.amount)) amount = applyRate(d, Math.max(0, base)); }
    if (Number.isFinite(o.amount)) { amount = o.amount; manual.amount = true; }
    const used = d.amount.length || d.base.length;
    return {
      id: d.id, section: d.section, n: d.n, ar: d.ar, fr: d.fr, rate: d.rate, kind: d.kind || null,
      perUnit: Boolean(d.perUnit), unit: d.unit || null, deduct: Boolean(d.deduct),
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
  // Total d'une section : rubriques dues moins rubriques déductibles (droit de consommation), jamais négatif.
  const sectionTotal = (id) => Math.max(0, rubriques.filter((x) => x.section === id && x.kind === null)
    .reduce((s, x) => s + (x.deduct ? -1 : 1) * Math.max(0, x.amount), 0));

  // TVA : collectée − déductible − crédit du mois précédent.
  const collectee = rubriques.filter((x) => x.kind === 'collectee').reduce((s, x) => s + x.amount, 0);
  const deductible = rubriques.filter((x) => x.kind === 'deductible').reduce((s, x) => s + x.amount, 0);
  const credit = Number.isFinite(overrides.tva_credit) ? overrides.tva_credit : creditReporte;
  const net = collectee - deductible - credit;
  const tva = {
    collectee, deductible, creditReporte: credit, creditManual: Number.isFinite(overrides.tva_credit),
    aPayer: Math.max(0, net), creditAReporter: Math.max(0, -net),
  };

  const summary = SECTIONS.filter((s) => !s.info).map((s) => ({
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
