# 02 — Détail d'une annonce

**Type :** AFK · **Bloqué par :** 01

## Ce qu'il faut construire

`GET /accounts/:id/listings/:itemId` : une annonce du vendeur, au même format `Listing` que la liste.

- **Service** : `getListing(accountId, itemId)` dans `services/listingService/`. `itemId` validé par zod (chiffres uniquement) ; sinon → 404 sans appel eBay.
- **Adaptateur eBay** : Trading `GetItem`, même `siteId` que le ticket 01.
- **Appartenance** : `GetItem` renvoie n'importe quelle annonce publique. Si le vendeur de l'annonce (`Seller.UserID`) n'est pas l'`ebayUserId` du compte → `NOT_FOUND`, sans rien renvoyer de l'annonce.
- **Statut** : `ACTIVE` pour une annonce en cours, `ENDED` pour une annonce terminée du vendeur (`ListingStatus` eBay). Le type `Listing.status` devient `ACTIVE | ENDED`.
- Annonce inconnue (erreur Trading « item not found ») → `NOT_FOUND`, pas `EBAY_API_ERROR`.
- Pas de champ en plus du type `Listing` (pas de description, pas d'images multiples) : aucun consommateur ne les demande.

## Critères d'acceptation

- [ ] Annonce active du vendeur → 200 au format `Listing`, `status: ACTIVE` (test avec une fausse couche HTTP `ebay-api`).
- [ ] Annonce terminée du vendeur → `status: ENDED`.
- [ ] Annonce d'un autre vendeur → 404 `NOT_FOUND`, aucun champ de l'annonce dans la réponse.
- [ ] Annonce inconnue chez eBay → 404 `NOT_FOUND`.
- [ ] `itemId` non numérique → 404, sans appel eBay.
- [ ] Compte inconnu → 404 ; compte non `CONNECTED` → 409 `EBAY_AUTH_REQUIRED`.
- [ ] typecheck, lint, tests passent, couverture 100 %.
