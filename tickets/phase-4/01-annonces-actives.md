# 01 — Annonces actives paginées

**Type :** AFK · **Bloqué par :** phases 1-3

## Ce qu'il faut construire

Remplacer le `501` de `GET /accounts/:id/listings` par la liste des annonces actives du vendeur, normalisée et paginée. Ce ticket pose aussi les briques communes de la phase : type `Page<T>`, schéma de pagination, service des annonces, `siteId` de la Trading API.

- **Route** `GET /accounts/:id/listings?status=active&page=&pageSize=` (protégée par la clé, comme toutes les routes).
- **Service** (`services/listingService/`, nouveau) : `listListings(accountId, query)`. Valide l'entrée avec des schémas zod à côté du service (`accountId` UUID, `status` = `active` seulement, `page`, `pageSize`). Ne connaît ni Express ni `ebay-api`.
- **Adaptateur eBay** (`ebay/`) : Trading `GetMyeBaySelling` avec `ActiveList` (`Pagination.PageNumber`, `EntriesPerPage`), via `forAccount(accountId)`. Mapping vers le type maison dans `ebay/` ; le JSON eBay ne sort pas de la couche.
  - La Trading API exige un `siteId` (`ebay-api` lève une erreur sinon). Le dériver du `marketplaceId` du compte (`EBAY_FR` → 71) dans `ebay/`. Seuls les marketplaces utilisés sont dans la table ; un marketplace sans `siteId` connu → erreur explicite, sans appel eBay.
  - Le XML converti par `ebay-api` donne un objet, pas un tableau, quand il n'y a qu'une annonce : gérer 0, 1 et n annonces.
- **Type maison** `Listing` (PLAN.md) : `{ id, title, price: { amount, currency }, quantity, quantitySold, url, imageUrl, status }`.
  - `quantity` = quantité encore disponible ; `quantitySold` = quantité vendue ; `imageUrl` peut être `null` ; `status` = `ACTIVE`.
  - `Page<T>` = `{ items, page, pageSize, total }`, `total` = nombre total d'annonces actives (`PaginationResult.TotalNumberOfEntries`).
- Retirer le code `NOT_IMPLEMENTED` s'il n'est plus utilisé (type `ErrorCode`, table `errorStatus`, tests).
- Brancher le service dans `index.ts` et `createApp`.

## Critères d'acceptation

- [x] Compte connecté avec 3 annonces actives → 200, `items` au format `Listing`, `total: 3`, `page: 1`, `pageSize: 25` (test avec une fausse couche HTTP `ebay-api`).
- [x] 0 et 1 annonce → `items: []` et `items: [listing]` (pas d'erreur sur l'objet unique).
- [x] `page=2&pageSize=10` → `PageNumber: 2`, `EntriesPerPage: 10` envoyés à eBay ; page au-delà de la dernière → `items: []`.
- [x] `status=sold`, `page=0`, `pageSize=101`, `pageSize=abc` → 400 `VALIDATION_ERROR`, sans appel eBay.
- [x] Id non UUID ou inconnu → 404 `NOT_FOUND` ; compte non `CONNECTED` → 409 `EBAY_AUTH_REQUIRED` ; sans appel eBay.
- [x] Erreur eBay (Trading `Ack: Failure`, 429, 5xx) → `AppError` stable via `fromEbayError`, jamais de message eBay brut.
- [x] Le `siteId` envoyé correspond au marketplace du compte (`EBAY_FR` → 71).
- [x] `architecture.test.ts` passe : `http/` ne touche pas `ebay/`, `services/` n'importe pas `ebay-api`.
- [x] `noSecretLeak.test.ts` couvre la nouvelle route sans changement (seule la fixture reçoit le `ListingService`).
- [x] typecheck, lint, tests passent, couverture 100 %.

## Suivi

- Une page HTML d'un proxy en 503 (ou tout corps d'erreur non XML) donne `INTERNAL_ERROR` (500) au lieu de `EBAY_API_ERROR` : `ebay-api` lit ce corps comme du XML et perd le status. Rien ne fuit. À durcir en enveloppant la couche HTTP d'`ebay-api` après p4-06.
- Le format de pagination (`Page<T>`, `paginationSchema`) est dans `src/services/pagination/` : p4-04 le réutilise.
- `toListing` ne contrôle que `ItemID` : un autre champ manquant donne `"undefined"` ou `NaN` dans la réponse.
- Un quota Trading dépassé arrive en HTTP 200 avec `Ack: Failure` (code 218050) et sort en `EBAY_API_ERROR` au lieu de `EBAY_RATE_LIMIT`.
