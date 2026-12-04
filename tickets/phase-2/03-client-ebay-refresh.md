# 03 — Client eBay par compte et refresh automatique

**Type :** AFK · **Bloqué par :** 02

## Ce qu'il faut construire

Une fabrique qui fournit, pour un `accountId`, un client `ebay-api` prêt à l'emploi : tokens chargés depuis le `TokenStore`, refresh automatique, nouveaux tokens persistés. C'est le point d'entrée unique vers eBay pour toutes les phases suivantes (REST et MCP).

- Utiliser la lib `ebay-api` (déjà installée) : configuration sandbox/production depuis la config, `marketplaceId` du compte, événement de refresh → sauvegarde en base.
- **Verrou par compte** : deux requêtes simultanées avec un token expiré ne déclenchent qu'un seul refresh.
- Refresh token expiré ou révoqué (`invalid_grant`) → compte passé en `NEEDS_REAUTH`, erreur `EBAY_AUTH_REQUIRED` (format unifié).
- Route de vérification `GET /accounts/:id/me` → identité eBay du vendeur via le client, preuve de bout en bout que le token fonctionne.
- Supprimer l'usage d'`axios` en direct pour OAuth si la lib le couvre.

## Critères d'acceptation

- [x] `GET /accounts/:id/me` renvoie l'identité du vendeur pour un compte connecté.
- [x] Access token expiré → refresh transparent, nouveau token en base.
- [x] Deux appels concurrents avec token expiré → un seul appel de refresh (test).
- [x] `invalid_grant` → compte `NEEDS_REAUTH`, réponse `EBAY_AUTH_REQUIRED` (test).
- [x] Compte inconnu → 404 au format unifié.

## Décision (Romain, 2026-12-03)

**Cache des clients** : le client `ebay-api` est recréé à chaque requête, sans cache de clients en mémoire. Les tokens sont lus via le `TokenStore` à chaque appel : rien à invalider à la reconnexion ni à la suppression d'un compte. Seul le **verrou de refresh par compte** reste en mémoire (`Map<accountId, Promise>`, nettoyée à la fin du refresh) : deux appels concurrents avec un token expiré ne font qu'un refresh.

## Réalisation

- Nouvelle couche `src/ebay/`, seule à importer `ebay-api` et `axios` (vérifié par `architecture.test.ts`) :
  - `ebayClient` : `createEbayClientFactory(...).forAccount(accountId)`. Il vérifie le compte (`NOT_FOUND` si l'id est inconnu ou n'est pas un UUID, `EBAY_AUTH_REQUIRED` s'il n'est pas `CONNECTED`), lit les tokens et rafraîchit 5 min avant l'échéance sous verrou, en relisant les tokens sous verrou. Les nouveaux tokens sont sauvés, et le refresh token est conservé si eBay ne le renouvelle pas. Sur `invalid_grant` ou des tokens illisibles, le compte passe en `NEEDS_REAUTH` et l'appel répond `EBAY_AUTH_REQUIRED` (409).
  - `ebayOAuth` : URL d'autorisation, échange du code et `getUser` via `ebay-api` (plus d'`axios` direct ; l'URL ajoute `prompt=login` via `URL.searchParams`).
  - `ebayGateway` : `getSellerIdentity` au format maison (`accountId`, `ebayUserId`, `username`, `accountType`, `registrationMarketplaceId`), et `getActiveListings` (legacy, JSON eBay brut, repris en phase 4).
  - `ebayErrors` : `fromEbayError` et `redactEbayError` couvrent les erreurs axios et `ebay-api` (dont le `meta` contient le Bearer token et le corps eBay), reconnues aussi par leur forme si `instanceof` échoue (copie dupliquée de la lib).
  - `scopes` : liste unique `EBAY_SCOPES` (inventaire + `commerce.identity.readonly`). Elle remplace `ACCOUNT_SCOPES`/`EBAY_SCOPES`. Un refresh demande les scopes stockés sur le compte.
- Le rafraîchissement automatique d'`ebay-api` (`autoRefreshToken`) est désactivé : la lib ne rafraîchit qu'après un 401, sans verrou. Le refresh est appelé explicitement (`OAuth2.refreshUserAccessToken`) avant expiration, et la sauvegarde se fait dans la fabrique, pas dans l'événement `refreshAuthToken`.
- `GET /accounts/:id/me` (protégée par la clé API) → `AccountService.getSellerIdentity`.
- `EbayService` (legacy, retiré en p2-05) ne garde plus de token : `/api/listings` passe par la couche `ebay/` sur le compte par défaut, et `/status` lit l'expiration dans le `TokenStore`. `getInitialTokens` est supprimé (inutilisé).

Restes :
- Une erreur 401 d'eBay sur un access token encore valide (révoqué) répond `EBAY_AUTH_EXPIRED` (502), sans refresh forcé.
- Le verrou est en mémoire : avec plusieurs instances, deux refresh concurrents restent possibles, sans gravité car eBay ne renouvelle normalement pas le refresh token.
- Pas encore testé contre le vrai eBay sandbox : il faut une connexion navigateur de Romain.
