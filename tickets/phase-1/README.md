# Phase 1 — Fondations TypeScript

Tickets locaux (pas d'issues GitHub). Source : [PLAN.md](../../PLAN.md), phase 1.

| # | Ticket | Type | Bloqué par | Statut |
|---|---|---|---|---|
| 01 | [Socle TypeScript exécutable](01-socle-typescript.md) | AFK* | — | Fait |
| 02 | [Configuration validée au démarrage](02-config-validee.md) | AFK | 01 | Fait |
| 03 | [Format d'erreur unifié](03-erreurs-unifiees.md) | AFK* | 01 | Fait |
| 04 | [Nettoyage du code mort et des fuites](04-nettoyage.md) | AFK | 01 | Fait |
| 05 | [CLAUDE.md du projet](05-claude-md.md) | AFK | 01, 02, 03, 04 | Fait |
| 06 | [Erreurs indépendantes du transport](06-erreurs-transport.md) | AFK | 04 | Fait |

\* a des questions ouvertes à trancher avec Romain avant de démarrer.

Workflow Git : une branche par ticket (`feat/p1-01-socle-typescript`…), commit, puis merge `--no-ff` dans `main`. Pas de push sans demande.
