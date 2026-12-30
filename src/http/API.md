# Guide des clients de l'API ebay-core

Ce guide s'adresse à qui écrit un client d'ebay-core (en premier lieu le serveur MCP, projet séparé). Il suffit pour appeler l'API sans lire le code de la gateway.

Le détail des schémas (champs, types, bornes) fait référence dans [openapi.json](openapi.json). Ce guide explique l'usage : authentification, erreurs, relances, cycle de vie d'un compte.

Dans les exemples, toutes les valeurs sont fictives : `https://gateway.example` pour l'adresse, `$GATEWAY_API_KEY` pour la clé, des UUID et numéros eBay inventés.

## Sommaire

- [Accès réseau](#accès-réseau)
- [Authentification](#authentification)
- [Format des requêtes et des réponses](#format-des-requêtes-et-des-réponses)
- [Pagination](#pagination)
- [Limites de débit](#limites-de-débit)
- [Erreurs](#erreurs)
- [Relances et sûreté des écritures](#relances-et-sûreté-des-écritures)
- [Cycle de vie d'un compte](#cycle-de-vie-dun-compte)
- [Compatibilité](#compatibilité)
- [Routes](#routes)

## Accès réseau

L'instance de production est joignable depuis Internet ; la sandbox ne l'est pas. Façons de la joindre :

| Où tourne le client                                         | Adresse                                    | Remarque                                                                                                                               |
| ----------------------------------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| Internet ou tailnet (production seulement)                  | `https://<machine>.<tailnet>.ts.net:10000` | HTTPS fourni par Tailscale (Funnel). Appeler depuis un serveur, jamais depuis un navigateur : la clé ne doit pas arriver dans une page |
| Machine du tailnet Tailscale (sandbox)                      | `https://<machine>.<tailnet>.ts.net:8443`  | HTTPS fourni par Tailscale. Le client doit être un appareil autorisé du tailnet                                                        |
| Conteneur à côté de la gateway (même réseau Docker Compose) | `http://app:3000`                          | `app` = nom du service dans le compose. Trafic interne, jamais publié                                                                  |

Sandbox : seul le callback OAuth (`GET /auth/ebay/callback`) est public, sur le port 443 ; il est ouvert par le navigateur du vendeur, pas par le client. Le reste de l'API sandbox n'est pas joignable depuis Internet. Production : toute l'API est publique sur le port 10000, protégée par la clé (voir « Authentification ») et les limites de débit.

## Authentification

Toute route exige la clé de la gateway :

```http
Authorization: Bearer <GATEWAY_API_KEY>
```

Routes publiques (sans clé), et seulement celles-ci :

| Route                         | Rôle                                                 |
| ----------------------------- | ---------------------------------------------------- |
| `GET /health`, `HEAD /health` | Sonde de vie : `{"status":"ok"}`, aucune donnée      |
| `GET /auth/ebay/callback`     | Retour d'eBay après connexion du vendeur (page HTML) |

Une gateway peut aussi avoir une **clé en lecture seule** (`GATEWAY_READONLY_API_KEY`), donnée aux clients qui ne font que lire (ex. une app hébergée chez un tiers). Elle s'envoie de la même façon. Elle n'ouvre que `GET` et `HEAD` : toute autre méthode répond `403 API_KEY_READ_ONLY`, sans rien écrire. Elle n'ouvre pas les [conversations](#get-accountsidconversations--conversations-avec-les-acheteurs) : `403 API_KEY_SCOPE_MISSING`.

### Clés à périmètres

L'exploitant peut aussi donner à un client une **clé à périmètres** (`GATEWAY_SCOPED_KEYS`, API 1.7.0). Elle s'envoie de la même façon et n'ouvre que les routes de ses périmètres :

| Périmètre           | Routes ouvertes                                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `read`              | toute route en `GET` ou `HEAD`, sauf les conversations (`messages:read`)                                            |
| `accounts:connect`  | `POST /accounts` et `POST /accounts/:id/reauth`                                                                     |
| `listings:validate` | `POST /accounts/:id/listings/validate` (contrôle avant création, rien n'est publié)                                 |
| `listings:write`    | `PATCH /accounts/:id/listings/:itemId` et `PATCH /accounts/:id/listings/:itemId/variations/:sku` (prix et quantité) |
| `messages:send`     | `POST /accounts/:id/messages` (message à l'acheteur d'une commande)                                                 |
| `messages:read`     | `GET /accounts/:id/conversations` et `GET /accounts/:id/conversations/:conversationId` (messages privés)            |

Exemple : une app de facturation reçoit `read` + `accounts:connect` ; elle lit et connecte des comptes, mais ne modifie ni annonce ni commande. Pour modifier le prix et la quantité des annonces sans la clé principale, ajouter `listings:write` ; clore une annonce (`POST …/end`) et expédier une commande restent réservés à la clé principale. Donner `listings:write` avec `read` : sans `read`, le client ne peut pas relire l'annonce après une erreur d'écriture (voir [Relire avant de relancer](#relire-avant-de-relancer)). Toute autre route répond `403 API_KEY_SCOPE_MISSING`, sans atteindre la route. `details.requiredScope` donne le périmètre qui manque, ou `null` si aucun périmètre n'ouvre cette route (clé principale seulement). Une route ajoutée plus tard est fermée aux clés à périmètres tant qu'aucun périmètre ne la déclare.

Les messages privés ne s'ouvrent qu'à la clé principale et au périmètre `messages:read` : ni `read` ni `messages:send` ne les donnent.

Seule la clé principale (`GATEWAY_API_KEY`) ouvre toutes les routes.

Clé absente, mal formée ou fausse : même réponse `401 UNAUTHORIZED`, avec l'en-tête `WWW-Authenticate: Bearer`. 401 ne sert qu'à la clé de la gateway : un problème d'autorisation eBay n'est jamais un 401 (voir `EBAY_AUTH_REQUIRED`).

Les refus de clé sont comptés par IP : après 20 échecs en 15 min (réglage par défaut), l'IP reçoit `429 RATE_LIMITED`.

## Format des requêtes et des réponses

- Corps de requête en JSON, avec `Content-Type: application/json`. Sans cet en-tête, le corps est ignoré (lu comme `{}`) et la requête échoue en `VALIDATION_ERROR`.
- Taille maximale du corps : 100 ko (`413 PAYLOAD_TOO_LARGE`). JSON invalide : `400 INVALID_JSON`.
- Les corps d'écriture des annonces et des commandes sont stricts : un champ inconnu est refusé (`VALIDATION_ERROR`). Ceux des comptes (`POST /accounts`, `PATCH /accounts/:id`) ignorent les champs inconnus.
- Toutes les réponses réussies sont en `200`, création comprise (pas de `201`).
- Montants : toujours une chaîne à deux décimales, jamais un nombre (`{"amount": "13.50", "currency": "EUR"}`).
- Dates : ISO 8601 en UTC (`2026-11-30T09:15:00.000Z`).
- Les réponses ne contiennent jamais de token eBay, de scope, ni le JSON brut d'eBay.

## Pagination

Les listes (`/accounts`, `/listings`, `/orders`, `/feedback`, `/conversations`) prennent deux paramètres de query string :

| Paramètre  | Valeurs           | Défaut |
| ---------- | ----------------- | ------ |
| `page`     | entier ≥ 1        | `1`    |
| `pageSize` | entier de 1 à 100 | `25`   |

Exception : `/conversations` accepte 50 au plus.

Réponse :

```json
{ "items": [ … ], "page": 2, "pageSize": 25, "total": 61 }
```

`total` compte tous les éléments, toutes pages confondues. Dernière page : `page * pageSize >= total`. Une page au-delà de la fin renvoie `items: []`. Valeur hors bornes (`pageSize=0`, `page=abc`) : `400 VALIDATION_ERROR`.

## Limites de débit

Deux limites, sur une fenêtre de 15 min (réglages par défaut de la gateway) :

| Compteur    | Limite par défaut | S'applique à                                                                                                   |
| ----------- | ----------------- | -------------------------------------------------------------------------------------------------------------- |
| Par clé API | 100 requêtes      | toutes les requêtes authentifiées (un compteur par clé : principale, lecture seule et chaque clé à périmètres) |
| Par IP      | 20 requêtes       | routes publiques (sauf `/health`) et refus de clé                                                              |

Dépassement : `429 RATE_LIMITED`, avec `Retry-After` (secondes). Chaque réponse comptée porte aussi `RateLimit-Limit`, `RateLimit-Remaining` et `RateLimit-Reset` : le client peut ralentir avant d'atteindre la limite.

À ne pas confondre avec `429 EBAY_RATE_LIMIT` : c'est le quota d'eBay qui est épuisé, pas celui de la gateway.

## Erreurs

Toute erreur a la même forme :

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Invalid body: price (…) and/or quantityAvailable (…), and nothing else",
    "details": { "issues": [{ "path": "price", "message": "price must be above 0" }] }
  }
}
```

- `code` : stable, à utiliser pour décider. Le status HTTP en découle (table ci-dessous).
- `message` : en anglais, pour un humain. Il peut changer : ne pas le comparer.
- `details` : présent seulement pour certains codes (voir la table). Ne pas compter dessus pour les autres.

Seule exception : le callback OAuth répond par une page HTML (ouverte dans le navigateur du vendeur), avec le même code et le même message, ou par une redirection vers l'URL de retour du client (voir [URL de retour](#url-de-retour)).

### Table des codes

| Code                           | HTTP | Sens                                                                                                                                                                                                            | Que faire                                                                                        |
| ------------------------------ | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `UNAUTHORIZED`                 | 401  | Clé de la gateway absente ou fausse                                                                                                                                                                             | Corriger la clé. Ne pas relancer en boucle (compté par IP)                                       |
| `API_KEY_READ_ONLY`            | 403  | Écriture (méthode autre que `GET` / `HEAD`) avec la clé en lecture seule. Rien n'a été écrit                                                                                                                    | Utiliser la clé principale, ou ne pas faire cette écriture. Ne pas relancer                      |
| `API_KEY_SCOPE_MISSING`        | 403  | Route hors des périmètres de la clé à périmètres. `details.requiredScope` : périmètre manquant, ou `null` (clé principale seulement)                                                                            | Demander ce périmètre à l'exploitant, ou ne pas appeler cette route. Ne pas relancer             |
| `VALIDATION_ERROR`             | 400  | Entrée invalide (query, corps, `state` OAuth). Pour la query et le corps, `details.issues` : `[{ path, message }]`                                                                                              | Corriger la requête. Aucun appel eBay n'a eu lieu                                                |
| `INVALID_JSON`                 | 400  | Corps qui n'est pas du JSON                                                                                                                                                                                     | Corriger le corps                                                                                |
| `BAD_REQUEST`                  | 400  | Autre requête mal formée (rejet du lecteur de corps)                                                                                                                                                            | Corriger la requête                                                                              |
| `PAYLOAD_TOO_LARGE`            | 413  | Corps > 100 ko                                                                                                                                                                                                  | Réduire le corps                                                                                 |
| `UNSUPPORTED_MEDIA_TYPE`       | 415  | Encodage ou jeu de caractères du corps non géré                                                                                                                                                                 | Envoyer du JSON UTF-8 non compressé                                                              |
| `NOT_FOUND`                    | 404  | Route, compte, annonce, variation, commande ou conversation inconnus, ou appartenant à un autre vendeur. Un id mal formé donne aussi 404, sans appel eBay                                                       | Vérifier l'id. Ne pas relancer                                                                   |
| `EBAY_AUTH_REQUIRED`           | 409  | Le compte doit être (re)connecté : statut `PENDING` ou `NEEDS_REAUTH`, scope manquant, ou refus du vendeur sur eBay                                                                                             | Faire reconnecter le vendeur (`POST /accounts/:id/reauth`). Ne pas relancer avant                |
| `ACCOUNT_ALREADY_CONNECTED`    | 409  | Reconnexion demandée sur un compte déjà connecté avec tous ses scopes (ou callback sur un compte déjà connecté)                                                                                                 | Rien à faire                                                                                     |
| `EBAY_ACCOUNT_MISMATCH`        | 409  | Callback : le vendeur connecté n'est pas celui du compte                                                                                                                                                        | Se connecter avec le bon vendeur, ou créer un nouveau compte                                     |
| `EBAY_ACCOUNT_ALREADY_LINKED`  | 409  | Callback : ce vendeur est déjà rattaché à un autre compte. `details.accountId` : id du compte existant                                                                                                          | Utiliser le compte existant, supprimer le doublon `PENDING`                                      |
| `LISTING_ENDED`                | 409  | Modification ou contrôle avant création d'une annonce terminée                                                                                                                                                  | Ne pas relancer                                                                                  |
| `LISTING_HAS_VARIATIONS`       | 409  | `PATCH` d'annonce, ou contrôle avant création, sur une annonce à variations                                                                                                                                     | `PATCH` : modifier chaque variation par son SKU. Contrôle : non géré                             |
| `LISTING_NOT_SUPPORTED`        | 409  | Contrôle avant création : annonce source qui n'est pas à prix fixe (`details.reason: "NOT_FIXED_PRICE"`) ou sans condition de vente (`"NO_BUSINESS_POLICY"`, `details.types` : `PAYMENT`, `SHIPPING`, `RETURN`) | Choisir une autre annonce source                                                                 |
| `BUSINESS_POLICY_NOT_FOUND`    | 409  | Contrôle avant création : le compte n'a pas de condition de vente du même nom. `details.missing` : `[{ type, name }]`, toutes les absentes                                                                      | Créer ces conditions sur eBay, avec exactement ces noms, puis relancer                           |
| `EBAY_SCOPE_MISSING`           | 409  | Contrôle avant création, lecture ou envoi de messages : il manque un droit eBay au compte. Son statut ne change pas                                                                                             | Faire reconnecter le vendeur (`POST /accounts/:id/reauth`), puis relancer                        |
| `ORDER_NOT_SHIPPABLE`          | 409  | Commande déjà expédiée ou annulée                                                                                                                                                                               | Ne pas relancer. Relire la commande                                                              |
| `IDEMPOTENCY_IN_PROGRESS`      | 409  | Une requête avec la même `Idempotency-Key` est en cours, ou son issue est inconnue. Rien n'a été écrit par celle-ci                                                                                             | Attendre, puis voir [Clé d'idempotence](#clé-didempotence-idempotency-key)                       |
| `EBAY_CONFLICT`                | 409  | eBay refuse le changement dans l'état actuel de la ressource                                                                                                                                                    | Relire la ressource. Ne pas relancer tel quel                                                    |
| `EBAY_REQUEST_REJECTED`        | 422  | eBay refuse la requête (règle métier). `details.ebayErrorCode` : code numérique eBay                                                                                                                            | Ne pas relancer tel quel. Le code eBay dit pourquoi                                              |
| `IDEMPOTENCY_KEY_REUSED`       | 422  | `Idempotency-Key` déjà utilisée sur ce compte pour une autre route ou un autre corps. Rien n'a été écrit                                                                                                        | Une clé neuve par écriture voulue. Ne pas relancer tel quel                                      |
| `LISTING_SEARCH_TOO_LARGE`     | 422  | Recherche d'annonces (`q`) au-delà de la borne de la gateway. `details.limit` : nombre maximal d'annonces lues                                                                                                  | Ne pas relancer tel quel. Pour les terminées : un `endedSince` plus récent, ou lister sans `q`   |
| `FEEDBACK_SEARCH_TOO_LARGE`    | 422  | Évaluations avec `since` au-delà de la borne de la gateway. `details.limit` : nombre maximal d'évaluations lues                                                                                                 | Ne pas relancer tel quel. Un `since` plus récent, ou lister sans `since`                         |
| `CONVERSATION_TOO_LARGE`       | 422  | Conversation de plus de 500 messages. `details.limit` : 500                                                                                                                                                     | Ne pas relancer. La lire sur eBay                                                                |
| `MESSAGE_CONTENT_REJECTED`     | 422  | Message à un acheteur : le texte contient un lien, un e-mail ou du HTML. `details.reasons` : `LINK`, `EMAIL`, `HTML`. Rien n'est parti                                                                          | Corriger le texte (voir [Contenu refusé](#contenu-refusé))                                       |
| `RATE_LIMITED`                 | 429  | Limite de débit de la gateway atteinte                                                                                                                                                                          | Attendre `Retry-After`, puis relancer                                                            |
| `EBAY_RATE_LIMIT`              | 429  | Quota d'appels eBay épuisé                                                                                                                                                                                      | Attendre (plusieurs minutes, souvent jusqu'au lendemain pour le quota journalier), puis relancer |
| `EBAY_AUTH_EXPIRED`            | 502  | eBay refuse le token même après un rafraîchissement forcé                                                                                                                                                       | Lecture : relancer plus tard. Écriture : voir [ci-dessous](#ebay_auth_expired-sur-une-écriture)  |
| `EBAY_API_ERROR`               | 502  | eBay en panne, injoignable, ou réponse inattendue                                                                                                                                                               | Lecture : relancer avec délai. Écriture : relire d'abord                                         |
| `LISTING_UNEXPECTEDLY_CREATED` | 502  | Contrôle avant création : eBay annonce une annonce créée alors que seul un contrôle était demandé. `details.listingId` : son numéro (vide si eBay ne le donne pas)                                              | **Ne pas relancer.** Vérifier les annonces actives du compte et prévenir l'exploitant            |
| `MESSAGE_DELIVERY_UNKNOWN`     | 502  | Message à un acheteur : envoi tenté, issue inconnue. Il est peut-être parti                                                                                                                                     | **Ne pas renvoyer.** Voir [Parti ou non ?](#parti-ou-non)                                        |
| `INTERNAL_ERROR`               | 500  | Erreur imprévue de la gateway                                                                                                                                                                                   | Lecture : relancer une fois. Écriture : relire d'abord. Si ça persiste, prévenir l'exploitant    |

## Relances et sûreté des écritures

**Règle de base : la gateway ne rejoue jamais une écriture.** Ni après un timeout, ni après une erreur 5xx, ni après un refus de token. Décider de relancer appartient au client.

### Lectures (`GET`)

Une lecture se relance sans risque :

| Code                               | Relancer ?                                                               |
| ---------------------------------- | ------------------------------------------------------------------------ |
| `RATE_LIMITED`                     | Oui, après `Retry-After`                                                 |
| `EBAY_RATE_LIMIT`                  | Oui, après une longue attente                                            |
| `EBAY_API_ERROR`, `INTERNAL_ERROR` | Oui, avec délai croissant (ex. 1 s, 4 s, 15 s), 3 essais au plus         |
| `EBAY_AUTH_EXPIRED`                | Oui, plus tard (la gateway a déjà rafraîchi le token et rejoué une fois) |
| Tout 4xx sauf 429                  | Non : la même requête donnera la même réponse                            |

### Écritures

Les écritures sont :

| Route                                                  | Idempotente ?                                                                                                                           |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /accounts/:id/listings/:itemId/end`              | **Oui** : une annonce déjà terminée répond `200` sans rien écrire                                                                       |
| `PATCH /accounts/:id/listings/:itemId`                 | Non : `quantityAvailable` est une valeur absolue, rejouée après une vente elle recrédite l'unité vendue. **Oui avec `Idempotency-Key`** |
| `PATCH /accounts/:id/listings/:itemId/variations/:sku` | Non : même raison. **Oui avec `Idempotency-Key`**                                                                                       |
| `POST /accounts/:id/orders/:orderId/shipping`          | **Non** : chaque appel qui passe crée un envoi chez eBay. **Oui avec `Idempotency-Key`**                                                |
| `POST /accounts/:id/messages`                          | Non, mais `Idempotency-Key` y est **obligatoire**. Règles à part : [Messages](#messages)                                                |
| `POST /accounts`                                       | Non : chaque appel crée un compte `PENDING`                                                                                             |
| `PATCH /accounts/:id`                                  | Oui (renommage)                                                                                                                         |
| `DELETE /accounts/:id`                                 | Oui en pratique : le second appel répond `404`, à traiter comme un succès                                                               |

`POST /accounts/:id/listings/validate` n'est pas dans cette table : il n'écrit rien chez eBay. Ses relances sont décrites [avec la route](#post-accountsidlistingsvalidate--contrôler-une-annonce-avant-création).

Après une erreur sur une écriture (hors `POST /accounts/:id/messages`, qui a [son propre tableau](#parti-ou-non)), le client suit cette règle. Une erreur survenue **après** une écriture acceptée par eBay (à la relecture de la réponse) sort toujours en `502 EBAY_API_ERROR` : un code de refus ci-dessous signifie donc bien que rien n'a été écrit.

| Code reçu                                                                                                       | L'écriture a-t-elle eu lieu ?                      | Que faire                                                                        |
| --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | -------------------------------------------------------------------------------- |
| 400, 401, 404, 413, 415, `LISTING_ENDED`, `LISTING_HAS_VARIATIONS`, `ORDER_NOT_SHIPPABLE`, `EBAY_AUTH_REQUIRED` | Non : refus avant toute écriture                   | Ne pas relancer tel quel                                                         |
| `EBAY_REQUEST_REJECTED`, `EBAY_CONFLICT`                                                                        | Non : eBay l'a refusée                             | Ne pas relancer tel quel                                                         |
| `RATE_LIMITED`                                                                                                  | Non : refusée par la gateway avant tout traitement | Relancer après `Retry-After`                                                     |
| `EBAY_AUTH_EXPIRED`, `EBAY_RATE_LIMIT`, `EBAY_API_ERROR`, `INTERNAL_ERROR`, timeout ou coupure réseau           | **Inconnu**                                        | **Relire la ressource, puis relancer seulement si le changement n'apparaît pas** |
| Sur `POST …/end` : un des codes de la ligne précédente, ou `RATE_LIMITED`                                       | Sans importance : `end` est idempotent             | Relancer directement (après `Retry-After` pour un 429), sans relire              |

### Clé d'idempotence (`Idempotency-Key`)

Les trois écritures non idempotentes acceptent un en-tête facultatif `Idempotency-Key` : `PATCH /accounts/:id/listings/:itemId`, `PATCH /accounts/:id/listings/:itemId/variations/:sku` et `POST /accounts/:id/orders/:orderId/shipping`. Avec lui, une relance ne peut pas écrire deux fois. `POST /accounts/:id/messages` l'exige, avec des règles de relance propres : voir [Messages](#messages).

```bash
curl -s -X POST $GW/accounts/$ACCOUNT/orders/12-34567-89012/shipping -H "$AUTH" \
  -H 'Content-Type: application/json' -H "Idempotency-Key: $(uuidgen)" \
  -d '{"carrier": "COLISSIMO", "trackingNumber": "6A12345678901"}'
```

- **La clé** : choisie par le client, une par écriture voulue (ex. un UUID). 1 à 255 caractères ASCII imprimables, sinon `400 VALIDATION_ERROR`. Garder la même clé pour toutes les relances de cette écriture.
- **Portée** : la clé est propre au compte (`:id`) et vit 24 h à partir du premier envoi. Après, elle est oubliée : la même clé écrit de nouveau.
- **Sans en-tête** : rien ne change, les règles ci-dessus s'appliquent.

Même clé, même route et même corps (ordre des champs indifférent) :

| Issue du premier envoi                                                                                                                                   | La relance                                                                                                                                                                                      |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Succès                                                                                                                                                   | N'écrit pas. Répond `200` avec la ressource **relue chez eBay**, au même format que la première réponse. Elle peut avoir changé depuis (ex. une vente)                                          |
| Encore en cours                                                                                                                                          | `409 IDEMPOTENCY_IN_PROGRESS`, sans rien écrire                                                                                                                                                 |
| Refus connu : 400, 404, `LISTING_ENDED`, `LISTING_HAS_VARIATIONS`, `ORDER_NOT_SHIPPABLE`, `EBAY_AUTH_REQUIRED`, `EBAY_REQUEST_REJECTED`, `EBAY_CONFLICT` | La clé est libérée : la relance est traitée comme un premier envoi. Ces codes ne sortent qu'avant l'écriture : une erreur après une écriture acceptée sort en `EBAY_API_ERROR` (ligne suivante) |
| Statut inconnu : `EBAY_AUTH_EXPIRED`, `EBAY_RATE_LIMIT`, `EBAY_API_ERROR`, `INTERNAL_ERROR`, timeout                                                     | La clé reste « en cours » jusqu'à son expiration : `409 IDEMPOTENCY_IN_PROGRESS` pendant 24 h                                                                                                   |

Même clé avec une autre route ou un autre corps : `422 IDEMPOTENCY_KEY_REUSED`, sans rien écrire.

**Après un statut inconnu, la clé ne débloque rien.** La gateway ne sait pas si eBay a écrit. Le client suit [Relire avant de relancer](#relire-avant-de-relancer) : si le changement n'apparaît pas, il relance avec une **nouvelle** clé. La gateway ne garde jamais la réponse : seulement la clé, la route, une empreinte (SHA-256) du corps, l'état et les dates.

#### Relire avant de relancer

Une écriture se fait en trois temps : lecture de contrôle, écriture eBay, relecture pour la réponse. **Si la relecture finale échoue, le client reçoit `502 EBAY_API_ERROR` alors que l'écriture a été appliquée**, quelle que soit la cause de l'échec. Le client ne doit donc jamais conclure d'une erreur 5xx que l'écriture a échoué :

1. Relire la ressource : `GET /accounts/:id/listings/:itemId` ou `GET /accounts/:id/orders/:orderId`.
2. Comparer avec ce qui était demandé : prix et quantité, `status: "ENDED"`, ou commande `SHIPPED`.
3. Relancer seulement si le changement n'apparaît pas.

Si la relecture échoue elle aussi, attendre et relire encore : ne jamais relancer l'écriture à l'aveugle.

#### `EBAY_AUTH_EXPIRED` sur une écriture

eBay a refusé le token. La gateway a déjà forcé un rafraîchissement : l'appel suivant partira avec un token neuf. Mais elle n'a **pas** rejoué l'écriture. Le client relit la ressource, puis relance une fois si le changement n'apparaît pas. Si l'erreur revient, ou devient `EBAY_AUTH_REQUIRED`, le vendeur doit reconnecter son compte.

#### Envoi du suivi de commande

L'envoi du suivi n'est pas idempotent chez eBay. Avec une [clé d'idempotence](#clé-didempotence-idempotency-key), une relance après succès n'envoie rien de plus. Sans clé : la gateway relit la commande avant d'écrire et refuse une commande `SHIPPED`, mais si eBay n'a pas encore mis à jour le statut, un second appel crée un second envoi. Après une erreur au statut inconnu :

1. `GET /accounts/:id/orders/:orderId`.
2. `status: "SHIPPED"` : l'envoi est passé, ne pas relancer.
3. Sinon, relancer une fois. Si la gateway répond `ORDER_NOT_SHIPPABLE`, la commande est déjà expédiée : le premier envoi est probablement passé.

## Cycle de vie d'un compte

Un compte = un vendeur eBay. Il a trois statuts :

| Statut         | Sens                                                              | Appels eBay                    |
| -------------- | ----------------------------------------------------------------- | ------------------------------ |
| `PENDING`      | Créé, le vendeur ne s'est pas encore connecté sur eBay            | Refusés : `EBAY_AUTH_REQUIRED` |
| `CONNECTED`    | Connecté, tokens valides                                          | Acceptés                       |
| `NEEDS_REAUTH` | Le vendeur doit se reconnecter (autorisation révoquée ou expirée) | Refusés : `EBAY_AUTH_REQUIRED` |

```
POST /accounts ──► PENDING ──(vendeur se connecte sur eBay)──► CONNECTED
                                                                  │
                    autorisation révoquée ou expirée              │
                                                                  ▼
CONNECTED ◄──(même vendeur se reconnecte via /reauth)──── NEEDS_REAUTH
```

### Connexion

1. Le client appelle `POST /accounts` avec un `label`. Il reçoit le compte (`PENDING`) et `authUrl`.
2. Le vendeur ouvre `authUrl` dans son navigateur et accepte sur eBay. Le lien est valable 15 min.
3. eBay renvoie le navigateur vers le callback de la gateway, qui affiche une page « connecté » ou une page d'erreur. **Le client n'est pas prévenu**, sauf s'il a donné une [URL de retour](#url-de-retour).
4. Le client relit `GET /accounts/:id` jusqu'à voir `status: "CONNECTED"`.

Lien expiré ou perdu : `POST /accounts/:id/reauth` donne un nouveau `authUrl`, pour un compte `PENDING` comme `NEEDS_REAUTH`, ou `CONNECTED` à qui il manque un scope.

Erreurs possibles au callback (affichées au vendeur, pas au client) : refus du vendeur, lien expiré, vendeur déjà rattaché à un autre compte (`EBAY_ACCOUNT_ALREADY_LINKED`), autre vendeur que celui du compte (`EBAY_ACCOUNT_MISMATCH`). Dans tous les cas, le compte reste dans son statut d'avant.

### URL de retour

Un client web peut récupérer le navigateur du vendeur à la fin de la connexion (API 1.7.0). Il passe `returnUrl` dans le corps de `POST /accounts` ou de `POST /accounts/:id/reauth`. Cette URL doit être **exactement** une de celles déclarées par l'exploitant (`OAUTH_RETURN_URLS`, https seulement) ; sinon `400 VALIDATION_ERROR` et rien n'est créé.

Le callback redirige alors le navigateur (`303 See Other`) vers cette URL, avec ces paramètres de query ajoutés :

| Paramètre   | Valeur                                                         |
| ----------- | -------------------------------------------------------------- |
| `accountId` | id du compte (UUID)                                            |
| `result`    | `connected` ou `error`                                         |
| `code`      | seulement si `result=error` : code d'erreur (table ci-dessous) |

```
https://facturation.example/ebay/retour?accountId=3f6c2a1e-8b4d-4c7a-9e2f-1a2b3c4d5e6f&result=connected
https://facturation.example/ebay/retour?accountId=3f6c2a1e-8b4d-4c7a-9e2f-1a2b3c4d5e6f&result=error&code=EBAY_ACCOUNT_ALREADY_LINKED
```

| `code`                                                   | Sens                                                  |
| -------------------------------------------------------- | ----------------------------------------------------- |
| `EBAY_AUTH_REQUIRED`                                     | Le vendeur a refusé sur eBay                          |
| `EBAY_ACCOUNT_ALREADY_LINKED`                            | Ce vendeur est déjà rattaché à un autre compte        |
| `EBAY_ACCOUNT_MISMATCH`                                  | Reconnexion avec un autre vendeur que celui du compte |
| `ACCOUNT_ALREADY_CONNECTED`                              | Compte déjà connecté (lien déjà utilisé)              |
| `NOT_FOUND`                                              | Compte supprimé pendant la connexion                  |
| `VALIDATION_ERROR`                                       | Retour d'eBay sans code d'autorisation                |
| `EBAY_API_ERROR`, `EBAY_AUTH_EXPIRED`, `EBAY_RATE_LIMIT` | eBay en échec : refaire la connexion plus tard        |
| `INTERNAL_ERROR`                                         | Erreur imprévue de la gateway                         |

Traiter un `code` inconnu comme un échec générique. L'URL ne porte jamais de token, de message ni de détail eBay. Le compte reste dans son statut d'avant en cas d'erreur.

Les paramètres de query ne sont pas signés : la page de retour doit **relire le compte** (`GET /accounts/:id`) avant d'afficher « connecté » (et `reconnectRequired` pour un compte qui était déjà `CONNECTED`). Lien expiré ou `state` invalide : la gateway ne peut pas faire confiance à l'URL de retour, elle affiche sa page HTML d'erreur.

### Reconnexion

Un compte passe en `NEEDS_REAUTH` quand eBay refuse définitivement son autorisation (révoquée par le vendeur, ou expirée : voir `refreshTokenExpiresAt` dans `GET /accounts/:id`). Le client le voit par `EBAY_AUTH_REQUIRED` sur un appel, ou par le statut du compte.

Pour reconnecter : `POST /accounts/:id/reauth`, puis même parcours que la connexion. Le vendeur doit être **le même** : un autre vendeur est refusé, il faut alors créer un nouveau compte.

### Scopes

La gateway demande à eBay une liste fixe de droits (scopes) : annonces (lecture et écriture), commandes, identité du vendeur et, depuis l'API 1.10.0, ceux des domaines à venir (statistiques, finances, messages, retours, réclamations, annulations, litiges de paiement, notifications, évaluations). S'y ajoutent la gestion des annonces par `sell.listing` et la lecture des conditions de vente du compte (`sell.account.readonly`), exigées par le [contrôle avant création](#post-accountsidlistingsvalidate--contrôler-une-annonce-avant-création). Le client ne les voit jamais.

Si une version de la gateway ajoute un scope, les comptes existants ne l'ont pas : leur `reconnectRequired` passe à `true`. Les opérations qui l'exigent répondent `EBAY_AUTH_REQUIRED` (`EBAY_SCOPE_MISSING` pour le contrôle avant création, la lecture et l'envoi de messages ; message : reconnecter avec `/reauth`), les autres continuent de marcher. `POST /accounts/:id/reauth` sur un tel compte donne l'`authUrl` et ne change rien d'autre (API 1.13.0) : le compte reste `CONNECTED` et sert ses appels pendant le parcours, et après un refus ou un abandon. Même vendeur exigé. Sur un compte qui a déjà tous ses scopes : `409 ACCOUNT_ALREADY_CONNECTED`.

Pour savoir si cette reconnexion a abouti, relire `reconnectRequired` (`false` une fois tous les scopes accordés), pas `status` : il vaut `CONNECTED` avant comme après.

### Suppression

`DELETE /accounts/:id` supprime le compte et ses tokens. Irréversible : il faudra recréer et reconnecter le compte.

## Compatibilité

Règles pour qu'un client survive aux évolutions de la gateway :

- **Champs inconnus** : ignorer tout champ de réponse que le client ne connaît pas. La gateway peut en ajouter sans prévenir.
- **Codes d'erreur inconnus** : un client doit accepter un code d'erreur inconnu. La liste `error.code` du contrat grandit en version mineure. Traiter un `code` inconnu comme une erreur générique, selon son status HTTP (429 : attendre puis relancer ; autre 4xx : ne pas relancer ; 5xx sur une écriture : relire d’abord).
- **Version** : la version de l'API est `info.version` dans [openapi.json](openapi.json), en semver. Un changement cassant fait monter la version majeure. Politique détaillée : [CHANGELOG.md](../../CHANGELOG.md).
- **Validation** : la gateway revalide la forme de toutes les entrées avant tout appel eBay : une entrée mal formée donne `400 VALIDATION_ERROR` avec `details.issues`. Elle ne peut pas deviner une valeur fausse : un mauvais prix bien formé est écrit. Certaines valeurs ne sont vérifiées que par eBay (ex. `carrier`, refusé en `EBAY_REQUEST_REJECTED` ou `EBAY_CONFLICT`).

## Routes

Variables utilisées dans les exemples :

```bash
GW=https://gateway.example
AUTH="Authorization: Bearer $GATEWAY_API_KEY"
ACCOUNT=3f6c2a1e-8b4d-4c7a-9e2f-1a2b3c4d5e6f
```

| Méthode et chemin                                      | Rôle                                     | Écriture eBay |
| ------------------------------------------------------ | ---------------------------------------- | ------------- |
| `GET /health`                                          | Sonde de vie (publique)                  | —             |
| `GET /auth/ebay/callback`                              | Retour d'eBay (publique, navigateur)     | —             |
| `POST /accounts`                                       | Créer un compte                          | —             |
| `GET /accounts`                                        | Lister les comptes                       | —             |
| `GET /accounts/:id`                                    | Détail d'un compte                       | —             |
| `PATCH /accounts/:id`                                  | Renommer un compte                       | —             |
| `POST /accounts/:id/reauth`                            | Nouveau lien de connexion                | —             |
| `DELETE /accounts/:id`                                 | Supprimer un compte                      | —             |
| `GET /accounts/:id/me`                                 | Identité eBay du vendeur                 | —             |
| `GET /accounts/:id/listings`                           | Annonces actives ou terminées, recherche | —             |
| `GET /accounts/:id/listings/:itemId`                   | Détail d'une annonce                     | —             |
| `PATCH /accounts/:id/listings/:itemId`                 | Prix et quantité d'une annonce           | Oui           |
| `PATCH /accounts/:id/listings/:itemId/variations/:sku` | Prix et quantité d'une variation         | Oui           |
| `POST /accounts/:id/listings/:itemId/end`              | Terminer une annonce                     | Oui           |
| `POST /accounts/:id/listings/validate`                 | Contrôler une annonce avant création     | —             |
| `GET /accounts/:id/orders`                             | Commandes                                | —             |
| `GET /accounts/:id/orders/:orderId`                    | Détail d'une commande, avec adresse      | —             |
| `POST /accounts/:id/orders/:orderId/shipping`          | Envoyer le numéro de suivi               | Oui           |
| `POST /accounts/:id/messages`                          | Écrire à l'acheteur d'une commande       | Oui           |
| `GET /accounts/:id/conversations`                      | Conversations avec les acheteurs         | —             |
| `GET /accounts/:id/conversations/:conversationId`      | Lire une conversation                    | —             |
| `GET /accounts/:id/feedback`                           | Évaluations reçues                       | —             |

Formats d'id (un id mal formé répond `404 NOT_FOUND` sans appel eBay) :

| Id                    | Format                                             | Exemple                                |
| --------------------- | -------------------------------------------------- | -------------------------------------- |
| `:id` (compte)        | UUID                                               | `3f6c2a1e-8b4d-4c7a-9e2f-1a2b3c4d5e6f` |
| `:itemId` (annonce)   | chiffres                                           | `123456789012`                         |
| `:sku` (variation)    | 1 à 80 caractères, hors quelques valeurs réservées | `TSHIRT-M-BLEU`                        |
| `:orderId` (commande) | `NN-NNNNN-NNNNN`                                   | `12-34567-89012`                       |
| `:conversationId`     | 1 à 100 lettres, chiffres, `_` ou `-`              | `1000000000001`                        |

Routes d'écriture (`POST`, `PATCH`, `DELETE`) : un chemin terminé par `/` répond `404 NOT_FOUND`, sans appel eBay. Les lectures (`GET`) ne changent pas, sauf les conversations : chemin exact, minuscules comprises, sinon `404 NOT_FOUND` (ou `403` selon la clé).

Toute route sous `/accounts/:id/` répond `404 NOT_FOUND` pour un compte inconnu, et `409 EBAY_AUTH_REQUIRED` pour un compte non connecté (hors routes de gestion du compte).

### Santé

#### `GET /health`

```bash
curl -s $GW/health
```

```json
{ "status": "ok" }
```

Publique, non comptée par la limite de débit. `HEAD /health` répond aussi `200`.

#### `GET /auth/ebay/callback`

Ouverte par le navigateur du vendeur, jamais par le client. Répond une page HTML, ou une redirection `303` vers l'URL de retour du client s'il en a donné une. Voir [Connexion](#connexion) et [URL de retour](#url-de-retour).

### Comptes

#### `POST /accounts` — créer un compte

Corps : `{ "label": string, "returnUrl"?: string }`. `label` : 1 à 100 caractères (espaces de début et de fin retirés). `returnUrl` : facultatif, voir [URL de retour](#url-de-retour).

```bash
curl -s -X POST $GW/accounts -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"label": "Boutique Exemple"}'
```

```json
{
  "account": {
    "id": "3f6c2a1e-8b4d-4c7a-9e2f-1a2b3c4d5e6f",
    "label": "Boutique Exemple",
    "ebayUserId": null,
    "status": "PENDING",
    "marketplaceId": "EBAY_FR",
    "createdAt": "2026-12-01T10:00:00.000Z",
    "reconnectRequired": false
  },
  "authUrl": "https://auth.ebay.com/oauth2/authorize?client_id=…&state=…"
}
```

Non idempotent : chaque appel crée un compte. Erreur : `400 VALIDATION_ERROR` (label absent ou trop long, `returnUrl` non autorisée).

#### `GET /accounts` — lister les comptes

Paginé (`page`, `pageSize`).

```bash
curl -s "$GW/accounts?page=1&pageSize=25" -H "$AUTH"
```

```json
{
  "items": [
    {
      "id": "3f6c2a1e-8b4d-4c7a-9e2f-1a2b3c4d5e6f",
      "label": "Boutique Exemple",
      "ebayUserId": "exampleEbayUserId",
      "status": "CONNECTED",
      "marketplaceId": "EBAY_FR",
      "createdAt": "2026-12-01T10:00:00.000Z",
      "reconnectRequired": false
    }
  ],
  "page": 1,
  "pageSize": 25,
  "total": 1
}
```

#### `GET /accounts/:id` — détail d'un compte

```bash
curl -s $GW/accounts/$ACCOUNT -H "$AUTH"
```

```json
{
  "id": "3f6c2a1e-8b4d-4c7a-9e2f-1a2b3c4d5e6f",
  "label": "Boutique Exemple",
  "ebayUserId": "exampleEbayUserId",
  "status": "CONNECTED",
  "marketplaceId": "EBAY_FR",
  "createdAt": "2026-12-01T10:00:00.000Z",
  "reconnectRequired": false,
  "refreshTokenExpiresAt": "2028-06-01T10:00:00.000Z"
}
```

`reconnectRequired` (API 1.10.0, présent sur chaque compte de `GET /accounts` et des réponses de création et de renommage) : `true` quand le compte est `CONNECTED` mais n'a pas encore tous les scopes de la gateway (voir [Scopes](#scopes)), `false` sinon. Ce n'est pas un nouveau statut : le compte marche toujours pour les routes existantes. `refreshTokenExpiresAt` : date à laquelle le vendeur devra se reconnecter (`null` si inconnue ou compte jamais connecté). `ebayUserId` est `null` tant que le compte n'a jamais été connecté. Ne fait aucun appel eBay.

#### `PATCH /accounts/:id` — renommer

Corps : `{ "label": string }`, mêmes règles qu'à la création.

```bash
curl -s -X PATCH $GW/accounts/$ACCOUNT -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"label": "Boutique Principale"}'
```

Réponse : le compte, au format de `GET /accounts` (sans `refreshTokenExpiresAt`).

#### `POST /accounts/:id/reauth` — nouveau lien de connexion

Corps facultatif : `{ "returnUrl"?: string }` (voir [URL de retour](#url-de-retour)). Pour un compte `PENDING` ou `NEEDS_REAUTH`, ou `CONNECTED` à qui il manque un scope (il reste `CONNECTED` et continue de marcher, voir [Scopes](#scopes)).

```bash
curl -s -X POST $GW/accounts/$ACCOUNT/reauth -H "$AUTH"
```

```json
{ "authUrl": "https://auth.ebay.com/oauth2/authorize?client_id=…&state=…" }
```

Erreurs : `409 ACCOUNT_ALREADY_CONNECTED` si le compte est connecté avec tous ses scopes ; `400 VALIDATION_ERROR` si `returnUrl` n'est pas autorisée (rien ne change).

#### `DELETE /accounts/:id` — supprimer

```bash
curl -s -X DELETE $GW/accounts/$ACCOUNT -H "$AUTH"
```

```json
{ "id": "3f6c2a1e-8b4d-4c7a-9e2f-1a2b3c4d5e6f", "deleted": true }
```

Irréversible. Un second appel répond `404 NOT_FOUND`.

#### `GET /accounts/:id/me` — identité eBay du vendeur

Lue en direct chez eBay : c'est la preuve de bout en bout que le compte marche.

```bash
curl -s $GW/accounts/$ACCOUNT/me -H "$AUTH"
```

```json
{
  "accountId": "3f6c2a1e-8b4d-4c7a-9e2f-1a2b3c4d5e6f",
  "ebayUserId": "exampleEbayUserId",
  "username": "vendeur_exemple",
  "accountType": "INDIVIDUAL",
  "registrationMarketplaceId": "EBAY_FR"
}
```

`accountType` (`INDIVIDUAL` ou `BUSINESS`) et `registrationMarketplaceId` peuvent être `null`.

### Annonces

Annonces à prix fixe seulement (pas d'enchères). Format d'une annonce :

| Champ               | Type                   | Sens                                                                                                                                                            |
| ------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                | chaîne de chiffres     | N° d'annonce eBay                                                                                                                                               |
| `title`             | chaîne                 | Titre                                                                                                                                                           |
| `sku`               | chaîne ou `null`       | SKU (« Libellé personnalisé ») de l'annonce, `null` sans SKU (API 1.8.0). Variations : celui de l'annonce elle-même, ceux des variations sont dans `variations` |
| `price`             | `{ amount, currency }` | Prix. Annonce à variations : prix de la variation la moins chère                                                                                                |
| `quantityAvailable` | entier ≥ 0             | Quantité encore en vente (ventes déduites). Variations : somme                                                                                                  |
| `quantitySold`      | entier ≥ 0             | Quantité déjà vendue. Variations : somme                                                                                                                        |
| `url`               | chaîne                 | Page de l'annonce sur le site du compte                                                                                                                         |
| `imageUrl`          | chaîne ou `null`       | Photo principale, `null` sans photo                                                                                                                             |
| `status`            | `ACTIVE` ou `ENDED`    | Statut                                                                                                                                                          |
| `hasVariations`     | booléen                | Annonce à variations (taille, couleur…)                                                                                                                         |
| `variations`        | tableau                | Variations de l'annonce, dans la liste (API 1.9.0) comme dans le détail et les réponses d'écriture. `[]` pour une annonce simple                                |

Format d'une variation : `sku` (`null` si le vendeur n'en a pas mis : la variation n'est alors pas modifiable), `attributes` (ex. `{ "Taille": "M", "Couleur": "Bleu" }`), `price`, `quantityAvailable`, `quantitySold`.

Une annonce d'un autre vendeur répond `404 NOT_FOUND`, comme une annonce inconnue.

#### `GET /accounts/:id/listings` — annonces actives ou terminées, recherche

Paginé. Paramètres facultatifs :

- `status` : `active` (défaut) ou `ended`.
- `endedSince` : avec `status=ended` seulement (sinon `VALIDATION_ERROR`). Date ISO 8601 en UTC (ex. `2026-12-01T00:00:00Z`), pas dans le futur, au plus 90 jours en arrière (eBay efface une annonce environ 90 jours après sa fin). Défaut : les 30 derniers jours. Pour remonter au plus loin, passer maintenant − 89 jours : maintenant − 90 jours est déjà dépassé quand la requête arrive, donc refusé.
- `q` : recherche, 1 à 80 caractères (espaces de début et de fin retirés). Une annonce correspond si son titre contient `q` (sans tenir compte de la casse), ou si son SKU ou le SKU d'une de ses variations est exactement `q` (casse comprise).

Sans `q`, une requête lit une seule page chez eBay. Avec `q`, la gateway lit toutes les pages chez eBay, filtre, puis pagine les annonces trouvées : `total` est leur nombre exact.

| `status` | Annonces rendues                                                                                                  | Recherche (`q`)                                                                                                                                                                |
| -------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `active` | En vente                                                                                                          | Lit toutes les annonces actives, par pages de 200, 5 pages au plus en parallèle (environ 12 appels eBay pour 2 300 annonces). Borne : 25 000 annonces, plafond d'eBay lui-même |
| `ended`  | Terminées depuis `endedSince` (défaut : 30 derniers jours), vendues ou non, de la plus récente à la plus ancienne | Lit les annonces terminées une page de 100 après l'autre (pages lourdes chez eBay). Borne : 1 000 annonces terminées                                                           |

Coût d'une recherche :

- Elle compte pour une seule requête dans la limite de débit de la gateway, mais pour plusieurs appels dans le quota journalier Trading d'eBay, partagé par tous les comptes. Quota épuisé : `429 EBAY_RATE_LIMIT`.
- Elle prend quelques secondes sur un gros compte, jusqu'à quelques dizaines pour `ended`. Prévoir un délai d'attente client d'au moins 60 s.
- Au-delà de la borne, la gateway répond `422 LISTING_SEARCH_TOO_LARGE` (`details.limit` : la borne) après un seul appel eBay, au lieu d'un résultat incomplet.

```bash
curl -s "$GW/accounts/$ACCOUNT/listings?page=1&pageSize=10" -H "$AUTH"
curl -s "$GW/accounts/$ACCOUNT/listings?q=t-shirt" -H "$AUTH"
curl -s "$GW/accounts/$ACCOUNT/listings?status=ended&q=TSHIRT-M-BLEU" -H "$AUTH"
```

```json
{
  "items": [
    {
      "id": "123456789012",
      "title": "T-shirt coton bio",
      "sku": null,
      "price": { "amount": "19.90", "currency": "EUR" },
      "quantityAvailable": 7,
      "quantitySold": 3,
      "url": "https://www.ebay.fr/itm/123456789012",
      "imageUrl": "https://i.ebayimg.com/images/g/exemple/s-l1600.jpg",
      "status": "ACTIVE",
      "hasVariations": true,
      "variations": [
        {
          "sku": "TSHIRT-M-BLEU",
          "attributes": { "Taille": "M", "Couleur": "Bleu" },
          "price": { "amount": "19.90", "currency": "EUR" },
          "quantityAvailable": 7,
          "quantitySold": 3
        }
      ]
    }
  ],
  "page": 1,
  "pageSize": 10,
  "total": 1
}
```

#### `GET /accounts/:id/listings/:itemId` — détail d'une annonce

Annonce active ou terminée. En plus des champs d'une annonce (API 1.11.0) :

| Champ             | Type                          | Sens                                                                                                                                                      |
| ----------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `description`     | chaîne ou `null`              | Description HTML écrite par le vendeur, décodée par la gateway. `null` sans description. **HTML non fiable : à nettoyer avant affichage** (risque de XSS) |
| `specifics`       | tableau de `{ name, values }` | Caractéristiques, dans l'ordre d'eBay (ex. `{ "name": "Marque", "values": ["Acme"] }`). La référence fabricant (MPN) en fait partie                       |
| `compatibilities` | tableau, facultatif           | Avec `include=compatibilities` seulement : véhicules (ou appareils) compatibles, `{ attributes, notes }` ; `[]` si l'annonce n'en a pas                   |
| `details`         | objet, facultatif             | Avec `include=details` seulement (API 1.14.0) : photos, catégorie, état, TVA, conditions de vente… Voir [le bloc `details`](#bloc-details)                |

Paramètre facultatif `include` : `compatibilities` (liste lue en entier, sans borne), `details`, ou les deux séparés par une virgule, dans n'importe quel ordre. Un doublon, une valeur vide ou inconnue, ou un autre paramètre → `400 VALIDATION_ERROR`, sans appel eBay. Dans `compatibilities[].attributes`, plusieurs valeurs d'un même nom sont jointes par `, ` ; `notes` vaut `null` sans note du vendeur.

Seul le détail a ces champs : ni la liste, ni les réponses des écritures (`PATCH`, fin d'annonce).

```bash
curl -s $GW/accounts/$ACCOUNT/listings/123456789012 -H "$AUTH"
curl -s "$GW/accounts/$ACCOUNT/listings/123456789012?include=compatibilities" -H "$AUTH"
curl -s "$GW/accounts/$ACCOUNT/listings/123456789012?include=compatibilities,details" -H "$AUTH"
```

```json
{
  "id": "123456789012",
  "title": "T-shirt coton bio",
  "sku": null,
  "price": { "amount": "19.90", "currency": "EUR" },
  "quantityAvailable": 7,
  "quantitySold": 3,
  "url": "https://www.ebay.fr/itm/123456789012",
  "imageUrl": "https://i.ebayimg.com/images/g/exemple/s-l1600.jpg",
  "status": "ACTIVE",
  "hasVariations": true,
  "variations": [
    {
      "sku": "TSHIRT-M-BLEU",
      "attributes": { "Taille": "M", "Couleur": "Bleu" },
      "price": { "amount": "19.90", "currency": "EUR" },
      "quantityAvailable": 4,
      "quantitySold": 1
    },
    {
      "sku": "TSHIRT-L-BLEU",
      "attributes": { "Taille": "L", "Couleur": "Bleu" },
      "price": { "amount": "21.90", "currency": "EUR" },
      "quantityAvailable": 3,
      "quantitySold": 2
    }
  ],
  "description": "<p>T-shirt 100 % coton bio.</p>",
  "specifics": [
    { "name": "Marque", "values": ["Acme"] },
    { "name": "Couleur", "values": ["Bleu", "Blanc"] }
  ]
}
```

##### Bloc `details`

Lu dans le même appel eBay que le reste du détail.

| Champ          | Type                                  | Sens                                                                                                                              |
| -------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `photos`       | tableau de chaînes                    | URL de toutes les photos de l'annonce, dans l'ordre d'eBay ; `[]` sans photo                                                      |
| `category`     | `{ id, name }`                        | Catégorie eBay principale                                                                                                         |
| `condition`    | `{ id, name, description }` ou `null` | État de l'objet ; `description` : précisions du vendeur, ou `null`                                                                |
| `vatPercent`   | chaîne ou `null`                      | Taux de TVA, tel qu'eBay l'envoie (ex. `"20.0"`)                                                                                  |
| `policies`     | `{ payment, shipping, returns }`      | Conditions de vente du vendeur, chacune `{ id, name }` ou `null`                                                                  |
| `location`     | `{ city, postalCode, country }`       | Lieu de l'objet ; `city` et `postalCode` peuvent valoir `null`                                                                    |
| `manufacturer` | objet ou `null`                       | Fabricant déclaré (GPSR) : `companyName`, `street1`, `street2`, `city`, `postalCode`, `country`, `phone`, chacun chaîne ou `null` |
| `dispatchDays` | entier ou `null`                      | Délai d'expédition maximal, en jours ouvrés                                                                                       |
| `format`       | chaîne                                | Format de vente, tel qu'eBay l'envoie (ex. `FixedPriceItem`)                                                                      |
| `duration`     | chaîne                                | Durée de l'annonce, telle qu'eBay l'envoie (ex. `GTC` : jusqu'à annulation)                                                       |

```json
{
  "details": {
    "photos": [
      "https://i.ebayimg.com/images/g/exemple1/s-l1600.jpg",
      "https://i.ebayimg.com/images/g/exemple2/s-l1600.jpg"
    ],
    "category": { "id": "12345", "name": "Vêtements:T-shirts" },
    "condition": { "id": "3000", "name": "Occasion", "description": "Légère trace au dos" },
    "vatPercent": "20.0",
    "policies": {
      "payment": { "id": "1001", "name": "Paiement immédiat" },
      "shipping": { "id": "2001", "name": "Envoi suivi" },
      "returns": { "id": "3001", "name": "Retours 30 jours" }
    },
    "location": { "city": "Exempleville", "postalCode": "00000", "country": "FR" },
    "manufacturer": {
      "companyName": "Acme",
      "street1": "1 rue de l'Exemple",
      "street2": null,
      "city": "Exempleville",
      "postalCode": "00000",
      "country": "FR",
      "phone": null
    },
    "dispatchDays": 3,
    "format": "FixedPriceItem",
    "duration": "GTC"
  }
}
```

Marque, MPN et EAN se lisent dans `specifics`, quand le vendeur les a remplis.

Pas encore couverts : offre directe, sous-titre, seconde catégorie, quantité maximale par acheteur, reste du GPSR (personne responsable, documents, consignes de sécurité) et photos de variation.

#### `PATCH /accounts/:id/listings/:itemId` — prix et quantité

Corps, au moins un des deux champs :

| Champ               | Règle                                                                        |
| ------------------- | ---------------------------------------------------------------------------- |
| `price`             | Chaîne, 2 décimales au plus, > 0 et ≤ 1 000 000, dans la devise de l'annonce |
| `quantityAvailable` | Entier de 0 à 100 000 : quantité **encore en vente**, comme en lecture       |

```bash
curl -s -X PATCH $GW/accounts/$ACCOUNT/listings/123456789013 -H "$AUTH" \
  -H 'Content-Type: application/json' -d '{"price": "24.50", "quantityAvailable": 5}'
```

Réponse : l'annonce relue, au format du détail. eBay applique les deux champs ou aucun.

`quantityAvailable: 0` est accepté : eBay décide de garder l'annonce active ou de la terminer, la réponse donne le statut relu. Si eBay le refuse, c'est `422 EBAY_REQUEST_REJECTED`.

Erreurs propres : `409 LISTING_ENDED` (annonce terminée), `409 LISTING_HAS_VARIATIONS` (passer par la route des variations). **Écriture non rejouée** : voir [Relances](#relances-et-sûreté-des-écritures). En-tête facultatif `Idempotency-Key` : voir [Clé d'idempotence](#clé-didempotence-idempotency-key).

#### `PATCH /accounts/:id/listings/:itemId/variations/:sku` — une variation

Même corps et mêmes règles que le `PATCH` d'annonce. Le SKU est encodé dans l'URL s'il contient des caractères spéciaux.

```bash
curl -s -X PATCH $GW/accounts/$ACCOUNT/listings/123456789012/variations/TSHIRT-M-BLEU -H "$AUTH" \
  -H 'Content-Type: application/json' -d '{"quantityAvailable": 10}'
```

Réponse : l'annonce relue, avec toutes ses variations. SKU absent de l'annonce : `404 NOT_FOUND`. Annonce terminée : `409 LISTING_ENDED`. **Écriture non rejouée.** En-tête facultatif `Idempotency-Key`, comme le `PATCH` d'annonce.

#### `POST /accounts/:id/listings/:itemId/end` — terminer une annonce

Corps facultatif : `{ "reason"?: "NOT_AVAILABLE" | "INCORRECT" | "LOST_OR_BROKEN" | "OTHER_LISTING_ERROR" }`, `NOT_AVAILABLE` par défaut.

```bash
curl -s -X POST $GW/accounts/$ACCOUNT/listings/123456789013/end -H "$AUTH" \
  -H 'Content-Type: application/json' -d '{"reason": "NOT_AVAILABLE"}'
```

Réponse : l'annonce relue, `"status": "ENDED"`. Termine toute l'annonce, variations comprises.

**Idempotent** : une annonce déjà terminée répond `200` sans rien écrire. Le client peut donc relancer sans risque.

#### `POST /accounts/:id/listings/validate` — contrôler une annonce avant création

eBay contrôle une annonce à prix fixe comme s'il allait la créer sur le compte `:id`, et rend ses erreurs, ses avertissements et les frais estimés (API 1.15.0).

- **Rien n'est créé ni publié.** Aucun paramètre ne permet de publier.
- **`valid: true` ne garantit pas une publication future** : eBay ne réserve rien, ses règles et l'état du compte peuvent changer, et certaines données ne sont pas envoyées (voir plus bas).

L'annonce est construite depuis une annonce **active, à prix fixe et sans variations** (`source`), dont le titre, le prix et la quantité sont remplacés par ceux du corps. Tous les champs sont obligatoires, tout champ en plus est refusé :

| Champ               | Règle                                                                                |
| ------------------- | ------------------------------------------------------------------------------------ |
| `source.accountId`  | UUID du compte qui porte l'annonce source                                            |
| `source.itemId`     | N° d'annonce, chiffres                                                               |
| `title`             | 1 à 80 caractères, espaces de début et de fin retirés                                |
| `price`             | Mêmes règles que le `PATCH` d'annonce, dans la devise du marketplace du compte `:id` |
| `quantityAvailable` | Entier de 1 à 100 000                                                                |

```bash
curl -s -X POST $GW/accounts/$ACCOUNT/listings/validate -H "$AUTH" \
  -H 'Content-Type: application/json' \
  -d '{"source": {"accountId": "11111111-1111-4111-8111-111111111111", "itemId": "123456789012"}, "title": "Lampe vintage", "price": "49.90", "quantityAvailable": 3}'
```

```json
{
  "valid": false,
  "errors": [
    {
      "code": "LSTNG_SKU_IN_USE",
      "message": "The provided SKU is already in use. Please provide a unique SKU.",
      "fields": ["input.sku"],
      "parameters": []
    }
  ],
  "warnings": [],
  "fees": [],
  "omitted": ["MANUFACTURER_ADDRESS"]
}
```

| Champ                | Sens                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `valid`              | `true` : eBay n'a trouvé aucune erreur bloquante. Un refus de l'annonce est aussi une réponse `200`, avec `valid: false`                                                                                                                                                                                                                                                                    |
| `errors`, `warnings` | Dans l'ordre d'eBay. `code` : code eBay, liste ouverte. `message` : texte d'eBay, **non fiable** : à échapper avant affichage. `fields` : chemins dans la demande envoyée à eBay (pas dans ce corps), `[]` si eBay n'en donne pas. `parameters` : `[{ name, value }]`. Refus sans détail : une seule erreur, avec le code global d'eBay. `valid: false` a donc toujours au moins une erreur |
| `fees`               | Frais **estimés** : `type`, `amount` et `discount` (`{ amount, currency }`), chacun `null` si eBay ne le donne pas ou s'il est illisible (le verdict reste valable). `[]` si l'annonce est refusée                                                                                                                                                                                          |
| `omitted`            | Données de sécurité du produit (GPSR) de la source, non envoyées car incomplètes : `MANUFACTURER`, `MANUFACTURER_ADDRESS`, `RESPONSIBLE_PERSON`, `RESPONSIBLE_PERSON_ADDRESS`                                                                                                                                                                                                               |

**Données non envoyées et non signalées dans `omitted`** :

- Dans la source mais inutilisables : URL de contact sans `http://` ni `https://`, compatibilité qui n'a qu'une note, EAN qui n'a pas 13 chiffres.
- Jamais lues : UPC et ISBN, lot, offre directe, seconde catégorie, catégories de boutique, annonce privée, limite par acheteur, sécurité du produit (pictogrammes, mentions, documents), matières dangereuses, énergie, réparabilité, éco-participation, poids et dimensions du colis, vidéo, sous-titre et options payantes.

Les conditions de vente (paiement, expédition, retours) sont celles du compte `:id` qui portent **exactement le même nom** que celles de l'annonce source.

**Erreurs.** Une fois les ids et le corps valides, `details.account` dit quel compte est concerné : `source` (`source.accountId`) ou `target` (`:id`). C'est ce compte-là qu'il faut reconnecter ou corriger.

| Code                                                                           | Cas                                                                                                |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `404 NOT_FOUND`                                                                | Compte inconnu, ou annonce source inconnue ou d'un autre vendeur. `:id` mal formé : sans `details` |
| `409 EBAY_AUTH_REQUIRED`                                                       | Compte à reconnecter                                                                               |
| `409 EBAY_SCOPE_MISSING`                                                       | Le compte `:id` n'a pas les droits demandés (`reconnectRequired: true`)                            |
| `409 LISTING_ENDED`, `409 LISTING_HAS_VARIATIONS`, `409 LISTING_NOT_SUPPORTED` | Annonce source refusée par la gateway                                                              |
| `409 BUSINESS_POLICY_NOT_FOUND`                                                | Condition de vente absente du compte `:id`                                                         |
| `502 LISTING_UNEXPECTEDLY_CREATED`                                             | eBay annonce une création : **ne pas relancer**, vérifier les annonces du compte `:id`             |

**Relances.** La gateway ne rejoue jamais cette demande et ignore `Idempotency-Key`. Après `EBAY_RATE_LIMIT`, `EBAY_AUTH_EXPIRED`, `EBAY_API_ERROR` ou un délai dépassé, le client peut relancer plus tard : c'est un nouveau contrôle. Après `EBAY_API_ERROR`, un délai dépassé ou une coupure, la réponse d'eBay peut être inconnue : en cas de doute, vérifier d'abord les annonces actives du compte `:id`. Après `LISTING_UNEXPECTEDLY_CREATED`, ne jamais relancer.

### Commandes

Format d'une commande :

| Champ           | Type                                                                | Sens                                                                                                                                             |
| --------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`            | chaîne                                                              | N° de commande eBay (`12-34567-89012`)                                                                                                           |
| `createdAt`     | date ISO UTC                                                        | Date de la commande                                                                                                                              |
| `status`        | `TO_SHIP`, `PARTIALLY_SHIPPED`, `SHIPPED`, `CANCELLED`              | Statut d'expédition                                                                                                                              |
| `paymentStatus` | `PAID`, `PENDING`, `FAILED`, `PARTIALLY_REFUNDED`, `FULLY_REFUNDED` | Statut de paiement eBay, recopié tel quel. Une commande remboursée garde son `status` d'expédition : seul ce champ le dit                        |
| `buyer`         | `{ username }`                                                      | Pseudo de l'acheteur (ni nom ni adresse)                                                                                                         |
| `total`         | `{ amount, currency }`                                              | Total payé par l'acheteur                                                                                                                        |
| `items`         | tableau                                                             | Lignes : `listingId`, `title`, `sku` (ou `null`), `quantity` (quantité achetée), `lineTotal` (prix de la ligne, quantité comprise, avant remise) |
| `shipTo`        | objet ou `null`                                                     | **Détail seulement** (ou liste avec `include=details`) : adresse de livraison                                                                    |

Le détail ajoute aussi les champs de facturation (voir plus bas).

Devise des montants : un montant qu'eBay a converti (ex. remboursement payé dans la devise d'un acheteur étranger) est exposé dans la devise de `total`, avec la valeur qu'eBay donne dans cette devise, jamais avec un taux calculé par la gateway. Un remboursement sans valeur dans la devise de `total` → `502 EBAY_API_ERROR`. Une ligne, des frais de port, une remise ou une taxe sans valeur dans cette devise sont rendus tels qu'eBay les envoie, dans leur propre devise : vérifier `currency` avant d'additionner.

Une commande d'un autre vendeur répond `404 NOT_FOUND`, comme une commande inconnue.

#### `GET /accounts/:id/orders` — commandes

Paginé. Filtres facultatifs :

| Paramètre       | Valeurs                                                                                                     | Défaut            |
| --------------- | ----------------------------------------------------------------------------------------------------------- | ----------------- |
| `status`        | `to_ship` (pas ou partiellement expédiées) ou `shipped` (expédiées, y compris partiellement)                | toutes            |
| `since`         | commandes **créées** depuis : date ISO 8601, pas dans le futur                                              | 90 derniers jours |
| `modifiedSince` | commandes **modifiées** depuis (API 1.17.0) : date ISO 8601, pas dans le futur, 90 jours en arrière au plus | pas de filtre     |
| `include`       | `details` : chaque commande au format du détail (voir plus bas)                                             | format `Order`    |

`since` et `modifiedSince` ensemble → `400 VALIDATION_ERROR`.

Pour remonter au plus loin avec `modifiedSince`, passer maintenant − 89 jours : une date à la limite des 90 jours peut être refusée à l'arrivée de la requête, ou au milieu d'une lecture page par page.

Une commande partiellement expédiée apparaît dans `to_ship` et dans `shipped` : eBay n'accepte pas d'autre filtre.

```bash
curl -s "$GW/accounts/$ACCOUNT/orders?status=to_ship&since=2026-11-01T00:00:00Z" -H "$AUTH"
```

```json
{
  "items": [
    {
      "id": "12-34567-89012",
      "createdAt": "2026-11-30T09:15:00.000Z",
      "status": "TO_SHIP",
      "paymentStatus": "PAID",
      "buyer": { "username": "acheteur_exemple" },
      "total": { "amount": "44.80", "currency": "EUR" },
      "items": [
        {
          "listingId": "123456789012",
          "title": "T-shirt coton bio",
          "sku": "TSHIRT-M-BLEU",
          "quantity": 2,
          "lineTotal": { "amount": "39.80", "currency": "EUR" }
        }
      ]
    }
  ],
  "page": 1,
  "pageSize": 25,
  "total": 1
}
```

**Avec `include=details`** (API 1.9.0) : chaque commande est au format du détail (`GET /accounts/:id/orders/:orderId`), mêmes champs et mêmes règles, lue dans le même appel eBay que la page. Pour un client de facturation, une page de 100 commandes coûte ainsi 2 appels eBay au lieu d'environ 300 (3 par détail). Seules différences : `shippedAt` vaut toujours `null` dans la liste, et `shipments` en est absent. eBay ne donne la date d'expédition que par un appel par commande (`getShippingFulfillments`) : lire le détail de la commande si cette date est nécessaire. Une seule commande invalide (ex. remboursement sans valeur dans la devise de `total`) rejette toute la page en `502 EBAY_API_ERROR`. Toute autre valeur de `include` (vide, répétée, en majuscules) → `400 VALIDATION_ERROR`, sans appel eBay.

```bash
curl -s "$GW/accounts/$ACCOUNT/orders?include=details&pageSize=100" -H "$AUTH"
```

**`status=shipped` peut renvoyer une commande `CANCELLED`** : le filtre d'eBay porte sur l'expédition, pas sur l'annulation. Relire le `status` de chaque commande avant d'agir, par exemple avant d'[écrire à l'acheteur](#messages).

##### Commandes modifiées

`modifiedSince` retrouve une commande ancienne expédiée récemment, que `since` (date de création) manquerait : l'expédition change la date de modification chez eBay.

```bash
curl -s "$GW/accounts/$ACCOUNT/orders?status=shipped&modifiedSince=2026-12-01T00:00:00Z" -H "$AUTH"
```

- **Une commande revient aussi pour d'autres raisons** que son expédition. Pour savoir si elle vient d'être expédiée, lire `shippedAt` dans son détail (`GET /accounts/:id/orders/:orderId`) : il vaut toujours `null` dans la liste en `include=details`.
- `total` et la pagination portent sur les commandes modifiées depuis cette date (et du `status` demandé), pas sur toutes les commandes.
- Une commande modifiée entre la lecture de deux pages peut être sautée ou répétée. Dédoublonner par `id`, et faire se recouvrir les passages : partir d'un peu avant le début du passage précédent.
- Un numéro de suivi ajouté après l'expédition ne fait pas forcément revenir la commande : ce cas n'est pas garanti.

#### `GET /accounts/:id/orders/:orderId` — détail d'une commande

Même format, plus l'adresse de livraison et les champs utiles à une facture. Avec la liste en `include=details`, seule route qui expose le nom, l'e-mail et les adresses de l'acheteur ; jamais son téléphone. ebay-core ne stocke rien.

| Champ                         | Type                                                | Sens                                                                                                                                                                                                               |
| ----------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `shipTo`                      | objet ou `null`                                     | Adresse de livraison                                                                                                                                                                                               |
| `buyer.email`                 | chaîne ou `null`                                    | Adresse **relais** fournie par eBay, pas la vraie. eBay ne l'envoie plus 14 jours après la commande                                                                                                                |
| `buyer.fullName`              | chaîne ou `null`                                    | Nom de l'acheteur                                                                                                                                                                                                  |
| `buyer.address`               | objet ou `null`                                     | Adresse d'inscription eBay de l'acheteur (pas celle de son moyen de paiement), mêmes champs que `shipTo` sans `fullName`. Son `countryCode` est le pays de l'acheteur ; le pays de livraison est celui de `shipTo` |
| `deliveryCost`                | `{ amount, currency }` ou `null`                    | Frais de port de la commande, avant remise                                                                                                                                                                         |
| `priceDiscount`               | `{ amount, currency }`                              | Remise sur le prix des lignes (API 1.16.0), montant positif ; `"0.00"` sans remise                                                                                                                                 |
| `deliveryDiscount`            | `{ amount, currency }`                              | Remise sur les frais de port de la commande (API 1.16.0), montant positif ; `"0.00"` sans remise                                                                                                                   |
| `paidAt`                      | date ISO UTC ou `null`                              | Date du paiement ; `null` tant que la commande n'est pas payée                                                                                                                                                     |
| `shippedAt`                   | date ISO UTC ou `null`                              | Date de la dernière expédition ; `null` si rien n'est expédié                                                                                                                                                      |
| `shippingService`             | chaîne ou `null`                                    | Service d'expédition choisi (`shippingServiceCode` d'eBay)                                                                                                                                                         |
| `shipments`                   | tableau de `{ carrier, trackingNumber, shippedAt }` | Envois de la commande (API 1.12.0), un par envoi eBay, dans l'ordre d'eBay : `carrier` (`shippingCarrierCode` d'eBay), `trackingNumber` (`null` sans numéro), `shippedAt` (ISO UTC) ; `[]` si rien n'est expédié   |
| `items[].discountedLineTotal` | `{ amount, currency }`                              | Prix de la ligne après remise, quantité comprise (API 1.16.0) ; égal à `lineTotal` sans remise                                                                                                                     |
| `items[].deliveryCost`        | `{ amount, currency }` ou `null`                    | Frais de port de la ligne, après remise (voir « Remises et total »)                                                                                                                                                |
| `items[].ebayCollectedTaxes`  | tableau de `{ type, amount, method }`               | Taxes collectées et reversées par eBay (ex. `VAT`, méthode `NET`) ; `[]` sans taxe                                                                                                                                 |
| `refunds`                     | tableau de `{ amount, date, status }`               | Remboursements eBay de la commande (`date` ISO UTC ; `status` : `PENDING`, `REFUNDED`, `FAILED`) ; `[]` sans remboursement                                                                                         |
| `refundedTotal`               | `{ amount, currency }`                              | Somme des remboursements `REFUNDED` seulement, calculée par la gateway ; `"0.00"` sans remboursement. Montant d'un avoir                                                                                           |

```bash
curl -s $GW/accounts/$ACCOUNT/orders/12-34567-89012 -H "$AUTH"
```

```json
{
  "id": "12-34567-89012",
  "createdAt": "2026-11-30T09:15:00.000Z",
  "status": "TO_SHIP",
  "paymentStatus": "PAID",
  "buyer": {
    "username": "acheteur_exemple",
    "email": "relais-exemple@members.ebay.fr",
    "fullName": "Camille Exemple",
    "address": {
      "addressLine1": "1 rue de l'Exemple",
      "addressLine2": null,
      "city": "Exempleville",
      "postalCode": "00000",
      "stateOrProvince": null,
      "countryCode": "FR"
    }
  },
  "total": { "amount": "44.80", "currency": "EUR" },
  "items": [
    {
      "listingId": "123456789012",
      "title": "T-shirt coton bio",
      "sku": "TSHIRT-M-BLEU",
      "quantity": 2,
      "lineTotal": { "amount": "39.80", "currency": "EUR" },
      "discountedLineTotal": { "amount": "39.80", "currency": "EUR" },
      "deliveryCost": { "amount": "5.00", "currency": "EUR" },
      "ebayCollectedTaxes": []
    }
  ],
  "deliveryCost": { "amount": "5.00", "currency": "EUR" },
  "priceDiscount": { "amount": "0.00", "currency": "EUR" },
  "deliveryDiscount": { "amount": "0.00", "currency": "EUR" },
  "paidAt": "2026-11-30T09:16:00.000Z",
  "shippedAt": null,
  "shippingService": "FR_ColiposteColissimo",
  "shipments": [],
  "refunds": [
    {
      "amount": { "amount": "10.00", "currency": "EUR" },
      "date": "2026-12-02T14:00:00.000Z",
      "status": "REFUNDED"
    }
  ],
  "refundedTotal": { "amount": "10.00", "currency": "EUR" },
  "shipTo": {
    "fullName": "Camille Exemple",
    "addressLine1": "1 rue de l'Exemple",
    "addressLine2": null,
    "city": "Exempleville",
    "postalCode": "00000",
    "stateOrProvince": null,
    "countryCode": "FR"
  }
}
```

Chaque champ de `shipTo` et de `buyer.address` peut être `null` ; `shipTo` vaut `null` si eBay n'envoie aucune adresse. eBay cesse d'envoyer certaines données de l'acheteur : l'e-mail 14 jours après la commande, le nom et les lignes de rue de l'adresse (`addressLine1`, `addressLine2`) 90 jours après. Ces champs passent alors à `null`. Source : doc eBay Sell Fulfillment `getOrder`, types `ExtendedContact` (`buyer.buyerRegistrationAddress`, champs `email` et `fullName`) et `Address` (`addressLine1`, `addressLine2`).

Remboursements : `refunds` reprend `paymentSummary.refunds` de `getOrder` (remboursements de toute la commande, pas ceux d'une ligne). Un remboursement `PENDING` ou `FAILED` n'entre pas dans `refundedTotal`. Ce montant suffit pour un avoir, total ou partiel ; `paymentStatus` (`PARTIALLY_REFUNDED`, `FULLY_REFUNDED`) dit s'il y en a un. La liste des commandes n'a ni `refunds` ni `refundedTotal`, sauf avec `include=details`.

##### Remises et total

| Montant                                               | Remise       |
| ----------------------------------------------------- | ------------ |
| `items[].lineTotal`, `deliveryCost` de la commande    | Avant remise |
| `items[].discountedLineTotal`, `items[].deliveryCost` | Après remise |

Pour `items[].deliveryCost`, « après remise » est constaté sur les réponses d'eBay ; eBay ne le documente pas.

Deux calculs redonnent `total` :

- `total` = somme des `lineTotal` − `priceDiscount` + `deliveryCost` − `deliveryDiscount`
- `total` = somme des `discountedLineTotal` + somme des `items[].deliveryCost`

Exemple inventé : une ligne à `50.00`, `priceDiscount` `5.00`, `deliveryCost` `8.00`, `deliveryDiscount` `3.00`. `total` = 50 − 5 + 8 − 3 = `50.00`. Côté ligne : `discountedLineTotal` `45.00` + `deliveryCost` `5.00` = `50.00`.

- Calculer en centimes entiers, et compter un `deliveryCost` à `null` comme zéro.
- Ne pas ajouter `ebayCollectedTaxes`, ni soustraire `refundedTotal`.
- `adjustment` d'eBay (ajustement du montant de la commande) n'est pas exposé : garder un contrôle du résultat contre `total`.

**Conséquence pour un client de facturation** : lire le détail de la commande peu après la vente, dans les 14 jours pour avoir l'e-mail, et garder de son côté ce dont la facture a besoin. ebay-core ne stocke rien et ne pourra pas les rendre plus tard.

#### `POST /accounts/:id/orders/:orderId/shipping` — envoyer le suivi

Expédie **toute** la commande (toutes les lignes pas encore expédiées) avec un numéro de suivi.

| Champ            | Règle                                                                                                                               |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `carrier`        | Code transporteur eBay (`shippingCarrierCode`, ex. `COLISSIMO`) : lettres, chiffres, `_`, `-`. Vérifié par eBay, pas par la gateway |
| `trackingNumber` | Lettres et chiffres seulement (sans espace ni tiret)                                                                                |
| `shippedAt`      | Facultatif. Date ISO 8601 UTC (`…Z`), pas dans le futur. Défaut : maintenant                                                        |

```bash
curl -s -X POST $GW/accounts/$ACCOUNT/orders/12-34567-89012/shipping -H "$AUTH" \
  -H 'Content-Type: application/json' \
  -d '{"carrier": "COLISSIMO", "trackingNumber": "6A12345678901"}'
```

Réponse : la commande relue, sans `shipTo`, normalement en `"status": "SHIPPED"`.

Erreurs propres : `409 ORDER_NOT_SHIPPABLE` (déjà expédiée ou annulée), `422 EBAY_REQUEST_REJECTED` ou `409 EBAY_CONFLICT` (refus d'eBay, ex. code transporteur inconnu).

**Non idempotent : jamais de relance sans relecture**, sauf avec un en-tête `Idempotency-Key` (voir [Clé d'idempotence](#clé-didempotence-idempotency-key)). Voir [Envoi du suivi de commande](#envoi-du-suivi-de-commande).

### Messages

#### `POST /accounts/:id/messages` — écrire à l'acheteur d'une commande

Envoie **un** message à l'acheteur d'une commande du vendeur (API 1.18.0). La gateway ne le renvoie jamais. Clé à périmètres : `messages:send`.

| Entrée                    | Règle                                                                                                                 |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| En-tête `Idempotency-Key` | **Obligatoire**. 1 à 255 caractères ASCII imprimables, un UUID par message voulu. Elle est stockée : ni nom ni pseudo |
| `orderId`                 | Numéro de commande eBay. Son acheteur reçoit le message. Mal formé, inconnu ou d'un autre vendeur : `404 NOT_FOUND`   |
| `text`                    | Texte brut. Les blancs du début et de la fin sont retirés, puis 1 à 2 000 caractères (un emoji compte pour 2 ou plus) |

Tout autre champ est refusé (`400 VALIDATION_ERROR`), un pseudo compris.

```bash
curl -s -X POST $GW/accounts/$ACCOUNT/messages -H "$AUTH" \
  -H 'Content-Type: application/json' -H "Idempotency-Key: $MESSAGE_KEY" \
  -d '{"orderId": "12-34567-89012", "text": "Bonjour, votre colis est parti. Suivi : 6A12345678901"}'
```

```json
{ "status": "SENT" }
```

`SENT` : eBay a accepté le message. La réponse est la même à la relance.

La gateway n'exclut aucune commande de ce vendeur : une commande annulée ou remboursée reçoit aussi le message. Ce choix appartient au client : relire le `status` de la commande avant d'écrire.

**Durée** : la gateway n'envoie plus rien 20 s après le début de la demande (`502 EBAY_API_ERROR`, clé libérée), et l'envoi lui-même dure 30 s au plus. Un message part donc dans les 20 s, et son issue est connue en 50 s environ. Si eBay traîne avant l'envoi, la réponse d'erreur peut arriver plus tard, mais rien ne part. Le client attend **au moins 60 s**. S'il coupe avant, le résultat est inconnu.

##### Contenu refusé

Un texte qui contient l'un de ces éléments répond `422 MESSAGE_CONTENT_REJECTED`, avant tout appel eBay. `details.reasons` liste les motifs, sans recopier le texte.

| Motif   | Règle exacte                                                                                                                                                                                                                                                                            | Refusé                                    | Accepté                                     |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ------------------------------------------- |
| `LINK`  | `http://`, `https://` ou `www.`, en toute casse ; ou une lettre ou un chiffre, un point, puis `fr`, `com`, `net`, `org`, `eu`, `be`, `ch`, `de`, `es`, `it`, `uk`, `io`, `co`, `shop` ou `info`, tout en minuscules ou tout en majuscules, sans lettre, chiffre, `_` ni `-` juste après | `www.exemple`, `exemple.fr`, `EXEMPLE.FR` | `12.50 EUR`, `M.Dupont`, `ce matin.De rien` |
| `EMAIL` | Du texte, `@`, du texte, un point, puis au moins deux lettres, sans espace. Un e-mail seul ne compte pas aussi comme lien                                                                                                                                                               | `nom@exemple.fr`                          | `Rendez-vous @ 10h`                         |
| `HTML`  | `<` suivi d'une lettre, de `/` et une lettre, ou de `!`, puis un `>`                                                                                                                                                                                                                    | `<b>`, `</p>`, `<br/>`, `<!-- note -->`   | `Merci <3`, `a < b et c > d`                |

Piège : une espace oubliée après un point peut ressembler à un lien (`parti ce matin.de rien`). Pour le suivi, donner le numéro, pas un lien.

##### Parti ou non ?

Ce tableau vaut pour **l'appel qui reçoit le code**. Après un résultat inconnu, seul un `200` avec la même clé prouve l'envoi : une autre erreur sur la relance ne dit rien du premier appel.

| Réponse                                                                                                          | Le message est-il parti ?  | Que faire                                                                     |
| ---------------------------------------------------------------------------------------------------------------- | -------------------------- | ----------------------------------------------------------------------------- |
| `200`                                                                                                            | **Oui**, une seule fois    | Rien                                                                          |
| `400`, `401`, `403`, `404`, `413`, `415`, `EBAY_AUTH_REQUIRED`, `EBAY_SCOPE_MISSING`, `MESSAGE_CONTENT_REJECTED` | Non : refusé avant l'envoi | Corriger la cause                                                             |
| `EBAY_REQUEST_REJECTED`                                                                                          | Non : eBay l'a refusé      | Ne pas relancer tel quel. `details.ebayErrorCode` : code eBay, s'il y en a un |
| `RATE_LIMITED`, `EBAY_RATE_LIMIT`, `EBAY_API_ERROR`, `EBAY_AUTH_EXPIRED`, `INTERNAL_ERROR`                       | Non : panne avant l'envoi  | Relancer plus tard, avec la **même** clé                                      |
| `IDEMPOTENCY_KEY_REUSED`                                                                                         | Non par cet appel          | Clé déjà prise par un autre message : corriger le client                      |
| `MESSAGE_DELIVERY_UNKNOWN`, `IDEMPOTENCY_IN_PROGRESS`, délai dépassé ou coupure réseau                           | **Inconnu**                | Voir ci-dessous. Ne jamais renvoyer automatiquement                           |

Après un résultat inconnu :

1. Attendre une minute, puis relancer **une fois** avec la **même** clé et le même corps.
2. `200` : le message est parti, une seule fois.
3. `409 IDEMPOTENCY_IN_PROGRESS` : la gateway ne sait pas. S'arrêter là. Une personne vérifie dans la messagerie eBay du vendeur.
4. Ne jamais prendre une nouvelle clé sans cette vérification : l'acheteur pourrait recevoir le message deux fois.

**Jamais de relance plus de 24 h après le premier envoi.** La gateway oublie la clé au bout de 24 h : la même clé enverrait alors un second message. Le client garde donc sa propre trace de chaque message.

Le compte doit avoir les droits eBay `commerce.message` et `sell.fulfillment`, sinon `409 EBAY_SCOPE_MISSING` : le reconnecter avec `POST /accounts/:id/reauth`.

La gateway ne garde ni le texte ni le pseudo : seulement la clé, la route et une empreinte SHA-256 du corps.

#### `GET /accounts/:id/conversations` — conversations avec les acheteurs

Une page de conversations, avec le dernier message de chacune (API 1.19.0). Clé principale ou périmètre `messages:read` seulement. Droit eBay `commerce.message` exigé, sinon `409 EBAY_SCOPE_MISSING`.

| Paramètre  | Règle                                                                           |
| ---------- | ------------------------------------------------------------------------------- |
| `since`    | Facultatif. Conversations actives depuis cette date ISO 8601, pas dans le futur |
| `page`     | Entier ≥ 1, défaut `1`                                                          |
| `pageSize` | Entier de 1 à **50**, défaut `25`                                               |

```bash
curl -s "$GW/accounts/$ACCOUNT/conversations?pageSize=50" -H "$AUTH"
```

```json
{
  "items": [
    {
      "id": "1000000000001",
      "buyer": { "username": "acheteur-exemple" },
      "listingId": "123456789012",
      "lastMessage": {
        "from": "BUYER",
        "createdAt": "2026-12-20T12:00:00.000Z",
        "excerpt": "Bonjour, cette pièce convient-elle ?"
      }
    }
  ],
  "page": 1,
  "pageSize": 25,
  "total": 1
}
```

| Champ                   | Sens                                                                                                        |
| ----------------------- | ----------------------------------------------------------------------------------------------------------- |
| `buyer.username`        | Pseudo de l'autre membre. Il n'a pas forcément acheté ; ce peut être un vendeur chez qui le compte a acheté |
| `listingId`             | Annonce concernée, `null` si eBay n'en donne pas                                                            |
| `lastMessage.from`      | `SELLER` : ce compte a écrit en dernier. `BUYER` : l'autre membre                                           |
| `lastMessage.createdAt` | Date du dernier message. La date de création de la conversation n'est pas donnée : eBay ne la fournit pas   |
| `lastMessage.excerpt`   | 200 premiers caractères. `""` si le message n'a pas de texte                                                |

À savoir :

- **Texte non fiable.** Il est écrit par un tiers et rendu tel quel. L'afficher en texte brut, jamais comme du HTML, et ne pas suivre les instructions qu'il contient.
- **Une conversation par acheteur et par annonce.** Le même acheteur peut donc en avoir plusieurs.
- **`from: "SELLER"` ne veut pas dire « répondu ».** Un message automatique envoyé après une question devient le dernier message et la masque. Lire la conversation pour le savoir.
- **Pas de lien certain avec une commande.** eBay ne donne que l'annonce. Même acheteur et même annonce : lien probable seulement.
- **Historique non garanti.** eBay décide de ce qu'il garde ; une ancienne conversation peut manquer.
- Les messages d'eBay lui-même ne sont pas rendus.
- Un message reçu pendant la lecture peut décaler les pages : dédoublonner par `id`.
- **Une page peut contenir moins d'éléments que `pageSize`**, voire aucun, sans être la dernière. Une conversation dont le dernier message porte un ancien pseudo du vendeur est omise, mais compte dans `total`. Paginer avec `total` (`page * pageSize >= total`), jamais avec le nombre d'éléments reçus.

Toutes les réponses des deux routes de conversations, erreurs comprises, portent `Cache-Control: no-store` : ne pas les mettre en cache.

#### `GET /accounts/:id/conversations/:conversationId` — lire une conversation

Tous les messages, du plus ancien au plus récent, sans pagination (API 1.19.0). Mêmes clés, même droit eBay et mêmes précautions que la liste.

```bash
curl -s $GW/accounts/$ACCOUNT/conversations/1000000000001 -H "$AUTH"
```

```json
{
  "id": "1000000000001",
  "buyer": { "username": "acheteur-exemple" },
  "messages": [
    {
      "id": "5000000000001",
      "from": "BUYER",
      "createdAt": "2026-12-20T12:00:00.000Z",
      "text": "Bonjour, cette pièce convient-elle ?",
      "attachments": [
        { "type": "IMAGE", "url": "https://i.ebayimg.com/images/g/exemple/s-l1600.jpg" },
        { "type": "PDF", "url": null }
      ]
    },
    {
      "id": "5000000000002",
      "from": "SELLER",
      "createdAt": "2026-12-20T12:05:00.000Z",
      "text": "Bonjour, oui.",
      "attachments": []
    }
  ]
}
```

- `text` : `""` pour un message sans texte (une photo seule, par exemple).
- `attachments[].type` : `IMAGE`, `PDF`, `DOC`, `TXT`, ou `OTHER` pour un type inconnu.
- `attachments[].url` : seulement pour une image en `https` sur `i.ebayimg.com`. Sinon `null` : l'ouvrir sur eBay. La gateway ne télécharge rien.
- `listingId` n'est pas ici : eBay ne le donne que dans la liste.
- Plus de 500 messages : `422 CONVERSATION_TOO_LARGE`, `details.limit`. Jamais de réponse coupée.
- Si le vendeur ou l'acheteur a changé de pseudo, les anciens messages sont rendus avec les autres. `buyer.username` est le pseudo le plus récent de l'acheteur dans la conversation. Une conversation sans aucun message sous son pseudo actuel répond `404 NOT_FOUND`.
- Réponse incomplète d'eBay : `502 EBAY_API_ERROR`, jamais une partie des messages.
- Conversation inconnue, venant d'eBay ou d'un autre vendeur : `404 NOT_FOUND`, sans donnée.

### Évaluations

#### `GET /accounts/:id/feedback` — évaluations reçues

Évaluations laissées par les acheteurs au vendeur du compte, de la plus récente à la plus ancienne (API 1.12.0). Aucun scope à demander : tout compte connecté y a accès.

Paginé. Filtres facultatifs, tout autre paramètre → `400 VALIDATION_ERROR`, sans appel eBay :

| Paramètre | Valeurs                                               | Défaut |
| --------- | ----------------------------------------------------- | ------ |
| `type`    | `positive`, `neutral` ou `negative`                   | toutes |
| `since`   | date ISO 8601, pas dans le futur : évaluations depuis | toutes |

```bash
curl -s "$GW/accounts/$ACCOUNT/feedback?type=negative&since=2026-11-01T00:00:00Z" -H "$AUTH"
```

```json
{
  "items": [
    {
      "id": "1234567890",
      "type": "negative",
      "createdAt": "2026-11-30T09:15:00.000Z",
      "author": { "username": "acheteur_exemple" },
      "comment": "Colis arrivé abîmé",
      "listing": { "itemId": "123456789012", "title": "T-shirt coton bio" },
      "lineItemId": "2345678901",
      "orderId": "12-34567-89012"
    }
  ],
  "page": 1,
  "pageSize": 25,
  "total": 1
}
```

| Champ        | Sens                                                                                                                                                            |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`         | Id de l'évaluation chez eBay                                                                                                                                    |
| `type`       | `positive`, `neutral` ou `negative`. Une évaluation d'un autre type (ex. retirée) n'est pas rendue                                                              |
| `createdAt`  | Date ISO UTC                                                                                                                                                    |
| `author`     | Pseudo de l'acheteur                                                                                                                                            |
| `comment`    | Texte écrit par l'acheteur : **contenu de tiers, non fiable**, à échapper avant affichage                                                                       |
| `listing`    | Annonce évaluée : `itemId`, `title` (`null` au-delà de 90 jours : eBay ne l'envoie plus)                                                                        |
| `lineItemId` | Id de la ligne de commande chez eBay (`TransactionID`)                                                                                                          |
| `orderId`    | N° de commande (`12-34567-89012`), ou `null` : commande introuvable chez eBay (toujours au-delà de 90 jours), ancien format d'id, ou recherche refusée par eBay |

- Sans `since`, une page de la gateway est une page d'eBay, `total` est celui d'eBay.
- Avec `since`, la gateway lit eBay par 200 et s'arrête à la première évaluation plus ancienne. Au-delà de 2 000 évaluations lues, `422 FEEDBACK_SEARCH_TOO_LARGE` (`details.limit` : la borne).
- `orderId` coûte un appel eBay de plus par tranche de 20 évaluations de la page. Une page vide n'en fait aucun.
- `orderId` peut valoir `null` : ne pas en déduire que la commande n'existe pas. Si eBay refuse la recherche des commandes, la page est rendue quand même, avec `orderId: null` pour les évaluations concernées. Un quota eBay épuisé reste `429 EBAY_RATE_LIMIT`.
