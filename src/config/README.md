# config/

Lit et valide la configuration au démarrage. C'est le seul endroit qui lit `process.env`.

Vue d'ensemble : [ARCHITECTURE.md](../../ARCHITECTURE.md). Liste des variables : [.env.example](../../.env.example).

## Rôle

- `loadConfig()` charge `.env` (dotenv) puis valide `process.env` avec un schéma zod.
- `parseConfig(env, { warn })` valide un objet donné, sans lire `process.env` (utilisé par les tests).
- Le résultat (`AppConfig`) est découpé en sections : `server`, `http`, `ebay`, `database`, `log`, `tokenEncryption`, `oauth`. Chaque adaptateur ne reçoit que la sienne, depuis `index.ts`.
- Une variable manquante ou invalide lève `ConfigError` avec la liste des problèmes. `index.ts` la logue et quitte avec le code 1.

## Imports

| Peut importer                 | Ne doit pas importer          |
| ----------------------------- | ----------------------------- |
| des paquets (`zod`, `dotenv`) | aucun autre dossier de `src/` |

Vérifié par `architecture.test.ts` : « should not import internal modules outside src/config » et « should only read process.env inside src/config/env ».

Qui l'importe : `index.ts` (valeurs). `http/` et `ebay/` n'en prennent que des types (`HttpConfig`, `EbayConfig`) ; pour `http/`, c'est vérifié (`import type` seulement).

## Fichiers clés

- [env/index.ts](env/index.ts) : schéma, `parseConfig`, `loadConfig`, types `AppConfig`, `HttpConfig`, `EbayConfig`.

## Pièges

- **Jamais la valeur dans un message d'erreur.** Les messages décrivent la règle (« must be at least 32 characters long »), jamais ce qui a été reçu. Vrai aussi pour `DEBUG`.
- **Garde-fous** :
  - `TRUST_PROXY=true` est refusé (tout client pourrait usurper `X-Forwarded-For`). Donner un nombre de proxys ou une liste d'adresses.
  - `CORS_ORIGINS` refuse `*`. Vide = CORS fermé.
  - `DEBUG` qui active un namespace d'`ebay-api` (`ebay:*`, `e*`, `*`…, même syntaxe que la lib `debug`, exclusions `-` comprises) : refusé si `EBAY_SANDBOX=false`, simple avertissement en sandbox. Ces logs contiennent le détail des requêtes eBay.
  - `GATEWAY_API_KEY` et `OAUTH_STATE_SECRET` : au moins 32 caractères. `GATEWAY_READONLY_API_KEY` (facultative ; absente ou vide = pas de clé en lecture seule) : au moins 32 caractères et différente de `GATEWAY_API_KEY`. `TOKEN_ENCRYPTION_KEY` : base64 de 32 octets exactement.
- **Une nouvelle variable** : l'ajouter au schéma, à `.env.example` et à [OPERATIONS.md](../../OPERATIONS.md).
- `config/` ne doit pas grossir de logique métier : il valide et découpe, rien d'autre.
