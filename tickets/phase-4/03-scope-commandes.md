# 03 — Scope des commandes et reconnexion d'un compte connecté

**Type :** AFK · **Bloqué par :** phases 1-3

## Ce qu'il faut construire

Les commandes (Sell Fulfillment) demandent un scope que les comptes n'ont pas. Ce ticket l'ajoute et permet à un compte déjà connecté de l'obtenir, sans route de commandes encore.

- **Scope** : ajouter `https://api.ebay.com/oauth/api_scope/sell.fulfillment` à `EBAY_SCOPES` (`ebay/scopes.ts`, liste unique). Lecture et écriture : la phase 5 (n° de suivi) n'aura pas à reconnecter les comptes.
- **Scopes du compte mis à jour à la connexion** : aujourd'hui `Account.scopes` n'est écrit qu'à la création. `connect` (dans la même écriture que tokens + `ebayUserId` + `CONNECTED`) enregistre les scopes demandés par l'URL d'autorisation, sinon un refresh continuerait de demander les anciens.
- **Contrôle des scopes avant appel** : une fonction dans `ebay/` (ou un paramètre de `forAccount`) qui répond `EBAY_AUTH_REQUIRED` (409), sans appel eBay, si le compte n'a pas un scope requis. Message clair : reconnecter le compte avec `POST /accounts/:id/reauth`. Le statut du compte ne change pas (les annonces continuent de marcher). Utilisée par le ticket 04.
- **Reconnexion d'un compte connecté** : `POST /accounts/:id/reauth` est accepté pour un compte `CONNECTED` dont les scopes ne contiennent pas tout `EBAY_SCOPES`. Il passe le compte en `NEEDS_REAUTH`, puis renvoie l'URL d'autorisation comme aujourd'hui. Le callback suit le flux existant : même vendeur exigé (`EBAY_ACCOUNT_MISMATCH` sinon).
  - Un compte `CONNECTED` avec tous les scopes → toujours `ACCOUNT_ALREADY_CONNECTED` (409).
  - La garde de `connect` (PENDING, ou NEEDS_REAUTH avec le même `ebayUserId`) ne change pas.
- Documenter dans `CLAUDE.md` (section Connexion d'un compte) : un scope ajouté à `EBAY_SCOPES` impose une reconnexion via `reauth`.

## Critères d'acceptation

- [x] Un nouveau compte demande `sell.fulfillment` dans l'URL d'autorisation.
- [x] Après le callback, `Account.scopes` = `EBAY_SCOPES` (test store + service), y compris pour un compte reconnecté.
- [x] Compte `CONNECTED` sans `sell.fulfillment` + `reauth` → 200 avec `authUrl`, compte en `NEEDS_REAUTH`.
- [x] Compte `CONNECTED` avec tous les scopes + `reauth` → 409 `ACCOUNT_ALREADY_CONNECTED`, statut inchangé.
- [x] Reconnexion par un autre vendeur → 409 `EBAY_ACCOUNT_MISMATCH`, rien n'est écrit (test existant toujours vert).
- [x] Contrôle de scope manquant → 409 `EBAY_AUTH_REQUIRED`, aucun appel eBay, statut du compte inchangé.
- [x] `GET /accounts/:id/me` marche toujours pour un compte sans le nouveau scope.
- [x] Les réponses ne renvoient toujours pas les scopes (`AccountSummary`).
- [x] typecheck, lint, tests passent, couverture 100 %.
