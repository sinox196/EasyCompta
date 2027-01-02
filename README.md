# EasyCompta — saisie comptable automatique par IA (Tunisie)

On scanne une facture, un ticket ou un relevé bancaire avec le téléphone. L'IA lit le document en arrière-plan, puis EasyCompta passe les écritures selon le plan comptable tunisien. Personne n'a besoin de faire la saisie à la main.

## Fonctionnalités

- **Application de scan sur téléphone** (`/scan`, une PWA qu'on installe sur l'écran d'accueil) : photo de chaque page, un document peut avoir plusieurs pages, import depuis la galerie ou en PDF. Les photos sont compressées avant l'envoi.
- **Liaison téléphone ↔ site par QR code** : on scanne le code affiché sur le site et le téléphone se connecte au même compte et à la même société, sans mot de passe.
- **Traitement en arrière-plan** : une file de documents stockée dans PostgreSQL. En cas d'erreur réseau ou d'API, le document est réessayé automatiquement.
- **Lecture par l'IA (Google Gemini, gratuit, ou Claude)** : le type de document est détecté (facture d'achat ou de vente, avoir, ticket de caisse, relevé bancaire). L'IA extrait le fournisseur ou le client, le matricule fiscal, la date, le HT et la TVA par taux (19 / 13 / 7 %), le FODEC, le droit de timbre, le TTC et la retenue à la source, ou chaque ligne du relevé.
- **Écritures automatiques et toujours équilibrées** (en millimes, montants à 3 décimales) :
  - Achat : 6xx (ou 2xx pour une immobilisation) + 4366 TVA déductible + 66 timbre / 401 (ou 404 pour un fournisseur d'immobilisations, 541 si payé en espèces)
  - Vente : 411 / 706-707-701 + 4367 TVA collectée + 4368 timbre et FODEC
  - Relevé : une écriture par mouvement, 532 ↔ 401, 411, 627, 651, 421, 453, 436, 161, 541, 581 ou 471
  - Avoirs : écriture inversée
- **Plusieurs documents dans un même envoi** (plusieurs factures photographiées à la suite, PDF qui en regroupe plusieurs, deux tickets sur une photo) : l'IA renvoie un élément par document, et chacun devient un document séparé avec ses pages et ses écritures (`documents.parent_id`).
- **Contrôles automatiques** : la cohérence HT + TVA + taxes = TTC, le rapprochement du solde initial, des mouvements et du solde final du relevé, la confiance de l'IA, la lisibilité, les factures en devise. Si un point est douteux, le document passe en **À vérifier** avec une explication. Sinon il est **Comptabilisé** directement.
- **Apprentissage** : quand on corrige le compte d'un fournisseur, d'un client ou d'un libellé bancaire, EasyCompta le retient pour les prochains documents de ce tiers.
- **États** : journal, balance, grand livre, TVA de l'année, export CSV (s'ouvre dans Excel).
- **Déclaration fiscale mensuelle** : TVA (avec crédit reporté), retenues à la source, droit de timbre, FODEC, TCL, total à payer et date limite, version imprimable (`src/accounting/declaration.js`). Les charges sur salaires ne sont pas encore calculées.
- **Lettrage automatique et échéancier** : après chaque document, les paiements des relevés sont rapprochés des factures (même tiers, même montant, plusieurs factures réglées par un seul virement, paiement net de retenue à la source). Ce qui reste est listé « à encaisser » ou « à payer », avec les retards (`src/accounting/lettrage.js`).
- **Immobilisations et amortissements** : un achat de matériel lu par l'IA crée la fiche d'immobilisation, avec un amortissement linéaire au prorata des jours et l'écriture de dotations de l'année (`src/accounting/amortissement.js`).
- **Bilan et état de résultat** simplifiés, version imprimable (`src/accounting/etats.js`).
- **Contrôles automatiques** : factures scannées deux fois (aussi signalées dès la lecture), compte d'attente non soldé, caisse négative, fournisseurs débiteurs ou clients créditeurs, mois sans relevé bancaire, factures en retard, écritures déséquilibrées.
- **Assistant IA** : questions en français ou en tounsi sur la comptabilité de la société (« chkoun ma 5allasnich ? »). Il répond à partir des chiffres du dossier.
- **Tableau de bord** : graphique du chiffre d'affaires et des charges par mois, lignes à lettrer, résumé des contrôles.
- **Plan comptable tunisien complet** (`src/accounting/plan-tunisien.json`, comptes à 8 chiffres), propre à chaque société et modifiable. Un compte auxiliaire est ouvert automatiquement pour chaque nouveau fournisseur (4011xxxx) ou client (4111xxxx). On peut importer un plan depuis Excel ou CSV (colonnes Code, Libellé, Nature, Sens). La logique comptable raisonne par racines (« 43666 », « 626 »), traduites en comptes réels par `src/accounting/plan-resolve.js`.
- **Suggestions dès 2 caractères** sur les comptes et les tiers (saisie, filtres, recherche).
- **Cabinet multi-clients** : page « Mes clients » (tous les dossiers, documents à vérifier, en cours, clients inactifs). Chaque dossier peut être partagé par lien d'invitation (QR code, WhatsApp, e-mail) avec :
  - le **client** : il envoie ses documents (site ou téléphone) et suit leur traitement, sans voir la comptabilité ni les autres dossiers ;
  - les **collaborateurs** ont un compte créé par l'administrateur (nom, email, mot de passe), qui leur affecte leurs dossiers dans « Mon cabinet » : lecture et modification, lecture seule ou non visible (`company_access`).
  Les droits sont vérifiés côté serveur (`src/auth.js`, `src/routes/members.js`).
- **Écran partagé (deux dossiers en même temps)** : sans quitter le dossier sur lequel on travaille, on ouvre un autre client à droite et on y voit **toutes ses pages** (documents, écritures, balance, grand livre, échéancier, bilan, TVA, déclaration, immobilisations, contrôles, plan comptable), avec des onglets en haut du panneau. On l'ouvre avec l'onglet corail « Ouvrir un autre dossier » sur le bord droit de l'écran, le bouton « ⧉ À côté » dans les suggestions de la recherche de client (ou Maj + Entrée), « ⧉ À côté » dans Mes clients, « ⧉ Comparer à côté » sur la page d'un document, ou le raccourci Alt + D. « ⇄ Échanger » fait passer ce dossier à gauche, sur la même page. Le panneau se redimensionne à la souris (double-clic : moitié-moitié), se réduit en onglet sur le bord droit et reste ouvert d'une page à l'autre et après un rechargement. Sur téléphone, il s'affiche par-dessus la page. Techniquement, c'est l'application elle-même chargée dans un cadre en mode intégré (`/?embed=1&company=ID`).
- **Envoi de nombreux documents à la fois** : sur le site, par lots, avec un résultat par fichier ; sur le téléphone, plusieurs documents de plusieurs pages chacun, envoyés d'un coup.
- Une page **« Comment ça marche ? »** explique la comptabilité aux non-comptables.

## Architecture

```
Téléphone (PWA /scan) ─┐
                       ├─► Express (Node 20+) ─► PostgreSQL (documents, pages, écritures, file d'attente)
Navigateur (site web) ─┘           │
                                   └─► worker en arrière-plan ─► API Claude (lecture du document)
                                                               └─► src/accounting/entries.js (écritures)
```

- `src/ai/extract.js` : consigne et schéma JSON communs, appel à Claude (structured outputs).
- `src/ai/gemini.js` : appel à Gemini avec le même schéma (`responseJsonSchema`).
- `src/accounting/plan-comptable.js` : les comptes utilisés. **C'est le seul fichier à adapter** si votre expert-comptable veut d'autres numéros de comptes.
- `src/accounting/entries.js` : la logique comptable, déterministe et testée (`npm test`). L'IA lit le document mais ne choisit jamais elle-même le débit et le crédit.
- `src/worker.js` : la file de traitement.
- `public/` : le site (`index.html`, `app.js`) et l'application de scan (`scan.html`, `scan.js`, `manifest.webmanifest`, `sw.js`). Il n'y a pas d'étape de build.

## Déploiement sur Railway

1. Dans le projet Railway relié à ce dépôt GitHub : **+ New → Database → PostgreSQL**.
2. Dans le service web, onglet **Variables** :
   - `DATABASE_URL` = `${{Postgres.DATABASE_URL}}`
   - `AI_PROVIDER` = `gemini` et `GEMINI_API_KEY` = clé gratuite créée sur https://aistudio.google.com/apikey
     (ou `AI_PROVIDER` = `claude` et `ANTHROPIC_API_KEY` = clé payante créée sur https://console.anthropic.com)
   - `JWT_SECRET` = une longue chaîne aléatoire (par exemple `openssl rand -hex 32`)
3. Onglet **Settings → Networking → Generate Domain** pour obtenir l'adresse publique en HTTPS. Le HTTPS est nécessaire pour la caméra et l'installation de la PWA.
4. Vérifiez que la branche déployée (Settings → Source) est bien celle qui contient ce code.

Les tables sont créées automatiquement au démarrage. Railway vérifie que l'application répond grâce au healthcheck `/api/health`.

Variables optionnelles : `GEMINI_MODEL` (par défaut `gemini-flash-lite-latest`, le quota gratuit le plus large), `AI_MODEL` (Claude, par défaut `claude-opus-5-5`), `AI_EFFORT` (`medium`), `AI_MIN_CONFIDENCE` (0.75), `WORKER_CONCURRENCY` (2), `PUBLIC_URL`, `PGSSL=true` (si la base exige SSL), `AI_FALLBACKS=off`, `AI_MOCK=1` (mode démo sans IA).

## En local

```bash
npm install
cp .env.example .env   # puis remplissez les variables
export $(cat .env | xargs) && npm run dev
```

Ouvrez http://localhost:3000, créez un compte, puis allez dans **Connecter mon téléphone**. Pour tester sans clé API, lancez avec `AI_MOCK=1` : l'IA renvoie alors des données factices.

## Limites connues

- **Gemini gratuit** : le quota (requêtes par minute et par jour) est limité et Google peut le changer. Quand il est dépassé, les documents attendent puis sont réessayés automatiquement (1, 2, 4, 8, 16 min). Surtout, **sur le niveau gratuit Google peut utiliser les documents envoyés pour améliorer ses produits** : factures et relevés contiennent des données de vos clients et fournisseurs. Pour de vraies données, activez la facturation Google (niveau payant) ou utilisez Claude.

- Les comptes choisis suivent la nomenclature du Système Comptable des Entreprises. Faites-les valider par un expert-comptable avant un usage en production.
- La retenue à la source est détectée et signalée, mais elle n'est pas encore comptabilisée automatiquement au moment du paiement.
- Les factures en devise sont marquées « À vérifier » : la conversion en dinars se fait à la main.
- Les fichiers sont stockés dans PostgreSQL. C'est simple et persistant sur Railway, mais pour de gros volumes il vaudra mieux passer à un stockage objet (S3, R2).
