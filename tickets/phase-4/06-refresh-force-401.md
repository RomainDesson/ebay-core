# 06 — Refresh forcé sur un 401 eBay

**Type :** AFK · **Bloqué par :** phases 1-3

## Ce qu'il faut construire

Aujourd'hui, un 401 d'eBay sur un access token encore valide (révoqué, ou horloge décalée) répond `EBAY_AUTH_EXPIRED` (502) sans refresh (reste de p2-03). Avec la phase 4, chaque route de lecture y est exposée.

- Dans `ebay/` : sur un 401 eBay, forcer un refresh du compte (même verrou par compte que le refresh avant échéance, tokens relus sous verrou), puis rejouer l'appel **une seule fois**.
- Point d'entrée : une fonction de la couche `ebay/` qui exécute un appel pour un compte (ex. `withAccount(accountId, client => …)`), utilisée par `getSellerIdentity` et par les appels des tickets 01, 02, 04 et 05. Les services n'en savent rien. Ce ticket migre les appels eBay déjà mergés ; les tickets mergés après lui utilisent ce point d'entrée.
- Second 401 après le refresh → `EBAY_AUTH_EXPIRED` (502), sans boucle.
- Refresh refusé (`invalid_grant`) → comportement existant : `NEEDS_REAUTH` + `EBAY_AUTH_REQUIRED` (409).
- Deux appels concurrents qui prennent un 401 → un seul refresh.
- Un refresh forcé ne réutilise pas un résultat de refresh déjà terminé qui a donné le token refusé : il rafraîchit si le token stocké est toujours celui qui a pris le 401.

## Critères d'acceptation

- [ ] 401 puis succès après refresh → 200, nouveaux tokens en base, un seul refresh (test avec une fausse couche HTTP `ebay-api`).
- [ ] 401, refresh, 401 → 502 `EBAY_AUTH_EXPIRED`, deux appels eBay au total, pas plus.
- [ ] 401 puis `invalid_grant` → compte `NEEDS_REAUTH`, 409 `EBAY_AUTH_REQUIRED`.
- [ ] Deux appels concurrents qui prennent un 401 → un seul refresh.
- [ ] `GET /accounts/:id/me` profite du mécanisme (test).
- [ ] Le refresh avant échéance (5 min) marche comme avant (tests existants verts).
- [ ] typecheck, lint, tests passent, couverture 100 %.
