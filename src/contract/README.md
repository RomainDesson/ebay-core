# contract/

Formats de réponse de la gateway, en zod. C'est la seule source des types de réponse TypeScript et des schémas de réponse du contrat OpenAPI.

Vue d'ensemble : [ARCHITECTURE.md](../../ARCHITECTURE.md). Contrat généré : [openapi.json](../http/openapi.json). Politique de version : [CHANGELOG.md](../../CHANGELOG.md).

## Rôle

- Un schéma zod par réponse : `accountSummarySchema`, `accountDetailsSchema`, `sellerIdentitySchema`, `listingSchema`, `listingDetailsSchema`, `listingContentSchema` (détail d'annonce), `listingValidationSchema` (contrôle avant création), `orderSchema`, `orderDetailsSchema`, et `pageSchema(item)` pour les listes paginées.
- Les types sont dérivés des schémas (`z.infer`) : `AccountSummary`, `Listing`, `Order`, `Page<T>`… Un champ ajouté au schéma apparaît donc dans le type et dans le contrat.
- `npm run openapi` lit ces schémas (via [http/openapi](../http/openapi/index.ts)) et écrit `src/http/openapi.json`.

## Imports

| Peut importer                   | Ne doit pas importer         |
| ------------------------------- | ---------------------------- |
| des paquets (en pratique `zod`) | tout autre dossier de `src/` |

Vérifié par `architecture.test.ts` : « should only import packages from src/contract ».

Qui l'importe : `ebay/` (types des réponses mappées), `services/` (`AccountSummary`, `Page<T>`), `http/openapi` (schémas du contrat).

## Fichiers clés

- [index.ts](index.ts) : tous les schémas de réponse et leurs types.

## Pièges

- **Les schémas de réponse sont des listes blanches** : un champ absent du schéma ne doit jamais sortir. Ajouter un champ, c'est changer le contrat : lancer `npm run openapi`, puis ajouter une entrée au [CHANGELOG.md](../../CHANGELOG.md).
- **Retirer, renommer ou rendre optionnel un champ est un changement cassant** (version majeure, voir le CHANGELOG).
- **Les schémas d'entrée ne vivent pas ici** : corps et query sont dans le `schemas.ts` de chaque service.
- **Le contrat suit ces schémas, pas le code de mapping** : le mapping eBay (`ebay/`) doit produire exactement ce que décrit le schéma. `src/http/openapi/openapi.test.ts` échoue si `openapi.json` n'est plus à jour.
