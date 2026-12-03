# Phase 2 — Multi-comptes & OAuth

Tickets locaux (pas d'issues GitHub). Source : [PLAN.md](../../PLAN.md), phase 2. **Prérequis : phase 1 terminée** (config zod, format d'erreur unifié, nettoyage).

| # | Ticket | Type | Bloqué par | Statut |
|---|---|---|---|---|
| 01 | [Postgres, Prisma et stockage chiffré des tokens](01-postgres-token-store.md) | AFK | phase 1 | Fait |
| 02 | [Connexion d'un compte avec state signé](02-connexion-compte.md) | AFK | 01 | Fait (branche non mergée) |
| 03 | [Client eBay par compte et refresh automatique](03-client-ebay-refresh.md) | AFK | 02 | Fait (branche non mergée) |
| 04 | [Gestion des comptes](04-gestion-comptes.md) | AFK* | 02 | À faire |
| 05 | [Retrait de l'ancien système et documentation](05-retrait-ancien-systeme.md) | HITL | 01, 02, 03, 04 | À faire |

\* a des questions ouvertes à trancher avec Romain avant de démarrer. HITL : nécessite une action de Romain (Railway).

## Décisions prises (2026-12-03)

- **Postgres local** via Docker Compose (`npm run db:up`).
- **Identifiant de compte** : UUID généré, avec un libellé libre (`label`) à côté.
- **Environnement** : un seul par instance (`EBAY_SANDBOX` global). Une instance = sandbox *ou* production ; une 2ᵉ instance Railway pour l'autre.
- **Fin du callback OAuth** : petite page HTML (« Compte *label* connecté, vous pouvez fermer cet onglet » ou l'erreur en clair).
- Une seule application eBay (App ID / Cert ID) sert tous les comptes vendeur.
- **Client eBay (p2-03)** : client `ebay-api` recréé à chaque requête, sans cache ; seul le verrou de refresh par compte reste en mémoire.

Workflow Git : une branche par ticket (`feat/p2-01-…`), commit, push de la branche, merge `--no-ff` dans `main`, push de `main`.
