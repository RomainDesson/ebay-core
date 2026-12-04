# 01 — Socle TypeScript exécutable

**Type :** AFK (après réponse aux questions ouvertes) · **Bloqué par :** aucun

> Note (2026-12-04) : l'hébergement prévu à l'origine est abandonné et pas encore choisi (PLAN.md, phase 7). Le reste du ticket est conservé tel quel.

## Ce qu'il faut construire

Migrer le serveur Express existant vers TypeScript, avec un outillage complet (dev, build, start, tests), sans changer le comportement des routes existantes (`/api/listings`, `/auth/ebay/url`, `/auth/ebay/callback`, `/status`, `/debug/config`).

- L'app est créée par une fonction `createApp()` (testable sans `listen`), séparée du démarrage du serveur.
- Structure cible (voir PLAN.md, phase 1) : `config/`, `http/` (app, routes, middleware), `ebay/`, `services/`, `store/`, `index.ts`.
- Nouvelle route `GET /health` → `{ status: "ok" }`.
- `npm run dev` (tsx en watch), `npm run build` (tsc → `dist/`), `npm start` (node `dist/index.js`), `npm test` (Jest + ts-jest), `npm run typecheck`.
- L'hébergement doit toujours démarrer : vérifier que le build est exécuté avant `npm start`.
- Supprimer `nodemon` / `nodemon.json` / `.nodemonignore` s'ils ne servent plus.

## Critères d'acceptation

- [ ] Tout le code de `src/` est en `.ts`, `npm run typecheck` passe sans erreur, `strict: true`.
- [ ] `npm run dev`, `npm run build`, `npm start` fonctionnent.
- [ ] Test supertest sur `GET /health` (200, corps attendu) et au moins un test sur une route existante (ex. `/auth/ebay/url` renvoie une `authUrl`), services eBay mockés.
- [ ] Tests validés par injection de bugs (règles globales).
- [ ] Comportement des routes existantes inchangé (vérifié en lançant l'app).

## Questions ouvertes (à poser à Romain avant de commencer)

1. **TypeScript confirmé ?** (recommandé : oui — typage des réponses eBay, cohérence avec ts-jest et le futur SDK MCP) ou rester en JavaScript.
2. **Outil de lint/format :** Biome (recommandé, un seul outil), ESLint + Prettier, ou aucun pour l'instant.
3. **Langue du code :** noms/commentaires en anglais ou en français ? (le code actuel est commenté en français)

## Choix par défaut (sauf avis contraire)

- Sortie **CommonJS** (plus simple avec ts-jest), Node ≥ 20.
- `tsx` pour le dev plutôt que `ts-node`/`nodemon`.
