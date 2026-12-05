# Exploitation

Indépendant de l'hébergeur. Variables : [.env.example](.env.example) ; image : section « Image Docker » du [README](README.md).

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

À sauvegarder : la base Postgres **et** `TOKEN_ENCRYPTION_KEY`, dans un lieu différent (gestionnaire de secrets). Sans la clé, la sauvegarde ne donne que des comptes à reconnecter.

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
