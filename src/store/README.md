# store/

Persistance Postgres via Prisma : comptes vendeur et leurs tokens. Prisma ne sort jamais de cette couche.

Vue d'ensemble : [ARCHITECTURE.md](../../ARCHITECTURE.md). Schéma : [prisma/schema.prisma](../../prisma/schema.prisma).

## Rôle

- Deux interfaces, seules connues du reste du code :
  - [`TokenStore`](tokenStore.ts) : `get` et `replace` des tokens d'un compte ;
  - [`AccountStore`](accountStore.ts) : comptes et statuts (`PENDING`, `CONNECTED`, `NEEDS_REAUTH`), dont `connect` ;
  - [`IdempotencyStore`](idempotencyStore.ts) : clés d'idempotence (`reserve`, `complete`, `release`).
- Leurs implémentations Prisma : [prismaTokenStore](prismaTokenStore/index.ts), [prismaAccountStore](prismaAccountStore/index.ts) et [prismaIdempotencyStore](prismaIdempotencyStore/index.ts).
- Chiffrement du refresh token via le `TokenCipher` injecté (`crypto/`), avec l'`accountId` en donnée authentifiée.

## Imports

| Peut importer                                                                      | Ne doit pas importer        |
| ---------------------------------------------------------------------------------- | --------------------------- |
| `@prisma/client`, `@prisma/adapter-pg`, `src/generated/` (réservés à cette couche) | `services/`, `http/`        |
| `errors/` (type `LogRedactor`)                                                     | `ebay-api`, `axios`, `pino` |
| `crypto/` (type `TokenCipher`)                                                     |                             |

Vérifié par `architecture.test.ts` : « should not import src/services nor src/http from src/store », « should import @prisma/client, @prisma/adapter-pg and src/generated only from src/store ». Dans l'autre sens, `services/` et `ebay/` n'importent que les interfaces, jamais `store/prisma*`.

## Fichiers clés

| Fichier                                                            | Rôle                                                                                           |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| [tokenStore.ts](tokenStore.ts)                                     | Interface `TokenStore`, `AccountTokens`, `UnreadableTokenError`                                |
| [accountStore.ts](accountStore.ts)                                 | Interface `AccountStore`, `Account`, erreurs de `connect`                                      |
| [prismaTokenStore/index.ts](prismaTokenStore/index.ts)             | Tokens : lecture et déchiffrement, `replace` conditionnel                                      |
| [prismaAccountStore/index.ts](prismaAccountStore/index.ts)         | Comptes : `connect`, `markNeedsReauth` conditionnels                                           |
| [idempotencyStore.ts](idempotencyStore.ts)                         | Interface `IdempotencyStore`, `IdempotencyRecord`, `IdempotencyReservation`                    |
| [prismaIdempotencyStore/index.ts](prismaIdempotencyStore/index.ts) | Clés d'idempotence : réservation par insert, `complete` et `release` filtrés sur `IN_PROGRESS` |
| [prismaErrors/index.ts](prismaErrors/index.ts)                     | `StoreError`, `redactPrismaLog`                                                                |
| [prismaClient/index.ts](prismaClient/index.ts)                     | Client Prisma (adaptateur `pg`), URL reçue de la config                                        |

## Pièges

- **Aucune écriture inconditionnelle sur l'état d'un compte.** `replace`, `markNeedsReauth` et `connect` mettent leur condition dans le `where` de la même écriture (`updateMany` ou `update`), jamais lire puis écrire. Elles rendent `false` (ou une erreur typée) si rien n'a été écrit.
  - Marqueur du refresh : l'access token stocké en clair, qui change à chaque refresh et à chaque connexion.
  - `markNeedsReauth` verrouille d'abord la ligne `Account` (`SELECT … FOR UPDATE`), puis écrit dans une instruction séparée de la même transaction. Sans ce verrou, une écriture qui attend la fin d'un `connect` verrait encore l'ancienne ligne `Token`. Marqueur de tokens illisibles : `updatedAt` de la ligne `Token` (`UnreadableTokenError.tokenUpdatedAt`).
  - `connect` : `PENDING`, ou `NEEDS_REAUTH` avec le même `ebayUserId` (ou aucun), ou `CONNECTED` avec le même `ebayUserId` et un scope de `requiredScopes` en moins (jamais écrits, ils ne servent qu'au filtre). Tokens, `ebayUserId`, scopes et `CONNECTED` en une seule écriture (mise à jour avec `upsert` imbriqué, une transaction Prisma). Les lectures qui suivent un refus ne servent qu'à choisir l'erreur.
- **Clés d'idempotence** : la réservation est l'insert sur la clé primaire (`accountId` + clé), jamais lire puis écrire ; P2002 → la ligne existante est lue seulement pour choisir l'erreur, P2003 → compte inconnu. Chaque réservation supprime d'abord les clés expirées (pas de tâche de fond). La table ne garde jamais la réponse ; elle part avec le compte (cascade).
- **`TokenStore` ne change jamais un statut** : tout changement de statut passe par `AccountStore`.
- **Jamais d'erreur Prisma brute** : tout sort en `StoreError` (nom de l'opération + nom et code Prisma). Le message Prisma recopie les arguments de l'appel : il n'est jamais gardé.
- **Token illisible** (clé changée, ligne altérée) → `UnreadableTokenError` pour ce compte seulement. `ebay/` le traduit (compte `NEEDS_REAUTH`, `EBAY_AUTH_REQUIRED`).
- **`TOKEN_ENCRYPTION_KEY` ne change pas** sans reconnecter tous les comptes ([OPERATIONS.md](../../OPERATIONS.md#rotation-des-secrets)).
- **Suppression** : les tokens partent avec le compte (`onDelete: Cascade`).
- **Modifier le schéma** : `npm run db:migrate` (dev seulement), qui crée la migration et regénère le client dans `src/generated/prisma`.
- **Tests** : `npm test` mocke Prisma (faux client `jest.fn`). Les écritures filtrées, l'index unique et la cascade sont vérifiés sur un vrai Postgres par `npm run test:integration` ([store.integration.test.ts](store.integration.test.ts)).
