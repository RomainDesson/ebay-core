# ebay-core

Gateway auto-hébergée qui gère l'authentification OAuth d'un ou plusieurs comptes vendeur eBay et expose une API REST simplifiée. Voir [PLAN.md](PLAN.md) pour la feuille de route.

## Installation

```bash
npm install
cp .env.example .env   # puis remplir les identifiants eBay
npm run dev
```

## Scripts

| Commande | Rôle |
|---|---|
| `npm run dev` | Serveur en watch (tsx) |
| `npm run build` | Compile TypeScript → `dist/` |
| `npm start` | Lance `dist/index.js` (Railway : `build` est exécuté avant) |
| `npm test` | Tests Jest (swc + supertest), sans vérification de types |
| `npm run test:coverage` | Tests + rapport de coverage (objectif 100 %) |
| `npm run typecheck` | Vérification des types (`tsc --noEmit`) |
| `npm run lint` / `npm run format` | Biome (lint + format) |

## Connexion d'un compte eBay

```bash
curl http://localhost:3000/auth/ebay/url
```

Ouvrir l'URL renvoyée, se connecter à eBay : le callback `/auth/ebay/callback` enregistre les tokens.

En local, le callback eBay doit pointer vers une URL publique, par exemple via ngrok :

```bash
ngrok http 3000
```

## Endpoints

```bash
curl http://localhost:3000/health
curl http://localhost:3000/status
curl http://localhost:3000/api/listings
```

## Déploiement (Railway)

```bash
npm i -g @railway/cli
railway login
railway init
railway up
railway logs
```

Définir les variables de `.env.example` dans le service Railway.
