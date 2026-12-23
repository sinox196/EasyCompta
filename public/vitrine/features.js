// Les démonstrations n'accèdent ni au compte ni aux pièces d'un client.
export const modules = [
  {
    label:'Scan IA',icon:'scan',color:'#008d80',title:'De la photo à la facture saisie.',
    steps:[
      ['Capturez vos pièces','Photographiez une facture, un ticket ou un avoir. Sur ordinateur, déposez plusieurs PDF ou images à la fois. EasyCompta peut séparer les pièces regroupées dans un même fichier.','scan'],
      ['Laissez l’IA lire les montants','L’assistant identifie le fournisseur, le matricule fiscal, la date, les montants hors taxes et la TVA par taux. Le FODEC, le timbre et la retenue sont repérés lorsqu’ils figurent sur la pièce.','extract'],
      ['Vérifiez les exceptions','Un doublon possible, une date illisible ou un total incohérent ? La pièce est signalée avec le motif du doute. Ouvrez l’original pour trancher.','duplicate'],
    ],
  },{
    label:'Écritures',icon:'journal',color:'#326cda',title:'Moins de ressaisie, plus de contrôle.',
    steps:[
      ['Préparez le journal','EasyCompta propose les comptes du dossier et répartit les montants au débit et au crédit. Les factures de vente avec une retenue imprimée en dinars peuvent inclure une ligne 4341.','journal'],
      ['Corrigez une fois','Quand vous corrigez le compte associé à un fournisseur, un client ou un libellé bancaire, le logiciel peut réutiliser ce choix sur les prochaines pièces du dossier.','learn'],
      ['Gardez vos réflexes Excel','Collez une plage depuis Excel, déplacez-vous avec les flèches et équilibrez avec la touche +. Les modèles réutilisables et les brouillons de session accélèrent la saisie manuelle.','grid'],
    ],
  },{
    label:'Banque',icon:'bank',color:'#8056ce',title:'Retrouvez le règlement de chaque facture.',
    steps:[
      ['Lisez le relevé bancaire','Chaque mouvement lu devient une proposition dans le journal de banque. L’application compare le solde initial, les opérations et le solde final imprimé.','bank'],
      ['Rapprochez les paiements','Le lettrage recherche les correspondances par tiers et par montant, y compris un règlement pour plusieurs factures. Contrôlez les propositions et complétez le lettrage à la main.','match'],
      ['Suivez les échéances','Consultez les montants à encaisser ou à payer, les règlements partiels et les retards. Ouvrez un tiers pour retrouver ses lignes et ses justificatifs.','due'],
    ],
  },{
    label:'Fiscalité',icon:'tva',color:'#bf7114',title:'Préparez la déclaration du mois.',
    steps:[
      ['Suivez la TVA','Modifiez la TVA collectée et retrouvez le calcul sur les pages 5 et 6 du formulaire tunisien. La page 9 reprend les montants à payer dans cet exemple.','tax'],
      ['Repérez les retenues','Dans cet exemple, les honoraires de 2 000 DT et la retenue de 60 DT apparaissent à la ligne 6 de la première page. Agrandissez la pièce pour les vérifier.','withholding'],
      ['Révisez avant de valider','Paramétrez les comptes, vérifiez les rubriques et complétez les montants. La validation interne fige une version de la déclaration. Le dépôt reste à effectuer séparément.','declaration'],
    ],
  },{
    label:'Immobilisations',icon:'immobilisations',color:'#007b9a',title:'Suivez la valeur de vos équipements.',
    steps:[
      ['Retrouvez les biens acquis','Les achats enregistrés en immobilisations alimentent des fiches. Retrouvez la pièce, la date d’acquisition et la valeur d’origine du matériel.','asset'],
      ['Ajustez les dotations','Contrôlez le taux proposé et visualisez la dotation linéaire au prorata des jours. Générez les écritures de l’exercice lorsque les paramètres sont vérifiés.','depreciate'],
      ['Lisez la valeur nette','Le tableau final du rapport PDF présente les valeurs brutes, les acquisitions, les sorties et les amortissements comptabilisés par catégorie.','net'],
    ],
  },{
    label:'États financiers',icon:'etats',color:'#098268',title:'Passez des comptes aux états financiers.',
    steps:[
      ['Explorez les soldes','Filtrez la balance et ouvrez un compte du grand livre. Les soldes intermédiaires de gestion complètent la lecture des produits et des charges.','chart'],
      ['Comparez deux exercices','Consultez les actifs, les passifs, le résultat et les flux de trésorerie. Les notes détaillent les comptes de chaque rubrique et la comparaison avec N−1 si les données existent.','compare'],
      ['Exportez pour la révision','Le rapport PDF au nom du client regroupe bilan, résultat, flux indirects, notes et tableau d’amortissement. Utilisez l’export Excel pour retravailler vos chiffres.','pdf'],
    ],
  },{
    label:'Cabinet',icon:'clients',color:'#5555b6',title:'Tous vos dossiers, une seule vue.',
    steps:[
      ['Organisez le suivi mensuel','Passez des cartes au tableau ou au Kanban. Trois indicateurs résument la saisie, la banque et la déclaration validée dans EasyCompta.','portfolio'],
      ['Changez de dossier sans perdre le fil','Avec Ctrl + K, cherchez une page, un dossier, un compte ou une pièce. Gardez plusieurs onglets ouverts ou affichez deux dossiers côte à côte.','search'],
      ['Réglez l’autonomie de l’IA','Choisissez la validation manuelle, la validation des cas connus ou celle des opérations jugées fiables. Les cas incertains restent à contrôler par le cabinet.','review'],
    ],
  }
];
// Identités et références fictives. Tous les montants sont en millimes.
export const company={name:'Ateliers Gharbi & Fils SARL',contact:'Inès Gharbi',address:'18, rue des Jasmins, 3000 Sfax',mf:'0000000X/A/M/000',mark:'AG'};
const suppliers=[
  {name:'Papeterie Ben Salem SARL',contact:'Mehdi Ben Salem',address:'12, rue du Jasmin, 3027 Sfax',mf:'0000000B/A/M/000',mark:'BS'},
  {name:'Décor Trabelsi SUARL',contact:'Sarra Trabelsi',address:'8, rue des Orangers, 4000 Sousse',mf:'0000000T/A/M/000',mark:'DT'},
  {name:'Bureautique Jebali SARL',contact:'Aziz Jebali',address:'27, rue des Oliviers, 6000 Gabès',mf:'0000000J/A/M/000',mark:'BJ'},
];
export const cases = [
  {type:'Achat',partner:suppliers[0],ref:'FA-2026-042',date:'12/12/2026',due:'22/12/2026',ht:1000000,vat:190000,stamp:1000,
    lines:[['PAP-80','Ramette A4 • 80 g',40,12500],['CL-08','Classeur à levier',25,12000],['EN-04','Cartouche noire',4,50000]],
    words:'Mille cent quatre-vingt-onze dinars'},
  {type:'Vente',partner:suppliers[1],ref:'VT-2026-083',date:'15/12/2026',due:'17/12/2026',ht:750000,vat:142500,stamp:1000,
    lines:[['MB-21','Caisson de bureau',2,240000],['MB-09','Étagère murale',3,90000]],
    words:'Huit cent quatre-vingt-treize dinars et cinq cents millimes'},
  {type:'Achat',partner:suppliers[2],ref:'FA-2026-064',date:'18/12/2026',due:'28/12/2026',ht:320000,vat:60800,stamp:1000,printed:391800,
    lines:[['FO-19','Boîte de rangement',12,15000],['FO-04','Chemise à rabats',50,2800]],
    words:'Trois cent quatre-vingt-onze dinars et huit cents millimes'}
];
const format = new Intl.NumberFormat('fr-FR',{minimumFractionDigits:3,maximumFractionDigits:3});
export const dt = value=>format.format(value/1000);
export const total = item=>item.ht+item.vat+item.stamp;
