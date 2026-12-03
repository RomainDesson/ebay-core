# 01 — Clé API obligatoire

**Type :** AFK · **Bloqué par :** phase 1 (format d'erreur unifié du ticket 03)

## Ce qu'il faut construire

Toute la gateway exige une clé API, sauf ce qui doit rester public.

- `GATEWAY_API_KEY` ajoutée au schéma de config zod : obligatoire, **32 caractères minimum** (démarrage refusé sinon). `.env.example` indique comment en générer une (`openssl rand -base64 32`).
- Middleware `requireApiKey` : lit `Authorization: Bearer <clé>`, compare en **temps constant** (`crypto.timingSafeEqual` sur des empreintes de même longueur, pas de `===`).
- Appliqué globalement dans `createApp`, avec une liste explicite de routes publiques : `GET /health`, `GET /auth/ebay/callback` (appelée par le navigateur au retour d'eBay).
- Clé absente ou invalide → **401** au format d'erreur unifié, code `UNAUTHORIZED`, même réponse dans les deux cas (ne pas révéler laquelle). En-tête `WWW-Authenticate: Bearer`.
- La clé n'apparaît jamais dans les logs.

## Critères d'acceptation

- [ ] Sans en-tête, avec un mauvais schéma (`Basic …`), avec une mauvaise clé → 401 identique.
- [ ] Avec la bonne clé → la route répond normalement.
- [ ] `/health` et le callback OAuth restent accessibles sans clé.
- [ ] Une nouvelle route ajoutée sans rien déclarer est protégée par défaut (test).
- [ ] Démarrage refusé si `GATEWAY_API_KEY` manque ou est trop courte (test du schéma).
- [ ] typecheck, lint, tests passent.
