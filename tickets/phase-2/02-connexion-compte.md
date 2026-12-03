# 02 — Connexion d'un compte avec state signé

**Type :** AFK · **Bloqué par :** 01

## Ce qu'il faut construire

Le flux complet pour connecter un nouveau compte vendeur eBay, rattaché au bon compte grâce à un `state` OAuth signé.

- `POST /accounts` `{ label }` → crée un `Account` (`PENDING`, id UUID) et renvoie `{ account, authUrl }`.
- L'URL d'autorisation pointe directement sur `auth(.sandbox).ebay.com/oauth2/authorize` (plus de détour par `signin.ebay.com?ru=…`), avec `state` = `accountId` + expiration (~15 min) + nonce, signé HMAC-SHA256 (`OAUTH_STATE_SECRET` dans la config).
- `GET /auth/ebay/callback?code&state` :
  - vérifie signature et expiration du `state`, et que le compte existe ;
  - échange le code, stocke les tokens (ticket 01) ;
  - récupère l'identité du vendeur (`commerce.identity` getUser) → `ebayUserId` ;
  - passe le compte en `CONNECTED` ;
  - répond par une **petite page HTML** : « Compte *label* connecté, vous pouvez fermer cet onglet », ou l'erreur en clair (state invalide/expiré, refus de l'utilisateur `error=access_denied`, échec d'échange).
- La page HTML échappe le `label` (pas d'injection HTML).
- Les erreurs JSON suivent le format unifié de la phase 1.

## Critères d'acceptation

- [ ] Connecter deux comptes sandbox → deux `Account` `CONNECTED` distincts avec leurs propres tokens.
- [ ] `state` altéré, expiré ou pour un compte inexistant → page d'erreur, rien n'est stocké.
- [ ] Refus sur la page eBay (`error=access_denied`) → page d'erreur claire, compte toujours `PENDING`.
- [ ] Tests : signature/vérification du `state`, construction de l'URL d'autorisation (paramètres encodés, scopes), callback (succès, state invalide, refus, échec d'échange), échappement du label.
