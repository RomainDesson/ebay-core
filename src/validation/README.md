# validation/

Petits helpers de validation, neutres, partagés par les services.

Vue d'ensemble : [ARCHITECTURE.md](../../ARCHITECTURE.md).

## Rôle

- `parseId(schema, id, message)` : un id mal formé devient `NOT_FOUND` (avec `message`), sans requête. C'est le seul endroit de cette règle.
- `parseAccountId(id)` : `parseId` avec `accountIdSchema` (UUID), message « Account not found ».
- `parseWith(schema, input, message)` : erreur zod → `VALIDATION_ERROR`, avec `details.issues` (`path` et `message` de chaque problème).

## Imports

| Peut importer                   | Ne doit pas importer         |
| ------------------------------- | ---------------------------- |
| des paquets (en pratique `zod`) | tout autre dossier de `src/` |
| `errors/`                       |                              |

Vérifié par `architecture.test.ts` : « should only import packages and src/errors from src/validation ».

Qui l'importe : `services/`.

## Fichiers clés

- [index.ts](index.ts) : `accountIdSchema`, `parseId`, `parseAccountId`, `parseWith`.

## Pièges

- **Un id mal formé est un 404, pas un 400** : pour le client, c'est une ressource inconnue. Il n'atteint jamais la base ni eBay.
- **Une validation par requête** : le service appelle `parseAccountId` une fois. `ebay/` ne refait pas le contrôle.
- **`details.issues` ne contient jamais la valeur reçue**, seulement le chemin et le message zod.
- Les schémas propres à un cas d'usage ne vivent pas ici mais dans le `schemas.ts` de leur service.
