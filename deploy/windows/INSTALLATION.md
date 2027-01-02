# EasyCompta au cabinet — installation sous Windows

Un seul fichier : **EasyCompta-Setup-1.0.44.exe**. Il contient tout le nécessaire : le programme, Node.js et la base de données. Il n'y a rien d'autre à installer (pas de Docker, pas de PostgreSQL).

## Avant de commencer

- Un ordinateur sous **Windows 10 ou 11, 64 bits**. Il doit rester allumé pendant la journée, car les autres postes du cabinet passent par lui.
- La **clé de licence** reçue de l'éditeur. Elle commence par `EC1.` et peut être un texte ou un fichier `.txt`.
- Une **connexion internet** pendant l'installation, pour activer la clé.

> **Une clé ne s'active qu'une seule fois, sur un seul ordinateur.** Pour changer d'ordinateur (panne, nouveau PC), demandez à l'éditeur de libérer la clé, puis réinstallez.

## Installation

1. Double-cliquez sur **EasyCompta-Setup-1.0.44.exe** et acceptez la demande d'autorisation de Windows.
2. **Dossier d'installation** : vous pouvez laisser la valeur proposée.
3. **Dossier de vos clients** : un seul dossier à choisir avec **Parcourir…**. EasyCompta y crée un dossier par client, tenu à jour tout seul, et y fait la sauvegarde complète de chaque jour. Choisissez de préférence un disque externe, une clé USB ou un dossier synchronisé (OneDrive, Google Drive…).
   - La base de travail d'EasyCompta reste sur le PC, dans `C:\EasyCompta\Donnees` (ou dans le dossier déjà utilisé, pour une mise à jour).
4. **Clé de licence** : collez la clé ou cliquez sur **Ouvrir le fichier licence…**, puis cliquez sur **Suivant**. La clé est vérifiée et activée pour cet ordinateur.
   - « déjà activée sur un autre ordinateur » : la clé a déjà servi ailleurs. Contactez l'éditeur.
   - « pas de connexion » : vérifiez internet, puis cliquez à nouveau sur **Suivant**.
5. À la fin, cochez **Ouvrir EasyCompta maintenant**. Connectez-vous avec l'**email et le mot de passe du fichier licence** : c'est le compte administrateur du cabinet. Changez ensuite ce mot de passe (**🔑 Mon mot de passe**, en bas du menu).

L'installation ajoute :

- l'icône **EasyCompta** sur le bureau et dans le menu Démarrer, avec aussi **Arrêter EasyCompta**, **Mot de passe administrateur oublié** et **Désinstaller** ;
- le démarrage automatique d'EasyCompta avec Windows ;
- une règle du pare-feu pour que les autres postes du réseau du cabinet puissent y accéder.

## Comptes des collaborateurs

Il n'y a pas d'inscription libre. L'administrateur crée les comptes dans **🏢 Mon cabinet** (dernière ligne du menu, visible par les administrateurs seulement) :

- **Créer le compte d'un collaborateur** : nom, email et mot de passe. EasyCompta affiche un lien à copier et à lui envoyer (`http://NOM-DU-PC:8080/connexion…`), avec son mot de passe ;
- **Affectation des dossiers** : pour chaque collaborateur et chaque dossier, lecture et modification, lecture seule ou non visible. Un nouveau collaborateur ne voit aucun dossier tant que l'administrateur ne lui en affecte pas.

Le nombre de comptes est limité par la licence (administrateur compris). Pour en ajouter, contactez l'éditeur : la nouvelle limite arrive toute seule dans EasyCompta, en moins de 10 minutes si internet est disponible.

## Les autres postes du cabinet

Sur les autres ordinateurs, il n'y a rien à installer. Ouvrez le navigateur à l'adresse `http://NOM-DU-PC:8080`. Cette adresse est affichée à la fin de l'installation (NOM-DU-PC est le nom de l'ordinateur où EasyCompta est installé).

Le scan des factures par téléphone fonctionne même hors du cabinet, grâce au relais de l'éditeur. Il se fait avec le QR code de la page **Scan**.

## Sauvegardes

- Une sauvegarde automatique est faite chaque jour, pendant une pause dans la saisie. Les 60 derniers jours sont gardés.
- Le menu **💾 Sauvegardes** permet de :
  - changer de dossier ;
  - faire une sauvegarde tout de suite ;
  - télécharger une sauvegarde ;
  - **restaurer** une sauvegarde (une copie de l'état actuel est faite avant).
- Dans le même dossier, **Clients** contient un dossier par client, à ouvrir sans EasyCompta : balance, grand livre avec lettrage et écritures en Excel, états financiers et déclarations en PDF, et les documents. Chaque modification y est reportée automatiquement, sans ralentir EasyCompta. Ce dossier ne sert pas à restaurer : seuls les fichiers `.tar.gz` le permettent.
- Copiez de temps en temps une sauvegarde hors du cabinet.

## Mise à jour

Quand une nouvelle version sort, EasyCompta l'annonce à l'administrateur par une fenêtre et un bandeau en haut des pages.

À partir de la version 1.0.34, tout se fait depuis EasyCompta : cliquez sur **Installer** et continuez à travailler. EasyCompta télécharge la nouvelle version, vérifie qu'elle vient bien de l'éditeur, fait une sauvegarde et l'installe en arrière-plan. Il redémarre à la fin (une à deux minutes), puis un message annonce que la mise à jour est terminée.

Windows peut demander une autorisation sur l'ordinateur où EasyCompta est installé : cliquez **Oui** (« Éditeur inconnu » est normal ; si la fenêtre n'apparaît pas, cliquez sur le bouclier qui clignote dans la barre des tâches). C'est toujours le cas en partant de la 1.0.34. Ensuite, la tâche Windows « EasyCompta Mise a jour », créée par l'installateur, s'en charge sans rien demander. Elle n'existe que si EasyCompta est installé dans `Program Files`, et ne lance que les installateurs signés par l'éditeur.

Les dossiers, la licence et les comptes sont gardés. Les collaborateurs voient le bandeau, mais seul un administrateur peut lancer la mise à jour.

**À la main** (versions 1.0.33 et avant, ou en cas de problème) : téléchargez l'installateur (https://easycompta-production.up.railway.app/telecharger), puis lancez-le sur l'ordinateur où EasyCompta est installé. Laissez le champ de la clé vide.

## Désinstallation

Utilisez **Paramètres Windows › Applications › EasyCompta › Désinstaller**. Windows demande si la comptabilité doit être supprimée : la réponse par défaut est **Non**, et les données sont alors gardées. Les sauvegardes ne sont jamais supprimées.

## En cas de problème

- **Mot de passe oublié** : un administrateur peut créer un lien pour un collaborateur (**🏢 Mon cabinet** → **🔑 Mot de passe**). Si l'administrateur a lui-même oublié le sien : sur l'ordinateur où EasyCompta est installé, ouvrez **menu Démarrer › EasyCompta › Mot de passe administrateur oublié**, choisissez le compte, puis tapez le nouveau mot de passe. Ce raccourci ne fonctionne que sur cet ordinateur.
- **EasyCompta ne s'ouvre pas** : lancez **Arrêter EasyCompta**, puis l'icône **EasyCompta**.
- **Journal du programme** : `<dossier des données>\journaux\easycompta.log`. C'est le fichier à envoyer à l'éditeur en cas de souci.
- **Port 8080 déjà utilisé** : changez le port dans `C:\Program Files\EasyCompta\config.json`, puis relancez EasyCompta.
