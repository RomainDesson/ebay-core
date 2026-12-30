# http/

Adaptateur entrant Express : middleware, routes, traduction des erreurs en réponses HTTP.

Ce fichier décrit la structure interne de la couche. Pour **utiliser** l'API (routes, corps, erreurs, exemples), lire le guide client [API.md](API.md). Vue d'ensemble : [ARCHITECTURE.md](../../ARCHITECTURE.md).

## Rôle

- `createApp(deps)` construit l'app Express sans écouter (testable avec supertest). `index.ts` appelle `listen`.
- Les routes ne font qu'appeler un service et renvoyer son résultat en JSON. Validation, règles métier et appels eBay sont dans `services/` et `ebay/`.
- Le middleware d'erreurs est le seul à fixer un status HTTP.

## Imports

| Peut importer                                                                     | Ne doit pas importer                |
| --------------------------------------------------------------------------------- | ----------------------------------- |
| `services/` (types des classes, pour les ports)                                   | `store/`, `ebay/`, `crypto/`        |
| `contract/`, `validation/` et `services/*/schemas.ts` (pour `openapi/` seulement) |                                     |
| `errors/`                                                                         | `ebay-api`, `axios`, `pino`, Prisma |
| `config/` en `import type` seulement                                              | `config/` par valeur                |
| `express` et ses middleware, `node:crypto`                                        |                                     |

Vérifié par `architecture.test.ts` : « should not import src/store, src/ebay nor src/crypto from src/http », « should import src/config from src/http with import type only », et les règles globales sur `ebay-api`/`axios`, `pino` et Prisma.

Les services sont reçus par des **ports** ([routes/types.ts](routes/types.ts)) : des `Pick` des classes de service. Un test injecte des mocks de ces ports.

## Fichiers clés

| Fichier                                                       | Rôle                                                                                                                      |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| [app/index.ts](app/index.ts)                                  | `createApp`, ordre des middleware, `PUBLIC_ROUTES`                                                                        |
| [routes/accounts.ts](routes/accounts.ts)                      | Comptes, annonces, commandes (`/accounts/...`)                                                                            |
| [routes/conversations.ts](routes/conversations.ts)            | Messages privés : routeur exact, `requireScope('messages:read')`, `no-store`                                              |
| [routes/auth.ts](routes/auth.ts)                              | Callback OAuth `GET /auth/ebay/callback`, rendu HTML                                                                      |
| [routes/health.ts](routes/health.ts)                          | `GET /health` → `{ status: 'ok' }`                                                                                        |
| [routes/types.ts](routes/types.ts)                            | Ports des services                                                                                                        |
| [middleware/requireApiKey](middleware/requireApiKey/index.ts) | Clé `Bearer` en temps constant (SHA-256) ; clé en lecture seule : `GET`/`HEAD`, sinon 403 ; `requireScope` pour une route |
| [middleware/security.ts](middleware/security.ts)              | Rate limit (par clé, par IP, sur rejet), CORS, helmet                                                                     |
| [middleware/requestLogger](middleware/requestLogger/index.ts) | Une ligne de log par requête                                                                                              |
| [middleware/errorHandler](middleware/errorHandler/index.ts)   | Format `{ error: { code, message, details? } }`, log des 5xx, page HTML du callback                                       |
| [errorStatus.ts](errorStatus.ts)                              | `HTTP_STATUS_BY_CODE` : seule table code → status                                                                         |
| [asyncHandler.ts](asyncHandler.ts)                            | Passe les promesses rejetées à `next` (Express 4 ne le fait pas)                                                          |
| [logger.ts](logger.ts)                                        | Type `HttpLogger` : un logger pino convient, sans importer pino                                                           |
| [pages/htmlPage.ts](pages/htmlPage.ts)                        | Petite page HTML, texte échappé                                                                                           |
| [openapi/index.ts](openapi/index.ts)                          | Générateur du contrat : une `RouteSpec` par route, schémas zod d'entrée et de `contract/`                                 |
| [openapi.json](openapi.json)                                  | Contrat OpenAPI 3.1 généré par `npm run openapi` : seul fichier ni `.ts` ni `.md` admis dans `src/`                       |

Ordre dans `createApp` : `requestLogger` → helmet → `noStoreConversations` → CORS → `requireApiKey` → `/health` → limiteurs (`byRejection`, `byKey`, `byIp`) → `express.json` (100 ko) → routes → 404 → middleware d'erreurs.

## Pièges

- **Toute route est protégée par défaut.** Une route publique s'ajoute explicitement à `PUBLIC_ROUTES` (méthode + chemin exact) et ne doit exposer aucune donnée sensible.
- **Jamais de `res.status(...)` hors du middleware d'erreurs** (vérifié par `architecture.test.ts`). Une création répond donc 200, pas 201. Une route lève une `AppError` ou la laisse remonter ; les handlers async passent par `asyncHandler`.
- **401 est réservé à la clé de la gateway.** Les erreurs d'autorisation eBay sont en 409 (`EBAY_AUTH_REQUIRED`) ou 502 (`EBAY_AUTH_EXPIRED`).
- **Nouvelle route** :
  - elle est testée automatiquement par [app/noSecretLeak.test.ts](app/noSecretLeak.test.ts), qui énumère la pile Express : ne pas la contourner ;
  - une route POST/PATCH a besoin d'un corps **valide** dans `WRITE_BODIES` de ce test, pour que la sonde traverse vraiment l'écriture ;
  - la déclarer dans [openapi/index.ts](openapi/index.ts) (`ROUTES`), puis `npm run openapi` : `openapi.test.ts` échoue si une route Express n'y est pas, ou si `openapi.json` n'est plus à jour ;
  - mettre à jour [API.md](API.md) et le [CHANGELOG.md](../../CHANGELOG.md) (politique de version).
- **Logs** : `requestLogger` n'écrit ni en-tête, ni query string (le callback porte `code` et `state`), ni corps. Les 4xx ne sont pas logués ; les 5xx le sont une fois, via le sérialiseur injecté (`logSerializer`, obligatoire, sans défaut dans `createApp`).
- **`/health` est monté avant les limiteurs** : une sonde fréquente ne consomme pas le quota par IP.
- **`trust proxy`** vient de `TRUST_PROXY` : sans lui derrière un proxy, toutes les requêtes partagent l'IP du proxy pour le rate limit.
- **Callback OAuth** : `res.locals.htmlErrors = true`, le middleware d'erreurs rend alors une page HTML au lieu de JSON. Seule exception au format JSON.
