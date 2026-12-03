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

| Couche | Rôle |
|---|---|
| `index.ts` | Racine de composition : lit la config, instancie stockage → services, puis l'app HTTP |
| `config/` | Seul lecteur de `process.env` ; config validée (zod) et découpée en sections, chaque adaptateur ne reçoit que la sienne |
| `errors/` | Erreurs neutres (`AppError` à code stable, sans status HTTP) et sérialiseur de logs générique |
| `http/` | Adaptateur entrant Express : routes, middleware, table code → status HTTP |
| `mcp/` (à venir) | Second point d'entrée (serveur MCP), au même niveau que `http/`, sur les mêmes services |
| `services/` | Cas d'usage ; aujourd'hui aussi l'accès eBay (`services/ebayService/`), qui partira dans `ebay/` |
| `ebay/` (à venir) | Seul endroit qui parle à eBay ; traduit les erreurs eBay en `AppError` |
| `store/` | Persistance (tokens) ; Prisma ne sort jamais de cette couche |
| `crypto/` (à venir) | Chiffrement des secrets stockés |

Règles d'import (celles qui sont vérifiables le sont dans `src/architecture.test.ts`) :

- `errors/`, `config/` et `crypto/` ne dépendent d'aucune autre couche ; `errors/` n'importe même aucune lib.
- `http/` (et `mcp/`) n'importent ni `store/`, ni `ebay/`, ni les libs eBay (`axios`, `ebay-api`), ni Prisma : seulement les services (via des interfaces), `errors/` et les types de `config/`.
- `services/` n'importe pas Express ; Prisma reste dans `store/`, les libs eBay dans `ebay/` (aujourd'hui `services/ebayService/`).
- Les dépendances sont injectées depuis `index.ts` (configs, stockage, services, sérialiseur de logs) ; pas de singleton avec état.
- Les services prennent un `accountId` explicite et ne gardent pas d'état de token entre deux appels (cible de la phase 2 : l'`EbayService` actuel, mono-compte, n'y est pas encore).

## Variables d'environnement

Voir [.env.example](.env.example). Validées au démarrage par `src/config/env` : une variable manquante ou invalide arrête le serveur (`exit 1`) avec la liste des problèmes.

## Conventions

- **`process.env` uniquement dans `src/config/env/`** (vérifié par `src/architecture.test.ts`, qui interdit aussi tout `.js` dans `src/`).
- **Erreurs** : lever une `AppError(code, message, { cause, details })`. Toute erreur sort par `next(err)` (handlers async enveloppés dans `asyncHandler`) jusqu'au middleware central, qui rend `{ "error": { "code", "message", "details"? } }`. Aucune route ni middleware ne répond lui-même une erreur. Le status HTTP vient d'une seule table dans `http/` : 401 est réservé à la clé de la gateway, les erreurs d'autorisation eBay ne sont jamais en 401. Codes en `MAJUSCULES_ANGLAISES`. Chaque adaptateur sortant traduit ses propres erreurs (eBay → `fromEbayError`).
- **Messages d'erreur, logs, noms et commentaires en anglais.**
- **Pas de secret dans les logs** : ni token, ni identifiants d'application, ni corps de réponse eBay, ni en-têtes. Jamais d'objet d'erreur brut dans un log : passer par le sérialiseur (`toLogSafe`, ou celui construit avec les expurgeurs de chaque source, ex. axios côté eBay, Prisma côté `store/`). Une valeur qui n'est pas une `Error` n'est jamais loguée, seulement son type. Les 5xx sont logués par le middleware, pas les 4xx.
- **Réponses normalisées** : ne pas renvoyer le JSON brut d'eBay dans les nouvelles routes (format maison stable, voir PLAN.md phase 4).
- **OAuth** : corps de requête construits avec `URLSearchParams`, jamais par concaténation.
- Tests HTTP : `supertest` sur `createApp(...)` avec un `EbayServicePort` mocké ; `axios` espionné avec `jest.spyOn` (garder le vrai `axios.isAxiosError`). Ne jamais lire le vrai `.env` ni écrire `tokens.json` depuis les tests.

## Fichiers locaux sensibles

`.env` et `tokens.json` sont ignorés par Git mais nécessaires en local : ne pas les supprimer, les afficher ni les commiter. Le dépôt GitHub est public.

## Workflow Git

Une branche par ticket (`feat/pN-XX-…`), commit, push de la branche, merge `--no-ff` dans `main`, push de `main`. Mettre à jour le statut dans `tickets/phase-N/README.md` dans le même commit.
