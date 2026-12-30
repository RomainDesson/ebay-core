# Architecture

ebay-core est une gateway Node/Express qui connecte des comptes vendeur eBay par OAuth et expose une API REST simple. Ce document donne la vue d'ensemble. Le détail de chaque couche est dans son `README.md`. Les choix et leurs raisons sont dans [DECISIONS.md](DECISIONS.md).

- Utiliser l'API (routes, erreurs, exemples) : [src/http/API.md](src/http/API.md).
- Contrat machine (OpenAPI 3.1, généré) : [src/http/openapi.json](src/http/openapi.json) ; versions : [CHANGELOG.md](CHANGELOG.md).
- Exploiter la gateway (instance, secrets, sauvegardes, VPS) : [OPERATIONS.md](OPERATIONS.md).

## Les couches

```mermaid
flowchart TD
    client["Client (app, serveur MCP externe)"] -- "HTTPS + Bearer" --> http
    ebayweb["eBay (navigateur du vendeur)"] -- "callback OAuth" --> http
    index["index.ts<br/>racine de composition"] -.-> http & services & ebay & store
    http["http/<br/>Express : routes, middleware"] --> services
    services["services/<br/>cas d'usage"] --> ebay
    services --> validation["validation/<br/>ids, zod"]
    services --> store
    ebay["ebay/<br/>seul à parler à eBay"] --> store
    ebay --> api(["API eBay"])
    store["store/<br/>Prisma, Postgres"] --> crypto["crypto/<br/>AES-256-GCM"]
    store --> db[("Postgres")]
```

Hors du schéma :

- `errors/` (erreurs à code stable) est importé par `http/`, `services/`, `ebay/`, `store/` et `validation/`. Lui n'importe rien.
- `config/` : `http/` et `ebay/` n'en prennent que des types ; les valeurs sont lues dans `index.ts`.
- `logging/` (pino) n'est importé que par `index.ts`.
- `store/` ne prend de `crypto/` que le type `TokenCipher` : le chiffreur est créé dans `index.ts` et injecté.
- `contract/` (schémas zod des réponses) n'importe que `zod`. `ebay/` et `services/` en prennent les types de réponse, `http/openapi` les schémas du contrat.

| Couche | Rôle | README |
|---|---|---|
| `index.ts` | Lit la config, crée le stockage, puis les services, puis l'app HTTP | — |
| `config/` | Seul lecteur de `process.env`, config validée par zod | [src/config/README.md](src/config/README.md) |
| `errors/` | `AppError` à code stable, sérialiseur de logs | [src/errors/README.md](src/errors/README.md) |
| `http/` | Adaptateur entrant Express | [src/http/README.md](src/http/README.md) |
| `contract/` | Schémas zod des réponses : types TypeScript et contrat OpenAPI | [src/contract/README.md](src/contract/README.md) |
| `services/` | Cas d'usage : comptes, OAuth, annonces, commandes | [src/services/README.md](src/services/README.md) |
| `ebay/` | Client eBay par compte, refresh, traduction des erreurs eBay | [src/ebay/README.md](src/ebay/README.md) |
| `store/` | Comptes et tokens en Postgres (Prisma) | [src/store/README.md](src/store/README.md) |
| `validation/` | Contrôle d'id et `parseWith` (zod) | [src/validation/README.md](src/validation/README.md) |
| `logging/` | Logger pino JSON | [src/logging/README.md](src/logging/README.md) |
| `crypto/` | Chiffrement du refresh token | [src/crypto/README.md](src/crypto/README.md) |

Les règles d'import sont vérifiées par [src/architecture.test.ts](src/architecture.test.ts). Chaque README de couche les reprend.

Toutes les dépendances sont créées dans [src/index.ts](src/index.ts) et injectées. Aucun singleton avec état. Le seul état en mémoire est le verrou de refresh (voir plus bas) et les compteurs de rate limit : d'où [une seule instance par environnement](OPERATIONS.md#une-seule-instance-par-environnement).

## Une requête de bout en bout

Exemple : `PATCH /accounts/:id/listings/:itemId` avec `{ "price": "12.50" }`.

```mermaid
sequenceDiagram
    participant C as Client
    participant H as http/
    participant S as ListingService
    participant G as EbayGateway
    participant W as withAccount
    participant St as store/
    participant E as eBay
    C->>H: PATCH + Bearer
    H->>H: requestLogger, helmet, CORS, requireApiKey, rate limit, JSON
    H->>S: updateListing(id, itemId, body)
    S->>S: parseAccountId, parseId, parseWith (zod)
    S->>G: reviseListing
    G->>W: lecture GetItem (scope sell.inventory.readonly)
    W->>St: compte + tokens (refresh si besoin)
    W->>E: GetItem
    G->>G: appartenance, LISTING_ENDED, variations
    G->>W: écriture ReviseInventoryStatus (write: true)
    W->>E: ReviseInventoryStatus
    G->>W: relecture GetItem
    G-->>S: ListingDetails (liste blanche)
    S-->>H: ListingDetails
    H-->>C: 200 JSON
```

Étapes, dans l'ordre :

1. **Middleware** ([src/http/app/index.ts](src/http/app/index.ts)) : `requestLogger` (une ligne par requête, sans query string), `helmet`, CORS (fermé par défaut), `requireApiKey`, `/health`, rate limit (par clé, ou par IP pour les routes publiques et les 401), `express.json` (100 ko).
2. **Clé API** : toute route exige `Authorization: Bearer <GATEWAY_API_KEY>`, sauf `PUBLIC_ROUTES` (`GET`/`HEAD /health`, `GET /auth/ebay/callback`). Comparaison en temps constant sur des empreintes SHA-256. Une clé facultative en lecture seule (`GATEWAY_READONLY_API_KEY`) n'ouvre que `GET` et `HEAD` ; toute autre méthode → `403 API_KEY_READ_ONLY`. Les conversations ne s'ouvrent qu'à la clé principale et au périmètre `messages:read`, contrôlé aussi par la route.
3. **Route** ([src/http/routes/accounts.ts](src/http/routes/accounts.ts)) : appelle le service et renvoie son résultat en JSON. Aucune logique.
4. **Service** : valide les entrées. Un id mal formé donne `NOT_FOUND` sans appel. Un corps invalide donne `VALIDATION_ERROR` avec `details.issues`.
5. **Gateway eBay** ([src/ebay/ebayGateway/index.ts](src/ebay/ebayGateway/index.ts)) : chaque appel passe par `withAccount(accountId, call, options)`. Il charge le compte, vérifie le statut `CONNECTED` et les scopes, lit les tokens, rafraîchit si besoin, puis appelle eBay.
6. **Contrôle d'appartenance** : le vendeur de l'annonce ou de la commande est comparé au pseudo du compte, relu en direct. Un autre vendeur donne `NOT_FOUND`.
7. **Réponse** : types maison en liste blanche (`Listing`, `Order`, `AccountSummary`…), jamais le JSON brut d'eBay.
8. **Erreurs** : toute erreur remonte par `next(err)` jusqu'au middleware d'erreurs. Il prend le status dans `HTTP_STATUS_BY_CODE` ([src/http/errorStatus.ts](src/http/errorStatus.ts)) et répond `{ "error": { "code", "message", "details"? } }`. Il logue les 5xx via le sérialiseur, jamais les 4xx.

Une écriture eBay (prix, quantité, fin d'annonce, numéro de suivi) suit toujours le même chemin : **relecture** (appartenance, état), **une seule écriture** jamais rejouée, puis **relecture** pour la réponse.

## Tokens : lecture, refresh et verrou

Tout se passe dans `withAccount` ([src/ebay/ebayClient/index.ts](src/ebay/ebayClient/index.ts)).

1. **Chargement** : compte absent → `NOT_FOUND`. Statut autre que `CONNECTED` → `EBAY_AUTH_REQUIRED`. Scope requis absent → `EBAY_AUTH_REQUIRED` (ou `EBAY_SCOPE_MISSING` si l'appelant passe `missingScopeCode: 'EBAY_SCOPE_MISSING'`), avant toute lecture de token.
2. **Lecture des tokens** à chaque appel, jamais au démarrage. Le client `ebay-api` est recréé à chaque fois (pas de cache). Token illisible (clé changée, ligne altérée) → compte `NEEDS_REAUTH` (seulement si la ligne `Token` n'a pas changé depuis la lecture) et `EBAY_AUTH_REQUIRED`, pour ce compte seulement.
3. **Refresh préventif** : 5 min avant l'expiration de l'access token.
4. **Verrou par compte** : une `Map<accountId, Promise>`. Les appels simultanés d'un même compte partagent un seul refresh. L'entrée est retirée à la fin. Sous le verrou, les tokens sont relus : si un autre refresh vient de finir, on les reprend sans appeler eBay.
5. **Écriture conditionnelle** : `TokenStore.replace(id, accessTokenLu, nouveaux)` n'écrit que si l'access token stocké est encore celui lu au début. Sinon (reconnexion, suppression), on relit l'état : compte supprimé → `NOT_FOUND`, non `CONNECTED` → `EBAY_AUTH_REQUIRED`, sinon les tokens stockés. Une reconnexion gagne toujours sur un refresh.
6. **Refresh token refusé** (`invalid_grant`) : `markNeedsReauth(id, accessTokenLu)`, conditionnel lui aussi (ligne du compte verrouillée d'abord, pour voir une reconnexion qui vient d'aboutir), puis `EBAY_AUTH_REQUIRED` (409).
7. **401 eBay** sur un token encore valide (HTTP 401, ou codes Trading 21917053, 21916984, 931, 932) : refresh forcé (même verrou), puis :
   - lecture : rejouée une fois ; second 401 → `EBAY_AUTH_EXPIRED` (502) ;
   - écriture (`write: true`) : jamais rejouée, `EBAY_AUTH_EXPIRED` remonte et le client décide.

```mermaid
flowchart TD
    A[withAccount] --> B{compte CONNECTED<br/>et scopes ?}
    B -- non --> X1[NOT_FOUND / EBAY_AUTH_REQUIRED]
    B -- oui --> C[lire les tokens]
    C --> D{expire dans<br/>moins de 5 min ?}
    D -- oui --> R[refresh sous verrou]
    D -- non --> E[appel eBay]
    R --> E
    E -- 401 --> F[refresh forcé sous verrou]
    F --> G{écriture ?}
    G -- oui --> X2[EBAY_AUTH_EXPIRED]
    G -- non --> H[rejeu unique]
```

## Connexion d'un compte (OAuth)

```mermaid
sequenceDiagram
    participant C as Client
    participant G as Gateway
    participant V as Navigateur du vendeur
    participant E as eBay
    C->>G: POST /accounts { label }
    G->>G: compte PENDING, state signé (HMAC, 15 min, nonce)
    G-->>C: { account, authUrl }
    C->>V: ouvre authUrl
    V->>E: connexion et consentement
    E->>V: redirection vers le RuName
    V->>G: GET /auth/ebay/callback?code&state
    G->>G: vérifie le state AVANT tout appel eBay
    G->>E: échange du code, puis identité du vendeur
    G->>G: AccountStore.connect : tokens + ebayUserId + scopes + CONNECTED en une écriture
    G-->>V: page HTML « compte connecté »
```

- `connect` n'accepte qu'un compte `PENDING`, ou `NEEDS_REAUTH` avec le même vendeur (ou aucun connu), ou `CONNECTED` à qui il manque un scope, avec le même vendeur. Le contrôle est dans le filtre de l'écriture, jamais lire puis écrire.
- Un autre vendeur → `EBAY_ACCOUNT_MISMATCH`. Un vendeur déjà rattaché ailleurs → `EBAY_ACCOUNT_ALREADY_LINKED` (index unique sur `ebayUserId`). Compte supprimé entre-temps → `NOT_FOUND`. Dans ces cas, rien n'est écrit.
- Les scopes enregistrés sont ceux accordés par eBay, sinon ceux demandés. Source unique : `EBAY_SCOPES` ([src/ebay/scopes.ts](src/ebay/scopes.ts)). Ajouter un scope impose `POST /accounts/:id/reauth` sur chaque compte, qui reste `CONNECTED` et sert ses appels pendant le parcours ; d'ici là, son `reconnectRequired` vaut `true` (procédure : [OPERATIONS.md](OPERATIONS.md#ajout-de-scopes-ebay--reconnexion-des-comptes)).
- Les erreurs du callback sont rendues en page HTML (le vendeur est dans son navigateur), texte échappé.

## Données

Deux tables ([prisma/schema.prisma](prisma/schema.prisma)) :

- `Account` : `id` (UUID), `label`, `ebayUserId` (unique), `marketplaceId`, `status` (`PENDING`, `CONNECTED`, `NEEDS_REAUTH`), `scopes`.
- `Token` : un par compte, supprimé en cascade. Access token en clair, refresh token chiffré (AES-256-GCM, `accountId` en donnée authentifiée).

Une instance sert un seul environnement eBay (sandbox ou production, `EBAY_SANDBOX`).

## Tests

- `npm test` : Jest, sans base ni réseau. Prisma est mocké, la couche HTTP d'`ebay-api` est remplacée par des `jest.fn`.
- `npm run test:integration` : écritures conditionnelles, index unique et cascade sur un vrai Postgres jetable.
- `npm run test:smoke` : la gateway buildée, en HTTP réel.
- [src/architecture.test.ts](src/architecture.test.ts) : règles d'import et conventions (pas de `process.env` hors `config/env`, pas de `console.*`, status HTTP posé seulement par le middleware d'erreurs).
- [src/http/app/noSecretLeak.test.ts](src/http/app/noSecretLeak.test.ts) : aucune route ne renvoie de secret, corps ni en-têtes.
