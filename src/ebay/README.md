# ebay/

Adaptateur sortant vers eBay. C'est le seul endroit qui parle à eBay (`ebay-api`, `axios`).

Vue d'ensemble : [ARCHITECTURE.md](../../ARCHITECTURE.md) (refresh, verrou et OAuth y sont schématisés).

## Rôle

- **`withAccount(accountId, call, options)`** ([ebayClient](ebayClient/index.ts)) : seul point d'entrée pour un compte. Charge le compte, contrôle statut et scopes, lit les tokens, rafraîchit, appelle eBay, traduit les erreurs.
- **`EbayGateway`** ([ebayGateway](ebayGateway/index.ts)) : les opérations utilisées par les services (identité, annonces, commandes). Rend des types maison, jamais le JSON eBay.
- **`EbayOAuthClient`** ([ebayOAuth](ebayOAuth/index.ts)) : URL de consentement, échange du code, identité du vendeur au moment de la connexion.
- **Traduction des erreurs** ([ebayErrors](ebayErrors/index.ts)) : `fromEbayError` (seule traduction eBay → `AppError`), `redactEbayError` (expurgeur de logs).
- **Client GraphQL** ([ebayGraphql](ebayGraphql/index.ts)) : `callGraphql`, limité à la liste fermée de [operations.ts](ebayGraphql/operations.ts).
- **Messages** ([ebayMessages](ebayMessages/index.ts)) : `sendBuyerMessage`, un seul envoi (Message API `sendMessage`).
- **Conversations** ([ebayConversations](ebayConversations/index.ts)) : `fetchConversations` et `fetchConversation` (Message API, lectures seulement). Voir les pièges ci-dessous.
- **Mapping** : [ebayListings](ebayListings/index.ts) (Trading API), [ebayOrders](ebayOrders/index.ts) (Sell Fulfillment), [ebayFeedback](ebayFeedback/index.ts) (évaluations reçues, Trading `GetFeedback` et `GetOrders`) et [ebayPolicies](ebayPolicies/index.ts) (conditions de vente, Account API).

## Imports

| Peut importer                                                       | Ne doit pas importer                                          |
| ------------------------------------------------------------------- | ------------------------------------------------------------- |
| `ebay-api`, `axios` (réservés à cette couche)                       | `http/`, `services/`                                          |
| `store/` : interfaces `TokenStore`, `AccountStore` et leurs erreurs | les implémentations `store/prisma*`, `src/generated/`, Prisma |
| `errors/`, `config/` (type `EbayConfig`)                            | `pino`                                                        |

Vérifié par `architecture.test.ts` : « should not import src/http, src/services nor Prisma from src/ebay », « should not import the Prisma stores from src/services nor src/ebay », « should import ebay-api and axios only from src/ebay ».

## Fichiers clés

| Fichier                                                                    | Rôle                                                                             |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| [ebayClient/index.ts](ebayClient/index.ts)                                 | `withAccount`, refresh, verrou par compte, rejeu après 401                       |
| [ebayGateway/index.ts](ebayGateway/index.ts)                               | Opérations par compte, lecture avant écriture, relecture après                   |
| [ebayErrors/index.ts](ebayErrors/index.ts)                                 | `fromEbayError`, `isInvalidGrant`, codes Trading, `redactEbayError`              |
| [ebayApi.ts](ebayApi.ts)                                                   | Création du client `ebay-api`, `required`, `decimalAmount`, `parseTokenResponse` |
| [listingValidation/index.ts](listingValidation/index.ts)                   | Demande de validation (`CreateListingInput`) construite depuis une annonce lue   |
| [listingValidation/sendValidation.ts](listingValidation/sendValidation.ts) | Envoi de cette demande (`callGraphql`) et lecture du verdict d'eBay              |
| [scopes.ts](scopes.ts)                                                     | `EBAY_SCOPES`, liste unique des scopes demandés                                  |
| [tradingSites/index.ts](tradingSites/index.ts)                             | Site Trading et domaine par marketplace (`EBAY_FR` seulement), URL d'annonce     |
| [index.ts](index.ts)                                                       | Ce qui sort de la couche                                                         |

## Pièges

- **Tout appel eBay passe par `withAccount`.** Seule exception : `EbayOAuthClient`, qui n'a pas encore de compte connecté.
- **Une écriture se déclare** : `withAccount(id, call, { write: true })`. Sur un 401, le refresh forcé a lieu mais l'appel n'est pas rejoué : `EBAY_AUTH_EXPIRED` remonte. Pas de rejeu non plus après un timeout ou un 5xx.
- **`createListing` (GraphQL) publie par défaut.** `assertAllowedRequest` contrôle le texte exact envoyé : forme JSON canonique, document de la liste fermée, `operationMode` strictement `VALIDATE`. Sinon `INTERNAL_ERROR`, sans requête ni contenu dans l'erreur. Ne pas contourner cette garde.
- **`callGraphql` s'appelle toujours dans `withAccount(id, call, { write: true })`** : sans `write`, un 401 rejouerait la demande.
- **`client.req` ne sert qu'à `callGraphql` et `sendBuyerMessage`** (vérifié par `architecture.test.ts`) : `client.commerce.message.sendMessage` n'accepte pas de délai.
- **`sendBuyerMessage` traduit ses erreurs lui-même**, dans l'appel `withAccount` : 400, 403, 404, 422 → `EBAY_REQUEST_REJECTED` ; tout le reste (401 et 409 compris) → `MESSAGE_DELIVERY_UNKNOWN`, sans refresh forcé. Tout 2xx est un succès, même sans corps lisible. L'envoi dure 30 s au plus (`signal`, car `timeout` ne borne que l'inactivité). Demande commencée depuis 20 s ou plus : `EBAY_API_ERROR`, contrôlé juste avant l'envoi, après un refresh éventuel. Une erreur levée avant l'envoi (refresh, compte) garde son code : rien n'est parti.
- **GraphQL répond HTTP 200 avec `errors`** : `RATE_LIMITED` → `EBAY_RATE_LIMIT`, le reste → `EBAY_API_ERROR` avec le seul code eBay. `inspect` lit les données, même partielles, avant cette traduction.
- **Conversations** : `FROM_MEMBERS` seulement, jamais `updateConversation`.
  - La `createdDate` d'une conversation est celle de son dernier message : elle n'est pas lue.
  - eBay donne les messages du plus récent au plus ancien, par 50. `fetchConversation` lit toutes les pages (500 messages au plus), dédoublonne par id et rend l'ordre inverse.
  - Le vendeur peut avoir changé de pseudo : la liste omet une conversation dont le dernier message porte l'ancien, le détail reconnaît ces anciens messages par l'acheteur. Acheteur renommé : ses anciens messages sont reconnus par le compte.
  - `ebay-api` met l'id dans l'URL sans l'encoder : le service le valide avant.
  - `messageBody` peut manquer (photo seule) : texte `""`.
  - L'expéditeur choisit l'adresse d'une pièce jointe : seule une image sur `https://i.ebayimg.com/` garde la sienne.
- **Un scope requis se déclare** : `{ requiredScopes: [...] }`. Scope absent → `EBAY_AUTH_REQUIRED` avant toute lecture de token et tout appel eBay, sans changer le statut du compte. Avec `missingScopeCode: 'EBAY_SCOPE_MISSING'`, même contrôle mais ce code-là : l'appelant distingue un scope manquant d'un compte à reconnecter.
- **Conditions de vente** : `fetchBusinessPolicies`, appelée par `validateListing` seulement, retrouve les ids par type et nom exact (casse, espaces et accents compris) sur le marketplace du compte. Condition absente → `BUSINESS_POLICY_NOT_FOUND` avec toutes les absentes dans `details.missing`, jamais une autre à la place. Entrée sans id ou sans nom, ou liste plus courte que son `total` → `EBAY_API_ERROR`. Aucun nom de condition dans un log.
- **Les fonctions de mapping laissent remonter l'erreur brute** : `withAccount` la traduit. Exception : une décision métier (code Trading 17 → `NOT_FOUND`, 404 sur une commande, ou 400 avec l'errorId 32100 que renvoie eBay production → `NOT_FOUND`).
- **Trading répond HTTP 200 + `Ack: Failure`** pour beaucoup d'erreurs. Les décisions (token refusé, 17, 1047, `SystemError`, refus métier en 422) lisent la première entrée qui n'est pas un `Warning` (`tradingErrorCode`). Seul le quota (518, 218050) parcourt toutes les entrées, et il gagne sur le code 17.
- **Appartenance** : Trading et Fulfillment nomment le vendeur par son pseudo, pas par `ebayUserId`. On compare (casse ignorée) au `username` relu en direct dans le même `withAccount`.
- **Données eBay validées à la lecture** : champ obligatoire absent → `EBAY_API_ERROR` (helper `required`). Montants par manipulation de chaîne (`decimalAmount`), jamais de flottant.
- **Lecture interne `fetchListingSource`** ([listingSource.ts](ebayListings/listingSource.ts)) : même `GetItem` que le détail, plus l'EAN, le contact du fabricant, la personne responsable dans l'UE et les compatibilités à valeurs séparées. Jamais exposée par une route.
- **Demande de validation** ([listingValidation](listingValidation/index.ts)) : mode `VALIDATE` constant, sans paramètre pour le changer ; clé d'idempotence neuve à chaque appel. Donnée absente : non envoyée. Donnée de sécurité du produit incomplète : non envoyée et citée dans `omitted`. Valeur au-delà d'une limite d'eBay : envoyée telle quelle, eBay la refuse.
- **Non envoyé et non signalé dans `omitted`** : une URL de contact sans protocole (`http://` ou `https://`), une compatibilité qui n'a qu'une note, un EAN qui n'a pas 13 chiffres. Ni lus ni envoyés : UPC et ISBN, lot, offre directe, seconde catégorie, catégories de boutique, annonce privée, limite par acheteur, sécurité du produit (pictogrammes, mentions, documents), matières dangereuses, énergie, réparabilité, éco-participation, colis (poids, dimensions), vidéo, sous-titre et options payantes. À reprendre avant toute publication.
- **`validateListing`** : annonce source lue et contrôlée, conditions de vente retrouvées par nom, puis un seul envoi (`write: true`). `namingAccount` ajoute `details.account` (`source` ou `target`) à toute erreur. eBay annonce une création → `LISTING_UNEXPECTEDLY_CREATED` avec le seul `listingId`, prioritaire sur les erreurs de la même réponse. Cette annonce est cherchée aussi dans le corps d'une réponse HTTP en erreur (401, 409, 5xx…) ; sinon le status garde sa traduction habituelle. Verdict illisible → `EBAY_API_ERROR`, jamais `valid: false`. Frais illisible → `null`, verdict gardé. Refus sans violation → une seule erreur, avec le code et le message globaux d'eBay. Les textes d'eBay sortent dans la réponse, jamais dans un log ni dans une erreur.
- **Rien ne sort brut** : types eBay et messages d'eBay restent ici. `EBAY_REQUEST_REJECTED` ne porte que le code numérique, jamais le message d'eBay.
- **Les logs `ebay-api`** (`DEBUG=ebay:*`) contiennent le détail des requêtes : refusés en production par `config/`.
- **`autoRefreshToken: false`** : la lib ne rafraîchit jamais seule, tout passe par le verrou.
- **Tests** : injecter une fausse couche HTTP (`EbayHttpRequest`, `get`, `postForm`… en `jest.fn`) dans `createEbayClientFactory` / `createEbayOAuthClient`. Les erreurs simulées sont de vraies `AxiosError`.
