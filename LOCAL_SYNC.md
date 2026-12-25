# EasyCompta Local Sync · pilote Windows

Local Sync relie des installations indépendantes du même cabinet sur un réseau IPv4 privé. Chaque PC garde sa propre base PGlite. Le poste administrateur autorise les partages et arbitre les conflits. Deux postes déjà autorisés peuvent échanger directement tant que ce poste est éteint.

## Premier essai

1. Préparer deux ou trois PC Windows x64 de test sur le même réseau privé. Sauvegarder chaque installation avant la mise à jour. L’installateur utilise les chemins et raccourcis habituels. Utiliser des données fictives.
2. Installer et activer EasyCompta sur chaque poste. Les licences existantes restent liées à la machine. La première activation et les appels IA nécessitent Internet. La synchronisation des dossiers fonctionne sur le réseau privé sans passer par Railway.
3. Sur le poste A, ouvrir EasyCompta via le raccourci local et se connecter comme administrateur. Créer une société de test. Dans **Local Sync**, nommer le poste et choisir **Créer mon réseau**.
4. Sélectionner l’adresse du réseau du cabinet et cliquer sur **Créer un code**. Transmettre le code en privé. Il est valable dix minutes pour une demande. Un nouveau code annule le précédent.
5. Sur B, ouvrir **Local Sync**, indiquer le nom du poste, coller le code sous **Rejoindre le cabinet** et demander l’accès. Comparer l’identifiant affiché sur B avec celui de la demande sur A.
6. Sur A, choisir **Lecture seule** ou **Lecture et saisie** pour chaque dossier voulu. Les autres restent exclus. Approuver. Sur B, cliquer sur **Synchroniser** et revenir au cabinet. Actualiser les écrans de travail déjà ouverts pour voir les nouveautés.
7. Pour tester le travail hors ligne, répéter avec C. Synchroniser B et C pendant que A fonctionne pour obtenir leurs liens directs. Mettre A en pause, saisir sur B et synchroniser C. Au retour de A, synchroniser les trois postes. Les nouvelles écritures des collaborateurs restent en brouillon.
8. En cas de conflit, comparer les lignes sur A et sélectionner la version à garder. Le choix se propage au prochain échange. Traiter tous les conflits et synchroniser chaque poste avant une validation ou une clôture.

## Portée et précautions

- Les droits portent sur un **poste** et tous les utilisateurs de son cabinet local, selon les droits EasyCompta existants. Réserver les installations à des utilisateurs de confiance. Protéger le dossier de données et les sauvegardes avec les droits Windows et le chiffrement du disque. Les clés de liaison résident dans `local-sync.json` à côté de la base. Ne jamais copier ce fichier sur un autre poste.
- Les pairs échangent le profil de société, le plan, les écritures et lignes, les documents terminés avec pages, les déclarations, les exercices clôturés et les immobilisations. La validation des écritures, la fiscalité, les immobilisations et la clôture se gèrent depuis le poste administrateur. Les comptes de connexion, licences, modèles, apprentissages, réglages et secrets restent locaux.
- Une pièce et ses écritures forment une unité de conflit. Le plan comptable est comparé en bloc. Les suppressions sont versionnées. Les dossiers déjà présents sur deux postes ne sont pas rapprochés automatiquement. Démarrer avec des postes destinataires vierges pour éviter les doublons. Ne pas importer la même facture séparément sur plusieurs postes.
- Les documents en cours de lecture ne sont pas envoyés. Recevoir une pièce terminée ne déclenche pas de nouvel appel IA. Ce pilote ne change ni le quota ni la facturation IA. Un enregistrement de plus de 30 Mio après encodage interrompt le transfert du dossier. Contrôler le message sur le poste récepteur. Prévoir de la place pour le journal de versions et les pièces.
- Le retrait coupe le partage avec le poste administrateur. Chaque pair doit le recontacter pour actualiser ses autorisations. Une machine hors ligne garde sa copie. Le retrait ne l’efface pas. Après restauration, créer de nouveaux liens et vérifier les copies avant de reprendre le travail.
- Sauvegarder chaque base séparément. **Pause** coupe le service P2P sans arrêter EasyCompta. Une modification synchronisée, y compris une suppression, se propage. Une copie sur un autre PC ne remplace pas une sauvegarde.
- Les tests automatisés utilisent des bases PGlite séparées et des connexions TLS en boucle locale. Vérifier sur Windows les profils réseau, le pare-feu, les annonces UDP, l’arrêt brutal et la reprise sur de gros dossiers avant tout déploiement réel.

## Exploitation

Le service est désactivé par défaut. Le menu exige une installation locale et un administrateur connecté sur localhost. Les machines utilisent TCP 47832 avec TLS 1.2 et une clé aléatoire distincte par liaison. UDP 47832 annonce un identifiant de poste. L’installateur limite les règles à Node.js, aux profils privés ou de domaine et au sous-réseau local. Ne pas rediriger ces ports sur Internet. Le rafraîchissement automatique se fait toutes les quinze secondes.

Le journal de modifications est transactionnel. Chaque objet porte un UUID ou une clé de dossier et un vecteur de versions. Chaque lien mémorise son avancement par dossier. Les versions concurrentes sont conservées pour arbitrage. Le journal d’activité récapitule les derniers échanges et décisions.

## Vérification et construction

```sh
npm ci
node --test test/local-sync.test.js
npm test
EC_SYNC_PILOT=1 bash deploy/windows/build.sh
```

La construction nécessite NSIS 3, curl et unzip. La variante pilote inclut un avertissement au lancement de l’installateur.
