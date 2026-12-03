# ebay-core

Gateway Node/Express auto-hébergée (Railway) qui gère l'OAuth de comptes vendeur eBay et expose une API REST simplifiée. Feuille de route : [PLAN.md](PLAN.md). Tickets locaux par phase : `tickets/phase-N/` (pas d'issues GitHub).

## Commandes

| Commande | Rôle |
|---|---|
| `npm run dev` | Serveur en watch (`tsx watch src/index.ts`) |
| `npm run build` | `tsc -p tsconfig.build.json` → `dist/` (tests exclus) |
| `npm start` | `node dist/index.js` (Railway exécute `build` avant) |
| `npm test` | Jest |
| `npm run test:coverage` | Jest + coverage (objectif 100 %) |
| `npm run typecheck` | `tsc --noEmit`, tests compris |
| `npm run lint` / `npm run format` | Biome (vérification / correction) |

TypeScript 7 n'a pas d'API JS : Jest transpile avec `@swc/jest` **sans vérifier les types**. Lancer `npm run typecheck` en plus des tests.

## Architecture

TypeScript strict, CommonJS, Node ≥ 20, imports relatifs (l'alias `@/` n'existe que dans Jest).

```
src/
  index.ts              démarrage : loadConfig → EbayService.create → createApp → listen
  config/env/           lecture + validation zod des variables d'env (AppConfig, ConfigError)
  errors/               AppError, fromEbayError (erreurs eBay → codes stables), toLogSafe
  http/app/             createApp({ ebayService, rateLimit? }) — testable sans listen
  http/routes/          routes REST ; dépendent de EbayServicePort (types.ts), pas de la classe
  http/middleware/      errorHandler + notFoundHandler, helmet + rate limiter (un par app)
  http/asyncHandler.ts  transmet les rejets des handlers async à next (Express 4)
  services/ebayService/ appels eBay (OAuth, annonces) ; lève des AppError
  store/tokenStorage/   persistance des tokens dans tokens.json (remplacée en phase 2)
```

Sens des dépendances : `index` → `config`, `errors`, `http`, `services`, `store` ; `http` → `errors` (et le service via `EbayServicePort`) ; `services` → `errors`, et `config`/`store` en types seulement. `config`, `errors` et `store` ne dépendent d'aucune autre couche.

- Les dépendances sont injectées : `EbayService` reçoit sa config et son `TokenStorage`, `createApp` reçoit le service.
- `EbayService` se crée via `await EbayService.create(config, storage)`, qui charge les tokens avant usage (le constructeur n'a pas d'effet de bord).

## Variables d'environnement

Voir [.env.example](.env.example). Validées au démarrage par `src/config/env` : une variable manquante ou invalide arrête le serveur (`exit 1`) avec la liste des problèmes.

## Conventions

- **`process.env` uniquement dans `src/config/env/`** (vérifié par `src/architecture.test.ts`, qui interdit aussi tout `.js` dans `src/`).
- **Erreurs** : lever une `AppError(code, status, message, { cause })`. Toute réponse d'erreur a la forme `{ "error": { "code": "...", "message": "..." } }`, rendue par le middleware central ; pas de `try/catch` qui répond dans les routes, envelopper les handlers async avec `asyncHandler`. Erreurs eBay → `fromEbayError`. Codes en `MAJUSCULES_ANGLAISES`.
- **Messages d'erreur, logs, noms et commentaires en anglais.**
- **Pas de secret dans les logs** : ni token, ni identifiants d'application, ni corps de réponse eBay, ni en-têtes. Logguer les erreurs via `toLogSafe(error)`. Les 5xx sont logués par le middleware, pas les 4xx.
- **Réponses normalisées** : ne pas renvoyer le JSON brut d'eBay dans les nouvelles routes (format maison stable, voir PLAN.md phase 4).
- **OAuth** : corps de requête construits avec `URLSearchParams`, jamais par concaténation.
- Tests HTTP : `supertest` sur `createApp(...)` avec un `EbayServicePort` mocké ; `axios` espionné avec `jest.spyOn` (garder le vrai `axios.isAxiosError`). Ne jamais lire le vrai `.env` ni écrire `tokens.json` depuis les tests.

## Fichiers locaux sensibles

`.env` et `tokens.json` sont ignorés par Git mais nécessaires en local : ne pas les supprimer, les afficher ni les commiter. Le dépôt GitHub est public.

## Workflow Git

Une branche par ticket (`feat/pN-XX-…`), commit, push de la branche, merge `--no-ff` dans `main`, push de `main`. Mettre à jour le statut dans `tickets/phase-N/README.md` dans le même commit.
