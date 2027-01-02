# Exploitation

Les sections générales valent pour tout hébergement ; la procédure du VPS (instances sandbox et production) est dans [« VPS : Hetzner + Tailscale »](#vps--hetzner--tailscale). Variables : [.env.example](.env.example) ; image : section « Image Docker » du [README](README.md).

## Une seule instance par environnement

Ne lancer **qu'une instance** de l'application par environnement eBay (pas de réplicas, pas de déploiement bleu/vert qui chevauche). Sandbox et production sont deux instances distinctes, chacune avec sa base, ses secrets et sa clé : elles ne partagent ni comptes ni tokens. Pour une même base :

- les compteurs de limite de débit sont en mémoire, par processus : N instances = N fois la limite ;
- le verrou de refresh des tokens est en mémoire : deux instances pourraient rafraîchir le même compte en même temps, et eBay invalide l'ancien refresh token → compte `NEEDS_REAUTH`.

Chaque clé a son propre compteur : sa limite (`RATE_LIMIT_MAX`) est partagée par tous les clients qui utilisent cette clé. Une clé à périmètres peut avoir une limite à elle (`rateLimitMax` dans son objet de `GATEWAY_SCOPED_KEYS`, requêtes par fenêtre `RATE_LIMIT_WINDOW_MS`) ; la clé principale et la clé en lecture seule gardent `RATE_LIMIT_MAX`. Un redéploiement coupe l'instance quelques secondes : les compteurs repartent de zéro, rien n'est perdu côté données.

## Stockage des tokens

- Le **refresh token** (longue durée) est chiffré en base (AES-256-GCM, clé `TOKEN_ENCRYPTION_KEY`, lié à son compte) : une copie de la base sans la clé est inutilisable.
- L'**access token** (durée de vie d'environ 2 h) est stocké tel quel : il expire seul et sert de repère aux écritures conditionnelles du refresh.
- Les identifiants de l'application eBay et les autres secrets ne sont jamais en base : variables d'environnement seulement.
- Aucun token ni secret dans les logs ni dans les réponses de l'API.
- La table `IdempotencyKey` (clés d'idempotence des écritures, 24 h) ne contient ni token ni réponse : clé, route, empreinte du corps, état et dates. Elle est dans les sauvegardes avec le reste de la base ; ses lignes expirent seules (supprimées à la réservation suivante), elle reste petite.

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
| `GATEWAY_READONLY_API_KEY` | Les clients ayant l'ancienne clé en lecture seule reçoivent 401 ; la clé principale n'est pas touchée | Générer (`openssl rand -base64 32`, différente de `GATEWAY_API_KEY`), changer la variable, redémarrer, donner la nouvelle clé au client en lecture seule (ex. variable d'environnement de l'app de facturation sur Vercel). La retirer (variable vide ou absente) coupe tout accès en lecture seule |
| `GATEWAY_SCOPED_KEYS` (une clé à périmètres) | Le client de cette clé reçoit 401 ; les autres clés ne sont pas touchées | Voir « Clé à périmètres et URL de retour » : nouvelle clé générée sur le poste, nouvelle empreinte à la place de l'ancienne, recréer le conteneur, donner la clé au client. Client conteneurisé du serveur : « Changer la clé d'un client » (« Réseau des clients ») |
| `OAUTH_STATE_SECRET` | Les connexions eBay en cours (ouvertes depuis moins de 15 min) échouent ; les comptes connectés ne sont pas touchés | Changer, redémarrer, relancer les connexions en cours |
| `TOKEN_ENCRYPTION_KEY` | Tous les refresh tokens deviennent illisibles : chaque compte répond `EBAY_AUTH_REQUIRED` | Changer, redémarrer, puis reconnecter **chaque compte** (`POST /accounts/:id/reauth`). Les anciennes sauvegardes ne se déchiffrent qu'avec l'ancienne clé : la conserver tant qu'elles servent |
| `EBAY_CERT_ID` (et App ID, Dev ID) | Les appels eBay échouent tant que la variable n'est pas à jour ; les tokens des comptes restent valables s'il s'agit de la même application | Régénérer le keyset sur le portail développeur eBay, changer la variable, redémarrer |

Rotation suite à une fuite : changer d'abord la clé qui a fuité (`GATEWAY_API_KEY`, `GATEWAY_READONLY_API_KEY` ou une clé de `GATEWAY_SCOPED_KEYS`), puis les autres selon ce qui a fuité ; si une base ou une sauvegarde a fuité avec la clé de chiffrement, changer aussi `TOKEN_ENCRYPTION_KEY` et révoquer les consentements côté eBay.

## Alerte `LISTING_UNEXPECTEDLY_CREATED`

`POST /accounts/:id/listings/validate` ne demande à eBay qu'un contrôle. Si eBay répond pourtant qu'une annonce existe, la gateway répond `502 LISTING_UNEXPECTEDLY_CREATED` et écrit une ligne d'erreur `request failed` avec ce code et `listingId`. Elle ne termine rien elle-même.

1. Ne pas relancer la route.
2. Chercher `listingId` dans les annonces actives du compte (`GET /accounts/:id/listings`, ou sur eBay).
3. Annonce présente : la terminer (`POST /accounts/:id/listings/:itemId/end`), puis retirer `listings:validate` des clés à périmètres jusqu'à ce que la cause soit connue.

Après un délai dépassé ou un `EBAY_API_ERROR` sur cette route, la réponse d'eBay est inconnue : en cas de doute, vérifier aussi les annonces actives du compte.

## Ajout de scopes eBay : reconnexion des comptes

La liste des scopes demandés à eBay est unique (`EBAY_SCOPES`, `src/ebay/scopes.ts`). Une version qui en ajoute impose de reconnecter chaque compte, une fois.

1. **Avant la release : vérifier les jeux de clés.** Portail développeur eBay > *Application Keys* > *User Tokens*, pour la sandbox **et** la production. Dans l'encadré RuName, *See all* : le paramètre `scope` de l'exemple liste les scopes du jeu de clés. Chaque scope de `EBAY_SCOPES` doit y être. Un seul absent : eBay refuse toute l'URL de connexion (`invalid_scope`), pour tous les comptes, nouveaux comme reconnectés. Un scope absent se demande au support eBay ; en attendant, il sort de la liste.
2. **Juste avant le déploiement : aucune connexion en cours.** Ne lancer ni `POST /accounts` ni `POST /accounts/:id/reauth` dans les 15 minutes qui précèdent (validité du `state`). Ensuite, n'utiliser que des `authUrl` neuves. Une URL émise par l'ancienne version ne demande pas les scopes ajoutés ; si eBay ne renvoie pas la liste accordée, la gateway enregistrerait des scopes jamais accordés, et `reconnectRequired` vaudrait `false` à tort.
3. **Après le déploiement** : rien ne casse. Les comptes gardent les routes existantes ; `GET /accounts` montre `reconnectRequired: true` pour chaque compte `CONNECTED` à qui il manque un scope.
4. **Reconnecter chaque compte** : `POST /accounts/:id/reauth` (directement ou par un client qui l'appelle ; pas `POST /accounts`, qui crée un nouveau compte), puis ouvrir `authUrl` et se connecter avec **le même** vendeur eBay. Le compte reste `CONNECTED` et sert ses appels pendant le parcours. Un parcours refusé ou abandonné ne change rien : le refaire plus tard. L'ordre des comptes est libre.
   - **Commencer par un seul compte.** Avant d'ouvrir son `authUrl`, vérifier que le paramètre `scope` contient les scopes ajoutés (ne pas partager l'URL : elle porte le `state` signé). Passer aux autres une fois l'étape 5 bonne pour ce compte.
5. **Vérifier** : `GET /accounts/:id` → `status: CONNECTED` et `reconnectRequired: false`. Les comptes pas encore reconnectés lisent toujours leurs annonces et commandes.

Si eBay affiche `invalid_scope` au moment du consentement : rien n'est écrit. Un compte `CONNECTED` le reste et continue de marcher ; seuls les comptes `PENDING` ou `NEEDS_REAUTH` sont bloqués, faute de pouvoir se connecter. Retirer le scope manquant de `EBAY_SCOPES` et publier.

Si des comptes sont bloqués entre-temps, revenir à la version précédente (`./deploy.sh <sha> <digest>`, voir « Exploitation courante ») : ils font le parcours avec l'ancienne liste. Les comptes `CONNECTED` n'ont rien à refaire, qu'ils aient déjà été reconnectés ou non. Attention : une version antérieure à l'API 1.13.0 passe encore un compte `CONNECTED` incomplet en `NEEDS_REAUTH` dès `POST /accounts/:id/reauth`.

## Variables obligatoires

`EBAY_SANDBOX`, `EBAY_APP_ID`, `EBAY_CERT_ID`, `EBAY_DEV_ID`, `EBAY_RUNAME`, `GATEWAY_API_KEY` (32 caractères minimum), `DATABASE_URL`, `TOKEN_ENCRYPTION_KEY` (32 octets en base64), `OAUTH_STATE_SECRET` (32 caractères minimum). Une variable manquante ou invalide arrête le démarrage avec la liste des problèmes. Optionnelles : `PORT`, `EBAY_MARKETPLACE_ID`, `TRUST_PROXY`, `LOG_LEVEL`, `RATE_LIMIT_*`, `CORS_ORIGINS`, `GATEWAY_READONLY_API_KEY` (clé en lecture seule : 32 caractères minimum, différente de `GATEWAY_API_KEY`, n'ouvre que `GET` et `HEAD` ; générer avec `openssl rand -base64 32`), `GATEWAY_SCOPED_KEYS` (clés à périmètres : tableau JSON de `{ name, sha256, scopes, rateLimitMax? }`, empreinte seulement ; `rateLimitMax`, entier > 0, remplace `RATE_LIMIT_MAX` pour cette clé), `OAUTH_RETURN_URLS` (URL de retour du callback OAuth autorisées, https, séparées par des virgules).

## Healthcheck

`GET /health` (ou `HEAD`) répond `200 {"status":"ok"}`, sans clé et sans donnée ; il ne teste pas la base. L'image Docker l'utilise pour son `HEALTHCHECK`. À brancher aussi sur la sonde de l'hébergeur.

## Logs

JSON sur stdout (pino), une ligne par requête : méthode, chemin sans query string, status, durée. Jamais d'en-tête, de corps ni de token. Les erreurs 5xx portent une erreur sérialisée sans secret. Niveau : `LOG_LEVEL` (défaut `info`). Ne pas définir `DEBUG`. Derrière un proxy, régler `TRUST_PROXY` (nombre de proxys), sinon la limite par IP voit l'IP du proxy.

## Avant la mise en ligne

- [ ] Une seule instance par environnement, port publié sur le proxy seulement (le compose d'exemple écoute sur `127.0.0.1`), HTTPS devant.
- [ ] `EBAY_SANDBOX=false` seulement une fois la recette sandbox faite ; `DEBUG` non défini.
- [ ] `TRUST_PROXY` réglé selon le nombre de proxys.
- [ ] Secrets générés, jamais commités ; `TOKEN_ENCRYPTION_KEY` conservée à part.
- [ ] Sauvegarde automatique de la base et restauration testée.
- [ ] Sonde sur `/health`, logs collectés.
- [ ] `npm run test:smoke` avec `SMOKE_URL` et `SMOKE_API_KEY` (lecture seule) contre l'instance déployée.

## VPS : Hetzner + Tailscale

Deux instances sur un VPS Ubuntu 24.04 (1 vCPU, 1 Go de RAM), volume de données monté sur `/mnt/ebay-core`, HTTPS par Tailscale, sans domaine. Fichiers : [deploy/vps/](deploy/vps/). Les commandes se lancent sur le serveur, depuis `/opt/ebay-core`. `<hote>` = nom Tailscale complet de la machine (`machine.tailnet.ts.net`) : ne jamais l'écrire dans une issue, une PR ou un commit.

| Instance | Service Compose | Fichier d'environnement | Base (rôle) | Port local |
|---|---|---|---|---|
| sandbox (`EBAY_SANDBOX=true`, développement du client MCP) | `app-sandbox` | `.env.sandbox` | `ebay_core` (`ebay_sandbox`) | `127.0.0.1:3000` |
| production (`EBAY_SANDBOX=false`) | `app-production` (profil `production`) | `.env.production` | `ebay_production` (`ebay_production`) | `127.0.0.1:3001` |

Un seul Postgres, une base et un rôle par instance : chaque rôle possède sa base, et `CONNECT` est retiré à tous les autres (`create-database.sh`). Le superutilisateur `ebay` ne sert qu'à l'administration (sauvegardes, restaurations). Les fichiers d'environnement (`chmod 600`, jamais commités) :

- `.env` : lu par `docker compose` lui-même (sans option `--env-file`). Mot de passe du superutilisateur (`POSTGRES_PASSWORD`) et ligne `EBAY_CORE_TAG` (version en place, écrite par `deploy.sh`) ;
- `.env.sandbox` et `.env.production` : les variables de [.env.example](.env.example) de chaque instance, `DATABASE_URL` comprise (écrite par `create-database.sh`). Secrets **différents** d'une instance à l'autre.

Tant que `.env.production` n'existe pas, la production est ignorée : `deploy.sh` ne déploie que la sandbox, avec un message.

### Ce qui est exposé

| Port | Mode | Chemins | Joignable depuis |
|---|---|---|---|
| 443 | `tailscale funnel` | sandbox : `/auth/ebay/callback` seulement (le reste : 404 de Tailscale) | Internet (retour d'eBay) |
| 8443 | `tailscale serve` | sandbox : toute l'API | le tailnet seulement |
| 10000 | `tailscale funnel` | production : toute l'API (`/`), callback compris | Internet (app de facturation, retour d'eBay) et le tailnet |

Funnel s'active **par port**, pas par chemin : tout chemin monté sur un port en Funnel devient public. Règles :

- **La sandbox ne s'expose jamais au-delà de son callback** : sur 443, seul `/auth/ebay/callback` ; jamais `/` monté sur 443 ; son API reste en `serve` sur 8443.
- **Jamais de Funnel sur 8443** : l'API sandbox deviendrait publique. Funnel n'accepte que 443, 8443 et 10000 : 10000 est réservé à la production.
- **Jamais `--ssh`** (ni `tailscale up --ssh`, ni `tailscale set --ssh`) : l'accès au serveur reste le SSH classique (`deploy`, clé).
- **Production publique, protégée par les clés** : toute l'API sur 10000 (décision 22 de [DECISIONS.md](DECISIONS.md)). Toute route y exige une clé (`GATEWAY_API_KEY` ou `GATEWAY_READONLY_API_KEY`, celle-ci en `GET`/`HEAD` seulement), sauf `/health` et le callback. Les refus de clé sont limités par IP (`RATE_LIMIT_PUBLIC_MAX`), les requêtes authentifiées par clé (`RATE_LIMIT_MAX`, un compteur par clé). L'ancien `serve` 9443 est retiré : les machines du tailnet passent aussi par 10000, une seule porte à surveiller.
- **Le client tiers appelle depuis son serveur** (fonctions Vercel), jamais depuis un navigateur : la clé ne doit pas arriver dans une page. `CORS_ORIGINS` reste vide en production.

Avant l'ouverture (« Ouvrir l'API de production sur Internet »), 10000 ne montait que le callback et l'API de production était en `serve` sur 9443, tailnet seulement.

Les deux gateways écoutent sur `127.0.0.1:3000` et `127.0.0.1:3001` (jamais publiées sur l'IP du serveur) ; Postgres n'est pas publié. `app-production` est aussi joignable par les conteneurs du réseau `ebay-core-clients` (« Réseau des clients »). `tailscaled` est le seul proxy, en `serve` comme en Funnel : il remplace `X-Forwarded-For` par l'IP du client, d'où `TRUST_PROXY=1` (fixé dans le compose pour les deux instances). Avec 1, Express prend la valeur la plus à droite de `X-Forwarded-For`, celle écrite par `tailscaled` : un client qui passe par lui ne peut pas choisir l'IP comptée par la limite de débit, même s'il envoie son propre en-tête. Ne jamais passer à `true` (refusé au démarrage) ni à 2. Pas de port 80 : HTTP est fermé. Le certificat est celui de Tailscale (Let's Encrypt) : le nom de la machine figure dans les journaux publics de certificats.

### Image

La CI publie l'image sur GHCR à chaque push sur `main`, une fois tous les jobs verts : `ghcr.io/romaindesson/ebay-core:main` et `:<sha du commit>` ; son digest (`sha256:…`) est dans le résumé du job `publish`, et c'est par lui que le VPS tire l'image. Rien n'est construit sur le serveur (1 Go de RAM ne suffit pas). Première publication : passer le paquet en **public** une fois (GitHub > Packages > ebay-core > Package settings), sinon `docker pull` demande une connexion.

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
   for f in compose.yaml backup.sh offsite.sh restore-check.sh deploy.sh create-database.sh ebay-core-backup.service ebay-core-backup.timer; do
     curl -fsSLO "https://raw.githubusercontent.com/RomainDesson/ebay-core/main/deploy/vps/$f"
   done
   chmod +x backup.sh offsite.sh restore-check.sh deploy.sh create-database.sh
   ```
7. **`.env` et `.env.sandbox`** (`chmod 600`). Les secrets sont générés sur le serveur, jamais affichés, et **différents** de ceux du poste de dev. Puis compléter `.env.sandbox` avec un éditeur : `EBAY_APP_ID`, `EBAY_CERT_ID`, `EBAY_DEV_ID`, `EBAY_RUNAME` (clés **sandbox**), `EBAY_MARKETPLACE_ID` si besoin. Ni `DATABASE_URL` (écrite à l'étape 8) ni `DEBUG`.
   ```bash
   cd /opt/ebay-core && umask 077
   echo "POSTGRES_PASSWORD=$(openssl rand -hex 24)" > .env
   { echo EBAY_SANDBOX=true
     echo "GATEWAY_API_KEY=$(openssl rand -base64 32)"
     echo "TOKEN_ENCRYPTION_KEY=$(openssl rand -base64 32)"
     echo "OAUTH_STATE_SECRET=$(openssl rand -base64 32)"
   } > .env.sandbox
   nano .env.sandbox
   ```
   Copier `TOKEN_ENCRYPTION_KEY` et `GATEWAY_API_KEY` dans le gestionnaire de mots de passe (voir « Sauvegarde et restauration »).
8. **Base de la sandbox, démarrer et vérifier en local.** `create-database.sh` crée le rôle `ebay_sandbox` et sa base, et ajoute `DATABASE_URL` à `.env.sandbox` sans afficher le mot de passe.
   ```bash
   cd /opt/ebay-core
   docker compose pull && docker compose up -d --wait postgres
   ./create-database.sh sandbox
   docker compose up -d --wait && curl -s 127.0.0.1:3000/health
   ```
9. **Exposer la sandbox par Tailscale** (voir « Ce qui est exposé »).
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
11. **Instance de production** : voir « Mise en service de la production ».

### Mémoire

Le VPS a 1 Go de RAM (environ 960 Mo vus par le système) et 2 Go de swap. Les plafonds des conteneurs (`mem_limit` dans [compose.yaml](deploy/vps/compose.yaml)) totalisent 640 Mo, comme avant le passage à deux instances (app 384 + Postgres 256).

| Conteneur | Plafond | Réglages |
|---|---|---|
| `app-production` | 256 Mo | tas Node 160 Mo (`--max-old-space-size`), le reste pour le code, les buffers et le pool Postgres |
| `app-sandbox` | 192 Mo | tas Node 112 Mo : moins de trafic, on lui donne moins |
| `postgres` | 192 Mo | `shared_buffers` 48 Mo, `effective_cache_size` 128 Mo, `work_mem` 2 Mo, `maintenance_work_mem` 16 Mo, 30 connexions (deux pools de 10 au plus, plus l'administration) |
| Système | ~320 Mo hors plafonds | noyau, systemd, sshd, `dockerd` et `containerd` (~100 Mo), `tailscaled` (~50 Mo), cache disque |

Un plafond n'est pas une réservation : c'est la borne au-delà de laquelle le noyau tue le conteneur. Mesuré au repos sur l'image actuelle : ~110 Mo par application et ~35 Mo pour Postgres, soit ~260 Mo en tout. Le démarrage (`prisma migrate deploy` puis Node) reste sous chaque plafond. Pendant un déploiement, Compose arrête l'ancien conteneur avant de lancer le nouveau : pas de doublon en mémoire.

À surveiller après chaque changement de version : `docker stats --no-stream` (une application au-dessus de 80 % de son plafond au repos est à revoir), `free -m` (swap utilisé en continu : mémoire trop juste), et `docker inspect -f '{{.State.OOMKilled}}' ebay-core-app-production-1` (`true` : tuée faute de mémoire). Monter un plafond impose d'en baisser un autre ou de changer d'offre.

### Migration vers deux instances (une fois)

État de départ : une seule instance (la sandbox), service `app`, fichier `.env.production`, base `ebay_core` utilisée par le superutilisateur `ebay`. État d'arrivée : `.env` + `.env.sandbox`, service `app-sandbox`, même base `ebay_core` mais possédée par le rôle `ebay_sandbox`. Mêmes comptes, mêmes tokens, même clé de chiffrement : aucun compte à reconnecter.

À faire **avant** le merge de la story production dans `main` (voir « Ordre de la release de la story production »), avec les fichiers de `story/production` pris à un commit précis. La story ne change pas le code de l'application : la migration garde l'image qui tourne déjà (la ligne `EBAY_CORE_TAG` passe telle quelle dans `.env`). Compter 15 minutes de coupure de la sandbox. Tout se lance sous `deploy`, dans un seul terminal (le verrou de l'étape 1 tient tant qu'il reste ouvert).

1. **Bloquer les déploiements et les sauvegardes automatiques**, puis noter la mémoire actuelle. Un déploiement de la CI pendant la migration échoue alors tout de suite (`another deploy is running`), sans rien toucher : le relancer après.
   ```bash
   cd /opt/ebay-core && umask 077
   exec 9>.deploy.lock && flock -n 9 && echo verrou pris
   sudo systemctl stop ebay-core-backup.timer
   docker stats --no-stream
   ```
2. **Copie de l'existant** (fichiers et secrets, modes conservés) : c'est le point de retour.
   ```bash
   sudo cp -a /opt/ebay-core /opt/ebay-core.before-95
   ```
3. **Arrêter l'application et sauvegarder la base**, avec les anciens fichiers. Noter les deux nombres affichés (comptes, tokens).
   ```bash
   C="docker compose --env-file .env.production"
   $C stop app
   $C exec -T postgres pg_dump -U ebay -d ebay_core --format=custom > /mnt/ebay-core/backups/before-95.dump
   $C exec -T postgres pg_restore --list > /dev/null < /mnt/ebay-core/backups/before-95.dump && echo sauvegarde lisible
   $C exec -T postgres psql -U ebay -d ebay_core -Atc 'select (select count(*) from "Account"), (select count(*) from "Token")'
   $C rm -f app
   ```
   (`before-95.dump` ne suit pas le motif `ebay_core-*.dump` : la rotation de `backup.sh` n'y touche pas.)
4. **Renommer les fichiers d'environnement**, sans rien afficher : `.env.production` devient `.env.sandbox` ; le mot de passe du superutilisateur et la version en place passent dans `.env`.
   ```bash
   mv .env.production .env.sandbox
   grep -E '^(POSTGRES_PASSWORD|EBAY_CORE_TAG)=' .env.sandbox > .env
   sed -i -E '/^(POSTGRES_PASSWORD|EBAY_CORE_TAG)=/d' .env.sandbox
   chmod 600 .env .env.sandbox && cut -d= -f1 .env   # POSTGRES_PASSWORD, et EBAY_CORE_TAG s'il y était
   ```
5. **Nouveaux fichiers**, pris au **dernier commit** de `story/production`, celui de la tête de la PR de release (`REF` : SHA de 40 caractères, jamais un nom de branche qui peut bouger). `deploy.sh` ne met jamais à jour les fichiers de `deploy/vps/` sur le VPS : si la story reçoit un commit après la migration, retélécharger ces fichiers à ce nouveau commit avant le merge.
   ```bash
   REF=<commit de story/production>
   for f in compose.yaml backup.sh offsite.sh restore-check.sh deploy.sh create-database.sh ebay-core-backup.service ebay-core-backup.timer; do
     curl -fsSLO "https://raw.githubusercontent.com/RomainDesson/ebay-core/$REF/deploy/vps/$f"
   done
   chmod +x backup.sh offsite.sh restore-check.sh deploy.sh create-database.sh
   ```
   **Ne pas recopier les unités systemd ici** : `/etc/systemd/system` garde l'ancien service (`backup.sh` seul), qui sauvegarde déjà toutes les bases avec le nouveau `backup.sh`. Le nouveau service (`backup.sh` puis `offsite.sh`) ne se pose qu'à l'étape 4 de « Copie hors serveur (Storage Box) », une fois `offsite.env` en place et un envoi de test réussi. La Storage Box est donc facultative pour la migration : elle peut se configurer plus tard.
6. **Base de la sandbox au nom de son rôle.** L'ancienne base est renommée (gardée intacte pour le retour arrière), puis une base `ebay_core` neuve, possédée par `ebay_sandbox`, reçoit la sauvegarde de l'étape 3.
   ```bash
   docker compose exec -T postgres psql -U ebay -d postgres -c 'ALTER DATABASE ebay_core RENAME TO ebay_core_before_95'
   ./create-database.sh sandbox
   docker compose exec -T postgres pg_restore -U ebay -d ebay_core --no-owner --role=ebay_sandbox --exit-on-error < /mnt/ebay-core/backups/before-95.dump
   docker compose exec -T postgres psql -U ebay -d ebay_core -Atc 'select (select count(*) from "Account"), (select count(*) from "Token")'
   docker compose exec -T postgres psql -U ebay -d ebay_core -Atc "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and pg_get_userbyid(c.relowner) <> 'ebay_sandbox'"
   ```
   Les deux nombres doivent être ceux de l'étape 3, et le dernier résultat `0` : tables, séquences, index et `_prisma_migrations` appartiennent à `ebay_sandbox` (`--role`), donc `prisma migrate deploy` marche avec ce rôle. Sinon : retour arrière.
7. **Démarrer et vérifier.** Postgres redémarre avec ses nouveaux réglages, puis `app-sandbox` sur l'image déjà en place (`EBAY_CORE_TAG` de `.env`).
   ```bash
   docker compose up -d --wait && curl -s 127.0.0.1:3000/health
   docker compose ps && docker stats --no-stream
   ```
   Depuis le poste de dev : `https://<hote>:8443/accounts` (clé sandbox) liste les mêmes comptes qu'avant, et le test de fumée en lecture seule passe. Les règles Tailscale de la sandbox (443, 8443) ne changent pas.
8. **Rétablir les automatismes** et vérifier la sauvegarde sur la nouvelle base.
   ```bash
   exec 9>&-
   sudo systemctl start ebay-core-backup.timer
   ./backup.sh && ./restore-check.sh
   ```
9. **Passer au digest avec le nouveau `deploy.sh`**, toujours sur la même image : son digest se lit sur l'image locale. C'est aussi le test du nouveau `deploy.sh` avant le merge.
   ```bash
   sha="$(sed -n 's/^EBAY_CORE_TAG=//p' .env)"; echo "$sha"
   digest="$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "ghcr.io/romaindesson/ebay-core:$sha" | sed -n 's|^ghcr.io/romaindesson/ebay-core@||p' | head -n 1)"; echo "$digest"
   ./deploy.sh "$sha" "$digest"
   grep '^EBAY_CORE_TAG=' .env   # <sha>@sha256:…
   ```
   `sha` doit être un SHA de 40 caractères et `digest` commencer par `sha256:`. Si `sha` est vide ou vaut `main`, prendre le SHA du dernier commit de `main` sur GitHub (son image a été publiée) : `deploy.sh` la tire par son digest, à relever avec `docker pull ghcr.io/romaindesson/ebay-core:<sha>` puis la même commande `digest=…`.
10. **Nettoyage, après quelques jours sans problème** (la copie contient d'anciens secrets). Tant qu'elle existe, `ebay_core_before_95` est sauvegardée chaque nuit comme les autres bases ; ses dumps ne tournent plus une fois la base supprimée, d'où le dernier `rm` :
   ```bash
   docker compose exec -T postgres dropdb -U ebay ebay_core_before_95
   sudo rm -rf /opt/ebay-core.before-95 && rm /mnt/ebay-core/backups/before-95.dump
   rm -f /mnt/ebay-core/backups/ebay_core_before_95-*.dump
   ```

**Retour arrière** (à toute étape après la 3 ; l'ancienne base n'a pas été modifiée depuis l'arrêt de l'application) :
```bash
# Arrête les conteneurs du projet sans dépendre des fichiers (en cours de changement).
ids="$(docker ps -aq --filter label=com.docker.compose.project=ebay-core)"
[ -n "$ids" ] && docker stop $ids && docker rm $ids
cd / && sudo rm -rf /opt/ebay-core && sudo mv /opt/ebay-core.before-95 /opt/ebay-core && cd /opt/ebay-core
C="docker compose --env-file .env.production"
$C up -d --wait postgres
# La base neuve n'est supprimée que si l'originale a bien été mise de côté (étape 6) :
# avant l'étape 6, ebay_core EST l'originale et rien n'est touché.
if [ "$($C exec -T postgres psql -U ebay -d postgres -Atc "select 1 from pg_database where datname = 'ebay_core_before_95'")" = 1 ]; then
  $C exec -T postgres dropdb -U ebay --if-exists ebay_core
  $C exec -T postgres psql -U ebay -d postgres -c 'ALTER DATABASE ebay_core_before_95 RENAME TO ebay_core'
  $C exec -T postgres psql -U ebay -d postgres -c 'DROP ROLE IF EXISTS ebay_sandbox'
else
  echo "ebay_core_before_95 absente : ebay_core est l'originale, laissée telle quelle"
fi
$C exec -T postgres psql -U ebay -d ebay_core -Atc 'select (select count(*) from "Account"), (select count(*) from "Token")'
$C up -d --wait && curl -s 127.0.0.1:3000/health
sudo systemctl start ebay-core-backup.timer
```
Les deux nombres doivent être ceux de l'étape 3.

**En dernier recours** (base `ebay_core` absente ou nombres faux), restaurer la sauvegarde de l'étape 3 dans l'ancienne disposition, application arrêtée :
```bash
C="docker compose --env-file .env.production"
$C stop app
$C exec -T postgres dropdb -U ebay --if-exists ebay_core
$C exec -T postgres createdb -U ebay ebay_core
$C exec -T postgres pg_restore -U ebay -d ebay_core --no-owner --exit-on-error < /mnt/ebay-core/backups/before-95.dump
$C exec -T postgres psql -U ebay -d ebay_core -Atc 'select (select count(*) from "Account"), (select count(*) from "Token")'
$C up -d --wait && curl -s 127.0.0.1:3000/health
```
Le verrou de l'étape 1 tombe avec le terminal. Migration et retour arrière ont été joués en local sur l'image actuelle (deux comptes retrouvés dans les deux sens).

### Mise en service de la production (une fois)

Prérequis : la migration ci-dessus est faite, les clés d'application eBay de **production** sont obtenues et l'exemption « Marketplace Account Deletion » est accordée dans la console eBay.

1. **`.env.production`** (`chmod 600`), secrets générés sur le serveur, jamais affichés, **différents** de ceux de la sandbox. Puis compléter : `EBAY_APP_ID`, `EBAY_CERT_ID`, `EBAY_DEV_ID` (keyset de production), `EBAY_RUNAME` (RuName de production, étape 2), `EBAY_MARKETPLACE_ID` si besoin. Ni `DATABASE_URL` (étape 3) ni `DEBUG` (refusé avec `EBAY_SANDBOX=false`).
   ```bash
   cd /opt/ebay-core && umask 077
   { echo EBAY_SANDBOX=false
     echo "GATEWAY_API_KEY=$(openssl rand -base64 32)"
     echo "TOKEN_ENCRYPTION_KEY=$(openssl rand -base64 32)"
     echo "OAUTH_STATE_SECRET=$(openssl rand -base64 32)"
   } > .env.production
   nano .env.production
   ```
   Copier `TOKEN_ENCRYPTION_KEY` et `GATEWAY_API_KEY` de production dans le gestionnaire de mots de passe, à part de ceux de la sandbox.
2. **RuName de production, avant tout démarrage** : `EBAY_RUNAME` est obligatoire, la gateway refuse de démarrer sans lui. L'URL du callback est connue d'avance : portail eBay Developer > User Tokens, keyset de production, URL d'acceptation `https://<hote>:10000/auth/ebay/callback`. Mettre le nom du RuName dans `EBAY_RUNAME` (`nano .env.production`). Le callback ne répondra qu'après l'étape 4 : ne lancer aucune connexion de compte d'ici là.
3. **Base et démarrage.** `deploy.sh` voit maintenant `.env.production` : il redéploie la version en place sur les deux instances et contrôle les deux `/health`.
   ```bash
   docker network create ebay-core-clients   # obligatoire avant de démarrer la production, voir « Réseau des clients »
   ./create-database.sh production
   docker compose exec -T postgres psql -U ebay -d postgres -Atc "select has_database_privilege('ebay_sandbox', 'ebay_production', 'CONNECT'), has_database_privilege('ebay_production', 'ebay_core', 'CONNECT')"
   ./deploy.sh <sha> <digest>   # la version en place, voir ci-dessous
   curl -s 127.0.0.1:3001/health
   stat -c '%a %n' .env*   # 600 partout
   ```
   La requête doit répondre `f|f` : aucun rôle applicatif ne peut se connecter à la base de l'autre instance (`create-database.sh` retire `CONNECT` à `PUBLIC`).
   `<sha> <digest>` = la version en place, celle de la ligne `EBAY_CORE_TAG=<sha>@<digest>` de `.env` : `./deploy.sh $(sed -n 's/^EBAY_CORE_TAG=\(.*\)@\(sha256:.*\)$/\1 \2/p' .env)`. Elle y est dès l'étape 9 de la migration, avant comme après la release : la prod peut donc être mise en service avant le merge de la story. Après la release, c'est aussi la ligne `./deploy.sh <sha> <digest>` du résumé du dernier job `publish` de `main`.
4. **Exposer par Tailscale** : API sur 9443 (tailnet seulement), callback seul en Funnel sur 10000.
   ```bash
   sudo tailscale serve --bg --https=9443 http://127.0.0.1:3001
   sudo tailscale funnel --bg --https=10000 --set-path /auth/ebay/callback http://127.0.0.1:3001/auth/ebay/callback
   tailscale funnel status
   ```
   **Jamais de `funnel` sur 8443 ni sur 9443, jamais de `/` monté sur 443, jamais `--ssh`.** `tailscale funnel status` doit montrer : 443 et 10000 en Funnel avec le seul chemin `/auth/ebay/callback` chacun, 8443 et 9443 en tailnet seulement.

   Contrôles, depuis Internet (téléphone en 4G) : `https://<hote>:10000/auth/ebay/callback` répond la page d'erreur de la gateway ; `https://<hote>:10000/health` et `https://<hote>:10000/` répondent 404 (Tailscale) ; `https://<hote>:9443/health` ne répond pas. `TRUST_PROXY=1` : même contrôle qu'à l'étape 9 de l'installation, sur `:10000` (Internet) puis `:9443` (tailnet). Depuis le tailnet, le test de fumée en lecture seule :
   ```bash
   SMOKE_URL=https://<hote>:9443 SMOKE_API_KEY=<clé de production> npm run test:smoke
   ```
   Le RuName (étape 2) pointe déjà sur ce callback : vérifier seulement, dans le portail eBay, que son URL d'acceptation est exactement `https://<hote>:10000/auth/ebay/callback`.

   Réinstallation après l'ouverture de l'API (VPS neuf, « Restaurer sur un VPS neuf ») : remettre directement l'état final. À la place des deux commandes ci-dessus, `sudo tailscale funnel --bg --https=10000 http://127.0.0.1:3001` (pas de `serve` 9443), avec `GATEWAY_READONLY_API_KEY` dans `.env.production` (reprise du gestionnaire de mots de passe), puis les contrôles des étapes 3 à 5 de « Ouvrir l'API de production sur Internet ».
5. **Avant de connecter un vrai compte** :
   - sauvegardes : `backup.sh` sauvegarde aussi `ebay_production` dès qu'elle existe (`./backup.sh` doit afficher une ligne `backup ok: ebay_production-…`), et la copie hors serveur doit marcher (« Copie hors serveur », étape 4) ;
   - nettoyage de la migration fait (« Migration vers deux instances », étape 10) : `ebay_core_before_95`, la copie `/opt/ebay-core.before-95` et `before-95.dump` contiennent d'anciens secrets et ne doivent pas rester à côté de vrais comptes.

**Mettre la production en pause** : `docker compose --profile production stop app-production`, puis `mv .env.production .env.production.off` (les déploiements suivants l'ignorent), `sudo tailscale funnel --https=10000 off` (API et callback). Pour la reprendre : remettre le fichier et relancer `./deploy.sh <sha> <digest>`.

### Ouvrir l'API de production sur Internet (une fois)

**Ne lancer cette procédure qu'une fois la release de la story `story/billing` déployée** : elle a besoin de la clé en lecture seule (`GATEWAY_READONLY_API_KEY`, #105). L'étape 2 le vérifie avant toute ouverture.

But : l'app de facturation (Vercel, hors tailnet) lit l'API de production. Toute l'API de production passe en Funnel sur 10000 ; la sandbox ne change pas. Depuis `/opt/ebay-core`, commandes `sudo` lancées par Romain.

1. **Clé en lecture seule**, générée sur le serveur, jamais affichée, différente de `GATEWAY_API_KEY` :
   ```bash
   cd /opt/ebay-core && umask 077
   grep -q '^GATEWAY_READONLY_API_KEY=' .env.production || echo "GATEWAY_READONLY_API_KEY=$(openssl rand -base64 32)" >> .env.production
   stat -c '%a %n' .env.production   # 600
   docker compose --profile production up -d --force-recreate --wait app-production
   curl -s 127.0.0.1:3001/health
   ```
   `--force-recreate` : un conteneur ne relit son fichier d'environnement qu'à sa création. La version reste celle de `EBAY_CORE_TAG` (`.env`). Copier la clé dans le gestionnaire de mots de passe (`nano .env.production`, sans l'afficher ailleurs), puis la mettre dans les variables d'environnement de l'app de facturation sur Vercel. Elle ne sert qu'à ce client : la clé principale ne quitte jamais le tailnet et le gestionnaire.
2. **Vérifier la version, avant d'ouvrir** (encore par le tailnet, 9443) : une écriture avec la clé en lecture seule doit répondre `403 API_KEY_READ_ONLY`. Une ancienne version ignore la variable et répond 401 : dans ce cas, s'arrêter et déployer la release d'abord.
   ```bash
   read -rs RO_KEY   # coller la clé en lecture seule (rien ne s'affiche, rien dans l'historique)
   curl -s -X POST -H "Authorization: Bearer $RO_KEY" -H 'Content-Type: application/json' -d '{"label":"ro-check"}' https://<hote>:9443/accounts
   ```
   Réponse attendue : `{"error":{"code":"API_KEY_READ_ONLY",…}}`. Rien n'est créé.
3. **Ouvrir 10000 en entier, puis retirer le montage du seul callback et le `serve` 9443** :
   ```bash
   sudo tailscale funnel --bg --https=10000 http://127.0.0.1:3001
   sudo tailscale funnel --https=10000 --set-path /auth/ebay/callback off
   sudo tailscale serve --https=9443 off
   tailscale funnel status
   ```
   Ordre voulu : `/` est monté avant le retrait du chemin du callback, qui reste donc servi sans coupure (le montage `/` le transmet tel quel à la gateway). **Jamais `--ssh`, jamais de Funnel sur 8443, rien de changé sur 443.** `tailscale funnel status` doit montrer exactement : 443 en Funnel avec le seul chemin `/auth/ebay/callback` (sandbox) ; 8443 en tailnet seulement (sandbox) ; 10000 en Funnel avec le seul chemin `/` vers `http://127.0.0.1:3001` ; plus de 9443. Toute autre ligne : revenir à l'état d'avant (« Refermer » ci-dessous) et comprendre avant de recommencer.
4. **Contrôles depuis Internet** (machine hors tailnet : téléphone en 4G, ou poste avec Tailscale déconnecté). Chaque ligne donne le status attendu :
   ```bash
   H=https://<hote>:10000
   curl -s $H/health                                                            # {"status":"ok"}
   curl -s -o /dev/null -w '%{http_code}\n' $H/accounts                         # 401
   read -rs RO_KEY                                                              # clé en lecture seule
   curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $RO_KEY" $H/accounts   # 200
   curl -s -X POST -H "Authorization: Bearer $RO_KEY" -H 'Content-Type: application/json' -d '{"label":"ro-check"}' $H/accounts   # 403 API_KEY_READ_ONLY
   curl -s -o /dev/null -w '%{http_code}\n' -X DELETE -H "Authorization: Bearer $RO_KEY" $H/accounts/00000000-0000-4000-8000-000000000000   # 403
   curl -s -m 5 https://<hote>:9443/health; echo $?                             # pas de réponse (code non nul)
   curl -s -m 5 https://<hote>:8443/health; echo $?                             # pas de réponse : la sandbox reste fermée
   curl -s -o /dev/null -w '%{http_code}\n' https://<hote>/accounts              # 404 de Tailscale : la sandbox ne sert que son callback
   ```
   Test de fumée distant, depuis la même machine hors tailnet (lecture seule : `/health`, 401 sans clé, 200 avec la clé) :
   ```bash
   read -rs SMOKE_API_KEY && export SMOKE_API_KEY   # clé en lecture seule
   SMOKE_URL=https://<hote>:10000 npm run test:smoke
   ```
   Callback : `https://<hote>:10000/auth/ebay/callback` répond toujours la page d'erreur de la gateway (pas de `state`) ; le RuName de production ne change pas.
5. **IP réelle derrière Funnel** (`TRUST_PROXY=1`) : depuis le téléphone (hors tailnet), appeler `https://<hote>:10000/accounts` sans clé plus de 20 fois (`RATE_LIMIT_PUBLIC_MAX`) jusqu'à recevoir 429. Puis, depuis le poste de dev (tailnet, autre IP), la même URL répond encore 401, pas 429 : la limite compte bien chaque client à part. Si les deux répondent 429, la gateway ne voit que l'IP de `tailscaled` : refermer (ci-dessous) et revoir `TRUST_PROXY`. La limite par clé (un compteur par clé) est couverte par les tests de la CI. Attendre 15 min (fenêtre de la limite) ensuite.
6. **Débit de l'app de facturation** : chaque clé a droit à `RATE_LIMIT_MAX` requêtes par fenêtre (défaut : 100 par 15 min). Si l'app en fait plus, monter `RATE_LIMIT_MAX` dans `.env.production` (et recréer le conteneur comme à l'étape 1) plutôt que de lui donner la clé principale.

**Refermer l'API au public** (fuite de clé, incident) : remonter le seul callback puis retirer `/`, et rouvrir l'API au tailnet si besoin.
```bash
sudo tailscale funnel --bg --https=10000 --set-path /auth/ebay/callback http://127.0.0.1:3001/auth/ebay/callback
sudo tailscale funnel --https=10000 --set-path / off
sudo tailscale serve --bg --https=9443 http://127.0.0.1:3001   # facultatif : l'API pour le tailnet seulement
tailscale funnel status
```
Une clé qui a fuité se change aussi (« Rotation des secrets ») : la fermeture coupe l'accès, la rotation rend la clé inutile.

### Réseau des clients (`ebay-core-clients`)

But : un client qui tourne dans son propre conteneur sur ce serveur (ex. un client MCP en lecture seule) appelle la gateway de production par `http://app-production:3000`, sans être sur le réseau de Postgres. `app-production` est sur deux réseaux : `default` (Postgres, sortie vers eBay) et `ebay-core-clients`. Postgres et `app-sandbox` ne sont que sur `default`.

- **Isolement** : il vient de l'absence de Postgres et de la sandbox sur ce réseau. Docker bloque le trafic entre deux réseaux bridge.
- **Réseau ordinaire, sans `--internal`** : le client peut publier un port. Il a donc aussi Internet, et ce que le serveur peut joindre, tailnet compris selon ses règles d'accès (peut-être l'API sandbox sur 8443, protégée par sa clé).
- **Sortie de la gateway** : `gw_priority: 1` sur `default` la fixe. Sans lui, Docker choisirait entre les deux réseaux.
- **Réseau externe** : Compose ne le crée pas. S'il manque, `up` avec le profil `production` est refusé avant de toucher aux conteneurs. `deploy.sh` échoue alors, et son retour arrière aussi (même fichier Compose) : les conteneurs en place continuent de tourner et le job est rouge.

#### Mise en place (une seule coupure)

Prérequis : la release qui contient ce réseau est mergée et son job `deploy` est vert. `deploy.sh` ne copie pas `compose.yaml` : jusque-là, l'ancien fichier du serveur sert et rien ne change. Tout se fait dans **un seul terminal** sur le serveur, en `deploy`, sans `sudo`. Un contrôle ne donne pas le résultat attendu : s'arrêter. Rien n'est coupé avant l'étape 5.

0. **Se placer et bloquer les déploiements.** Le verrou tient tant que le terminal reste ouvert.
   ```bash
   cd /opt/ebay-core && umask 077
   exec 9>.deploy.lock; flock -n 9 && echo VERROU OK
   ```
   Pas de `VERROU OK` : un déploiement tourne, attendre.
1. **Clé du client**, dans un fichier en 600. Seule son empreinte s'affiche, jamais la clé.
   ```bash
   CLIENT=mcp-readonly   # nom de la clé : minuscules, chiffres et -
   KEY_FILE=~/$CLIENT.key
   test -e "$KEY_FILE" || openssl rand -base64 32 | tr -d '\n' > "$KEY_FILE"
   stat -c '%a' "$KEY_FILE"   # 600
   FINGERPRINT="$(sha256sum < "$KEY_FILE" | cut -d' ' -f1)"; echo "$FINGERPRINT"   # 64 caractères hexadécimaux
   ```
2. **Créer le réseau**, avant de changer `compose.yaml`. Il survit aux redémarrages du serveur.
   ```bash
   docker network create ebay-core-clients
   docker network inspect -f '{{.Name}} internal={{.Internal}}' ebay-core-clients   # ebay-core-clients internal=false
   ```
3. **Nouveau `compose.yaml`**, pris à la version déployée :
   ```bash
   SHA="$(sed -n 's/^EBAY_CORE_TAG=\([0-9a-f]\{40\}\)@.*/\1/p' .env)"; echo "$SHA"
   curl -fsSL -o compose.yaml.next "https://raw.githubusercontent.com/RomainDesson/ebay-core/$SHA/deploy/vps/compose.yaml"
   diff compose.yaml compose.yaml.next   # le réseau seulement, dont gw_priority: 1
   docker compose -f compose.yaml.next --profile production config -q && echo FICHIER OK
   ```
   Seulement après `FICHIER OK` :
   ```bash
   [ -e compose.yaml.before-clients ] || cp -p compose.yaml compose.yaml.before-clients
   mv compose.yaml.next compose.yaml
   ```
4. **Ajouter la clé au tableau existant** de `.env.production`, périmètre `read` seul. Une deuxième ligne `GATEWAY_SCOPED_KEYS` remplacerait la première : le script modifie la ligne en place et n'affiche aucune empreinte.

```bash
[ -e .env.production.before-clients ] || cp -p .env.production .env.production.before-clients
CLIENT="$CLIENT" FINGERPRINT="$FINGERPRINT" python3 - <<'PY'
import json, os, re
name, fp = os.environ["CLIENT"], os.environ["FINGERPRINT"]
assert re.fullmatch(r"[0-9a-f]{64}", fp), "empreinte invalide"
prefix = "GATEWAY_SCOPED_KEYS="
lines = open(".env.production").read().splitlines(keepends=True)
at = [i for i, line in enumerate(lines) if line.startswith(prefix)]
assert len(at) == 1, "il faut exactement une ligne GATEWAY_SCOPED_KEYS"
keys = json.loads(lines[at[0]][len(prefix):])
assert all(k["name"] != name and k["sha256"] != fp for k in keys), "cle deja presente"
keys.append({"name": name, "sha256": fp, "scopes": ["read"]})
lines[at[0]] = prefix + json.dumps(keys, separators=(",", ":")) + "\n"
fd = os.open(".env.production.next", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w") as f:
    f.write("".join(lines))
os.replace(".env.production.next", ".env.production")
print("OK :", [(k["name"], k["scopes"]) for k in keys])
PY
stat -c '%a' .env.production   # 600
```

Attendu : `OK :` avec les clés d'avant **et** la nouvelle. `AssertionError` : le fichier n'a pas changé. Aucune ligne `GATEWAY_SCOPED_KEYS` (première clé) : ajouter d'abord `GATEWAY_SCOPED_KEYS=[]`, puis relancer le script.

5. **La seule coupure** (quelques secondes). `--no-deps` : ni Postgres ni la sandbox ne sont touchés. La version reste celle de `.env`.
   ```bash
   docker compose --profile production up -d --no-deps --wait --wait-timeout 180 app-production && echo DEMARRAGE OK
   curl -s 127.0.0.1:3001/health; echo   # {"status":"ok"}
   ```
   Échec : `docker compose logs --tail 20 app-production`, puis « Retour arrière ».
6. **Contrôles.** `k` lit la clé dans son fichier et la passe à `curl` par l'entrée standard : elle n'apparaît ni à l'écran, ni dans l'historique, ni dans la liste des processus.
   ```bash
   docker inspect -f '{{range $n, $v := .NetworkSettings.Networks}}{{$n}} {{end}}' ebay-core-app-production-1
   k() { printf 'header = "Authorization: Bearer %s"\n' "$(cat "$KEY_FILE")" | curl -s -K - "$@"; }
   k -o /dev/null -w 'lecture %{http_code}\n' 127.0.0.1:3001/accounts
   k -o /dev/null -w 'ecriture %{http_code}\n' -X DELETE 127.0.0.1:3001/accounts/00000000-0000-4000-8000-000000000000
   ID="$(k 127.0.0.1:3001/accounts | python3 -c 'import json,sys; print(next(a["id"] for a in json.load(sys.stdin)["items"] if a["status"] == "CONNECTED"))')"
   k -o /dev/null -w 'eBay %{http_code}\n' "127.0.0.1:3001/accounts/$ID/me"
   IMG="$(docker inspect -f '{{.Image}}' ebay-core-app-production-1)"
   docker run --rm --memory 128m --network ebay-core-clients --entrypoint node "$IMG" -e 'fetch("http://app-production:3000/health").then(r => console.log("reseau", r.status))'
   ```
   Attendu : les deux réseaux (`ebay-core-clients`, `ebay-core_default`), `lecture 200`, `ecriture 403`, `eBay 200` (la sortie vers eBay marche), `reseau 200`. Vérifier aussi que les clients actuels lisent toujours leurs données.
7. **Terminer** : rendre le verrou.
   ```bash
   exec 9>&-
   ```
   Mettre la clé dans la configuration du client (fichier en 600) et le démarrer. **C'est le client qui efface le fichier de clé (`~/$CLIENT.key`), après un appel réussi** (dernière étape de sa propre installation), jamais cette procédure : la gateway ne garde que l'empreinte, une clé effacée trop tôt est perdue.
   Après quelques jours : `rm compose.yaml.before-clients .env.production.before-clients`.

#### Retour arrière

Arrêter et supprimer d'abord le conteneur du client, s'il tourne. Si le terminal de la mise en place est fermé, reprendre le verrou (étape 0).
```bash
cd /opt/ebay-core
[ -e compose.yaml.before-clients ] && cp -p compose.yaml.before-clients compose.yaml
[ -e .env.production.before-clients ] && cp -p .env.production.before-clients .env.production
docker compose --profile production up -d --no-deps --wait --wait-timeout 180 app-production
curl -s 127.0.0.1:3001/health; echo     # {"status":"ok"}
docker network rm ebay-core-clients     # en dernier, seulement si /health répond
exec 9>&-
```
L'image et les données ne changent pas : aucune base à restaurer. Une clé ajoutée à `.env.production` depuis la mise en place serait perdue : dans ce cas, retirer seulement l'objet du client à la main. Ne jamais supprimer le réseau tant que `compose.yaml` le déclare. Le retour arrière de `deploy.sh`, lui, ne porte que sur l'image : il garde `compose.yaml` et le réseau.

#### Changer la clé d'un client

Rotation ou fuite. Seule l'entrée de ce client change dans `GATEWAY_SCOPED_KEYS` : nom, périmètres et limite restent. L'ancienne clé cesse de marcher dès que `app-production` est recréée. Le client reçoit donc 401 jusqu'à ce qu'il ait la nouvelle : préparer sa configuration avant. Les autres clients ne voient que la coupure de quelques secondes.

Un seul terminal sur le serveur, en `deploy`, sans `sudo`. Résultat différent de l'attendu : s'arrêter.

**1. Verrou et nouvelle clé.** La clé ne s'affiche jamais.
```bash
cd /opt/ebay-core && umask 077
exec 9>.deploy.lock; flock -n 9 && echo VERROU OK
CLIENT=mcp-readonly   # le nom de la clé à changer, tel qu'il est dans GATEWAY_SCOPED_KEYS
KEY_FILE=~/$CLIENT.key
ls "$KEY_FILE" .env.production.before-rotation 2>/dev/null
```
Attendu : `VERROU OK` seul. Un nom de fichier affiché : reste d'une opération précédente, à comprendre avant de continuer. Ensuite :
```bash
[ -e "$KEY_FILE" ] || openssl rand -base64 32 | tr -d '\n' > "$KEY_FILE"
stat -c '%a' "$KEY_FILE"   # 600
```

**2. Sauvegarder, puis remplacer l'empreinte de ce client**
```bash
[ -e .env.production.before-rotation ] || cp -p .env.production .env.production.before-rotation
CLIENT="$CLIENT" FINGERPRINT="$(sha256sum < "$KEY_FILE" | cut -d' ' -f1)" python3 - <<'PY'
import json, os, re
name, fp = os.environ["CLIENT"], os.environ["FINGERPRINT"]
assert re.fullmatch(r"[0-9a-f]{64}", fp), "empreinte invalide"
prefix = "GATEWAY_SCOPED_KEYS="
lines = open(".env.production").read().splitlines(keepends=True)
at = [i for i, line in enumerate(lines) if line.startswith(prefix)]
assert len(at) == 1, "il faut exactement une ligne GATEWAY_SCOPED_KEYS"
keys = json.loads(lines[at[0]][len(prefix):])
mine = [k for k in keys if k["name"] == name]
assert len(mine) == 1, "aucune cle de ce nom"
assert all(k["sha256"] != fp for k in keys), "empreinte deja presente"
mine[0]["sha256"] = fp
lines[at[0]] = prefix + json.dumps(keys, separators=(",", ":")) + "\n"
fd = os.open(".env.production.next", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w") as f:
    f.write("".join(lines))
os.replace(".env.production.next", ".env.production")
print("OK :", name, "changee ; cles :", [(k["name"], k["scopes"]) for k in keys])
PY
stat -c '%a' .env.production   # 600
```
Attendu : `OK :` avec les mêmes clés qu'avant. `AssertionError` : le fichier n'a pas changé.

**3. Recréer la gateway** : l'ancienne clé cesse de marcher ici.
```bash
docker compose --profile production up -d --no-deps --wait --wait-timeout 180 app-production && echo DEMARRAGE OK
printf 'header = "Authorization: Bearer %s"\n' "$(cat "$KEY_FILE")" | curl -s -K - -o /dev/null -w 'lecture %{http_code}\n' 127.0.0.1:3001/accounts
```
Attendu : `DEMARRAGE OK`, `lecture 200`. Sinon, revenir à l'ancienne clé (**sauf si elle a fuité** : corriger alors `.env.production`) : `cp -p .env.production.before-rotation .env.production`, puis la même commande `docker compose … up`.

**4. Donner la nouvelle clé au client**, le redémarrer, puis vérifier qu'il lit ses données. Comme à la mise en place, c'est le client qui efface le fichier de clé, après un appel réussi.

**5. Terminer**
```bash
rm .env.production.before-rotation
exec 9>&-
```

#### Règles pour un client

- Son fichier Compose déclare `ebay-core-clients` en `external: true`. Jamais `ebay-core_default` : il y joindrait Postgres et la sandbox.
- **Il publie `127.0.0.1:<port>:<port>`, jamais `<port>:<port>`** : Docker contourne le pare-feu (`ufw`), et le client serait public sur l'IP du serveur. `tailscale serve` le joint par la boucle locale.
- Aucun service ni alias nommé `postgres` ou `app-production` sur `ebay-core-clients` : `app-production` cherche `postgres` sur ses deux réseaux et pourrait joindre le mauvais conteneur.
- Sa clé est à lui, périmètre `read` seul. `read` ouvre aussi le détail des commandes : nom, adresses et e-mail relais des acheteurs.
- Il appelle le port 3000 sans passer par `tailscaled` : avec `TRUST_PROXY=1`, il peut choisir l'IP comptée, par son propre `X-Forwarded-For`. Il échappe donc à la limite par IP (401 et callback), ou peut épuiser celle d'une autre IP. La limite par clé n'est pas touchée. N'y mettre que des clients de confiance.
- Lui donner un `mem_limit` : il compte dans le budget de « Mémoire ».

### Clé à périmètres et URL de retour (app de facturation)

But : l'app de facturation connecte elle-même des comptes eBay (bouton « Connecter un compte eBay »), sans la clé principale. Il lui faut une clé à périmètres `read` + `accounts:connect` (API 1.7.0) et son URL de retour dans `OAUTH_RETURN_URLS`. Le serveur ne garde que l'**empreinte** SHA-256 de la clé, jamais la clé. Pas de `sudo` : l'utilisateur `deploy` suffit (comme `deploy.sh`).

**Ne lancer cette procédure qu'une fois la release 1.7.0 déployée** : une version plus ancienne ignore les deux variables.

1. **Générer la clé sur le poste de Romain** (macOS), sans l'afficher :
   ```bash
   read -r KEY < <(openssl rand -base64 32)
   printf '%s' "$KEY" | pbcopy                          # à coller dans le gestionnaire de mots de passe, puis dans Vercel
   printf '%s' "$KEY" | shasum -a 256 | cut -d' ' -f1   # empreinte : 64 caractères hexadécimaux, à copier pour l'étape 2
   unset KEY
   ```
   Elle remplace la clé en lecture seule dans l'app de facturation (variable d'environnement Vercel). Une fois l'app passée sur la nouvelle clé, `GATEWAY_READONLY_API_KEY` peut être retirée si rien d'autre ne s'en sert.
2. **Déclarer la clé et l'URL de retour** dans `.env.production` (`ssh ebay-vps`, puis `cd /opt/ebay-core && nano .env.production`). Une ligne chacune, JSON sur une seule ligne, sans guillemets autour :
   ```
   GATEWAY_SCOPED_KEYS=[{"name":"facturbay","sha256":"<empreinte de l'étape 1>","scopes":["read","accounts:connect"]}]
   OAUTH_RETURN_URLS=https://<domaine de l'app de facturation>/<chemin de retour>
   ```
   (Pour que l'app modifie aussi prix et quantité des annonces, ajouter `"listings:write"` à `scopes`, avec `"read"` : sans lui, l'app ne peut pas relire l'annonce après une erreur d'écriture, voir « Relire avant de relancer » dans [src/http/API.md](src/http/API.md).)
   (Pour qu'un client fasse contrôler une annonce avant sa création, ajouter `"listings:validate"` : il n'ouvre que `POST /accounts/:id/listings/validate`, séparément de `"listings:write"`. Rien n'est publié.)
   (Pour qu'un client lise les conversations avec les acheteurs, ajouter `"messages:read"` : il n'ouvre que les deux `GET /accounts/:id/conversations…`. Ni `"read"` ni la clé en lecture seule ne les ouvrent. Ce sont des messages privés : ne le donner qu'au client qui les affiche. Le compte doit avoir le droit eBay `commerce.message`, sinon `409 EBAY_SCOPE_MISSING` : le reconnecter.)
   `name` : minuscules, chiffres et `-`. Limite propre à la clé (facultatif) : ajouter `"rateLimitMax":<entier > 0>` dans son objet (requêtes par fenêtre `RATE_LIMIT_WINDOW_MS`, sinon `RATE_LIMIT_MAX`). Plusieurs clés : plusieurs objets dans le tableau, noms et empreintes différents. Plusieurs URL de retour : séparées par des virgules, `https://` seulement, sans `#`. Le client doit envoyer l'URL **à l'identique** (même chemin, même `/` final). Une erreur de format arrête le démarrage avec la variable en cause (jamais sa valeur).
3. **Recréer l'instance** (un conteneur ne relit son fichier d'environnement qu'à sa création ; la version reste celle de `.env`) :
   ```bash
   cd /opt/ebay-core
   stat -c '%a %n' .env.production   # 600
   docker compose --profile production up -d --force-recreate --wait app-production
   curl -s 127.0.0.1:3001/health     # {"status":"ok"}
   ```
   Échec (`--wait` en erreur) : `docker compose logs --tail 20 app-production` montre la variable refusée ; corriger et relancer.
4. **Vérifier**, avec la nouvelle clé (`read -rs KEY`, coller ; rien ne s'affiche) :
   ```bash
   H=https://<hote>:10000
   curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $KEY" $H/accounts                       # 200 (read)
   curl -s -X DELETE -H "Authorization: Bearer $KEY" $H/accounts/00000000-0000-4000-8000-000000000000          # 403 API_KEY_SCOPE_MISSING
   curl -s -X POST -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
     -d '{"label":"check","returnUrl":"https://autre.example/"}' $H/accounts                                   # 400 VALIDATION_ERROR, rien n'est créé
   unset KEY
   ```
   Puis depuis l'app de facturation : connecter un compte, accepter sur eBay ; le navigateur revient sur l'URL de retour avec `result=connected`, et le compte est `CONNECTED` dans `GET /accounts`.
5. **Sandbox** (facultatif) : même procédure dans `.env.sandbox`, instance `app-sandbox` (port 3000, sans `--profile production`).

Rotation ou fuite de cette clé : refaire les étapes 1 à 3 avec une nouvelle clé (nouvelle empreinte à la place de l'ancienne), puis mettre la nouvelle clé dans Vercel. Retirer l'objet du tableau coupe l'accès.

### Exploitation courante

Depuis `/opt/ebay-core`. `docker compose` lit `.env` seul ; ajouter `--profile production` pour agir aussi sur la production (`up`, `down`, `pull`), sinon elle n'est pas concernée.

- **Mettre à jour** : automatique après chaque merge sur `main` (voir « Déploiement automatique »). À la main, une version précise : `./deploy.sh <sha du commit> <digest>` (sauvegarde, `pull`, `up -d --wait`, contrôle de `/health`, nettoyage des images ; retour à la version précédente si l'un échoue). Les migrations s'appliquent au démarrage.
- **Revenir à une version** : `./deploy.sh <sha du commit> <digest>`. L'image est toujours tirée par son digest (`sha256:` + 64 hexadécimaux) : un tag peut être repoussé, un digest non. Le SHA et le digest de chaque version sont dans le résumé du job `publish` de son run sur `main` (ligne `./deploy.sh <sha> <digest>` à copier) ; la version en place est aussi dans `.env`. Les deux instances tournent toujours la même version : la ligne `EBAY_CORE_TAG=<sha>@<digest>` de `.env`, écrite par `deploy.sh` (sans cette ligne : `main`) ; `docker compose up -d` la relit (Docker utilise le digest, le SHA n'est qu'une étiquette lisible). Les migrations ne se défont pas : si la version cible est antérieure à une migration, restaurer la sauvegarde faite avant la mise à jour.
- **Mettre à jour les fichiers de `deploy/vps/`** : les retélécharger comme à l'étape 6 : `deploy.sh` ne le fait pas. Si `compose.yaml` déclare un réseau externe, créer ce réseau **avant** (« Réseau des clients ») (et recopier les unités systemd si elles ont changé).
- **Logs** : `docker compose logs -f app-sandbox` (ou `app-production`) (JSON, 3 × 10 Mo gardés par conteneur). Ils disparaissent avec le conteneur : une mise à jour ou un `up --force-recreate` repart de zéro ; un simple `restart` les garde. Sauvegardes : `systemctl list-timers ebay-core-backup.timer` et `sudo journalctl -u ebay-core-backup`.
- **Restaurer en place** (sandbox ; production : `app-production`, base et rôle `ebay_production`) : `docker compose stop app-sandbox`, puis `docker compose exec -T postgres pg_restore -U ebay -d ebay_core --role=ebay_sandbox --clean --if-exists --no-owner < /mnt/ebay-core/backups/<fichier>.dump`, puis `docker compose up -d --wait` et vérifier `GET /accounts`. `--role` est indispensable : sans lui, les tables appartiennent au superutilisateur et l'application ne peut plus les lire. Toujours `./restore-check.sh <fichier>` d'abord.
- **Limites mémoire** : voir « Mémoire ». `docker stats --no-stream` pour surveiller.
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
cd /opt/ebay-core && test -x offsite.sh   # déjà là : étape 6 de l'installation, ou étape 5 de la migration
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
Ne pas encore recopier les unités systemd : le service actuel (`backup.sh` seul) continue chaque nuit.

#### 4. Tester un envoi, puis poser le nouveau service

Sur le VPS, d'abord à la main :
```bash
cd /opt/ebay-core && ./backup.sh && ./offsite.sh     # « offsite ok: N uploaded »
./offsite.sh                                         # rien de neuf : « offsite ok: 0 uploaded »
```
Seulement si ces deux envois ont réussi, recopier les unités systemd (le service lance maintenant `offsite.sh` après `backup.sh`) et lancer le service une fois :
```bash
sudo cp /opt/ebay-core/ebay-core-backup.{service,timer} /etc/systemd/system/ && sudo systemctl daemon-reload
sudo systemctl start ebay-core-backup.service && systemctl status ebay-core-backup.service --no-pager
```
Posé avant `offsite.env`, le nouveau service échouerait chaque nuit sur `offsite.sh` (sauvegarde locale faite quand même) : c'est voulu, un oubli de configuration reste visible.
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
3. **Réinstaller le VPS** : étapes 1 à 7 de l'installation, et `.env.production` comme dans « Mise en service de la production » (sans relancer `create-database.sh` : ce sera l'étape 5). Dans `.env.sandbox` et `.env.production`, remettre le **même** `TOKEN_ENCRYPTION_KEY` que chaque instance perdue (gestionnaire de mots de passe) ; les autres secrets peuvent être neufs (une nouvelle `GATEWAY_API_KEY` impose de la changer chez les clients). Pas de `DATABASE_URL` : `create-database.sh` l'écrit.
4. **Copier le dump** sur le VPS, puis l'effacer du poste :
   ```bash
   scp <base>-<date>.dump deploy@<hote>:/mnt/ebay-core/backups/
   ssh deploy@<hote> chmod 600 /mnt/ebay-core/backups/<base>-<date>.dump
   ```
5. **Créer les bases, vérifier, puis restaurer**, Postgres seul démarré. `create-database.sh` crée le rôle et la base vide de l'instance et écrit sa `DATABASE_URL`. `--role` : les tables restaurées appartiennent au rôle de l'instance (sans lui, au superutilisateur, et l'application ne peut plus les lire).
   ```bash
   cd /opt/ebay-core
   docker compose up -d --wait postgres
   ./create-database.sh sandbox
   ./create-database.sh production
   ./restore-check.sh /mnt/ebay-core/backups/ebay_core-<date>.dump          # « restore ok: … (accounts: N, tokens: M) »
   ./restore-check.sh /mnt/ebay-core/backups/ebay_production-<date>.dump
   docker compose exec -T postgres pg_restore -U ebay -d ebay_core --role=ebay_sandbox --no-owner --exit-on-error < /mnt/ebay-core/backups/ebay_core-<date>.dump
   docker compose exec -T postgres pg_restore -U ebay -d ebay_production --role=ebay_production --no-owner --exit-on-error < /mnt/ebay-core/backups/ebay_production-<date>.dump
   docker network create ebay-core-clients     # avant la production, voir « Réseau des clients »
   docker compose --profile production up -d --wait
   curl -s 127.0.0.1:3000/health && curl -s 127.0.0.1:3001/health     # sandbox, puis production
   ```
   Sans production à restaurer : sauter ses lignes et lancer `docker compose up -d --wait`.
6. **Reprendre la suite de l'installation** (Tailscale, sauvegardes planifiées), avec une **nouvelle** clé SSH pour la Storage Box (étapes 2 et 3 ; retirer l'ancienne clé de `.ssh/authorized_keys` du sous-compte). Vérifier `GET /accounts`. Un compte dont le refresh token a changé depuis la sauvegarde passe en `NEEDS_REAUTH` : `POST /accounts/:id/reauth`.

`restore-check.sh` refuse un fichier `.age` : une sauvegarde se déchiffre hors du VPS.

### Déploiement automatique

> **Déploiement = merge dans `main`.** Seul un push sur `main` publie et déploie. Les sous-tâches se mergent dans une branche `story/<nom>` (tests seulement, rien n'est déployé) ; la release est la PR `story/<nom>` → `main`. Correctif urgent : `hotfix/…` → `main`. Circuit complet : `CLAUDE.md`, « Workflow Git ».

Après un `publish` réussi sur `main`, le job `deploy` de la CI lance `deploy.sh` sur le VPS avec le SHA du commit et le digest de l'image que `publish` vient de pousser (`<sha> sha256:<64 hex>`). Chemin : le runner rejoint le tailnet comme nœud **éphémère** tagué `tag:ci-deploy`, puis se connecte en SSH avec une clé qui ne peut lancer que `deploy.sh`. Aucun port public de plus.

`deploy.sh` (dans `/opt/ebay-core`) : refuse tout ce qui n'est pas exactement `<SHA de 40 hexadécimaux> sha256:<64 hexadécimaux>` (un seul espace), sauvegarde locale (`backup.sh` ; l'envoi sur la Storage Box attend la nuit, voir « Copie hors serveur »), `pull` de l'image `:<sha>@<digest>`, `up -d --wait` des deux instances, vérifie que chaque conteneur tourne bien sur ce digest, contrôle `/health` de chacune (sandbox sur 3000, puis production sur 3001), puis supprime les images ebay-core inutilisées. Si `up`, le contrôle du digest ou l'un des `/health` échoue, il remet **les deux** instances à la version d'avant (ligne `EBAY_CORE_TAG` de `.env`) et sort en erreur : le job est rouge. Sans `.env.production`, il ne déploie que la sandbox et l'écrit (`production not configured`). Il n'affiche aucun secret.

Délai : `up --wait` est borné (`--wait-timeout`) ; un dépassement est un échec comme un autre. Verrou : `deploy.sh` prend un verrou `flock` (`.deploy.lock`) ; un second déploiement lancé pendant le premier (à la main ou par la CI) échoue tout de suite, sans rien toucher.

**Premier déploiement** : sans ligne `EBAY_CORE_TAG` (ou avec `main`), il n'y a pas de version précédente fiable (l'image `main` locale peut être n'importe laquelle). Si ce déploiement échoue, `deploy.sh` remet `.env` tel quel, ne relance rien et sort en erreur (`no previous version`) : déployer alors à la main une version connue (`./deploy.sh <sha> <digest>`).

**Mises en garde**
- Le retour arrière ne défait pas une migration : si la version en échec a migré la base, restaurer la sauvegarde faite juste avant par `deploy.sh` (« Restaurer en place »).
- **Ordre de la release de la story production** (deux instances #95, digest #97). La clé SSH ne change pas : `command=` lance toujours `deploy.sh`, qui lit `<sha> <digest>` dans `SSH_ORIGINAL_COMMAND`. Mais l'ancien `deploy.sh` refuse ce format : le VPS doit avoir les nouveaux fichiers **avant** le merge, pour que le job `deploy` de la release passe au vert.
  1. Avant le merge, faire la « Migration vers deux instances » avec les fichiers du dernier commit de `story/production` (tête de la PR de release), en gardant l'image qui tourne (étapes 1 à 9 ; l'étape 9 passe déjà par le nouveau `deploy.sh`). **Aucun hotfix sur `main` entre la migration et le merge de la story** : la CI de `main` n'a pas encore le passage au digest : son job `deploy` enverrait le SHA seul, que le nouveau `deploy.sh` refuse (job rouge, rien de touché). Si un hotfix est inévitable, le déployer à la main : `docker pull ghcr.io/romaindesson/ebay-core:<sha>`, puis relever le digest comme à l'étape 9 de la migration (`docker image inspect … RepoDigests`) et lancer `./deploy.sh <sha> <digest>`.
  2. Vérifier que les instances répondent : `curl -s 127.0.0.1:3000/health`, et `127.0.0.1:3001/health` si la production est configurée.
  3. Merger la story dans `main` : `publish` pousse l'image et son digest, `deploy` appelle `deploy.sh <sha> sha256:<digest>`, le job doit être vert.
  4. Plan B si le job échoue quand même : relancer le job, ou lancer à la main la ligne `./deploy.sh <sha> <digest>` du résumé de `publish`. Un échec de `deploy.sh` remet de lui-même la version d'avant.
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
6. **Premier déploiement** : relancer le job `deploy` du dernier run de `main` (ou fusionner un petit commit). Puis `https://<hote>:8443/health` → 200, et sur le VPS `grep EBAY_CORE_TAG /opt/ebay-core/.env` = `<sha du commit>@<digest du résumé de publish>`.

#### Rotation des secrets

- **Clé SSH** : refaire l'étape 3, mettre à jour `VPS_SSH_KEY`, puis retirer l'ancienne ligne `ebay-core-ci-deploy` de `~/.ssh/authorized_keys`.
- **Client OAuth Tailscale** : en créer un nouveau (étape 1), mettre à jour les deux secrets, puis révoquer l'ancien dans la console.
- **Clé d'hôte** (VPS réinstallé) : refaire l'étape 4 et mettre à jour `VPS_KNOWN_HOSTS`.

#### Désactivation d'urgence

Une seule de ces actions suffit :
- **Révoquer la clé SSH** : retirer sa ligne de `~/.ssh/authorized_keys` sur le VPS (effet immédiat).
- **Couper l'accès réseau** : retirer la règle `tag:ci-deploy` de la politique du tailnet, ou révoquer le client OAuth.
- **Bloquer le job** : dans l'environnement `vps-sandbox`, ajouter un relecteur obligatoire (chaque déploiement attend une approbation), ou supprimer ses secrets (job ignoré).

Ensuite, déployer à la main une version connue : `./deploy.sh <sha> <digest>`.
