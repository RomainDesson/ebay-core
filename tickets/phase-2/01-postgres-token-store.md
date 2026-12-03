# 01 — Postgres, Prisma et stockage chiffré des tokens

**Type :** AFK · **Bloqué par :** phase 1 (tickets 02 à 04)

## Ce qu'il faut construire

Remplacer le stockage fichier (`tokens.json`, effacé à chaque déploiement Railway) par Postgres via Prisma, avec les refresh tokens chiffrés. Le flux OAuth existant (`/auth/ebay/url` → `/auth/ebay/callback`) enregistre désormais ses tokens en base, rattachés à un compte par défaut, sans changer encore les routes.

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
