# 05 — Détail d'une commande

**Type :** AFK · **Bloqué par :** 04

## Ce qu'il faut construire

`GET /accounts/:id/orders/:orderId` : une commande du vendeur, avec l'adresse de livraison.

- **Service** : `getOrder(accountId, orderId)` dans `services/orderService/`. `orderId` validé par zod (format d'id de commande eBay, ex. `12-34567-89012`) ; sinon → 404 sans appel eBay.
- **Adaptateur eBay** : Sell Fulfillment `getOrder`, après le contrôle de scope du ticket 03.
- **Type maison** `OrderDetails` = `Order` (ticket 04) + `shipTo` :
  ```
  shipTo: { fullName, addressLine1, addressLine2, city, postalCode, stateOrProvince, countryCode }
  ```
  Champs absents → `null`. Pas de téléphone ni d'email de l'acheteur : aucun consommateur ne les demande.
- Commande inconnue (404 eBay) → `NOT_FOUND`, pas `EBAY_API_ERROR`.
- L'adresse est une donnée personnelle : elle ne doit pas apparaître dans les logs (erreurs comprises). Les redacteurs existants n'emportent pas le corps eBay ; le vérifier par un test.

## Critères d'acceptation

- [ ] Commande du vendeur → 200 au format `OrderDetails`, `shipTo` rempli (test avec une fausse couche HTTP `ebay-api`).
- [ ] Commande inconnue → 404 `NOT_FOUND`.
- [ ] `orderId` mal formé → 404, sans appel eBay.
- [ ] Compte sans `sell.fulfillment` → 409 `EBAY_AUTH_REQUIRED`, sans appel eBay.
- [ ] Erreur eBay 5xx sur `getOrder` → 502 ; le log ne contient ni le nom ni l'adresse de la fixture.
- [ ] typecheck, lint, tests passent, couverture 100 %.
