# 05 — CLAUDE.md du projet

**Type :** AFK · **Bloqué par :** 01, 02, 03, 04

## Ce qu'il faut construire

Un `CLAUDE.md` à la racine d'ebay-core, propre au projet (les règles génériques restent dans le CLAUDE.md global).

Contenu :
- Commandes : `dev`, `build`, `start`, `test`, `typecheck`, lint/format.
- Architecture : rôle des couches `http` / `services` / `ebay` / `store` / `config`, sens des dépendances.
- Variables d'environnement (renvoi vers `.env.example`).
- Conventions : format d'erreur unifié, réponses normalisées (pas de JSON eBay brut), pas de secret dans les logs, `process.env` uniquement dans le module de config.
- Workflow Git : une branche par ticket, merge `--no-ff` dans `main`, pas de push sans demande ; tickets locaux dans `tickets/`.

## Critères d'acceptation

- [ ] `CLAUDE.md` décrit l'état réel du code après les tickets 01 à 04 (commandes vérifiées en les exécutant).
- [ ] Aucune règle générique dupliquée depuis le CLAUDE.md global.
