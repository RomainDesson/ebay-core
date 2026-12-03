# 04 — Gestion des comptes

**Type :** AFK (après réponse aux questions ouvertes) · **Bloqué par :** 02

## Ce qu'il faut construire

Les routes pour lister, consulter, reconnecter et supprimer les comptes.

- `GET /accounts` → liste `{ id, label, ebayUserId, status, marketplaceId, createdAt }` (jamais de token).
- `GET /accounts/:id` → même forme, plus l'expiration du refresh token (pour savoir quand reconnecter).
- `PATCH /accounts/:id` `{ label }` → renommer.
- `POST /accounts/:id/reauth` → nouvelle `authUrl` (même flux que le ticket 02, `state` signé pour ce compte) ; utile pour un compte `NEEDS_REAUTH`.
- `DELETE /accounts/:id` → supprime le compte et ses tokens.
- Validation zod des entrées (`label` non vide, longueur max), id non-UUID → 404.

## Critères d'acceptation

- [ ] Aucune réponse ne contient de token (test).
- [ ] Reauth d'un compte `NEEDS_REAUTH` → après le callback, il redevient `CONNECTED` avec de nouveaux tokens.
- [ ] Reauth avec un **autre** compte eBay que celui d'origine → comportement défini par la question ci-dessous, testé.
- [ ] Suppression → le compte et ses tokens disparaissent de la base.
- [ ] Tests de chaque route (succès, 404, validation).

## Questions ouvertes (à poser à Romain avant de commencer)

1. **Reconnexion avec un autre compte eBay** : si, lors d'un reauth, on se connecte avec un vendeur eBay différent de `ebayUserId`, faut-il refuser (erreur) ou accepter et remplacer ?
   - TODO (laissé par p2-02) : `AccountStore.connect` n'accepte que `PENDING` / `NEEDS_REAUTH` (un compte `CONNECTED` renvoie `ACCOUNT_ALREADY_CONNECTED`, 409), mais pour `NEEDS_REAUTH` il remplace aujourd'hui `ebayUserId` sans comparer. La réponse à cette question devra être appliquée dans `connect` (contrôle atomique) et testée.
2. **Doublons** : faut-il empêcher de connecter deux fois le même vendeur eBay (même `ebayUserId`) sous deux comptes ?
