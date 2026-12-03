# Phase 3 — Sécuriser la gateway

Tickets locaux (pas d'issues GitHub). Source : [PLAN.md](../../PLAN.md), phase 3. **Prérequis : phase 1 terminée.** Indépendante de la phase 2 sur le fond, mais touche aux mêmes fichiers (`createApp`, config) : merge après la phase 1, en rebasant sur `main` à jour.

| # | Ticket | Type | Bloqué par | Statut |
|---|---|---|---|---|
| 01 | [Clé API obligatoire](01-cle-api.md) | AFK | phase 1 | Fait (branche non mergée) |
| 02 | [Durcissement HTTP derrière Railway](02-durcissement-http.md) | AFK | 01 | À faire |
| 03 | [Test de non-fuite et documentation](03-non-fuite-doc.md) | HITL | 01, 02 | À faire |

HITL : nécessite une action de Romain (variable sur Railway).

## Décisions prises (2026-12-03)

- **Une seule clé API** pour toute la gateway : `GATEWAY_API_KEY` (variable d'env). Rotation = changer la variable sur Railway. Pas de clés multiples en base.
- **CORS** : fermé par défaut (aucune origine autorisée), mais une liste d'origines configurable `CORS_ORIGINS` est prévue et vide — usage navigateur pas encore décidé.
- Format d'en-tête : `Authorization: Bearer <clé>`.

Workflow Git : une branche par ticket (`feat/p3-01-…`), commit, push de la branche, merge `--no-ff` dans `main`, push de `main`.
