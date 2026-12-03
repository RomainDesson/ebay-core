# 05 — Retrait de l'ancien système et documentation

**Type :** HITL (création de la base Railway par Romain) · **Bloqué par :** 01, 02, 03, 04

## Ce qu'il faut construire

Finir la bascule vers le multi-comptes et laisser le projet cohérent.

- Supprimer `tokens.json`, `TokenStorage`, `STORAGE_PATH`, l'ancienne route `/auth/ebay/url` et le service mono-compte.
- `/status` : remplacé par `/health` (déjà existant) ou adapté pour ne plus dépendre d'un compte unique.
- `/api/listings` : déplacé sous `/accounts/:id/listings` (l'endpoint eBay reste à corriger en phase 4 ; il peut renvoyer `501 NOT_IMPLEMENTED` d'ici là).
- Mettre à jour `README.md` (lancer Postgres, connecter un compte avec `curl`), `.env.example`, le `CLAUDE.md` du projet (couche `store`, Prisma, commandes `db:*`), `PLAN.md` (phase 2 faite).
- Railway : ajouter le plugin Postgres, exécuter `prisma migrate deploy` au démarrage/build, définir `TOKEN_ENCRYPTION_KEY` et `OAUTH_STATE_SECRET`.

## Critères d'acceptation

- [ ] Plus aucune référence à `tokens.json` / `TokenStorage` dans le code.
- [ ] Un clone neuf : `npm install`, `cp .env.example .env`, `npm run db:up`, `npm run db:migrate`, `npm run dev`, connexion d'un compte → fonctionne en suivant le README.
- [ ] Déployé sur Railway, connexion d'un compte sandbox de bout en bout (étape faite avec Romain).
- [ ] typecheck, lint, tests passent.
