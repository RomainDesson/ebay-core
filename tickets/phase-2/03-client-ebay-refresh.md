# 03 — Client eBay par compte et refresh automatique

**Type :** AFK (après réponse aux questions ouvertes) · **Bloqué par :** 02

## Ce qu'il faut construire

Une fabrique qui fournit, pour un `accountId`, un client `ebay-api` prêt à l'emploi : tokens chargés depuis le `TokenStore`, refresh automatique, nouveaux tokens persistés. C'est le point d'entrée unique vers eBay pour toutes les phases suivantes (REST et MCP).

- Utiliser la lib `ebay-api` (déjà installée) : configuration sandbox/production depuis la config, `marketplaceId` du compte, événement de refresh → sauvegarde en base.
- **Verrou par compte** : deux requêtes simultanées avec un token expiré ne déclenchent qu'un seul refresh.
- Refresh token expiré ou révoqué (`invalid_grant`) → compte passé en `NEEDS_REAUTH`, erreur `EBAY_AUTH_REQUIRED` (format unifié).
- Route de vérification `GET /accounts/:id/me` → identité eBay du vendeur via le client, preuve de bout en bout que le token fonctionne.
- Supprimer l'usage d'`axios` en direct pour OAuth si la lib le couvre.

## Critères d'acceptation

- [ ] `GET /accounts/:id/me` renvoie l'identité du vendeur pour un compte connecté.
- [ ] Access token expiré → refresh transparent, nouveau token en base.
- [ ] Deux appels concurrents avec token expiré → un seul appel de refresh (test).
- [ ] `invalid_grant` → compte `NEEDS_REAUTH`, réponse `EBAY_AUTH_REQUIRED` (test).
- [ ] Compte inconnu → 404 au format unifié.

## Questions ouvertes (à poser à Romain avant de commencer)

1. **Cache des clients** : garder un client `ebay-api` en mémoire par compte (plus rapide, à invalider en cas de reconnexion) ou en recréer un à chaque requête (plus simple, une lecture en base de plus) ?
