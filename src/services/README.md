# services/

Cas d'usage de la gateway : comptes et OAuth, annonces, commandes. Indépendants du transport : la couche HTTP les appelle, un autre client pourrait le faire.

Vue d'ensemble : [ARCHITECTURE.md](../../ARCHITECTURE.md).

## Rôle

- Valider les entrées (ids, query, corps) avant tout appel : `parseAccountId`, `parseId`, `parseWith` de `validation/`, avec les schémas zod de chaque dossier (`schemas.ts`).
- Orchestrer : `AccountStore` pour les comptes, `EbayGateway` (de `ebay/`) pour tout appel eBay.
- Rendre des types en liste blanche (`AccountSummary`, `Page<T>`, types de `ebay/`), jamais d'objet brut.

| Dossier                                      | Contenu                                                                                               |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| [accountService/](accountService/index.ts)   | Création, callback OAuth, liste paginée, détail, renommage, reauth, suppression, identité du vendeur  |
| [listingService/](listingService/index.ts)   | Annonces : liste, détail, prix et quantité, variation par SKU, fin d'annonce, contrôle avant création |
| [orderService/](orderService/index.ts)       | Commandes : liste, détail, numéro de suivi                                                            |
| [feedbackService/](feedbackService/index.ts) | Évaluations reçues : liste filtrée par type et date                                                   |
| [idempotency/](idempotency/index.ts)         | `IdempotencyGuard` : une écriture au plus par `Idempotency-Key` (24 h), relecture après succès        |
| [oauthState/](oauthState/index.ts)           | `state` OAuth signé HMAC-SHA256 : `accountId`, expiration 15 min, nonce                               |
| [pagination/](pagination/index.ts)           | `Page<T>` et `paginationSchema` (`page` ≥ 1, `pageSize` 1 à 100, défauts 1 et 25)                     |

## Imports

| Peut importer                                                                                | Ne doit pas importer                |
| -------------------------------------------------------------------------------------------- | ----------------------------------- |
| `ebay/` (interfaces et types : `EbayGateway`, `EbayOAuthClient`, `Listing`…)                 | `express`                           |
| `store/` : interfaces et erreurs (`accountStore.ts`, `tokenStore.ts`, `idempotencyStore.ts`) | les implémentations `store/prisma*` |
| `validation/`, `errors/`                                                                     | `crypto/`                           |
| `zod`, `node:crypto`                                                                         | `ebay-api`, `axios`, Prisma, `pino` |
| `pagination/`, `oauthState/`, `idempotency/` depuis un autre dossier                         | un autre dossier de service         |

Vérifié par `architecture.test.ts` : « should not import express nor src/crypto from src/services », « should not import the Prisma stores from src/services nor src/ebay », « should not import a service folder from another service folder » (sauf `pagination`, `oauthState` et `idempotency`), et les règles globales sur les libs eBay, `pino` et Prisma.

## Pièges

- **Un id se valide une seule fois par requête, ici.** `parseAccountId` (UUID) puis `parseId` pour l'annonce, la commande ou le SKU. Mal formé → `NOT_FOUND`, sans base ni eBay. `ebay/` ne refait pas ce contrôle.
- **Les entrées sont `unknown`** : les routes passent `req.query` et `req.body` tels quels, le service valide. `parseWith` renvoie `VALIDATION_ERROR` avec `details.issues` (chemin et message, jamais la valeur reçue).
- **Pas d'état** : `accountId` explicite à chaque appel, aucun token gardé entre deux appels, aucun cache.
- **`listAccounts` pagine en mémoire** : `AccountStore.list()` rend tous les comptes, le service découpe la page.
- **Callback OAuth** (`completeAuthorization`) : le `state` est vérifié avant tout appel eBay. Rien n'est stocké si une étape échoue. Les erreurs du store (`EbayAccountMismatchError`…) sont traduites ici en `AppError`.
- **Idempotence** : `IdempotencyGuard.run(request, write, replay)` après la validation des ids et du corps. Une erreur connue (refus avant écriture ou par eBay) libère la clé ; toute autre, ou toute erreur après `onWritten` (appelé par `ebay/` dès que l'écriture est acceptée, avant la relecture), laisse la clé `IN_PROGRESS` jusqu'à expiration (jamais de seconde écriture).
- **Message à un acheteur** : `IdempotencyGuard.send(request, send)`, sans relecture. Seul `MESSAGE_DELIVERY_UNKNOWN` garde la clé `IN_PROGRESS` ; toute autre erreur la libère, car rien n'est parti. Une panne de la base après l'envoi ne change pas la réponse. La commande est lue avant, hors de la réservation.
- **Scopes** : `AccountService` n'a pas de liste à lui ; il prend `oauthClient.scopes` (= `EBAY_SCOPES`), aussi pour calculer `reconnectRequired` des résumés de compte.
- **Les règles posées en `refine` ne passent pas seules dans le contrat** (`z.toJSONSchema` les ignore) : chacune y est reportée par `.meta()`. Prix > 0 et ≤ `MAX_PRICE` → `pattern` (`PRICE_PATTERN`), « au moins un champ » → `minProperties: 1`. « Date pas dans le futur » (`since`, `modifiedSince`, `shippedAt`), « 90 jours en arrière au plus » et « pas avec `since` » (`modifiedSince`) n'ont pas d'équivalent JSON Schema : elles sont dans la description. Une nouvelle règle `refine` doit faire de même ; `contractParity.test.ts` compare zod et le schéma généré.
- Un schéma utilisé par un seul service reste dans son dossier (`schemas.ts`). Un module partagé entre services s'ajoute à la liste `SHARED_SERVICE_MODULES` d'`architecture.test.ts`.
