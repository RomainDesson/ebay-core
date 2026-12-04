# 01 — Postgres, Prisma et stockage chiffré des tokens

**Type :** AFK · **Bloqué par :** phase 1 (tickets 02 à 04)

> Note (2026-12-04) : l'hébergement prévu à l'origine est abandonné et pas encore choisi (PLAN.md, phase 7). Le reste du ticket est conservé tel quel.

## Ce qu'il faut construire

Remplacer le stockage fichier (`tokens.json`, effacé à chaque déploiement sur un disque éphémère) par Postgres via Prisma, avec les refresh tokens chiffrés. Le flux OAuth existant (`/auth/ebay/url` → `/auth/ebay/callback`) enregistre désormais ses tokens en base, rattachés à un compte par défaut, sans changer encore les routes.

- `docker-compose.yml` avec Postgres ; scripts `db:up`, `db:down`, `db:migrate`, `db:studio`.
- Schéma Prisma :
  - `Account` : `id` (UUID), `label`, `ebayUserId` (nullable), `marketplaceId`, `status` (`PENDING` / `CONNECTED` / `NEEDS_REAUTH`), `scopes`, `createdAt`, `updatedAt`.
  - `Token` (1–1 avec `Account`) : `accessToken`, `accessTokenExpiresAt`, `refreshTokenEncrypted`, `refreshTokenExpiresAt`, `updatedAt`.
  - Pas de champ environnement : une instance = un environnement.
- Module de chiffrement AES-256-GCM (IV aléatoire par chiffrement, tag d'authentification) ; clé lue dans la config (`TOKEN_ENCRYPTION_KEY`, 32 octets en base64) validée par le schéma zod.
- Un `TokenStore` (interface) avec une implémentation Prisma : `save(accountId, tokens)`, `get(accountId)`. Le reste du code ne parle qu'à l'interface.
- `DATABASE_URL` et `TOKEN_ENCRYPTION_KEY` ajoutées à la config et à `.env.example` (avec la commande pour générer une clé).

## Critères d'acceptation

- [ ] `npm run db:up && npm run db:migrate` crée la base locale.
- [ ] Après un OAuth sandbox, les tokens sont en base ; le refresh token n'y apparaît jamais en clair.
- [ ] Redémarrer le serveur ne perd pas la connexion.
- [ ] Tests du chiffrement : aller-retour, deux chiffrements du même texte diffèrent, texte altéré ou mauvaise clé → erreur.
- [ ] Tests du `TokenStore` (Prisma mocké ou base de test, au choix documenté).
- [ ] Démarrage refusé si `TOKEN_ENCRYPTION_KEY` manque ou n'a pas 32 octets.

## Notes de réalisation

- **Tests du `TokenStore` : Prisma mocké** (faux client `jest.fn`) avec le vrai chiffrement, pour garder `npm test` sans base. La base réelle a été vérifiée à la main (`db:up`, `db:migrate`, démarrage, sauvegarde puis redémarrage).
- Client Prisma 7 (`prisma-client`) généré dans `src/generated/prisma` (ignoré par git, regénéré par `postinstall`), avec l'adaptateur `@prisma/adapter-pg`. `prisma.config.ts` sert uniquement à la CLI Prisma.
- Compte par défaut à id fixe `00000000-0000-4000-8000-000000000001` (label `default`), créé au démarrage s'il manque ; l'ancien flux OAuth y rattache ses tokens.
- `TokenStore` ne gère que les tokens ; les statuts passent par `AccountStore` (`ensureDefaultAccount`, `setStatus`). Après l'OAuth, `EbayService` sauvegarde les tokens puis passe le compte en `CONNECTED`. Pour p2-02 : prévoir `connect(accountId, tokens, identity)` en une transaction.
- Format chiffré : `v1:<iv>:<tag>:<texte chiffré>` (base64), IV aléatoire de 12 octets, `accountId` en donnée authentifiée (AAD) : un token chiffré pour un compte ne se déchiffre pas pour un autre.
- Tokens chargés à la demande (premier appel eBay), jamais au démarrage. Un token illisible (clé changée, ligne altérée) n'affecte que son compte, qui répond `EBAY_AUTH_REQUIRED`. Conséquence : `/status` indique `hasToken: false` tant qu'aucun appel n'a chargé les tokens.
- Erreurs Prisma expurgées dans `store/prismaErrors` (`StoreError` : nom + code P20xx, jamais le message, qui recopie les arguments de l'appel) ; `redactPrismaLog` branché dans le sérialiseur de logs de `index.ts`.
- Token illisible : `UnreadableTokenError` (code interne `TOKEN_UNREADABLE`) défini dans `store/`, traduit en `EBAY_AUTH_REQUIRED` (409) par le service ; `services/` n'importe pas `crypto/`.
- Le refresh grant eBay ne renvoie en général pas de nouveau refresh token : l'ancien (et son expiration) est conservé.
- Reste pour le ticket 05 : `TokenStorage`, `STORAGE_PATH` et `tokens.json` existent encore mais ne sont plus utilisés.
