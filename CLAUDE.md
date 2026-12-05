# ebay-core

Gateway Node/Express auto-hébergée (hébergement à choisir) qui gère l'OAuth de comptes vendeur eBay et expose une API REST simplifiée. Feuille de route : [PLAN.md](PLAN.md). Suivi : issues GitHub et un milestone par phase (`gh issue list`, `gh api repos/RomainDesson/ebay-core/milestones`) ; `tickets/` est une archive en lecture seule. Aucune issue ne décrit une faille non corrigée (dépôt public) : titre et description neutres, détails dans les notes locales.

## Commandes

| Commande | Rôle |
|---|---|
| `npm run dev` | Serveur en watch (`tsx watch src/index.ts`) |
| `npm run build` | `tsc -p tsconfig.build.json` → `dist/` (tests exclus) |
| `npm start` | `node dist/index.js` (lancer `build` avant) |
| `npm run start:prod` | Production : `prisma migrate deploy` puis `node dist/index.js` (échec des migrations → pas de serveur, code non nul). `prisma` est une dépendance de prod (`npm ci --omit=dev` marche) |
| `npm test` | Jest |
| `npm run test:coverage` | Jest + coverage (objectif 100 %) |
| `npm run typecheck` | `tsc --noEmit`, tests compris |
| `npm run lint` / `npm run format` | Biome (vérification / correction) |
| `npm run db:up` / `npm run db:down` | Postgres local (Docker Compose, `docker-compose.yml`) |
| `npm run db:migrate` | Dev seulement (jamais en production), `prisma migrate dev` : applique les migrations (et en crée une si `prisma/schema.prisma` a changé) |
| `npm run db:studio` | Prisma Studio (exploration de la base locale) |

La CI (`.github/workflows/ci.yml`, sur chaque PR et chaque push sur `main`) rejoue `typecheck`, `lint`, `build`, `test:coverage` (seuil 100 % dans `jest.config.js`) et `npm audit --omit=dev --audit-level=high`, sans secret ni base : elle doit être verte avant tout merge.

TypeScript 7 n'a pas d'API JS : Jest transpile avec `@swc/jest` **sans vérifier les types**. Lancer `npm run typecheck` en plus des tests.

Le client Prisma est généré dans `src/generated/prisma` (ignoré par Git, regénéré par `postinstall`) ; après une modification de `prisma/schema.prisma`, lancer `npm run db:migrate` (qui regénère le client). `prisma.config.ts` ne sert qu'à la CLI Prisma.

## Architecture

TypeScript strict, CommonJS, Node ≥ 20, imports relatifs (l'alias `@/` n'existe que dans Jest).

| Couche | Rôle |
|---|---|
| `index.ts` | Racine de composition : lit la config, instancie stockage → services, puis l'app HTTP |
| `config/` | Seul lecteur de `process.env` ; config validée (zod) et découpée en sections, chaque adaptateur ne reçoit que la sienne |
| `errors/` | Erreurs neutres (`AppError` à code stable, sans status HTTP) et sérialiseur de logs générique |
| `http/` | Adaptateur entrant Express : routes, middleware, table code → status HTTP |
| `mcp/` (à venir) | Second point d'entrée (serveur MCP), au même niveau que `http/`, sur les mêmes services |
| `services/` | Cas d'usage (comptes, OAuth, annonces, commandes) ; parlent à eBay via l'interface `EbayGateway` de `ebay/`. Pagination partagée dans `services/pagination` (`Page<T>` = `{ items, page, pageSize, total }`, `paginationSchema` : `page` ≥ 1, `pageSize` 1 à 100, défauts 1 et 25) |
| `ebay/` | Seul endroit qui parle à eBay (`ebay-api`, `axios`) : client par compte avec refresh (seul point d'entrée : `withAccount`), OAuth, scopes (liste unique `EBAY_SCOPES`, exposée hors de `ebay/` par `EbayOAuthClient.scopes`), erreurs eBay → `AppError` |
| `store/` | Persistance Postgres via Prisma : interfaces `TokenStore` (tokens) et `AccountStore` (comptes, statuts) et leurs implémentations Prisma ; Prisma ne sort jamais de cette couche |
| `validation/` | Contrôle d'id de compte (`accountIdSchema`, `parseAccountId` → `NOT_FOUND`) et `parseWith` (zod → `VALIDATION_ERROR` avec `details.issues`), partagés par `services/` et `ebay/` |
| `crypto/` | Chiffrement des secrets stockés (AES-256-GCM, `accountId` en donnée authentifiée) |

Règles d'import (celles qui sont vérifiables le sont dans `src/architecture.test.ts`) :

- `validation/` n'importe que `zod` et `errors/` ; un dossier de `services/` n'en importe pas un autre (sauf `pagination`, `oauthState`).
- `errors/`, `config/` et `crypto/` ne dépendent d'aucune autre couche ; `errors/` n'importe même aucune lib.
- `http/` (et `mcp/`) n'importent ni `store/`, ni `ebay/`, ni les libs eBay (`axios`, `ebay-api`), ni Prisma : seulement les services (via les ports de `http/routes/types.ts`, des `Pick` des classes de service), `errors/` et les types de `config/` (`import type` uniquement) ; jamais `crypto/`.
- `services/` n'importe ni Express ni `crypto/` ; Prisma reste dans `store/`, les libs eBay dans `ebay/`.
- `ebay-api` et `axios` ne sont importés que dans `ebay/` ; `ebay/` n'importe ni `http/`, ni `services/`, ni Prisma (il utilise les interfaces de `store/`). `services/` et `ebay/` n'importent jamais les implémentations `store/prisma*`. Les types eBay bruts ne sortent pas de `ebay/` (ex. `SellerIdentity`).
- `store/` n'importe ni `services/` ni `http/` ; `@prisma/client`, l'adaptateur et `src/generated/` ne sont importés que dans `store/`.
- Les dépendances sont injectées depuis `index.ts` (configs, stockage, services, sérialiseur de logs) ; pas de singleton avec état.
- Les services prennent un `accountId` explicite et ne gardent pas d'état de token entre deux appels.

## Stockage (`store/`) et chiffrement (`crypto/`)

- Le reste du code ne parle qu'aux interfaces `TokenStore` / `AccountStore` (`store/tokenStore.ts`, `store/accountStore.ts`), jamais aux types Prisma.
- `TokenStore` ne gère que les tokens ; tout changement de statut de compte passe par `AccountStore`. Une opération qui doit écrire plusieurs choses ensemble (ex. `connect` en p2-02 : tokens + `ebayUserId` + `CONNECTED`) se fait dans une transaction côté store.
- Le refresh token n'est jamais stocké en clair : chiffré par `crypto/tokenCipher` avec l'`accountId` en donnée authentifiée (un token ne se déchiffre que pour son compte). `TOKEN_ENCRYPTION_KEY` ne change pas sans reconnecter les comptes. L'access token, lui, est stocké en clair (durée de vie ~2 h ; il sert aussi de marqueur aux écritures conditionnelles ci-dessous).
- Aucune erreur Prisma brute ne sort de `store/` : tout passe par `StoreError` (nom + code Prisma, jamais le message, qui recopie les arguments de l'appel). `redactPrismaLog` est l'expurgeur Prisma du sérialiseur de logs construit dans `index.ts`.
- Un token illisible (clé changée, ligne altérée) devient `UnreadableTokenError` (code interne `TOKEN_UNREADABLE`) ; le service le traduit en `EBAY_AUTH_REQUIRED` pour ce compte seulement.
- Les tokens sont lus dans le `TokenStore` à chaque appel eBay (`ebay/ebayClient`, `withAccount(accountId, call)`), jamais au démarrage, et le client `ebay-api` est recréé à chaque fois (pas de cache de clients) : un compte illisible ne bloque ni le démarrage ni les autres comptes, et rien n'est à invalider à la reconnexion.
- 401 eBay (HTTP 401, ou son équivalent Trading en HTTP 200 + `Ack: Failure` : codes 21917053, 21916984, 931, 932, reconnus par `isTokenRefused` dans `ebay/ebayErrors`) sur un access token encore valide : `withAccount` force un refresh (même verrou, rafraîchit seulement si le token stocké est celui qui a pris le 401) puis rejoue l'appel une seule fois ; second 401 → `EBAY_AUTH_EXPIRED` (502). Tout appel eBay passe par `withAccount`. **Une écriture n'est jamais rejouée** (`withAccount(id, call, { write: true })`) : sur un 401, le refresh forcé a lieu (l'appel suivant passera), puis `EBAY_AUTH_EXPIRED` (502) remonte et le client relance lui-même ; pas de rejeu non plus après un timeout ou un 5xx.
- Refresh : access token rafraîchi 5 min avant l'échéance, nouveaux tokens sauvés avant usage.
- Écritures de fin de refresh **conditionnelles** (pas d'écriture inconditionnelle dans `TokenStore`) : `TokenStore.replace(id, accessTokenLu, tokens)` et `AccountStore.markNeedsReauth(id, accessTokenLu?)` n'écrivent que si le compte est toujours dans l'état lu au début du refresh (marqueur : l'access token stocké, en clair, qui change à chaque refresh et à chaque connexion ; `NEEDS_REAUTH` seulement depuis `CONNECTED`), filtre dans la même écriture (`updateMany`), jamais lire puis écrire. Écriture refusée (`false`) → rien n'est écrit et le client relit l'état : compte supprimé → `NOT_FOUND`, compte non `CONNECTED` → `EBAY_AUTH_REQUIRED`, sinon il utilise les tokens stockés (une reconnexion gagne toujours sur un refresh). Seul état en mémoire : le verrou de refresh par compte (`Map<accountId, Promise>`, vidé à la fin du refresh), qui relit les tokens sous verrou. `invalid_grant` (ou tokens illisibles) → compte `NEEDS_REAUTH` + `EBAY_AUTH_REQUIRED` (409) ; un compte non `CONNECTED` répond `EBAY_AUTH_REQUIRED` sans appel eBay ; un id inconnu ou mal formé → `NOT_FOUND`.
- Tests : Prisma est mocké (faux client `jest.fn`) ; `npm test` n'a jamais besoin de base.

## Variables d'environnement

Voir [.env.example](.env.example). Validées au démarrage par `src/config/env` : une variable manquante ou invalide arrête le serveur (`exit 1`) avec la liste des problèmes. Garde-fous : `TRUST_PROXY=true` est refusé (nombre de proxys ou liste d'adresses) ; un `DEBUG` qui active un namespace d'`ebay-api` (`ebay:*`, `e*`, `*` : même sémantique que la lib `debug`, exclusions `-` comprises) est refusé quand `EBAY_SANDBOX=false`, et donne un avertissement (`parseConfig(env, { warn })`) en sandbox. Ces messages n'affichent jamais la valeur de `DEBUG`.

## Conventions

- **`process.env` uniquement dans `src/config/env/`** (vérifié par `src/architecture.test.ts`, qui interdit aussi tout `.js` dans `src/`).
- **Erreurs** : lever une `AppError(code, message, { cause, details })`. Toute erreur sort par `next(err)` (handlers async enveloppés dans `asyncHandler`) jusqu'au middleware central, qui rend `{ "error": { "code", "message", "details"? } }`. Aucune route ni middleware ne répond lui-même une erreur. Le status HTTP vient d'une seule table dans `http/` : 401 est réservé à la clé de la gateway, les erreurs d'autorisation eBay ne sont jamais en 401. Codes en `MAJUSCULES_ANGLAISES`. Chaque adaptateur sortant traduit ses propres erreurs (eBay → `fromEbayError`).
- **Messages d'erreur, logs, noms et commentaires en anglais.**
- **Pas de secret dans les logs** : ni token, ni identifiants d'application, ni corps de réponse eBay, ni en-têtes. Jamais d'objet d'erreur brut dans un log : passer par le sérialiseur (paramètre `logSerializer` obligatoire de `createApp`, sans défaut : celui construit avec les expurgeurs de chaque source, ex. `redactEbayError` côté eBay pour les erreurs axios et `ebay-api`, dont le `meta` contient en-têtes et corps, `redactPrismaLog` côté `store/`). Une valeur qui n'est pas une `Error` n'est jamais loguée, seulement son type. Les 5xx sont logués par le middleware, pas les 4xx.
- **Clé API** : toute route est protégée par défaut (`Authorization: Bearer <GATEWAY_API_KEY>`, middleware `requireApiKey` monté avant les routers dans `createApp`). Pour déclarer une route publique, l'ajouter explicitement (méthode + chemin exact) à `PUBLIC_ROUTES` dans `http/app/index.ts` : aujourd'hui seulement `GET /health`, `HEAD /health` et `GET /auth/ebay/callback`. `/health` (constante `{status:'ok'}`, aucune donnée) est monté avant les limiteurs dans `createApp` : il n'est pas compté par IP, pour les sondes d'hébergeur. Les autres routes publiques sont comptées par IP (rate limit) ; une nouvelle route publique doit rester sans donnée sensible.
- **Aucun secret dans les réponses ni dans les logs** : ni token eBay (access ou refresh), ni `GATEWAY_API_KEY`, ni Cert ID, ni secret du `state`, ni en-tête `Authorization`. `src/http/app/noSecretLeak.test.ts` énumère les routes depuis la pile Express et vérifie corps et en-têtes de chaque réponse : toute nouvelle route y est testée automatiquement, ne pas le contourner. Les réponses passent par des types en liste blanche (`AccountSummary`, `SellerIdentity`).
- **Connexion d'un compte (OAuth)** : `POST /accounts` crée un compte `PENDING` et renvoie l'URL eBay ; le `state` est signé HMAC-SHA256 (`OAUTH_STATE_SECRET`, `services/oauthState`) avec `accountId`, expiration (15 min) et nonce. Le callback vérifie le `state` avant tout appel eBay, puis `AccountStore.connect` écrit tokens + `ebayUserId` + `CONNECTED` en une seule écriture. Un compte = un seul vendeur eBay : `connect` n'accepte que `PENDING`, ou `NEEDS_REAUTH` avec le même `ebayUserId` (ou aucun connu), contrôlé dans la même écriture (filtre du `where`, jamais lire puis écrire) ; un autre vendeur → `EBAY_ACCOUNT_MISMATCH` (409). `ebayUserId` est unique en base : un vendeur déjà rattaché à un autre compte → `EBAY_ACCOUNT_ALREADY_LINKED` (409, id du compte existant dans `details`). Dans les deux cas rien n'est écrit. Compte supprimé pendant le passage sur eBay : `connect` renvoie `null` → `NOT_FOUND`. Le callback enregistre aussi les scopes (`Account.scopes`, relus par le refresh) : ceux accordés par eBay s'il les renvoie, sinon ceux demandés. Source unique : `EbayOAuthClient.scopes` (= `EBAY_SCOPES`, celle de l'URL d'autorisation) ; `AccountService` n'a pas de liste à lui (création, `connect`, reauth). **Un scope ajouté à `EBAY_SCOPES` impose de reconnecter chaque compte** : `POST /accounts/:id/reauth` sur un compte `CONNECTED` à qui il manque un scope le passe en `NEEDS_REAUTH` (une seule écriture, filtrée sur les scopes), puis le flux ci-dessus s'applique (même vendeur exigé) ; un compte qui a tous les scopes → `ACCOUNT_ALREADY_CONNECTED` (409). Une opération eBay qui exige un scope le déclare (`withAccount(id, call, { requiredScopes })`) : scope absent → `EBAY_AUTH_REQUIRED` (409) avant toute lecture de token, tout appel eBay et tout refresh forcé, sans changement de statut. Seule exception au format JSON : les erreurs du callback (ouvert dans le navigateur) sont rendues en page HTML par le middleware central (`res.locals.htmlErrors`), texte échappé.
- **Gestion des comptes** : `GET /accounts` (paginé : `{ items, page, pageSize, total }`, `page` / `pageSize` comme les annonces), `GET|PATCH|DELETE /accounts/:id`, `POST /accounts/:id/reauth`. Les entrées sont validées par des schémas zod via `parseWith` (`validation/`, réutilisable par le futur MCP) ; un id non UUID → `NOT_FOUND` sans requête en base, sur toutes les routes (une seule règle, `parseAccountId`, aussi utilisée par `ebay/`). Les réponses passent par `AccountSummary` (liste blanche de champs : jamais de token ni de scopes). La suppression efface les tokens par cascade (`onDelete: Cascade`).
- **Réponses normalisées** : ne pas renvoyer le JSON brut d'eBay dans les nouvelles routes (format maison stable, voir PLAN.md phase 4). Les données eBay sont validées à la lecture : un champ obligatoire absent ou invalide rejette la réponse en `EBAY_API_ERROR` (jamais de `"undefined"` ni de `NaN`).
- **Commandes** : `GET /accounts/:id/orders` (Sell Fulfillment `getOrders`, scope `sell.fulfillment` exigé via `requiredScopes`, paginé comme les annonces). Filtres `status` (`to_ship` / `shipped`) et `since` (ISO 8601, pas dans le futur ; absent → 90 derniers jours côté eBay), validés par zod puis traduits en filtre eBay sans concaténer d'entrée brute. Type `Order` en liste blanche : pseudo de l'acheteur seulement (ni nom ni adresse), montants en chaîne, dates ISO UTC, `items[].lineTotal` = `lineItemCost` d'eBay (quantité comprise) ; une commande sans ligne → `EBAY_API_ERROR`. `GET /accounts/:id/orders/:orderId` (Fulfillment `getOrder`, même scope) : `OrderDetails` = `Order` + `shipTo` (nom et adresse de livraison, champ absent → `null`, `shipTo: null` si eBay n'envoie aucune adresse ; jamais téléphone ni e-mail ; seul le détail les expose). `orderId` au format eBay (`12-34567-89012`, ou l'ancien `itemId-transactionId`), sinon `NOT_FOUND` sans appel ; 404 eBay → `NOT_FOUND` (commande inconnue ou d'un autre vendeur : `getOrder` est limité au vendeur du token, et l'appel vise l'URL de la commande, donc un 404 ne peut porter que sur elle).
- **Annonces** : `GET /accounts/:id/listings` (actives, paginées, Trading `GetMyeBaySelling`) et `GET /accounts/:id/listings/:itemId` (Trading `GetItem`, `ACTIVE` ou `ENDED`). Trading identifie le vendeur par son pseudo, pas par `ebayUserId` (id immuable de `commerce.identity`) : l'appartenance compare `Seller.UserID` au `username` lu en direct. Annonce d'un autre vendeur ou inconnue (code Trading 17) → `NOT_FOUND`. `PATCH /accounts/:id/listings/:itemId` (`{ "price": "12.50" }`, chaîne à 2 décimales au plus, > 0 et ≤ 1 000 000 (`MAX_PRICE`, garde contre une faute de frappe), dans la devise de l'annonce ; schéma zod strict) : l'annonce est relue d'abord (même contrôle d'appartenance, `NOT_FOUND` sinon ; terminée → `LISTING_ENDED` 409), puis Trading `ReviseInventoryStatus` en écriture, puis relue pour la réponse (`Listing`). Si cette relecture échoue, le client reçoit une erreur alors que le prix a changé : le futur MCP ne doit pas en conclure que l'écriture a échoué, mais relire l'annonce (`GET`) avant de relancer. Scopes déclarés : `sell.inventory.readonly` pour les lectures Trading, `sell.inventory` pour l'écriture (dans `EBAY_SCOPES` depuis la phase 2 : aucune reconnexion). Quota Trading dépassé (HTTP 200 + `Ack: Failure`, code 518 ou 218050 dans n'importe laquelle des `<Errors>`) → `EBAY_RATE_LIMIT`, prioritaire sur le code 17. Quantité, même règle pour la liste et le détail : `quantity` = `Quantity` − `QuantitySold` (`QuantityAvailable` n'est pas lu) ; négative → `EBAY_API_ERROR`. `total` de la liste obligatoire dès qu'eBay renvoie une `ActiveList` (pas d'`ActiveList` → `{ items: [], total: 0 }`).
- **OAuth** : corps de requête construits avec `URLSearchParams`, jamais par concaténation.
- Tests HTTP : `supertest` sur `createApp(...)` avec des ports de services mockés. Pour faire tourner la vraie couche `ebay/`, injecter une fausse couche HTTP `ebay-api` (`EbayHttpRequest` : `get`, `postForm`… en `jest.fn`) dans `createEbayClientFactory` / `createEbayOAuthClient` ; les erreurs simulées sont de vraies `AxiosError`. Ne jamais lire le vrai `.env` ni toucher une vraie base depuis les tests.

## Fichiers locaux sensibles

`.env` est ignoré par Git mais nécessaire en local : ne pas le supprimer, l'afficher ni le commiter. `tokens.json` (ancien stockage mono-compte, plus lu par le code) reste ignoré : ne jamais l'afficher ni le commiter. Le dépôt GitHub est public.

## Workflow Git

Une branche par issue (`feat/pN-XX-…` ou `fix/…`), commits, push de la branche, puis une PR vers `main` dont la description contient `Closes #N` (le merge ferme l'issue). La revue commente la PR ; après une revue 🟢, merge de la PR avec `gh pr merge --merge` (merge commit, pas de squash). Le statut vit dans l'issue et son milestone : `tickets/` n'est plus mis à jour.
