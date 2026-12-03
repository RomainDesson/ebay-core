# 06 — Erreurs indépendantes du transport

**Type :** AFK · **Bloqué par :** 04 · Issu de la revue d'architecture du ticket 03 (watcher, 2026-12-03).

## Ce qu'il faut construire

Rendre les erreurs et la config réutilisables par d'autres adaptateurs que HTTP (serveur MCP plus tard), et préparer les rebases des phases 2 et 3.

- **`src/errors/` sans dépendance** : n'importe ni axios, ni express, ni prisma, ni aucun module interne. `fromEbayError` part côté adaptateur eBay (`src/services/ebayService/`, futur `ebay/`).
- **Pas de status HTTP dans les erreurs** : `AppError(code, message, { cause?, details? })` (`details` optionnel, pour les erreurs de validation). Une table unique code → status dans `src/http/`. `toAppError(unknown)` neutre dans `errors/` (AppError telle quelle, sinon `INTERNAL_ERROR`).
- **Status des erreurs eBay** (décision de Romain) : 401 est réservé à la clé de la gateway (`UNAUTHORIZED`, ajouté aux codes). `EBAY_AUTH_REQUIRED` → 409, `EBAY_AUTH_EXPIRED` → 502.
- **`errorHandler`** : les erreurs du parseur de corps (`status` < 500 et `expose`) gardent un 4xx (JSON invalide → 400 `INVALID_JSON`, corps trop gros → 413, type non supporté → 415) au lieu de 500 ; si `res.headersSent`, déléguer à `next(err)`.
- **Sérialiseur de logs générique** (`toLogSafe`) dans `errors/`, sans import : `AppError`/`Error` → nom, code, message (+ stack, cause sérialisée) ; tout ce qui n'est pas une `Error` → son type seulement, jamais son contenu. Il accepte des fonctions d'expurgation par source : celle des erreurs axios vit côté adaptateur eBay (`services/ebayService/`), celle de Prisma arrivera côté `store/` en phase 2.
- `store/tokenStorage` : l'échec d'écriture est logué via `toLogSafe`, plus jamais l'erreur brute.
- **Config en sections** : `AppConfig = { server: { port }, http: { rateLimit }, ebay, storage: { path } }`. La section `http` est prête pour `apiKey`, `trustProxy`, `corsOrigins` (phase 3) ; les secrets de stockage (phase 2) vont dans leur propre section, jamais dans `http`. `createApp({ services: { ebayService }, http })`.
- **Tests d'architecture** : `src/errors/` et `src/config/` n'importent aucun module interne (et `errors/` aucune lib) ; `src/http/` n'importe ni `store/`, ni axios, ni `ebay-api` ; `src/services/` n'importe pas express ; aucun `res.status(...)` dans `src/http/` hors `errorHandler`.
- **`CLAUDE.md` en règles, pas en signatures** : règles d'import par couche (dont les futurs `ebay/`, seul endroit qui parle à eBay, `mcp/`, second point d'entrée au niveau de `http/`, et `crypto/`), « les services prennent un `accountId` et ne gardent pas d'état de token », « toute erreur sort par `next(err)` → `errorHandler` ; jamais d'objet d'erreur brut dans un log (`toLogSafe`) ; table code → status dans `http/` ».

## Critères d'acceptation

- [ ] `src/errors/` n'a aucun import (test d'architecture).
- [ ] Le status HTTP vient d'une seule table dans `src/http/` ; `EBAY_AUTH_REQUIRED` → 409, `EBAY_AUTH_EXPIRED` → 502, `UNAUTHORIZED` → 401.
- [ ] Corps JSON invalide → 400, trop gros → 413, mauvais type → 415 ; réponse déjà envoyée → `next(err)`.
- [ ] Les logs d'erreur restent sans secret (tests existants) ; une valeur non-`Error` n'est jamais loguée (seulement son type) ; `tokenStorage` passe par `toLogSafe`.
- [ ] Règles d'import vérifiées par `src/architecture.test.ts`.
- [ ] `createApp({ services, http })` et `AppConfig` en sections ; `.env.example` à jour si de nouvelles variables apparaissent.
- [ ] Coverage 100 %, tests écrits en TDD par un agent distinct.
