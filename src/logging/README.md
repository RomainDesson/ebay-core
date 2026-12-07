# logging/

Création du logger. C'est le seul endroit qui importe `pino`.

Vue d'ensemble : [ARCHITECTURE.md](../../ARCHITECTURE.md). Exploitation des logs : [OPERATIONS.md](../../OPERATIONS.md#logs).

## Rôle

- `createLogger({ level }, destination?)` : logger pino, JSON sur stdout partout (pas de joli format en dev). `destination` sert aux tests.
- `index.ts` crée deux loggers : un logger de démarrage en `info` (pour les erreurs de config), puis celui du niveau `LOG_LEVEL`, injecté dans `createApp`.

## Imports

| Peut importer                                    | Ne doit pas importer          |
| ------------------------------------------------ | ----------------------------- |
| `pino` (réservé à cette couche), paquets `node:` | aucun autre dossier de `src/` |

Vérifié par `architecture.test.ts` : « should import pino only from src/logging », « should import nothing internal from src/logging », et « should not call console.* outside tests ».

Qui l'importe : `index.ts` seulement. `http/` reçoit le logger par injection, typé `HttpLogger`, sans importer pino.

## Fichiers clés

- [index.ts](index.ts) : `createLogger`.
- [testLogger.ts](testLogger.ts) : `makeTestLogger`, vrai logger écrit en mémoire, pour lire dans un test exactement ce qui irait sur stdout. Exclu du build et de la couverture.

## Pièges

- **Jamais d'objet d'erreur brut dans un log** : passer par le sérialiseur de `errors/` construit dans `index.ts` (avec `redactEbayError` et `redactPrismaLog`).
- **Pas de secret** : ni token, ni identifiant d'application, ni en-tête, ni corps de réponse eBay.
- **Pas de `console.*`** dans `src/` hors tests.
