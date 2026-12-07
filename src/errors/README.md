# errors/

Erreurs neutres, sans notion de transport, et sérialiseur de logs.

Vue d'ensemble : [ARCHITECTURE.md](../../ARCHITECTURE.md).

## Rôle

- `AppError(code, message, { cause, details })` : l'erreur de toute l'application. Le `code` est stable (`ErrorCode`, en `MAJUSCULES_ANGLAISES`). Elle ne porte **pas** de status HTTP : chaque transport traduit le code (table `HTTP_STATUS_BY_CODE` dans `http/`).
- `toAppError(error)` : toute autre erreur devient `INTERNAL_ERROR`, avec l'originale en `cause`.
- `createLogSerializer(redactors)` : transforme n'importe quelle valeur levée en objet sûr à loguer. Les expurgeurs (`LogRedactor`) passent en premier, causes comprises. Sinon : liste blanche de champs pour une `Error`, seulement le type pour le reste.
- `toLogSafe` : sérialiseur sans expurgeur.

## Imports

| Peut importer | Ne doit pas importer                         |
| ------------- | -------------------------------------------- |
| rien          | aucun module, ni paquet ni dossier de `src/` |

Vérifié par `architecture.test.ts` : « should have no import or require at all in src/errors ».

Qui l'importe : `http/`, `services/`, `ebay/`, `store/`, `validation/`, `index.ts`.

## Fichiers clés

- [index.ts](index.ts) : `ErrorCode`, `AppError`, `toAppError`, `LogRedactor`, `createLogSerializer`, `toLogSafe`.

## Pièges

- **Nouveau code** : l'ajouter à `ErrorCode`, puis à `HTTP_STATUS_BY_CODE` ([../http/errorStatus.ts](../http/errorStatus.ts)). TypeScript refuse une table incomplète.
- **Le sérialiseur utilisé en production** est construit dans `index.ts` avec `redactEbayError` et `redactPrismaLog`. `toLogSafe` seul ne connaît ni eBay ni Prisma : le `message` d'une erreur `ebay-api` vient du corps de la réponse eBay, celui d'une erreur Prisma recopie les arguments de la requête. Ne jamais loguer avec `toLogSafe` une erreur qui peut venir de ces sources.
- **Une valeur qui n'est pas une `Error`** n'est jamais loguée, seulement son type.
- `instanceof Error` échoue entre deux « realms » (Jest, `vm`) : le sérialiseur teste aussi l'étiquette `[object Error]`.
- `details` part tel quel dans la réponse HTTP : n'y mettre que des données sûres pour le client.
