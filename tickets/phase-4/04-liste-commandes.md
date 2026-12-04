# 04 — Liste des commandes paginée

**Type :** AFK · **Bloqué par :** 01 (format `Page<T>`, pagination), 03 (scope et contrôle)

## Ce qu'il faut construire

`GET /accounts/:id/orders?status=&since=&page=&pageSize=` : les commandes du vendeur, normalisées et paginées.

- **Service** (`services/orderService/`, nouveau) : `listOrders(accountId, query)`, schémas zod à côté (réutilisables par le MCP). Même pagination que le ticket 01 (`page`, `pageSize`, `Page<T>`).
- **Filtres** :
  - `status` (optionnel) : `to_ship` (eBay `NOT_STARTED` ou `IN_PROGRESS`) ou `shipped` (`FULFILLED`). Absent → toutes.
  - `since` (optionnel) : date ISO 8601 → filtre eBay `creationdate:[since..]`. Date invalide ou future → 400. Absent : eBay ne renvoie que les 90 derniers jours ; le documenter.
- **Adaptateur eBay** : Sell Fulfillment `getOrders` (`filter`, `limit` = `pageSize`, `offset` = `(page - 1) × pageSize`), filtre construit sans concaténer d'entrée brute (valeurs déjà validées par zod). Appel précédé du contrôle de scope du ticket 03 (`sell.fulfillment`).
- **Type maison** `Order` (dans la liste) :
  ```
  { id, createdAt, status, buyer: { username },
    total: { amount, currency },
    items: [{ listingId, title, sku, quantity, price: { amount, currency } }] }
  ```
  - `status` : `TO_SHIP` (`NOT_STARTED`), `PARTIALLY_SHIPPED` (`IN_PROGRESS`), `SHIPPED` (`FULFILLED`), `CANCELLED` (annulation eBay terminée, prioritaire).
  - `sku` peut être `null` ; `total` = total payé par l'acheteur (`pricingSummary.total`).
  - Pas d'adresse ni de nom de l'acheteur dans la liste (décision : détail seulement, ticket 05).
- `total` de la page = `total` renvoyé par eBay.

## Critères d'acceptation

- [ ] Compte connecté avec 2 commandes → 200, `items` au format `Order`, `total: 2` (test avec une fausse couche HTTP `ebay-api`).
- [ ] `status=to_ship` / `status=shipped` / `since=2026-11-01T00:00:00Z` → filtre eBay attendu ; `page=3&pageSize=10` → `offset=20`, `limit=10`.
- [ ] `status=foo`, `since=hier`, `since` future, `pageSize=0` → 400 `VALIDATION_ERROR`, sans appel eBay.
- [ ] Commande annulée → `status: CANCELLED` ; commande partiellement expédiée → `PARTIALLY_SHIPPED`.
- [ ] Aucune adresse, aucun nom d'acheteur dans la réponse (test qui cherche les valeurs de la fixture).
- [ ] Compte sans `sell.fulfillment` → 409 `EBAY_AUTH_REQUIRED`, sans appel eBay.
- [ ] Id de compte inconnu → 404 ; compte non `CONNECTED` → 409 ; erreur eBay → `AppError` stable.
- [ ] typecheck, lint, tests passent, couverture 100 %.
