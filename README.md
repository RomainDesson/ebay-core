# ebay-core

[![CI](https://github.com/RomainDesson/ebay-core/actions/workflows/ci.yml/badge.svg)](https://github.com/RomainDesson/ebay-core/actions/workflows/ci.yml)

Gateway auto-hébergée qui gère l'authentification OAuth de plusieurs comptes vendeur eBay et expose une API REST simplifiée. Voir [PLAN.md](PLAN.md) pour la feuille de route.

## Démarrer depuis un clone neuf

Prérequis : Node ≥ 20, Docker (pour Postgres), une application eBay (portail développeur eBay > Application Keys) avec un RuName.

```bash
npm install
cp .env.example .env
```

Remplir `.env` (chaque variable y est décrite) :

- `EBAY_APP_ID`, `EBAY_CERT_ID`, `EBAY_DEV_ID`, `EBAY_RUNAME` : identifiants de l'application eBay ;
- `GATEWAY_API_KEY` et `OAUTH_STATE_SECRET` : `openssl rand -base64 32` (une valeur différente pour chacun) ;
- `TOKEN_ENCRYPTION_KEY` : `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`.

`DATABASE_URL` pointe déjà vers le Postgres local de `docker-compose.yml`.

```bash
npm run db:up        # Postgres local (Docker)
npm run db:migrate   # crée les tables
npm run dev          # serveur sur http://localhost:3000
```

## Connecter un compte eBay

Toutes les routes demandent la clé de la gateway, sauf `GET`/`HEAD /health` et le callback OAuth.

```bash
export GATEWAY_API_KEY=...   # la valeur de .env

curl -X POST http://localhost:3000/accounts \
  -H "Authorization: Bearer $GATEWAY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"label": "Ma boutique"}'
```

La réponse contient `account` (résumé du compte, statut `PENDING`) et `authUrl`. Ouvrir `authUrl` dans un navigateur et se connecter avec le compte vendeur : eBay redirige vers `/auth/ebay/callback`, qui enregistre les tokens (refresh token chiffré) et passe le compte en `CONNECTED`.

Le RuName eBay doit rediriger vers ce callback. En local, il faut une URL publique, par exemple avec ngrok :

```bash
ngrok http 3000
```

Puis vérifier la connexion (identité du vendeur lue chez eBay) :

```bash
curl http://localhost:3000/accounts/<id>/me -H "Authorization: Bearer $GATEWAY_API_KEY"
```

## Sécurité

Toutes les routes exigent `Authorization: Bearer <GATEWAY_API_KEY>`, sauf les routes publiques : `GET /health` (et `HEAD /health`, pour les sondes) et `GET /auth/ebay/callback` (ouvert par le navigateur au retour d'eBay). `/health` répond toujours `200 {"status":"ok"}` et n'est pas compté dans la limite par IP : une sonde Docker ou hébergeur peut l'appeler souvent. Sans clé, ou avec une mauvaise clé : `401 UNAUTHORIZED`.

```bash
curl http://localhost:3000/accounts -H "Authorization: Bearer $GATEWAY_API_KEY"
```

- **Générer la clé** : `openssl rand -base64 32` (32 caractères minimum).
- **Changer la clé** : mettre la nouvelle valeur dans `GATEWAY_API_KEY` (`.env` en local, variables de l'hébergeur ailleurs), redémarrer le serveur, puis donner la nouvelle clé aux clients. L'ancienne cesse de fonctionner immédiatement.
- Les réponses et les logs ne contiennent jamais de token eBay, de clé de la gateway ni d'identifiant d'application (test automatique dans `src/http/app/noSecretLeak.test.ts`).
- Limite de débit par clé (routes authentifiées) et par IP (routes publiques, 401), CORS fermé par défaut (`CORS_ORIGINS`), `TRUST_PROXY` à régler derrière un proxy : voir [.env.example](.env.example).

## Routes

| Route | Rôle |
|---|---|
| `GET /health`, `HEAD /health` | Sonde de santé (publique, hors limite par IP) |
| `POST /accounts` | Crée un compte, renvoie l'URL d'autorisation eBay |
| `GET /accounts` | Comptes paginés : `?page=1&pageSize=25` (1 à 100) → `{ items, page, pageSize, total }` ; paramètre invalide → `400 VALIDATION_ERROR` |
| `GET /accounts/:id` | Un compte, avec l'expiration de son refresh token |
| `PATCH /accounts/:id` | Renomme un compte (`{ "label": "..." }`) |
| `DELETE /accounts/:id` | Supprime un compte et ses tokens |
| `POST /accounts/:id/reauth` | Nouvelle URL d'autorisation : compte `NEEDS_REAUTH` ou `PENDING`, ou compte `CONNECTED` auquel il manque un scope de `EBAY_SCOPES` (il passe `NEEDS_REAUTH`, puis le même vendeur doit se reconnecter) ; compte qui a tous les scopes → `409 ACCOUNT_ALREADY_CONNECTED` |
| `GET /accounts/:id/me` | Identité du vendeur chez eBay |
| `GET /accounts/:id/listings` | Annonces actives paginées : `?page=&pageSize=` |
| `GET /accounts/:id/listings/:itemId` | Détail d'une annonce du vendeur, avec `variations` (`[]` pour une annonce simple) : `sku` (`null` si la variation n'a pas de SKU), `attributes` (`{ "Taille": "M" }` ; plusieurs valeurs jointes par `, `), `price`, `quantityAvailable`, `quantitySold` |
| `PATCH /accounts/:id/listings/:itemId` | Change le prix et/ou la quantité d'une annonce active : `{ "price": "12.50", "quantityAvailable": 5 }`, au moins un des deux. `price` : 2 décimales au plus, 1 000 000 au plus, devise de l'annonce. `quantityAvailable` : entier de 0 à 100 000, quantité encore en vente (ventes exclues) ; à 0, eBay laisse l'annonce active ou la termine selon le réglage du compte, la réponse donne le statut relu. Les deux changements partent dans un seul appel eBay : tout ou rien. Si la réponse est une erreur, relire l'annonce avant de relancer : l'écriture a pu réussir. Répond l'annonce relue. Annonce terminée → `409 LISTING_ENDED`. Jamais rejouée par la gateway : après `502 EBAY_AUTH_EXPIRED`, le client relance |
| `PATCH /accounts/:id/listings/:itemId/variations/:sku` | Change le prix et/ou la quantité d'une variation, désignée par son SKU : même corps et mêmes règles que le `PATCH` d'annonce, un seul appel eBay, jamais rejoué. Répond l'annonce relue. SKU inconnu sur l'annonce → `404 NOT_FOUND`. Une variation sans SKU ne peut pas être désignée dans le chemin, donc pas modifiée par la gateway : lui donner un SKU sur eBay. Un SKU avec espaces ou caractères spéciaux s'encode dans l'URL (`encodeURIComponent`) |
| `POST /accounts/:id/listings/:itemId/end` | Termine une annonce avant son échéance : `{ "reason"? }`, parmi `NOT_AVAILABLE` (défaut), `INCORRECT`, `LOST_OR_BROKEN`, `OTHER_LISTING_ERROR`. Répond l'annonce relue (`ENDED`). Une annonce déjà terminée répond 200 sans appel d'écriture : relancer est sans risque. Annonces à prix fixe seulement : les enchères ne sont pas gérées |
| `GET /accounts/:id/orders` | Commandes paginées : `?status=to_ship\|shipped&since=<ISO 8601>&page=&pageSize=`. Sans `since`, eBay ne renvoie que les 90 derniers jours. `status=to_ship` inclut les commandes annulées pas encore expédiées (statut `CANCELLED`). Chaque ligne donne `items[].lineTotal`, le total de la ligne (quantité comprise). Pseudo de l'acheteur seulement. Compte sans le scope `sell.fulfillment` → `409 EBAY_AUTH_REQUIRED` (reconnecter via `POST /accounts/:id/reauth`) |
| `GET /accounts/:id/orders/:orderId` | Détail d'une commande du vendeur : même format que la liste, plus `shipTo` (nom et adresse de livraison, champ absent → `null`, `shipTo: null` sans adresse ; ni téléphone ni e-mail). Id au format `12-34567-89012`. Id mal formé (l'ancien format `itemId-transactionId` compris), commande inconnue ou d'un autre vendeur → `404 NOT_FOUND`. Même scope que la liste |
| `POST /accounts/:id/orders/:orderId/shipping` | Déclare l'expédition de toute la commande (toutes les lignes pas encore expédiées) : `{ "carrier": "COLISSIMO", "trackingNumber": "6A12345678901", "shippedAt"?: "2026-12-05T10:00:00Z" }`. `carrier` est le code transporteur eBay. Répond 200 avec la commande relue, sans adresse. Commande déjà expédiée ou annulée → `409 ORDER_NOT_SHIPPABLE`. Jamais rejouée par la gateway : un second appel créerait un second envoi chez eBay, relire la commande avant de relancer |
| `GET /auth/ebay/callback` | Retour d'eBay après connexion (publique, ouverte par le navigateur) |

Une annonce (`Listing`) : `id`, `title`, `price` (`{ amount, currency }`, montant en chaîne ; prix de la variation la moins chère quand `hasVariations` vaut `true`), `quantityAvailable` (quantité encore en vente : quantité mise en vente moins quantité vendue), `quantitySold` (quantité déjà vendue), `url`, `imageUrl` (ou `null`), `status` (`ACTIVE` ou `ENDED` ; la liste ne renvoie que des `ACTIVE`), `hasVariations` (annonce à variations : `price` est alors le prix de la variation la moins chère, et les quantités sont additionnées sur toutes les variations). Dans une commande, `items[].quantity` est la quantité **achetée** sur la ligne, et `items[].lineTotal` le total de la ligne.

Erreurs au format `{ "error": { "code", "message", "details"? } }`. Si eBay refuse une écriture dans l'état actuel de la ressource (HTTP 409 chez eBay, ex. commande déjà expédiée entre la lecture et l'écriture), la gateway répond `409 EBAY_CONFLICT` : relire la ressource plutôt que relancer. Si eBay refuse la demande elle-même (Trading, ex. quantité 0 sans l'option de rupture de stock), la gateway répond `422 EBAY_REQUEST_REJECTED` avec le code d'erreur eBay dans `details.ebayErrorCode` (nombre) : la demande est à corriger, pas à relancer telle quelle. `502 EBAY_API_ERROR` reste réservé aux pannes (eBay injoignable, 5xx, erreur système eBay, réponse invalide).

## Exemples

Réponses observées pendant la recette sandbox (#37), ids et titres remplacés par des valeurs factices ; la commande est inventée (voir plus bas). `GW` = URL de la gateway (`http://localhost:3000` en local, `https://<hote>:8443` sur le VPS), `K` = `GATEWAY_API_KEY`, `A` = id du compte.

```bash
curl -s "$GW/accounts/$A/listings?page=1&pageSize=25" -H "Authorization: Bearer $K"
```

```json
{"items":[{"id":"123456789012","title":"T-shirt blanc","price":{"amount":"12.00","currency":"USD"},"quantityAvailable":10,"quantitySold":0,"url":"https://www.sandbox.ebay.fr/itm/123456789012","imageUrl":null,"status":"ACTIVE","hasVariations":false}],"page":1,"pageSize":25,"total":1}
```

Les montants (annonces et commandes) sont en chaîne, toujours à deux décimales (`12.00`, `13.50`). `url` est la page de l'annonce sur le marketplace du compte (`https://www.ebay.fr/itm/<itemId>`, `www.sandbox.ebay.fr` en sandbox) ; `imageUrl` vaut `null` quand l'annonce n'a pas de photo. Même règle pour la liste et le détail. `GET $GW/accounts/$A/listings/<itemId>` rend un seul `Listing`, au même format, `ACTIVE` ou `ENDED`.

**Changer le prix et/ou la quantité** (`price` : chaîne, 2 décimales au plus, > 0 et ≤ 1 000 000 ; `quantityAvailable` : entier de 0 à 100 000, ventes exclues) :

```bash
curl -s -X PATCH "$GW/accounts/$A/listings/123456789012" -H "Authorization: Bearer $K" \
  -H "Content-Type: application/json" -d '{"price":"13.50","quantityAvailable":7}'
```

```json
{"id":"123456789012","title":"T-shirt blanc","price":{"amount":"13.50","currency":"USD"},"quantityAvailable":7,"quantitySold":0,"url":"https://www.sandbox.ebay.fr/itm/123456789012","imageUrl":null,"status":"ACTIVE","hasVariations":false}
```

Quantité 0 : si le vendeur a activé l'option de rupture de stock d'eBay, l'annonce reste `ACTIVE` à 0 ; sinon eBay refuse et la gateway répond `422 EBAY_REQUEST_REJECTED` (code eBay 515). Annonces à variations (`hasVariations: true`) : la liste et le détail donnent le prix de la variation la moins chère et les quantités additionnées sur toutes les variations ; `PATCH` sur l'annonce répond `409 LISTING_HAS_VARIATIONS` pour une annonce active, sans écriture : modifier chaque variation par `PATCH …/variations/:sku`. La fin d'annonce marche (elle termine toute l'annonce). Annonces à prix fixe seulement : les enchères ne sont pas gérées.

Limite du sandbox : un vendeur inscrit dans l'UE ne peut rien mettre en vente tant qu'il n'a pas déclaré s'il est particulier ou professionnel (erreur Trading 21532), et l'interface sandbox ne permet pas toujours de le faire. Pour une recette, un vendeur sandbox inscrit aux États-Unis évite ce blocage (prendre l'identifiant complet, préfixe `TESTUSER_` compris).

**Terminer une annonce** (`reason` facultatif : `NOT_AVAILABLE` par défaut, `INCORRECT`, `LOST_OR_BROKEN`, `OTHER_LISTING_ERROR`) ; relancer sur une annonce terminée répond de nouveau 200, sans écriture :

```bash
curl -s -X POST "$GW/accounts/$A/listings/123456789013/end" -H "Authorization: Bearer $K" \
  -H "Content-Type: application/json" -d '{"reason":"NOT_AVAILABLE"}'
```

```json
{"id":"123456789013","title":"T-shirt noir","price":{"amount":"9.00","currency":"USD"},"quantityAvailable":3,"quantitySold":0,"url":"https://www.sandbox.ebay.fr/itm/123456789013","imageUrl":null,"status":"ENDED","hasVariations":false}
```

**Commandes** (`status` : `to_ship` ou `shipped` ; `since` : ISO 8601, pas dans le futur) :

```bash
curl -s "$GW/accounts/$A/orders?status=to_ship&since=2026-11-01T00:00:00Z" -H "Authorization: Bearer $K"
```

Le sandbox eBay n'expose aucune commande dans Sell Fulfillment (achat de test visible côté Trading seulement) : l'exemple ci-dessous montre la forme de la réponse, valeurs inventées.

```json
{"items":[{"id":"12-34567-89012","createdAt":"2026-12-01T10:00:00.000Z","status":"TO_SHIP","buyer":{"username":"buyer_pseudo"},"total":{"amount":"18.50","currency":"EUR"},"items":[{"listingId":"123456789012","title":"T-shirt","sku":null,"quantity":1,"lineTotal":{"amount":"14.50","currency":"EUR"}}]}],"page":1,"pageSize":25,"total":1}
```

`GET $GW/accounts/$A/orders/12-34567-89012` rend la même commande, plus `shipTo` (`fullName`, `addressLine1`, `addressLine2`, `city`, `postalCode`, `stateOrProvince`, `countryCode`, chacun `null` si absent).

**Déclarer l'expédition** de toute la commande (`carrier` : code transporteur eBay, lettres, chiffres, `_`, `-`, 50 caractères au plus ; `trackingNumber` : lettres et chiffres, 50 au plus ; `shippedAt` facultatif, ISO 8601 UTC, pas dans le futur, défaut maintenant). Répond la commande relue (format de la liste, sans adresse). Jamais rejoué : relire la commande avant de relancer.

```bash
curl -s -X POST "$GW/accounts/$A/orders/12-34567-89012/shipping" -H "Authorization: Bearer $K" \
  -H "Content-Type: application/json" -d '{"carrier":"COLISSIMO","trackingNumber":"6A12345678901"}'
```

## Scripts

| Commande | Rôle |
|---|---|
| `npm run dev` | Serveur en watch (tsx) |
| `npm run build` | Compile TypeScript → `dist/` |
| `npm start` | Lance `dist/index.js` (lancer `build` avant) |
| `npm run start:prod` | Production : `prisma migrate deploy` puis `dist/index.js` ; si les migrations échouent, le serveur ne démarre pas (code de sortie non nul) |
| `npm test` | Tests Jest (swc + supertest), sans vérification de types |
| `npm run test:coverage` | Tests + rapport de coverage (objectif 100 %) |
| `npm run test:smoke` | Test de fumée de la gateway buildée (`build` avant) : Postgres Docker jetable sur un port libre, `start:prod`, puis `/health`, 401 sans clé, 200 avec clé, création et suppression d'un compte. Avec `SMOKE_URL` et `SMOKE_API_KEY` : vérifie une gateway déjà déployée (lecture seule). `SMOKE_DATABASE_URL` : base déjà disponible (CI), qui doit être **jetable** : nom de base finissant par `_test` ou `_ci` **et** `ALLOW_DISPOSABLE_DB_WIPE=1`, sinon le script refuse de démarrer (sans afficher l'URL) |
| `npm run test:integration` | Tests d'intégration (`*.integration.test.ts`) sur un vrai Postgres jetable : Docker sur un port libre, migrations, puis Jest. `INTEGRATION_DATABASE_URL` : base déjà disponible (CI), **jetable** (les comptes y sont supprimés) : nom finissant par `_test` ou `_ci` **et** `ALLOW_DISPOSABLE_DB_WIPE=1`, sinon refus. Ne jamais la pointer vers la base de dev. `npm test` n'a pas besoin de base |
| `npm run typecheck` | Vérification des types (`tsc --noEmit`) |
| `npm run lint` / `npm run format` | Biome (lint + format) |
| `npm run db:up` / `npm run db:down` | Démarre / arrête le Postgres local |
| `npm run db:migrate` | Développement seulement : applique les migrations et en crée de nouvelles (`prisma migrate dev`) |
| `npm run db:studio` | Explore la base locale |

## Image Docker

L'image de production (`Dockerfile`, build en plusieurs étapes, utilisateur non root, `HEALTHCHECK` sur `/health`) se configure uniquement par variables d'environnement ([.env.example](.env.example)) ; au démarrage elle applique les migrations (`prisma migrate deploy`) puis lance le serveur.

```bash
docker build -t ebay-core .
docker run --rm -p 3000:3000 --env-file .env.production ebay-core   # DATABASE_URL doit être joignable depuis le conteneur
```

`compose.example.yml` lance l'application et Postgres (volume pour la base) : copier `.env.example` en `.env.production`, y ajouter `POSTGRES_PASSWORD` et `DATABASE_URL=postgresql://ebay:<mot de passe>@postgres:5432/ebay_core`, puis `docker compose --env-file .env.production -f compose.example.yml up -d --build`. **Une seule instance** de l'application : les limites de débit et le verrou de refresh sont en mémoire. `.env.production` n'est jamais commité ni copié dans l'image (`.dockerignore`). `SMOKE_IMAGE=<image> npm run test:smoke` joue le test de fumée contre l'image.

## Déploiement

Instance sandbox : VPS Hetzner (UE) avec Docker Compose, HTTPS par Tailscale (Funnel pour le seul callback OAuth, le reste de l'API dans le tailnet). La CI publie l'image sur GHCR (`ghcr.io/romaindesson/ebay-core`, tags `main` et SHA du commit) à chaque push sur `main` ; rien n'est construit sur le serveur. Fichiers : [deploy/vps/](deploy/vps/) ; procédure pas à pas : [OPERATIONS.md, « VPS : Hetzner + Tailscale »](OPERATIONS.md#vps--hetzner--tailscale). Tout le nécessaire à l'exploitation est dans [OPERATIONS.md](OPERATIONS.md) : instance unique, stockage des tokens, sauvegardes, rotation des secrets, variables obligatoires, healthcheck (`/health`), logs JSON sur stdout (`LOG_LEVEL`), `TRUST_PROXY` et checklist avant mise en ligne. Ne pas définir `DEBUG` : s'il active les logs d'`ebay-api` (`ebay:*`) avec `EBAY_SANDBOX=false`, le démarrage est refusé (avertissement en sandbox).
