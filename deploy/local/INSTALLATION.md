# EasyCompta au cabinet : installation

Avec cette version, toute la comptabilité est installée **sur un ordinateur du cabinet** : l'application, la base de données et les sauvegardes. Rien n'est stocké chez l'éditeur.

Trois services passent quand même par le serveur de l'éditeur (connexion internet nécessaire) :

| Service | Ce qui passe par l'éditeur |
|---|---|
| Lecture IA des documents | Les pages du document, le temps de la lecture. Rien n'est gardé. |
| Scan par téléphone | Les photos envoyées par les téléphones, jusqu'à leur arrivée au cabinet (moins d'une minute quand l'ordinateur est allumé). Elles sont ensuite effacées. |
| Licence | Une vérification toutes les 10 minutes, avec le nom des dossiers et leurs comptes bancaires (pour les proposer sur les téléphones). |

Sans internet, la comptabilité reste utilisable. Les documents attendent simplement la lecture IA.

## 1. Ce qu'il faut

- Un ordinateur qui reste allumé pendant les heures de travail. Il faut Windows 10/11, macOS ou Linux, 8 Go de mémoire et 20 Go libres.
- **Docker Desktop** : https://www.docker.com/products/docker-desktop/
  - Sous Windows, acceptez l'installation de WSL 2 si elle est proposée, puis redémarrez l'ordinateur.
  - Dans Docker Desktop, ouvrez Settings → General et cochez « Start Docker Desktop when you sign in ». EasyCompta redémarre alors tout seul avec l'ordinateur.
- La **clé de licence** envoyée par l'éditeur. C'est un texte qui commence par `EC1.`, ou un fichier `.txt`.

## 2. Installer

1. Décompressez `easycompta-cabinet-x.y.z.zip`, par exemple dans `C:\EasyCompta` ou `Documents/EasyCompta`.
2. Lancez Docker Desktop et attendez qu'il soit prêt.
3. Lancez l'installateur :
   - **Windows** : double-cliquez sur **`Installer EasyCompta.bat`**.
   - **macOS / Linux** : dans un terminal, depuis le dossier, lancez `./installer.sh`.
4. La première installation prend quelques minutes. Le navigateur s'ouvre ensuite sur **http://localhost:8080**. Sous Windows, un raccourci « EasyCompta » est aussi créé sur le bureau.
5. Créez le compte du cabinet (le premier compte est administrateur).
6. Ouvrez le menu **🔑 Licence**, collez la clé (ou ouvrez le fichier licence), puis cliquez sur **Enregistrer la licence**.

Sans licence valide, tout reste consultable et exportable, mais rien ne peut être modifié.

## 3. Les autres postes du cabinet

Les autres ordinateurs du même réseau ouvrent `http://NOM-DU-PC:8080` ou `http://ADRESSE-IP:8080` (par exemple `http://192.168.1.20:8080`).

- Sous Windows, autorisez le port 8080 dans le pare-feu si Windows le demande.
- Chaque collaborateur a son propre compte : menu **Mon cabinet** → inviter.

## 4. Scanner avec le téléphone

1. Menu **Connecter mon téléphone** → **Afficher le QR code de connexion**.
2. Visez le code avec l'appareil photo du téléphone.
3. Ajoutez la page à l'écran d'accueil pour l'avoir comme une application.

Le téléphone reste connecté et fonctionne partout : au cabinet, à la maison, chez le client, en 4G. Les documents arrivent dans **Documents** et l'IA les lit.

Un QR code connecte **un** téléphone : générez-en un par téléphone. Pour retirer un téléphone (perdu, collaborateur parti), utilisez **Déconnecter** dans la liste des téléphones connectés.

## 5. Sauvegardes

- Une sauvegarde complète est faite **chaque jour** dans le dossier `sauvegardes` (fichiers `easycompta-AAAA-MM-JJ.dump`), et les 30 derniers jours sont gardés.
- **Copiez régulièrement ce dossier ailleurs** : disque externe, clé USB ou cloud du cabinet. Une sauvegarde restée sur le même ordinateur ne protège pas contre une panne de disque ou un vol.

Pour restaurer une sauvegarde, par exemple sur un nouvel ordinateur après l'installation, lancez depuis le dossier d'EasyCompta :

```
docker compose stop app
docker compose exec -T db pg_restore -U easycompta -d easycompta --clean --if-exists < sauvegardes/easycompta-AAAA-MM-JJ.dump
docker compose start app
```

## 6. Mettre à jour

L'éditeur envoie un nouveau fichier zip :

1. Décompressez-le **dans le même dossier**, en remplaçant les fichiers. Le fichier `.env` et le dossier `sauvegardes` ne sont pas dans le zip : ils sont gardés.
2. Relancez l'installateur.

Les données ne sont pas touchées.

## 7. Licence

- La licence a une date de fin, affichée dans le menu **🔑 Licence**. Un bandeau prévient 30 jours avant.
- Le **renouvellement est automatique** : quand l'éditeur prolonge la licence, la nouvelle clé arrive toute seule, pourvu que l'ordinateur soit connecté à internet.

## 8. En cas de souci

| Problème | Solution |
|---|---|
| La page ne s'ouvre pas | Vérifiez que Docker Desktop est lancé, puis relancez l'installateur. |
| Documents « En attente » | Vérifiez la connexion internet et la licence (menu Licence). |
| Le téléphone n'envoie plus | Générez un nouveau QR code et scannez-le. |
| Voir le journal technique | Depuis le dossier, lancez `docker compose logs --tail 100 app`. |
| Changer le port 8080 | Modifiez `EC_PORT=` dans `.env`, puis relancez l'installateur. |
