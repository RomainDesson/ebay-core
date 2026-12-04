# 05 — Retrait de l'ancien système et documentation

**Type :** AFK · **Bloqué par :** 01, 02, 03, 04

## Ce qu'il faut construire

Finir la bascule vers le multi-comptes et laisser le projet cohérent.

- Supprimer `tokens.json`, `TokenStorage`, `STORAGE_PATH`, l'ancienne route `/auth/ebay/url` et le service mono-compte.
- `/status` : remplacé par `/health` (déjà existant) ou adapté pour ne plus dépendre d'un compte unique.
- `/api/listings` : déplacé sous `/accounts/:id/listings` (l'endpoint eBay reste à corriger en phase 4 ; il peut renvoyer `501 NOT_IMPLEMENTED` d'ici là).
- Mettre à jour `README.md` (lancer Postgres, connecter un compte avec `curl`), `.env.example`, le `CLAUDE.md` du projet (couche `store`, Prisma, commandes `db:*`), `PLAN.md` (phase 2 faite).
- `TRUST_PROXY` passe à `0` par défaut (aucun proxy, hébergement non choisi), toujours configurable.
- Supprimer le `Procfile` (inutilisé).

## Critères d'acceptation

- [x] Plus aucune référence à `tokens.json` / `TokenStorage` dans le code.
- [x] Un clone neuf : `npm install`, `cp .env.example .env`, `npm run db:up`, `npm run db:migrate`, `npm run dev`, connexion d'un compte → fonctionne en suivant le README (sauf la connexion eBay réelle, critère suivant).
- [ ] Connexion d'un compte sandbox de bout en bout en local (étape à faire avec Romain plus tard).
- [x] typecheck, lint, tests passent.

## Notes de réalisation

- Hébergement : le déploiement (base, `prisma migrate deploy`, variables) passe en phase 7, hébergement à choisir.
- `/status` supprimé : `/health` (public) suffit, l'état de chaque compte se lit dans `GET /accounts/:id`.
- `GET /accounts/:id/listings` répond `501 NOT_IMPLEMENTED` (nouveau code) jusqu'à la phase 4 ; `EbayGateway.getActiveListings` (JSON eBay brut) est supprimé.
- Le compte `default` (id fixe) n'est plus créé au démarrage. Une base locale qui l'a déjà le garde comme un compte ordinaire (`DELETE /accounts/:id` pour l'effacer).
- `tokens.json` reste dans `.gitignore` : un ancien fichier local ne doit jamais être commité.
