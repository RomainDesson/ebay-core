# 04 — Gestion des comptes

**Type :** AFK · **Bloqué par :** 02

## Ce qu'il faut construire

Les routes pour lister, consulter, reconnecter et supprimer les comptes.

- `GET /accounts` → liste `{ id, label, ebayUserId, status, marketplaceId, createdAt }` (jamais de token).
- `GET /accounts/:id` → même forme, plus l'expiration du refresh token (pour savoir quand reconnecter).
- `PATCH /accounts/:id` `{ label }` → renommer.
- `POST /accounts/:id/reauth` → nouvelle `authUrl` (même flux que le ticket 02, `state` signé pour ce compte) ; utile pour un compte `NEEDS_REAUTH`.
  - Un reauth reste permis sur un compte `PENDING`, pour relancer après un callback raté (voulu). Un compte `CONNECTED` répond `ACCOUNT_ALREADY_CONNECTED` (409).
- `DELETE /accounts/:id` → supprime le compte et ses tokens.
- Validation zod des entrées (`label` non vide, longueur max), id non-UUID → 404.

## Critères d'acceptation

- [x] Aucune réponse ne contient de token (test).
- [x] Reauth d'un compte `NEEDS_REAUTH` → après le callback, il redevient `CONNECTED` avec de nouveaux tokens.
- [x] Reauth avec un **autre** compte eBay que celui d'origine → refusé (`EBAY_ACCOUNT_MISMATCH`, 409), testé.
- [x] Suppression → le compte et ses tokens disparaissent de la base.
- [x] Tests de chaque route (succès, 404, validation).

## Décisions de Romain (2026-12-04)

1. **Une reconnexion avec un autre vendeur est refusée.** Un compte de la gateway = un seul vendeur eBay ; on ajoute un autre vendeur avec un nouveau compte (`POST /accounts`).
   - Si, au callback d'un reauth, le vendeur ne correspond pas à l'`ebayUserId` du compte en `NEEDS_REAUTH`, on renvoie `EBAY_ACCOUNT_MISMATCH` (409). Tokens et `ebayUserId` ne changent pas, le compte reste en `NEEDS_REAUTH`.
   - Contrôle atomique dans `AccountStore.connect`, dans la même écriture (jamais lire puis écrire). Règle le TODO laissé par p2-02.
2. **Un même vendeur ne peut pas être connecté sous deux comptes.**
   - Si l'`ebayUserId` est déjà rattaché à un autre compte : `EBAY_ACCOUNT_ALREADY_LINKED` (409), avec l'id du compte existant dans `details`.
   - Contrainte d'unicité sur `ebayUserId` en base (migration Prisma ; plusieurs `NULL` restent autorisés pour les comptes `PENDING`). Côté store, la violation devient une erreur typée, jamais une erreur Prisma brute.
   - Le compte `PENDING` du second essai reste `PENDING`.

Les deux codes vont dans `HTTP_STATUS_BY_CODE`. Le callback rend la page HTML d'échec, texte échappé, sans token.
