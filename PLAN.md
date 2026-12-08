# Plan — ebay-core

Feuille de route. Le détail de chaque phase vit dans les [milestones GitHub](https://github.com/RomainDesson/ebay-core/milestones) et leurs issues ; ce fichier ne garde que le périmètre et l'état.

## Objectif

Une **gateway eBay** auto-hébergée (VPS Hetzner dans l'UE, décision 14 de [DECISIONS.md](DECISIONS.md)) qui :

- gère l'authentification OAuth d'**un ou plusieurs comptes vendeur** eBay (connexion, stockage, rafraîchissement des tokens) ;
- expose une **API REST simple et stable** pour agir sur ces comptes sans connaître les détails d'eBay (Trading API XML, Fulfillment, scopes…) ;
- sert de socle à un **serveur MCP** pour piloter eBay depuis Claude : un client MCP externe, projet séparé, qui consomme l'API REST ([DECISIONS.md](DECISIONS.md), décision 17).

```
  apps clientes ─────────────┐
  client MCP externe ────────┤  (projet séparé, plus tard)
                             ▼
               REST  /accounts/:id/...
                                              ▼
                            services (cas d'usage)
                                              ▼
                    ebay/ (client par compte, refresh)
                                              ▼
                  store/ : Postgres (Prisma), tokens chiffrés
```

## Choix techniques

| Sujet | Choix | Pourquoi |
|---|---|---|
| Langage | **TypeScript** (strict, CommonJS) | Types des réponses eBay, refactor sûr |
| Serveur | Express | Suffisant |
| Client eBay | lib **`ebay-api`** | OAuth, Trading API (XML→JSON), Sell APIs REST, sandbox. Le refresh des tokens est fait par la gateway (`autoRefreshToken: false`, verrou par compte), pas par la lib |
| Stockage | **Postgres + Prisma** | Plusieurs comptes, écritures atomiques et conditionnelles, disque d'hébergement souvent éphémère |
| Secrets | Refresh tokens **chiffrés** (AES-256-GCM, `accountId` en donnée authentifiée) ; access token en clair (durée de vie ~2 h) | Un refresh token eBay donne accès au compte pendant ~18 mois |
| Validation | `zod` | Entrées REST et schémas de réponse, d'où le contrat OpenAPI est généré |
| Tests | Jest + **`@swc/jest`** (transpilation seule) + `tsc --noEmit` | TypeScript 7 n'a pas d'API JS : `ts-jest` ne tourne pas |

Une instance de la gateway sert **un seul environnement eBay** (sandbox ou production, `EBAY_SANDBOX`) : pas d'environnement par compte. Le marketplace est celui du compte (`Account.marketplaceId`, `EBAY_MARKETPLACE_ID` par défaut).

## Phases

### Phases 0 à 3 — faites

- **0. Sécurité du dépôt** : secrets et `node_modules` retirés du suivi Git, `.env.example`.
- **1. Fondations TypeScript** : couches `config/`, `errors/`, `http/`, `services/`, `ebay/`, `store/`, `crypto/`, `validation/` (voir [CLAUDE.md](CLAUDE.md) ; règles d'import vérifiées par `src/architecture.test.ts`) ; config validée au démarrage ; format d'erreur unique `{ error: { code, message, details? } }`.
- **2. Multi-comptes et OAuth** : `POST /accounts` et callback au `state` signé, tokens en base, refresh aux écritures conditionnelles, statut `NEEDS_REAUTH`, gestion des comptes. Réserve levée par la recette sur la gateway déployée (#37) : 2 comptes sandbox restent utilisables après un redémarrage et une recréation du conteneur, refresh observé sans action.
- **3. Sécurité de la gateway** : clé API sur toutes les routes sauf `/health` et le callback, rate limit, helmet, CORS fermé par défaut, test de non-fuite sur toutes les routes. Vérification en production reportée à la phase 7.

### Phase 4 — eBay en lecture

> [Milestone « Phase 4 — eBay en lecture »](https://github.com/RomainDesson/ebay-core/milestone/1). Archive : [`tickets/phase-4/`](tickets/phase-4/README.md).

Annonces actives (liste et détail, Trading `GetMyeBaySelling` / `GetItem`) et commandes (liste et détail, Sell Fulfillment), réponses normalisées et paginées `{ items, page, pageSize, total }`.

Recette sandbox (#12, refaite sur la gateway déployée, #37) : annonces OK (liste, détail, annonce d'un autre vendeur → 404, token refusé par Trading → refresh puis rejeu). Le sandbox n'expose aucune commande dans Sell Fulfillment : commandes, `sellerId` égal au pseudo et commande d'un autre vendeur restent à vérifier en production (#38). Écarts : #69, #71, #72.

### Phase 5 — eBay en écriture

> [Milestone « Phase 5 — eBay en écriture »](https://github.com/RomainDesson/ebay-core/milestone/2).

Périmètre : **prix** et **quantité** d'une annonce, **fin d'annonce**, **n° de suivi** d'une commande. Rien d'autre.

- Une écriture n'est **jamais rejouée** automatiquement : le client décide.
- Pas de mode dry-run.

Recette sandbox (#35, sur la gateway déployée) : prix, quantité (sens « disponible » confirmé), quantité 0, fin d'annonce et seconde fin sans erreur, code 1047 confirmé. Numéro de suivi non vérifiable en sandbox (aucune commande) : à vérifier en production (#38). Écarts : #69 (variations), #70 (refus métier eBay en 502).

### Phase 6 — Tests

> [Milestone « Phase 6 — Tests »](https://github.com/RomainDesson/ebay-core/milestone/3).

Les tests unitaires et de routes sont écrits au fil des phases. Faits : tests d'intégration sur un Postgres jetable (#13) et test de fumée de la gateway buildée (#29).

### Phase 7 — Déploiement

> [Milestone « Phase 7 — Déploiement (hébergement à choisir) »](https://github.com/RomainDesson/ebay-core/milestone/4).

1. Fait : CI GitHub Actions (#22), migrations Prisma au démarrage en production (#23), healthcheck (#24).
2. Prêt au déploiement : logs structurés `pino` (#26), garde-fous de configuration (#27), image Docker (#32), documentation d'exploitation (#33, [OPERATIONS.md](OPERATIONS.md)).
3. Choix de l'hébergeur (#34).
4. Fait : déploiement sandbox sur un VPS Hetzner avec Tailscale (#36, [OPERATIONS.md](OPERATIONS.md)), RuName et recette sur la gateway déployée (#37).
5. Ensuite : passage en production eBay (#38), dans la story production ci-dessous.

### Story — Production

> [Milestone « Story — Production »](https://github.com/RomainDesson/ebay-core/milestone/6).

Préparer le VPS pour la production eBay (#38), sans changer le code de l'application :

1. Fait : deux instances sur le même VPS de 1 Go, sandbox et production, un Postgres avec une base et un rôle par instance, budget mémoire, migration de l'existant (#95).
2. Fait : sauvegardes de toutes les bases, chiffrées avec `age` et copiées sur une Hetzner Storage Box (#96).
3. Fait : déploiement de l'image par son digest (#97).
4. Finitions de la revue de la story (#101).
5. Ensuite : migration du VPS avant le merge dans `main`, release, puis recette de #38 (clés de production, RuName, compte réel, vérifications des commandes reportées).

### Story — Documentation

> [Milestone « Story — Documentation »](https://github.com/RomainDesson/ebay-core/milestone/5).

Préparer l'API pour un client externe : [ARCHITECTURE.md](ARCHITECTURE.md), [DECISIONS.md](DECISIONS.md) et un README par couche (#86), contrat OpenAPI généré depuis zod, [src/http/openapi.json](src/http/openapi.json) (#84), guide client [src/http/API.md](src/http/API.md) (#85), README et politique de version, [CHANGELOG.md](CHANGELOG.md) (#87).

### Phase 8 — Serveur MCP

Non découpée. Client MCP externe qui consomme l'API REST : projet séparé, pas de dossier `mcp/` dans la gateway (décision 17 de [DECISIONS.md](DECISIONS.md)). Il s'appuie sur le contrat et le guide client.

## Questions ouvertes

1. ~~Périmètre d'écriture~~ : tranché, voir la phase 5.
2. **Historique Git** : purger avec `git filter-repo`, ou recréer un dépôt propre ?
3. **Marketplaces** : par défaut celui du compte ; faut-il en gérer plusieurs pour un même vendeur ?
4. ~~TypeScript~~ : tranché, migration faite.
