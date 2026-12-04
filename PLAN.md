# Plan — ebay-core

## Objectif

Une **gateway eBay** auto-hébergée (hébergement à choisir) qui :

- gère l'authentification OAuth d'**un ou plusieurs comptes vendeur** eBay (connexion, stockage, rafraîchissement des tokens) ;
- expose une **API REST simple et stable** pour agir sur ces comptes sans connaître les détails d'eBay (Trading API XML, Inventory, Fulfillment, scopes…) ;
- servira plus tard de socle à un **serveur MCP** (`/mcp`) pour piloter eBay depuis Claude, en réutilisant la même couche de services.

```
  apps clientes ──► REST  /accounts/:id/...  ─┐
  Claude (plus tard) ► MCP /mcp ─────────────┤
                                              ▼
                            services eBay (cœur métier)
                                              ▼
                         TokenStore (Postgres, chiffré)
```

## Choix techniques

| Sujet | Choix | Pourquoi |
|---|---|---|
| Langage | **TypeScript** | Types des réponses eBay, refactor sûr, prépare le SDK MCP (TS natif) |
| Serveur | Express (gardé) | Déjà en place, suffisant |
| Client eBay | **lib `ebay-api`** (déjà installée, v9) | Gère OAuth, refresh auto, Trading API (XML→JSON), Sell APIs REST, sandbox |
| Stockage | **Postgres + Prisma** | Plusieurs comptes, écritures atomiques, et un disque d'hébergement souvent éphémère (l'ancien `tokens.json` aurait été perdu à chaque déploiement) |
| Secrets | Refresh tokens **chiffrés** (AES-256-GCM, clé en variable d'env) | Un refresh token eBay donne accès au compte pendant ~18 mois |
| Validation | `zod` | Valider entrées REST (et réutilisable pour les schémas d'outils MCP) |
| Tests | Jest + ts-jest | Conventions globales |

## Étapes

### Phase 0 — Sécurité & ménage du dépôt (urgent)

> ⚠️ Le dépôt GitHub `RomainDesson/ebay-core` est **public** et contient `.env` (App ID / Cert ID / Dev ID sandbox) et `tokens.json` (access + refresh tokens).

1. **Régénérer les clés** sandbox dans le portail développeur eBay (Cert ID) et invalider les tokens.
2. Ajouter un `.gitignore` : `node_modules/`, `.env`, `tokens.json`, `dist/`.
3. Retirer du suivi Git : `git rm -r --cached node_modules .env tokens.json`.
4. Purger l'historique (`git filter-repo`) ou repasser le dépôt en privé — l'historique public garde les anciennes clés.
5. Créer `.env.example` documentant toutes les variables.
6. Supprimer le fichier `terminal` (pense-bête) → déplacer les commandes utiles dans un `README.md`.

**Terminé quand :** aucun secret dans le dépôt ni dans son historique, clés renouvelées.

### Phase 1 — Fondations TypeScript

1. Passer en TypeScript (`tsconfig`, `tsx` pour le dev, build `tsc` → `dist/`).
2. Structure :
   ```
   src/
     config/env.ts            # lecture + validation zod des variables d'env
     http/app.ts              # création de l'app Express (testable sans listen)
     http/routes/*.ts         # routes REST
     http/middleware/*.ts     # apiKey, errors, rateLimit
     ebay/client.ts           # fabrique d'instances ebay-api par compte
     services/*.ts            # logique métier (listings, orders, inventory…)
     store/tokenStore.ts      # persistance des tokens
     index.ts                 # démarrage
   ```
3. Config validée au démarrage (crash explicite si une variable manque).
4. Middleware d'erreurs centralisé : format de réponse uniforme `{ error: { code, message } }`, mapping des erreurs eBay (401 → `EBAY_AUTH_EXPIRED`, 429 → `EBAY_RATE_LIMIT`…).
5. Supprimer `routes/api.js` (cassé), `/debug/config`, les logs qui exposent des données.
6. Créer un `CLAUDE.md` propre au projet : commandes (`dev`, `build`, `test`, migrations Prisma), architecture (couches `http` / `services` / `ebay` / `store`), variables d'env, conventions (réponses normalisées, format d'erreur, pas de secrets dans les logs). Les règles génériques restent dans le CLAUDE.md global.

**Terminé quand :** `npm run dev`, `npm run build`, `npm test` fonctionnent ; `/health` répond.

### Phase 2 — Multi-comptes & OAuth

> ✅ Faite (archive `tickets/phase-2/`) : l'ancien système mono-compte (`tokens.json`) est retiré. Réserve : la connexion d'un compte sandbox réel de bout en bout en local reste à faire avec Romain.

1. **Modèle de données** (Prisma) :
   - `Account` : `id`, `label`, `ebayUserId`, `environment` (sandbox/production), `marketplaceId`, `scopes`, `createdAt`.
   - `Token` : `accountId`, `accessToken`, `accessTokenExpiresAt`, `refreshTokenEncrypted`, `refreshTokenExpiresAt`.
   - Une seule application eBay (App ID/Cert ID) sert tous les comptes vendeur — pas besoin de `_1`, `_2` par compte.
2. **Flux de connexion** :
   - `POST /accounts` → crée un compte et renvoie l'URL d'autorisation eBay, avec un `state` signé contenant l'`accountId` (anti-CSRF + rattachement au bon compte).
   - `GET /auth/ebay/callback?code&state` → vérifie le `state`, échange le code, stocke les tokens, récupère l'identité du vendeur (`commerce.identity` / `GetUser`).
   - Simplifier l'URL d'autorisation (l'actuelle passe par `signin.ebay.com?ru=…`, inutile).
3. **Gestion des tokens** : refresh automatique via `ebay-api` (événement `refreshAuthToken` → sauvegarde en base), verrou pour éviter deux refresh simultanés, statut `NEEDS_REAUTH` si le refresh token est expiré/révoqué.
4. Routes : `GET /accounts`, `GET /accounts/:id`, `DELETE /accounts/:id`, `POST /accounts/:id/reauth`.

**Terminé quand :** on peut connecter 2 comptes sandbox, redémarrer le serveur, et les deux restent utilisables.

### Phase 3 — Sécuriser la gateway (faite)

1. Middleware **clé API** (`Authorization: Bearer <GATEWAY_API_KEY>`) sur toutes les routes sauf `/health` et `/auth/ebay/callback`.
2. Rate limiting conservé, `helmet` conservé, CORS fermé par défaut.
3. Ne jamais renvoyer de token eBay dans les réponses (le callback actuel ne le fait pas, à garder ainsi).

**Terminé quand :** un appel sans clé reçoit 401. Fait en local (tests + test transversal de non-fuite) ; la vérification en production (sans clé → 401, avec clé → 200) est reportée à la phase 7, l'hébergement n'étant pas choisi.

### Phase 4 — Fonctionnalités eBay (lecture)

> Suivi : [milestone « Phase 4 — eBay en lecture »](https://github.com/RomainDesson/ebay-core/milestone/1) (issues GitHub). Anciens tickets : [`tickets/phase-4/`](tickets/phase-4/README.md) (archive).

Corriger la récupération des annonces (l'endpoint actuel `/sell/marketplace/v1/item` n'existe pas).

| Route | API eBay utilisée |
|---|---|
| `GET /accounts/:id/listings?status=active&page=` | Trading `GetMyeBaySelling` (couvre les annonces créées sur le site) |
| `GET /accounts/:id/listings/:itemId` | Trading `GetItem` |
| `GET /accounts/:id/orders?status=&since=` | Sell Fulfillment `getOrders` |
| `GET /accounts/:id/orders/:orderId` | Sell Fulfillment `getOrder` |

- Réponses **normalisées** (format maison stable, pas le JSON brut eBay) : `{ id, title, price: { amount, currency }, quantity, quantitySold, url, imageUrl, status }`.
- Pagination uniforme `{ items, page, pageSize, total }`.

**Terminé quand :** les annonces et commandes du compte sandbox s'affichent via la gateway.

### Phase 5 — Fonctionnalités eBay (écriture)

> Suivi : [milestone « Phase 5 — eBay en écriture »](https://github.com/RomainDesson/ebay-core/milestone/2).

> Périmètre à confirmer (voir « Questions ouvertes »).

| Route | API eBay |
|---|---|
| `PATCH /accounts/:id/listings/:itemId` (prix, quantité) | Trading `ReviseFixedPriceItem` |
| `POST /accounts/:id/listings/:itemId/end` | Trading `EndFixedPriceItem` |
| `POST /accounts/:id/orders/:orderId/shipping` (n° de suivi) | Fulfillment `createShippingFulfillment` |

- Ajouter les scopes OAuth correspondants (`sell.fulfillment`, `sell.inventory`…) → reconnexion des comptes requise.
- Validation zod stricte des entrées.

### Phase 6 — Tests

> Suivi : [milestone « Phase 6 — Tests »](https://github.com/RomainDesson/ebay-core/milestone/3).

- Tests unitaires des services (client `ebay-api` mocké), du TokenStore (chiffrement/déchiffrement), du middleware clé API, du `state` OAuth.
- Tests des routes avec `supertest` sur `createApp()`.

### Phase 7 — Déploiement (hébergement à choisir)

> Suivi : [milestone « Phase 7 — Déploiement (hébergement à choisir) »](https://github.com/RomainDesson/ebay-core/milestone/4).

1. Choisir l'hébergement : service Node + Postgres, `prisma migrate deploy` au déploiement, variables d'env. Régler `TRUST_PROXY` selon le proxy de l'hébergeur (défaut `0` = aucun).
2. Configurer le RuName eBay avec l'URL publique du callback.
3. Passage en **production** eBay (clés prod, nouveau RuName), sandbox conservé pour le dev.
4. `README.md` : déploiement, variables, connexion d'un compte, exemples `curl`.
5. Logs structurés (`pino`) sans données sensibles.
6. Vérifier en production : appel sans clé → 401, avec clé → 200 (reporté de la phase 3).

### Ensuite — MCP (hors périmètre de ce plan)

Endpoint `/mcp` (transport Streamable HTTP, `@modelcontextprotocol/sdk`) dans la même app, outils appelant directement les services de la phase 4/5, protégé par la clé API.

## Questions ouvertes

1. **Périmètre d'écriture** : quelles actions veux-tu pouvoir faire (prix, stock, fin d'annonce, expédition, création d'annonces, messages acheteurs…) ?
2. **Historique Git** : purger avec `git filter-repo` (réécrit l'historique, force-push) ou repasser le dépôt en privé / recréer un dépôt propre ?
3. **Marketplaces** : uniquement `EBAY_FR`, ou plusieurs selon le compte ?
4. **TypeScript** : OK pour la migration, ou rester en JavaScript ?
