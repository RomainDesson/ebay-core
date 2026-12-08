# Exploitation

Les sections générales valent pour tout hébergement ; la procédure du VPS (sandbox) est dans [« VPS : Hetzner + Tailscale »](#vps--hetzner--tailscale). Variables : [.env.example](.env.example) ; image : section « Image Docker » du [README](README.md).

## Une seule instance

Ne lancer **qu'une instance** de l'application (pas de réplicas, pas de déploiement bleu/vert qui chevauche) :

- les compteurs de limite de débit sont en mémoire, par processus : N instances = N fois la limite ;
- le verrou de refresh des tokens est en mémoire : deux instances pourraient rafraîchir le même compte en même temps, et eBay invalide l'ancien refresh token → compte `NEEDS_REAUTH`.

La clé de la gateway étant unique, sa limite (`RATE_LIMIT_MAX`) est partagée par tous les clients qui l'utilisent. Un redéploiement coupe l'instance quelques secondes : les compteurs repartent de zéro, rien n'est perdu côté données.

## Stockage des tokens

- Le **refresh token** (longue durée) est chiffré en base (AES-256-GCM, clé `TOKEN_ENCRYPTION_KEY`, lié à son compte) : une copie de la base sans la clé est inutilisable.
- L'**access token** (durée de vie d'environ 2 h) est stocké tel quel : il expire seul et sert de repère aux écritures conditionnelles du refresh.
- Les identifiants de l'application eBay et les autres secrets ne sont jamais en base : variables d'environnement seulement.
- Aucun token ni secret dans les logs ni dans les réponses de l'API.

## Sauvegarde et restauration

À sauvegarder : la base Postgres **et** `TOKEN_ENCRYPTION_KEY`, dans un lieu différent (gestionnaire de secrets). Sans la clé, la sauvegarde ne donne que des comptes à reconnecter. Sur le VPS, les sauvegardes sont aussi copiées, chiffrées, sur une Storage Box (voir « Copie hors serveur »).

```bash
# sauvegarde (format custom, restaurable table par table)
pg_dump --format=custom --file=ebay_core.dump "$DATABASE_URL"

# restauration dans une base vide, application arrêtée
pg_restore --clean --if-exists --no-owner --dbname="$DATABASE_URL" ebay_core.dump
```

Avec Docker Compose (depuis le dossier du compose ; `--env-file` est requis, le compose lit `POSTGRES_PASSWORD`, et `-T` évite qu'un TTY altère le flux) :

```bash
C="docker compose --env-file .env.production -f compose.example.yml"
$C exec -T postgres pg_dump -U ebay -d ebay_core --format=custom > ebay_core.dump

# restauration : application arrêtée (`$C stop app`), puis redémarrée
$C exec -T postgres pg_restore -U ebay -d ebay_core --clean --if-exists --no-owner < ebay_core.dump
```

Après une restauration, redémarrer l'application (les migrations s'appliquent au démarrage), puis vérifier `GET /accounts`. Une sauvegarde plus ancienne contient des tokens périmés : un refresh token reste valable tant qu'il n'a pas été remplacé ; sinon le compte passe en `NEEDS_REAUTH` et se reconnecte via `POST /accounts/:id/reauth`. Tester la restauration sur une base jetable avant d'en avoir besoin.

## Rotation des secrets

Chaque changement demande un redémarrage de l'application.

| Secret | Effet | Procédure |
|---|---|---|
| `GATEWAY_API_KEY` | Les clients ayant l'ancienne clé reçoivent 401 | Générer (`openssl rand -base64 32`), changer la variable, redémarrer, donner la nouvelle clé aux clients |
| `OAUTH_STATE_SECRET` | Les connexions eBay en cours (ouvertes depuis moins de 15 min) échouent ; les comptes connectés ne sont pas touchés | Changer, redémarrer, relancer les connexions en cours |
| `TOKEN_ENCRYPTION_KEY` | Tous les refresh tokens deviennent illisibles : chaque compte répond `EBAY_AUTH_REQUIRED` | Changer, redémarrer, puis reconnecter **chaque compte** (`POST /accounts/:id/reauth`). Les anciennes sauvegardes ne se déchiffrent qu'avec l'ancienne clé : la conserver tant qu'elles servent |
| `EBAY_CERT_ID` (et App ID, Dev ID) | Les appels eBay échouent tant que la variable n'est pas à jour ; les tokens des comptes restent valables s'il s'agit de la même application | Régénérer le keyset sur le portail développeur eBay, changer la variable, redémarrer |

Rotation suite à une fuite : changer d'abord `GATEWAY_API_KEY`, puis les autres selon ce qui a fuité ; si une base ou une sauvegarde a fuité avec la clé de chiffrement, changer aussi `TOKEN_ENCRYPTION_KEY` et révoquer les consentements côté eBay.

## Variables obligatoires

`EBAY_SANDBOX`, `EBAY_APP_ID`, `EBAY_CERT_ID`, `EBAY_DEV_ID`, `EBAY_RUNAME`, `GATEWAY_API_KEY` (32 caractères minimum), `DATABASE_URL`, `TOKEN_ENCRYPTION_KEY` (32 octets en base64), `OAUTH_STATE_SECRET` (32 caractères minimum). Une variable manquante ou invalide arrête le démarrage avec la liste des problèmes. Optionnelles : `PORT`, `EBAY_MARKETPLACE_ID`, `TRUST_PROXY`, `LOG_LEVEL`, `RATE_LIMIT_*`, `CORS_ORIGINS`.

## Healthcheck

`GET /health` (ou `HEAD`) répond `200 {"status":"ok"}`, sans clé et sans donnée ; il ne teste pas la base. L'image Docker l'utilise pour son `HEALTHCHECK`. À brancher aussi sur la sonde de l'hébergeur.

## Logs

JSON sur stdout (pino), une ligne par requête : méthode, chemin sans query string, status, durée. Jamais d'en-tête, de corps ni de token. Les erreurs 5xx portent une erreur sérialisée sans secret. Niveau : `LOG_LEVEL` (défaut `info`). Ne pas définir `DEBUG`. Derrière un proxy, régler `TRUST_PROXY` (nombre de proxys), sinon la limite par IP voit l'IP du proxy.

## Avant la mise en ligne

- [ ] Une seule instance, port publié sur le proxy seulement (le compose d'exemple écoute sur `127.0.0.1`), HTTPS devant.
- [ ] `EBAY_SANDBOX=false` seulement une fois la recette sandbox faite ; `DEBUG` non défini.
- [ ] `TRUST_PROXY` réglé selon le nombre de proxys.
- [ ] Secrets générés, jamais commités ; `TOKEN_ENCRYPTION_KEY` conservée à part.
- [ ] Sauvegarde automatique de la base et restauration testée.
- [ ] Sonde sur `/health`, logs collectés.
- [ ] `npm run test:smoke` avec `SMOKE_URL` et `SMOKE_API_KEY` (lecture seule) contre l'instance déployée.

## VPS : Hetzner + Tailscale

Instance sandbox : VPS Ubuntu 24.04 (1 vCPU, 1 Go de RAM), volume de données monté sur `/mnt/ebay-core`, HTTPS par Tailscale, sans domaine. Fichiers : [deploy/vps/](deploy/vps/). Les commandes se lancent sur le serveur. `<hote>` = nom Tailscale complet de la machine (`machine.tailnet.ts.net`) : ne jamais l'écrire dans une issue, une PR ou un commit.

### Ce qui est exposé

| Port | Mode | Chemins | Joignable depuis |
|---|---|---|---|
| 443 | `tailscale funnel` | `/auth/ebay/callback` seulement (le reste : 404 de Tailscale) | Internet (retour d'eBay) |
| 8443 | `tailscale serve` | toute l'API | le tailnet seulement |

Funnel s'active **par port**, pas par chemin : tout chemin monté sur le port 443 devient public. N'y monter que le callback ; l'API va sur 8443. La gateway écoute sur `127.0.0.1:3000` (jamais publiée sur l'IP du serveur) ; Postgres n'est pas publié. `tailscaled` est le seul proxy : il remplace `X-Forwarded-For` par l'IP du client, d'où `TRUST_PROXY=1` (fixé dans le compose). Pas de port 80 : HTTP est fermé. Le certificat est celui de Tailscale (Let's Encrypt) : le nom de la machine figure dans les journaux publics de certificats.

### Image

La CI publie l'image sur GHCR à chaque push sur `main`, une fois tous les jobs verts : `ghcr.io/romaindesson/ebay-core:main` et `:<sha du commit>`. Rien n'est construit sur le serveur (1 Go de RAM ne suffit pas). Première publication : passer le paquet en **public** une fois (GitHub > Packages > ebay-core > Package settings), sinon `docker pull` demande une connexion.

### Installation (une fois)

1. **Utilisateur et SSH.** Depuis la console root : créer un utilisateur avec la clé SSH de root, puis interdire root et les mots de passe. Garder la session root ouverte jusqu'à ce qu'une connexion avec le nouvel utilisateur marche.
   ```bash
   adduser --disabled-password --gecos '' deploy && usermod -aG sudo deploy && passwd deploy
   cp -r /root/.ssh /home/deploy/ && chown -R deploy:deploy /home/deploy/.ssh
   printf 'PermitRootLogin no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\n' > /etc/ssh/sshd_config.d/10-hardening.conf
   sshd -t && systemctl restart ssh
   ```
   (Le mot de passe de `deploy` ne sert qu'à `sudo`, jamais à SSH.)
2. **Pare-feu, mises à jour, swap.** Seul SSH entre ; Tailscale n'a besoin d'aucun port entrant.
   ```bash
   sudo ufw default deny incoming && sudo ufw default allow outgoing && sudo ufw allow OpenSSH && sudo ufw enable
   sudo apt update && sudo apt install -y unattended-upgrades && sudo dpkg-reconfigure -plow unattended-upgrades
   sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
   echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
   echo 'vm.swappiness=10' | sudo tee /etc/sysctl.d/99-swappiness.conf && sudo sysctl --system
   ```
3. **Volume de données** sur `/mnt/ebay-core` (`<id>` : `ls /dev/disk/by-id/`). Volume déjà formaté en ext4 par Hetzner ; s'il a été monté automatiquement ailleurs (`/mnt/HC_Volume_<id>`), le démonter et retirer sa ligne de `/etc/fstab`.
   ```bash
   sudo mkdir -p /mnt/ebay-core
   echo '/dev/disk/by-id/scsi-0HC_Volume_<id> /mnt/ebay-core ext4 discard,nofail,defaults 0 0' | sudo tee -a /etc/fstab
   sudo systemctl daemon-reload && sudo mount -a && findmnt /mnt/ebay-core
   sudo mkdir -p /mnt/ebay-core/postgres /mnt/ebay-core/backups
   sudo chown deploy:deploy /mnt/ebay-core/backups && sudo chmod 700 /mnt/ebay-core/backups
   ```
   `backups` appartient à `deploy` : sauvegarde, contrôle et restauration tournent sous `deploy`, sans `sudo` (le service systemd aussi : `User=deploy`). `postgres` est repris par le conteneur. Si le volume n'est pas monté, `postgres` et `backups` n'existent pas : Postgres refuse de démarrer et la sauvegarde échoue, au lieu d'écrire sur le disque système.
4. **Docker** (dépôt officiel), puis l'utilisateur dans le groupe `docker` (équivaut à root : réservé à `deploy`).
   ```bash
   sudo install -m 0755 -d /etc/apt/keyrings
   sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
   echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | sudo tee /etc/apt/sources.list.d/docker.list
   sudo apt update && sudo apt install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
   sudo usermod -aG docker deploy   # puis se reconnecter
   ```
5. **Tailscale.** `sudo tailscale up` affiche un lien : l'ouvrir et approuver la machine dans son tailnet. Dans la console d'administration Tailscale : activer les certificats HTTPS (DNS) et autoriser Funnel pour cette machine (attribut `funnel` dans la politique d'accès ; la commande `funnel` donne le lien si ce n'est pas fait).
   ```bash
   curl -fsSL https://tailscale.com/install.sh | sh
   sudo tailscale up
   ```
6. **Fichiers de déploiement** dans `/opt/ebay-core`.
   ```bash
   sudo mkdir -p /opt/ebay-core && sudo chown deploy:deploy /opt/ebay-core && cd /opt/ebay-core
   for f in compose.yaml backup.sh offsite.sh restore-check.sh deploy.sh ebay-core-backup.service ebay-core-backup.timer; do
     curl -fsSLO "https://raw.githubusercontent.com/RomainDesson/ebay-core/main/deploy/vps/$f"
   done
   chmod +x backup.sh offsite.sh restore-check.sh deploy.sh
   ```
7. **`.env.production`** (`chmod 600`). Les secrets sont générés sur le serveur, jamais affichés, et **différents** de ceux du poste de dev. Puis compléter avec un éditeur : `EBAY_APP_ID`, `EBAY_CERT_ID`, `EBAY_DEV_ID`, `EBAY_RUNAME` (clés **sandbox**), `EBAY_MARKETPLACE_ID` si besoin. Pas de `DATABASE_URL` (construite par le compose) ni de `DEBUG`.
   ```bash
   cd /opt/ebay-core && umask 077
   { echo EBAY_SANDBOX=true
     echo "GATEWAY_API_KEY=$(openssl rand -base64 32)"
     echo "TOKEN_ENCRYPTION_KEY=$(openssl rand -base64 32)"
     echo "OAUTH_STATE_SECRET=$(openssl rand -base64 32)"
     echo "POSTGRES_PASSWORD=$(openssl rand -hex 24)"
   } > .env.production
   nano .env.production
   ```
   Copier `TOKEN_ENCRYPTION_KEY` et `GATEWAY_API_KEY` dans le gestionnaire de mots de passe (voir « Sauvegarde et restauration »).
8. **Démarrer et vérifier en local.**
   ```bash
   cd /opt/ebay-core && C="docker compose --env-file .env.production"
   $C pull && $C up -d --wait && curl -s 127.0.0.1:3000/health
   ```
9. **Exposer par Tailscale** (voir « Ce qui est exposé »).
   ```bash
   sudo tailscale serve --bg --https=8443 http://127.0.0.1:3000
   sudo tailscale funnel --bg --set-path /auth/ebay/callback http://127.0.0.1:3000/auth/ebay/callback
   tailscale funnel status
   ```

   **Ne jamais lancer `tailscale funnel` sur le port 8443** (ni monter `/` sur le 443) : l'API entière deviendrait publique, protégée par la seule clé. `tailscale funnel status` doit montrer le port 443 avec le seul chemin `/auth/ebay/callback` en Funnel, et le 8443 en tailnet seulement.

   **Contrôles à faire sur le serveur réel** (non couverts par la CI) :
   - Funnel, depuis Internet (hors tailnet, ex. téléphone en 4G) : `https://<hote>/auth/ebay/callback` répond la page d'erreur de la gateway (pas de `state`) ; `https://<hote>/health`, `https://<hote>/accounts` et `https://<hote>/` répondent 404 (page de Tailscale, pas de la gateway) ; `https://<hote>:8443/health` ne répond pas.
   - `TRUST_PROXY=1` : depuis le téléphone (hors tailnet), ouvrir `https://<hote>/auth/ebay/callback` plus de 20 fois (`RATE_LIMIT_PUBLIC_MAX`) jusqu'à recevoir 429. Puis, depuis le poste de dev (tailnet), `https://<hote>:8443/auth/ebay/callback` répond encore la page d'erreur, pas 429 : la limite voit bien deux IP différentes. Si les deux répondent 429, la gateway ne voit que l'IP du proxy : revoir `TRUST_PROXY`. Attendre 15 min (fenêtre de la limite) avant la suite.

   Depuis le tailnet : `https://<hote>:8443/health` → 200, et le test de fumée en lecture seule depuis le poste de dev :
   ```bash
   SMOKE_URL=https://<hote>:8443 SMOKE_API_KEY=<clé> npm run test:smoke
   ```
   RuName sandbox (portail eBay Developer > User Tokens) : URL d'acceptation `https://<hote>/auth/ebay/callback`.
10. **Sauvegardes planifiées** (chaque nuit, 14 dernières gardées sur le volume, pour chaque base). Le service lance `backup.sh` puis `offsite.sh` : faire d'abord « Copie hors serveur », sinon le service échoue sur `offsite.sh` (la sauvegarde locale est faite quand même).
    ```bash
    sudo cp /opt/ebay-core/ebay-core-backup.{service,timer} /etc/systemd/system/
    sudo systemctl daemon-reload && sudo systemctl enable --now ebay-core-backup.timer
    sudo systemctl start ebay-core-backup.service && sudo journalctl -u ebay-core-backup -n 5
    ls -l /mnt/ebay-core/backups      # dump au nom de deploy, mode 600
    /opt/ebay-core/backup.sh          # à la main, sans sudo
    /opt/ebay-core/restore-check.sh   # restaure la dernière sauvegarde de chaque base dans une base jetable, puis la supprime
    ```

### Exploitation courante

Depuis `/opt/ebay-core`, avec `C="docker compose --env-file .env.production"`.

- **Mettre à jour** : automatique après chaque merge sur `main` (voir « Déploiement automatique »). À la main, une version précise : `./deploy.sh <sha du commit>` (sauvegarde, `pull`, `up -d --wait`, contrôle de `/health`, nettoyage des images ; retour à la version précédente si l'un échoue). Les migrations s'appliquent au démarrage.
- **Revenir à une version** : `./deploy.sh <sha du commit>`. La version en place est la ligne `EBAY_CORE_TAG=<sha>` de `.env.production`, écrite par `deploy.sh` (sans cette ligne : `main`) ; `$C up -d` la relit. Un tag peut être repoussé ; un digest, non. En production (#38), épingler l'image par digest : relever `docker image inspect --format '{{index .RepoDigests 0}}' ghcr.io/romaindesson/ebay-core:<sha>` puis mettre `EBAY_CORE_TAG=<sha>@sha256:<digest>` (Docker utilise alors le digest et ignore le tag). Les migrations ne se défont pas : si la version cible est antérieure à une migration, restaurer la sauvegarde faite avant la mise à jour.
- **Mettre à jour les fichiers de `deploy/vps/`** : les retélécharger comme à l'étape 6 (et recopier les unités systemd si elles ont changé).
- **Logs** : `$C logs -f app` (JSON, 3 × 10 Mo gardés par conteneur). Ils disparaissent avec le conteneur : une mise à jour ou un `up --force-recreate` repart de zéro ; un simple `restart` les garde. Sauvegardes : `systemctl list-timers ebay-core-backup.timer` et `sudo journalctl -u ebay-core-backup`.
- **Restaurer en place** : `$C stop app`, puis `$C exec -T postgres pg_restore -U ebay -d ebay_core --clean --if-exists --no-owner < /mnt/ebay-core/backups/<fichier>.dump`, puis `$C up -d --wait` et vérifier `GET /accounts`. Toujours `./restore-check.sh <fichier>` d'abord.
- **Limites mémoire** : app 384 Mo (tas Node 192 Mo), Postgres 256 Mo (`shared_buffers` 64 Mo, 20 connexions), 2 Go de swap. `docker stats --no-stream` pour surveiller.
- Les sauvegardes locales sont sur le même volume que la base : elles protègent d'une erreur ou d'une corruption, pas de la perte du serveur. Pour ça : la copie sur la Storage Box (section suivante).

### Copie hors serveur (Storage Box)

Chaque nuit, le service `ebay-core-backup` lance `backup.sh`, puis `offsite.sh`. `offsite.sh` chiffre la dernière sauvegarde locale de chaque base avec [`age`](https://age-encryption.org) et les envoie par SFTP sur une Hetzner Storage Box (UE).
- **Chiffrées avant l'envoi**, avec une clé publique. La clé privée n'est jamais sur le VPS : une fuite de la Storage Box ou du VPS ne donne pas les bases.
- **Seulement la plus récente** : pour chaque base, la dernière sauvegarde locale, si elle est plus récente que la dernière déjà envoyée. Les autres sauvegardes locales ne partent jamais : 30 places distantes = 30 nuits, même avec plusieurs déploiements par jour. Rien de neuf : rien d'envoyé.
- **Rétention** : les 30 dernières de chaque base sur la Storage Box (`REMOTE_KEEP`), 14 sur le VPS (`BACKUP_KEEP`).
- **Échec d'envoi** : `offsite.sh` sort en erreur, le service passe en échec (`systemctl --failed`, `sudo journalctl -u ebay-core-backup`). La sauvegarde locale est déjà écrite ; rien n'est supprimé, ni sur le VPS ni sur la Storage Box. L'envoi suivant envoie la plus récente du moment.
- **`deploy.sh` ne fait qu'une sauvegarde locale.** Un déploiement n'attend jamais la Storage Box et n'échoue pas à cause d'elle. Une sauvegarde d'avant déploiement ne part sur la Storage Box que si c'est encore la plus récente de sa base à l'envoi de la nuit ; en pratique, c'est celle de la nuit qui part.

À garder **hors du VPS**, dans le gestionnaire de mots de passe et une copie hors ligne : la clé privée `age`, le mot de passe du sous-compte de la Storage Box, et le `TOKEN_ENCRYPTION_KEY` **de chaque instance**. Sans la clé `age`, les copies de la Storage Box sont illisibles. Sans `TOKEN_ENCRYPTION_KEY`, une base restaurée ne donne que des comptes à reconnecter.

Dans ce qui suit, `<sous-compte>` = identifiant du sous-compte (`uNNNNNN-subN`) et `<hote-box>` = son nom d'hôte (`<sous-compte>.your-storagebox.de`). Ne jamais les écrire dans une issue, une PR ou un commit.

#### 1. Commander la Storage Box

1. Console Hetzner > Storage Box > commander la plus petite offre (BX11 suffit : les sauvegardes font quelques Mo), dans un emplacement de l'UE (Falkenstein, Nuremberg ou Helsinki).
2. Réglages du compte principal : **support SSH activé**, **Samba et WebDAV désactivés**, **accessibilité externe désactivée** (le VPS est dans le réseau Hetzner ; si le test de l'étape 4 échoue par délai dépassé, la réactiver).
3. **Snapshots automatiques** sur le compte principal (par exemple chaque jour, 7 gardés). La clé du VPS peut supprimer les fichiers de son sous-compte, pas les snapshots : ils protègent d'un VPS compromis qui effacerait les copies.
4. **Sous-compte** dédié : dossier de base `ebay-core`, **SSH seulement** (pas de Samba ni de WebDAV), pas en lecture seule (il faut écrire). Générer son mot de passe et le garder dans le gestionnaire de mots de passe : il ne sert qu'à installer la clé (étape 2) et à rapatrier une sauvegarde (étape 5).

La clé SSH ne peut pas être restreinte à une commande sur la Storage Box : la limite, c'est le sous-compte (un seul dossier, SSH seulement), plus les snapshots du compte principal.

#### 2. Créer les clés

**Paire de chiffrement**, sur le poste de Romain (jamais sur le VPS) :
```bash
age-keygen -o ebay-core-backup.key     # affiche « Public key: age1… »
```
Ranger `ebay-core-backup.key` dans le gestionnaire de mots de passe et sur un support hors ligne, puis l'effacer du disque. Seule la clé publique `age1…` va sur le VPS.

**Clé SSH dédiée**, sur le VPS, en `deploy` (la clé privée reste sur le VPS : c'est elle qui envoie) :
```bash
ssh-keygen -t ed25519 -N '' -C ebay-core-offsite -f ~/.ssh/storagebox_ed25519
```

**Clé d'hôte de la Storage Box**, vérifiée par `known_hosts` (jamais `StrictHostKeyChecking=no`) :
```bash
cd /opt/ebay-core && ssh-keyscan -p 23 <hote-box> > storagebox_known_hosts
ssh-keygen -lf storagebox_known_hosts
```
Comparer les empreintes avec celles publiées dans la documentation Hetzner de la Storage Box. Si elles diffèrent : s'arrêter.

**Installer la clé publique** sur le sous-compte (demande son mot de passe, une fois) :
```bash
ssh-copy-id -p 23 -s -i ~/.ssh/storagebox_ed25519.pub \
  -o UserKnownHostsFile=/opt/ebay-core/storagebox_known_hosts <sous-compte>@<hote-box>
```

#### 3. Installer sur le VPS

```bash
sudo apt install -y age
cd /opt/ebay-core && curl -fsSLO https://raw.githubusercontent.com/RomainDesson/ebay-core/main/deploy/vps/offsite.sh && chmod +x offsite.sh
umask 077 && nano offsite.env      # puis : chmod 600 offsite.env
```
Contenu de `offsite.env` (refusé s'il est lisible par le groupe ou les autres, ou s'il contient une clé inconnue ; jamais exécuté, seulement lu) :
```bash
STORAGE_BOX_USER=<sous-compte>
STORAGE_BOX_HOST=<hote-box>
# Clé publique de l'étape 2. Un commentaire tient sur sa propre ligne, jamais en fin de valeur.
AGE_RECIPIENT=age1…
# Facultatif (valeurs par défaut) :
# Dossier dans le sous-compte, créé au besoin :
# REMOTE_DIR=ebay-core
# Sauvegardes gardées par base :
# REMOTE_KEEP=30
# SSH_KEY=/home/deploy/.ssh/storagebox_ed25519
# KNOWN_HOSTS=/opt/ebay-core/storagebox_known_hosts
```
Puis recopier les unités systemd (étape 10 de l'installation) : le service lance maintenant `offsite.sh` après `backup.sh`.

#### 4. Tester un envoi

Sur le VPS :
```bash
cd /opt/ebay-core && ./backup.sh && ./offsite.sh     # « offsite ok: N uploaded »
./offsite.sh                                         # rien de neuf : « offsite ok: 0 uploaded »
sudo systemctl start ebay-core-backup.service && systemctl status ebay-core-backup.service --no-pager
```
Puis, sur le poste de Romain, vérifier qu'une copie se déchiffre (étape 5, points 1 et 2, suivis de `pg_restore --list <fichier>.dump | head`) et effacer le fichier déchiffré.

#### 5. Restaurer sur un VPS neuf

Le VPS (ou son volume) est perdu.
1. **Rapatrier**, depuis le poste de Romain, avec le mot de passe du sous-compte :
   ```bash
   sftp -P 23 <sous-compte>@<hote-box>
   sftp> cd ebay-core
   sftp> ls -1
   sftp> get <base>-<date>.dump.age
   ```
   La dernière de chaque base (le nom commence par le nom de la base).
2. **Déchiffrer** sur le poste (la clé privée ne va jamais sur le VPS) :
   ```bash
   age -d -i ebay-core-backup.key -o <base>-<date>.dump <base>-<date>.dump.age
   ```
3. **Réinstaller le VPS** : étapes 1 à 7 de l'installation. Dans le fichier d'environnement, remettre le **même** `TOKEN_ENCRYPTION_KEY` que l'instance perdue (gestionnaire de mots de passe) ; les autres secrets peuvent être neufs (une nouvelle `GATEWAY_API_KEY` impose de la changer chez les clients).
4. **Copier le dump** sur le VPS, puis l'effacer du poste :
   ```bash
   scp <base>-<date>.dump deploy@<hote>:/mnt/ebay-core/backups/
   ssh deploy@<hote> chmod 600 /mnt/ebay-core/backups/<base>-<date>.dump
   ```
5. **Vérifier, puis restaurer**, Postgres seul démarré :
   ```bash
   cd /opt/ebay-core && C="docker compose --env-file .env.production"
   $C up -d --wait postgres
   ./restore-check.sh /mnt/ebay-core/backups/<base>-<date>.dump     # « restore ok: … (accounts: N, tokens: M) »
   $C exec -T postgres pg_restore -U ebay -d <base> --clean --if-exists --no-owner < /mnt/ebay-core/backups/<base>-<date>.dump
   $C up -d --wait && curl -s 127.0.0.1:3000/health
   ```
   Une sauvegarde par base : refaire ces commandes pour chacune, dans sa base.
6. **Reprendre la suite de l'installation** (Tailscale, sauvegardes planifiées), avec une **nouvelle** clé SSH pour la Storage Box (étapes 2 et 3 ; retirer l'ancienne clé de `.ssh/authorized_keys` du sous-compte). Vérifier `GET /accounts`. Un compte dont le refresh token a changé depuis la sauvegarde passe en `NEEDS_REAUTH` : `POST /accounts/:id/reauth`.

`restore-check.sh` refuse un fichier `.age` : une sauvegarde se déchiffre hors du VPS.

### Déploiement automatique

> **Déploiement = merge dans `main`.** Seul un push sur `main` publie et déploie. Les sous-tâches se mergent dans une branche `story/<nom>` (tests seulement, rien n'est déployé) ; la release est la PR `story/<nom>` → `main`. Correctif urgent : `hotfix/…` → `main`. Circuit complet : `CLAUDE.md`, « Workflow Git ».

Après un `publish` réussi sur `main`, le job `deploy` de la CI lance `deploy.sh` sur le VPS avec le SHA du commit. Chemin : le runner rejoint le tailnet comme nœud **éphémère** tagué `tag:ci-deploy`, puis se connecte en SSH avec une clé qui ne peut lancer que `deploy.sh`. Aucun port public de plus.

`deploy.sh` (dans `/opt/ebay-core`) : refuse tout ce qui n'est pas un SHA de 40 caractères hexadécimaux, sauvegarde locale (`backup.sh` ; l'envoi sur la Storage Box attend la nuit, voir « Copie hors serveur »), `pull` de l'image `:<sha>`, `up -d --wait`, contrôle de `/health`, puis supprime les images ebay-core inutilisées. Si `up` ou `/health` échoue, il remet la version d'avant (ligne `EBAY_CORE_TAG` de `.env.production`) et sort en erreur : le job est rouge. Il n'affiche aucun secret.

Délai : `up --wait` est borné (`--wait-timeout`) ; un dépassement est un échec comme un autre. Verrou : `deploy.sh` prend un verrou `flock` (`.deploy.lock`) ; un second déploiement lancé pendant le premier (à la main ou par la CI) échoue tout de suite, sans rien toucher.

**Premier déploiement** : sans ligne `EBAY_CORE_TAG` (ou avec `main`), il n'y a pas de version précédente fiable (l'image `main` locale peut être n'importe laquelle). Si ce déploiement échoue, `deploy.sh` remet `.env.production` tel quel, ne relance rien et sort en erreur (`no previous version`) : déployer alors à la main un SHA connu (`./deploy.sh <sha>`).

**Mises en garde**
- Le retour arrière ne défait pas une migration : si la version en échec a migré la base, restaurer la sauvegarde faite juste avant par `deploy.sh` (« Restaurer en place »).
- **Ne jamais activer Tailscale SSH** (`tailscale up --ssh` / `tailscale set --ssh`) sur le VPS : Tailscale répondrait lui-même sur le port 22 du tailnet, sans `authorized_keys`, et la clé limitée à `deploy.sh` ne s'appliquerait plus.

Tant que l'environnement GitHub `vps-sandbox` n'a aucun secret, le job est ignoré (avertissement, job vert). S'il n'en a qu'une partie, il échoue.

#### Mise en place (une fois)

1. **Politique du tailnet** (Access controls), en premier : le tag doit y exister avant de pouvoir être donné au client OAuth. Le tag n'atteint que le port 22 du VPS. `<ip-tailscale-du-vps>` : `tailscale ip -4` sur le VPS, à n'écrire que dans la console.
   ```jsonc
   "tagOwners": { "tag:ci-deploy": ["autogroup:admin"] },
   "hosts": { "ebay-vps": "<ip-tailscale-du-vps>" },
   "grants": [
     { "src": ["tag:ci-deploy"], "dst": ["ebay-vps"], "ip": ["tcp:22"] }
     // + les règles existantes
   ]
   ```
   **Une règle `"src": ["*"]` donne tout aux tags** : la politique par défaut (`*` → `*`) doit devenir `"src": ["autogroup:member"]`. Sinon le runner atteint tout le tailnet, API (8443) comprise. Vérifier dans l'onglet « Preview rules » de la console : pour `tag:ci-deploy`, seul `ebay-vps:22`.
2. **Client OAuth Tailscale** (console Tailscale > Settings > Trust credentials > OAuth client) : scope **Auth Keys : Write** seulement, tag `tag:ci-deploy`. Noter l'id et le secret (affiché une seule fois).
3. **Clé SSH de déploiement**, générée sur le VPS (la clé privée ne sert qu'au secret GitHub, puis est effacée) :
   ```bash
   cd ~ && ssh-keygen -t ed25519 -N '' -C ebay-core-ci-deploy -f ci-deploy
   echo "restrict,from=\"100.64.0.0/10,fd7a:115c:a1e0::/48\",command=\"/opt/ebay-core/deploy.sh\",no-pty,no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-user-rc $(cat ci-deploy.pub)" >> ~/.ssh/authorized_keys
   ssh -i ci-deploy -o IdentitiesOnly=yes deploy@<hote> id   # doit être refusé par deploy.sh, sans rien lancer
   cat ci-deploy        # à copier dans le secret VPS_SSH_KEY, puis :
   rm ci-deploy ci-deploy.pub
   ```
   `restrict` (OpenSSH ≥ 7.2 ; Ubuntu 24.04 a la 9.6) coupe tout ce qui n'est pas réautorisé, y compris les options ajoutées par les futures versions ; la liste `no-*` le redit pour la lecture. `from=` : la clé n'est acceptée que depuis une adresse du tailnet. `command=` : quoi que demande le client, sshd lance `deploy.sh` (la commande demandée arrive dans `SSH_ORIGINAL_COMMAND`) ; pas de shell, de `scp`, de tunnel.
4. **Clé d'hôte du VPS** pour `known_hosts` (vérifiée par le job, jamais ignorée) :
   ```bash
   echo "<hote> $(cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub)"
   ```
5. **Environnement GitHub** (Settings > Environments > New environment `vps-sandbox`, branche `main` seulement), avec ses secrets :

   | Secret | Valeur |
   |---|---|
   | `TS_OAUTH_CLIENT_ID` / `TS_OAUTH_SECRET` | client OAuth de l'étape 1 |
   | `VPS_HOST` | `<hote>` (nom MagicDNS complet) |
   | `VPS_SSH_KEY` | clé privée de l'étape 3 |
   | `VPS_KNOWN_HOSTS` | ligne de l'étape 4 |
6. **Premier déploiement** : relancer le job `deploy` du dernier run de `main` (ou fusionner un petit commit). Puis `https://<hote>:8443/health` → 200, et sur le VPS `grep EBAY_CORE_TAG /opt/ebay-core/.env.production` = SHA du commit.

#### Rotation des secrets

- **Clé SSH** : refaire l'étape 3, mettre à jour `VPS_SSH_KEY`, puis retirer l'ancienne ligne `ebay-core-ci-deploy` de `~/.ssh/authorized_keys`.
- **Client OAuth Tailscale** : en créer un nouveau (étape 1), mettre à jour les deux secrets, puis révoquer l'ancien dans la console.
- **Clé d'hôte** (VPS réinstallé) : refaire l'étape 4 et mettre à jour `VPS_KNOWN_HOSTS`.

#### Désactivation d'urgence

Une seule de ces actions suffit :
- **Révoquer la clé SSH** : retirer sa ligne de `~/.ssh/authorized_keys` sur le VPS (effet immédiat).
- **Couper l'accès réseau** : retirer la règle `tag:ci-deploy` de la politique du tailnet, ou révoquer le client OAuth.
- **Bloquer le job** : dans l'environnement `vps-sandbox`, ajouter un relecteur obligatoire (chaque déploiement attend une approbation), ou supprimer ses secrets (job ignoré).

Ensuite, déployer à la main une version connue : `./deploy.sh <sha>`.
