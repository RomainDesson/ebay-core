# ebay-core

[![CI](https://github.com/RomainDesson/ebay-core/actions/workflows/ci.yml/badge.svg)](https://github.com/RomainDesson/ebay-core/actions/workflows/ci.yml)

Gateway auto-hébergée pour comptes vendeur eBay. Elle connecte un ou plusieurs comptes par OAuth, garde leurs tokens (refresh token chiffré) et expose une API REST simple :

- **comptes** : connexion, reconnexion, liste, renommage, suppression, identité du vendeur ;
- **annonces** : liste des actives, détail (variations comprises), prix et quantité, fin d'annonce ;
- **commandes** : liste, détail avec adresse de livraison, envoi du numéro de suivi.

Le client n'a pas à connaître eBay (Trading API XML, Sell Fulfillment, scopes, refresh) : il reçoit des réponses normalisées et des erreurs à code stable. Le serveur MCP qui pilotera eBay depuis Claude est un projet séparé, client de cette API.

## Documentation

| Document | Pour qui, pour quoi |
|---|---|
| [src/http/API.md](src/http/API.md) | Écrire un client : authentification, erreurs, relances, routes, exemples |
| [src/http/openapi.json](src/http/openapi.json) | Contrat OpenAPI 3.1, généré depuis le code (`npm run openapi`) |
| [CHANGELOG.md](CHANGELOG.md) | Versions de l'API et politique de compatibilité |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Couches, parcours d'une requête, tokens et refresh, OAuth |
| [DECISIONS.md](DECISIONS.md) | Décisions prises et leurs raisons |
| [OPERATIONS.md](OPERATIONS.md) | Exploitation : une instance par environnement, secrets, sauvegardes, VPS, déploiement |
| [PLAN.md](PLAN.md) | Feuille de route et état des phases |
| [CLAUDE.md](CLAUDE.md) | Règles du dépôt pour les contributions (commandes, imports, conventions, workflow Git) |

Chaque dossier de `src/` a son `README.md` (rôle, imports permis, pièges) : liste dans [ARCHITECTURE.md](ARCHITECTURE.md#les-couches).

## Démarrage rapide (local)

Prérequis : Node ≥ 20, Docker (pour Postgres), une application eBay (portail développeur eBay > Application Keys) avec un RuName.

```bash
npm install
cp .env.example .env
```

Remplir `.env` (chaque variable y est décrite) :

- `EBAY_APP_ID`, `EBAY_CERT_ID`, `EBAY_DEV_ID`, `EBAY_RUNAME` : identifiants de l'application eBay ;
- `GATEWAY_API_KEY` et `OAUTH_STATE_SECRET` : `openssl rand -base64 32` (une valeur différente pour chacun) ;
- `TOKEN_ENCRYPTION_KEY` : `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`.

`DATABASE_URL` pointe déjà vers le Postgres local de `docker-compose.yml`. Une variable manquante ou invalide arrête le serveur au démarrage, avec la liste des problèmes.

```bash
npm run db:up        # Postgres local (Docker)
npm run db:migrate   # crée les tables
npm run dev          # serveur sur http://localhost:3000
```

### Connecter un compte eBay

```bash
export GATEWAY_API_KEY=...   # la valeur de .env

curl -X POST http://localhost:3000/accounts \
  -H "Authorization: Bearer $GATEWAY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"label": "Ma boutique"}'
```

La réponse contient `account` (statut `PENDING`) et `authUrl`. Ouvrir `authUrl` et se connecter avec le compte vendeur : eBay redirige vers `/auth/ebay/callback`, qui enregistre les tokens et passe le compte en `CONNECTED`.

Le RuName eBay doit rediriger vers ce callback. En local, il faut une URL publique, par exemple avec ngrok :

```bash
ngrok http 3000
```

Puis vérifier la connexion (identité du vendeur lue chez eBay) :

```bash
curl http://localhost:3000/accounts/<id>/me -H "Authorization: Bearer $GATEWAY_API_KEY"
```

La suite (annonces, commandes, erreurs) est dans [src/http/API.md](src/http/API.md).

Limite du sandbox : un vendeur inscrit dans l'UE ne peut rien mettre en vente tant qu'il n'a pas déclaré s'il est particulier ou professionnel (erreur Trading 21532), et l'interface sandbox ne permet pas toujours de le faire. Pour une recette, un vendeur sandbox inscrit aux États-Unis évite ce blocage (prendre l'identifiant complet, préfixe `TESTUSER_` compris).

## Démarrage rapide (Docker)

L'image de production (`Dockerfile`) se configure uniquement par variables d'environnement ([.env.example](.env.example)). Au démarrage, elle applique les migrations puis lance le serveur.

`compose.example.yml` lance l'application et Postgres :

1. copier `.env.example` en `.env.production` (jamais commité) ;
2. y ajouter `POSTGRES_PASSWORD` et `DATABASE_URL=postgresql://ebay:<mot de passe>@postgres:5432/ebay_core` ;
3. lancer :

```bash
docker compose --env-file .env.production -f compose.example.yml up -d --build
```

Une seule instance de l'application par environnement eBay : les limites de débit et le verrou de refresh sont en mémoire. Le VPS fait tourner deux instances, sandbox et production, chacune avec sa base et ses secrets ; l'image y est déployée par son digest et les sauvegardes sont copiées, chiffrées, sur une Storage Box. L'API de production est joignable depuis Internet (Funnel Tailscale), protégée par les clés de la gateway, dont une clé en lecture seule pour l'app de facturation ; la sandbox reste réservée au tailnet, hors de son callback OAuth. Déploiement, sauvegardes et rotation des secrets : [OPERATIONS.md](OPERATIONS.md).

## Commandes

| Commande | Rôle |
|---|---|
| `npm run dev` | Serveur en watch |
| `npm run build` / `npm start` | Compile vers `dist/`, puis lance `dist/index.js` |
| `npm test` | Tests Jest, sans base ni réseau |
| `npm run test:coverage` | Tests + couverture (100 % exigés en CI) |
| `npm run typecheck` | Vérification des types (Jest ne la fait pas) |
| `npm run lint` / `npm run format` | Biome |
| `npm run openapi` | Régénère `src/http/openapi.json` |
| `npm run test:integration` | Tests sur un vrai Postgres jetable (Docker) |
| `npm run test:smoke` | Test de fumée de la gateway buildée (`build` avant) |
| `npm run db:up` / `npm run db:down` | Démarre / arrête le Postgres local |
| `npm run db:migrate` | Développement seulement : applique et crée les migrations |
| `npm run db:studio` | Explore la base locale |

Détail de chaque commande et garde-fous des bases jetables : [CLAUDE.md](CLAUDE.md#commandes).
