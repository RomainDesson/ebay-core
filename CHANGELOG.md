# Changelog de l'API

Évolutions du contrat REST d'ebay-core ([src/http/openapi.json](src/http/openapi.json)). Guide client : [src/http/API.md](src/http/API.md).

## Politique de version

La version de l'API est `info.version` du contrat, en semver (`MAJEURE.MINEURE.CORRECTIF`). Elle est distincte de la version du paquet npm.

**Cassant → version majeure** :

- route ou champ retiré ou renommé ;
- type d'un champ ou d'un paramètre changé ;
- validation plus stricte (nouveau champ obligatoire, borne plus serrée, valeur refusée) ;
- code d'erreur ou status HTTP changé ;
- champ de réponse qui devient optionnel ou `null`.

**Non cassant → version mineure** :

- route ajoutée ;
- champ de réponse ajouté ;
- paramètre ou champ de corps facultatif ajouté ;
- nouveau code d'erreur ;
- validation assouplie.

**Correctif** : description ou exemple corrigé, sans changement de forme.

Engagement envers les clients :

- Un client doit ignorer les champs de réponse inconnus, et traiter un code d'erreur inconnu comme une erreur générique selon son status HTTP (voir [API.md, « Compatibilité »](src/http/API.md#compatibilité)). Avec ces deux règles, une version mineure ne casse aucun client.
- Un changement cassant n'arrive qu'avec une version majeure, annoncée ici.

Comment une version est publiée :

- Chaque merge d'une story dans `main` qui change le contrat monte `info.version` (constante `API_VERSION` de [src/http/openapi/index.ts](src/http/openapi/index.ts), puis `npm run openapi`).
- Il ajoute une entrée ci-dessous et pose un tag Git `api-vX.Y.Z` sur le commit de merge.
- Une story qui ne change pas le contrat ne monte pas la version.

Contrôle automatique : le job CI `contract` ([.github/workflows/ci.yml](.github/workflows/ci.yml)), sur les PR vers `main` seulement, compare `src/http/openapi.json` à celui de `main` avec [oasdiff](https://github.com/oasdiff/oasdiff) (`oasdiff breaking`, binaire à version et empreinte sha256 épinglées).

- Changement cassant (niveau `ERR`) sans montée de la version majeure : la PR échoue.
- Version majeure montée : les changements cassants passent, listés dans le log.
- `info.version` qui descend : la PR échoue.
- Pas encore de contrat sur `main` : rien à comparer, le job passe.
- Les avertissements (`WARN`, ex. nouveau status d'erreur) n'échouent pas : ils restent dans le log, à relire en revue.
- Seule exception aux erreurs : un nouveau code d'erreur. oasdiff le signale en erreur (`response-property-enum-value-added` sur la propriété `error/code`), alors que la politique le classe en mineur. Le job lance oasdiff en sortie JSON, et le filtre [scripts/lib/oasdiffBreaking.jq](scripts/lib/oasdiffBreaking.jq) écarte ces seules entrées, en les affichant dans le log. Une valeur ajoutée à un autre enum de réponse (statuts, `paymentStatus`…) bloque toujours.

Ce que l'outil ne voit pas (sens d'un champ, nouvelle règle métier sur une même forme) reste à juger en revue.

## Exploitation, sans changement du contrat

- **Limite de débit par clé à périmètres** : une entrée de `GATEWAY_SCOPED_KEYS` accepte un `rateLimitMax` facultatif (entier > 0, requêtes par fenêtre `RATE_LIMIT_WINDOW_MS`). Absent : `RATE_LIMIT_MAX`, comme avant. La clé principale et la clé en lecture seule ne changent pas. La version de l'API ne monte pas : ni route, ni corps, ni réponse ne changent (toujours `429 RATE_LIMITED` au-delà de la limite). Réglage : [OPERATIONS.md](OPERATIONS.md).
- **Périmètre `listings:write` pour les clés à périmètres** : une entrée de `GATEWAY_SCOPED_KEYS` peut recevoir `listings:write`. Il n'ouvre que `PATCH /accounts/{id}/listings/{itemId}` et `PATCH /accounts/{id}/listings/{itemId}/variations/{sku}` (prix et quantité). Fin d'annonce, expédition et routes de comptes restent fermées à ce périmètre (`403 API_KEY_SCOPE_MISSING`). La version de l'API ne monte pas : ni route, ni corps, ni réponse ne changent. À donner avec `read`, pour relire l'annonce après une erreur d'écriture. Réglage : [OPERATIONS.md](OPERATIONS.md) ; routes : [API.md](src/http/API.md).
- **Deux autorisations eBay de plus** : la connexion d'un compte demande aussi `sell.listing` et `sell.account.readonly`. `POST /accounts/{id}/listings/validate` (1.15.0) est la première route à les exiger. Les comptes déjà connectés passent à `reconnectRequired: true` et continuent de fonctionner. Pour les accorder : `POST /accounts/{id}/reauth`, une fois par compte. La version de l'API ne monte pas : ni route, ni corps, ni réponse ne changent. Procédure : [OPERATIONS.md](OPERATIONS.md#ajout-de-scopes-ebay--reconnexion-des-comptes).

## 1.19.0

Ajout, non cassant.

- **Écrire à l'acheteur d'une commande** : `POST /accounts/{id}/messages`, corps `{ orderId, text }`, répond `{ "status": "SENT" }`. Le destinataire est l'acheteur de la commande : le pseudo ne se donne pas. Texte de 1 à 2 000 caractères, sans lien, e-mail ni HTML.
- **`Idempotency-Key` obligatoire** sur cette route, la première dans ce cas. Un message n'est jamais renvoyé par la gateway.
- **Deux codes d'erreur** : `422 MESSAGE_CONTENT_REJECTED` (rien n'est parti) et `502 MESSAGE_DELIVERY_UNKNOWN` (le message est peut-être parti, ne pas renvoyer). `EBAY_SCOPE_MISSING` peut aussi sortir ici.
- **Périmètre de clé `messages:send`** : il n'ouvre que cette route. Réglage : [OPERATIONS.md](OPERATIONS.md).

Règles et relances : [API.md, « Messages »](src/http/API.md#messages).

## 1.18.0

Ajout, non cassant.

- **Lister les conversations avec les acheteurs** : `GET /accounts/{id}/conversations`, paginé (`pageSize` 50 au plus), filtre `since`. Chaque conversation porte l'autre membre, l'annonce et le dernier message (auteur, date, extrait).
- **Lire une conversation** : `GET /accounts/{id}/conversations/{conversationId}`, tous les messages du plus ancien au plus récent, avec les photos hébergées par eBay.
- **Périmètre de clé `messages:read`** : il n'ouvre que ces deux routes. Le périmètre `read` et la clé en lecture seule ne les ouvrent pas (`403 API_KEY_SCOPE_MISSING`). Leurs autres lectures ne changent pas. Réglage : [OPERATIONS.md](OPERATIONS.md).
- **Code d'erreur** `422 CONVERSATION_TOO_LARGE` : plus de 500 messages. `EBAY_SCOPE_MISSING` peut aussi sortir sur ces routes.

Limites et précautions (texte non fiable) : [API.md, « Messages »](src/http/API.md#messages).

## 1.17.0

Ajout, non cassant.

- **Commandes modifiées depuis une date** : `GET /accounts/{id}/orders` accepte `modifiedSince` (ISO 8601, pas dans le futur, 90 jours en arrière au plus). `since` porte sur la date de création ; `modifiedSince` porte sur la dernière modification et retrouve une commande ancienne expédiée récemment. Compatible avec `status` et `include=details` ; avec `since` → `400 VALIDATION_ERROR`. Sans `modifiedSince`, rien ne change. Une commande revient aussi pour d'autres raisons que son expédition. Règles de lecture : [API.md, « Commandes modifiées »](src/http/API.md#commandes-modifiées).

## 1.16.0

Ajout, non cassant.

- **Remises d'une commande** : le détail (`GET /accounts/{id}/orders/{orderId}`) et la liste en `include=details` ajoutent `priceDiscount` et `deliveryDiscount` (montants positifs, `"0.00"` sans remise) et, par ligne, `discountedLineTotal` (après remise, égal à `lineTotal` sans remise). Le client retrouve ainsi `total` au centime. `lineTotal` et `deliveryCost` gardent leur sens. La liste sans `include` et la réponse de l'envoi du suivi ne changent pas. Calcul : [API.md, « Remises et total »](src/http/API.md#remises-et-total).

## 1.15.0

Ajout, non cassant.

- **Contrôle d'une annonce avant création** : `POST /accounts/{id}/listings/validate` fait contrôler par eBay une annonce à prix fixe, construite depuis une annonce active (`source`) avec un nouveau titre, un nouveau prix et une nouvelle quantité. Rien n'est créé ni publié. Réponse 200 : `valid`, `errors`, `warnings`, `fees` (estimations) et `omitted`. Un refus d'eBay est une réponse 200 avec `valid: false`. `valid: true` ne garantit pas une publication future. Demande jamais rejouée ; `Idempotency-Key` sans effet. Le compte `{id}` doit avoir `sell.listing` et `sell.account.readonly` (`reconnectRequired: false`). Règles : [API.md](src/http/API.md#post-accountsidlistingsvalidate--contrôler-une-annonce-avant-création).
- **Nouveaux codes d'erreur** : `EBAY_SCOPE_MISSING`, `BUSINESS_POLICY_NOT_FOUND` et `LISTING_NOT_SUPPORTED` (409), `LISTING_UNEXPECTEDLY_CREATED` (502). Sur cette route, `details.account` (`source` ou `target`) désigne le compte concerné.
- **Périmètre `listings:validate` pour les clés à périmètres** : n'ouvre que cette route. `listings:write` ne l'ouvre pas, la clé en lecture seule non plus.

## 1.14.0

Ajout, non cassant.

- **Lecture complète d'une annonce** : `GET /accounts/{id}/listings/{itemId}?include=details` ajoute un bloc `details` : `photos` (toutes), `category`, `condition`, `vatPercent`, `policies` (paiement, expédition, retours), `location`, `manufacturer` (GPSR), `dispatchDays`, `format` et `duration`. Un champ facultatif qu'eBay n'envoie pas vaut `null` (`[]` pour `photos`). `include` accepte désormais `compatibilities`, `details` ou les deux séparés par une virgule, dans n'importe quel ordre ; un doublon, une valeur vide ou inconnue → `400 VALIDATION_ERROR`. Sans `details`, la réponse ne change pas ; la liste et les réponses des écritures non plus. Règles : [API.md, « Annonces »](src/http/API.md#annonces).

## 1.13.0

Reconnexion sans coupure, non cassant : aucune forme ne change.

- **`POST /accounts/{id}/reauth` ne coupe plus un compte `CONNECTED`** à qui il manque un scope : il donne l'`authUrl` sans changer le statut. Le compte sert ses appels pendant le parcours, et après un refus ou un abandon. Avant, il passait tout de suite en `NEEDS_REAUTH`.
- **Suivre la fin du parcours** : le statut de ce compte est `CONNECTED` avant comme après. Regarder `reconnectRequired`, qui repasse à `false`.
- Même vendeur exigé (`EBAY_ACCOUNT_MISMATCH` sinon). Un compte qui a tous ses scopes répond toujours `ACCOUNT_ALREADY_CONNECTED`, lien déjà utilisé compris. Rien ne change pour un compte `PENDING` ou `NEEDS_REAUTH`. Règles : [API.md, « Scopes »](src/http/API.md#scopes).

## 1.12.2

Correctif, contrat inchangé hors version.

- **Photo principale des annonces** : `imageUrl` valait toujours `null` dans le détail d'une annonce, dans la liste `status=ended` et dans les réponses des écritures, même avec des photos. Il donne désormais la première photo de l'annonce ; `null` seulement sans photo. La liste des annonces actives ne change pas.

## 1.12.1

Correctif.

- **Filtre `status=shipped` des commandes** : `GET /accounts/{id}/orders?status=shipped` répondait `502 EBAY_API_ERROR` (eBay refusait le filtre envoyé). Il répond de nouveau, et inclut désormais les commandes partiellement expédiées, aussi présentes dans `status=to_ship`. Règles : [API.md, « Commandes »](src/http/API.md#commandes).

## 1.12.0

Ajout, non cassant.

- **Suivi dans le détail de commande** : `GET /accounts/{id}/orders/{orderId}` a désormais `shipments`, un tableau de `{ carrier, trackingNumber, shippedAt }` (transporteur, numéro de suivi, date ISO UTC ; chacun `null` quand eBay ne le donne pas), un par envoi, dans l'ordre d'eBay. `[]` si rien n'est expédié. Lu dans le même appel eBay que `shippedAt`, qui ne change pas. La liste (même en `include=details`) et la réponse de `POST /accounts/{id}/orders/{orderId}/shipping` ne changent pas. Règles : [API.md, « Commandes »](src/http/API.md#commandes).
- **Évaluations reçues** : nouvelle route `GET /accounts/{id}/feedback`, paginée, filtres facultatifs `type` (`positive`, `neutral`, `negative`) et `since` (date ISO 8601, pas dans le futur). Chaque entrée : `id`, `type`, `createdAt`, `author.username`, `comment` (contenu de tiers, non fiable), `listing { itemId, title }`, `lineItemId` et `orderId` (ou `null`). Aucun scope à demander. Nouveau code `422 FEEDBACK_SEARCH_TOO_LARGE` sur cette route, avec `since` au-delà de 2 000 évaluations lues (`details.limit`). Règles : [API.md, « Évaluations »](src/http/API.md#évaluations).

## 1.11.1

Correctif, contrat inchangé hors version.

- **Description du détail d'annonce** : `GET /accounts/{id}/listings/{itemId}` rendait toujours `description: null`. eBay n'envoie la description qu'avec `DetailLevel=ItemReturnDescription`, désormais demandé par la gateway.

## 1.11.0

Ajouts, non cassants.

- **Contenu du détail d'annonce** : `GET /accounts/{id}/listings/{itemId}` ajoute `description` (HTML du vendeur, décodé par la gateway, `null` sans description ; **non fiable, à nettoyer avant affichage**) et `specifics` (caractéristiques `{ name, values }`, référence fabricant comprise). Avec `include=compatibilities`, il ajoute aussi `compatibilities` (`{ attributes, notes }`, liste entière). Une autre valeur de `include`, un `include` vide ou un paramètre inconnu → `400 VALIDATION_ERROR`. La liste et les réponses des écritures ne changent pas. Règles : [API.md, « Annonces »](src/http/API.md#annonces).

## 1.10.0

Ajout, non cassant.

- **Nouveaux scopes eBay, une seule reconnexion** : la gateway demande désormais aussi les scopes des domaines à venir (statistiques, finances, messages, retours, réclamations, annulations, litiges de paiement, abonnements aux notifications, évaluations). Aucune nouvelle route : les comptes pas encore reconnectés gardent toutes les routes existantes.
- **`reconnectRequired`** : chaque compte (`GET /accounts`, `GET /accounts/{id}`, réponses de `POST /accounts` et `PATCH /accounts/{id}`) a un booléen `reconnectRequired`, `true` quand il est `CONNECTED` sans tous les scopes de la gateway. Le reconnecter : `POST /accounts/{id}/reauth`. La liste des scopes reste privée. Règles : [API.md, « Scopes »](src/http/API.md#scopes).

## 1.9.1

Correctif, sans changement de forme.

- **Montants convertis par eBay** : un remboursement payé dans une autre devise que la commande (acheteur étranger) faisait échouer la commande en `502 EBAY_API_ERROR`, et avec elle toute la page de `GET /accounts/{id}/orders?include=details`. Il est désormais exposé dans la devise de `total`, avec la valeur qu'eBay donne dans cette devise (jamais un taux calculé par la gateway), et compte dans `refundedTotal`. Même conversion pour les lignes, les frais de port et les taxes quand eBay donne une valeur dans la devise de `total` ; sinon ils restent tels qu'eBay les envoie, comme avant. Seul un remboursement sans valeur dans la devise de `total` reste `502 EBAY_API_ERROR`. Règles : [API.md, « Commandes »](src/http/API.md#commandes).

## 1.9.0

Ajouts, non cassants.

- **Commandes avec détails dans la liste** : `GET /accounts/{id}/orders?include=details` rend chaque commande au format de `GET /accounts/{id}/orders/{orderId}` (acheteur, adresses, frais, dates, taxes, remboursements), en un seul appel eBay par page au lieu d'un détail par commande. `shippedAt` y vaut toujours `null` (lire le détail pour cette date). Sans `include`, la liste ne change pas. Une autre valeur de `include` → `400 VALIDATION_ERROR`. Dans le contrat, les champs du détail sont des propriétés facultatives des éléments de la liste. Règles : [API.md, « Commandes »](src/http/API.md#commandes).
- **Variations dans la liste des annonces** : chaque annonce de `GET /accounts/{id}/listings` (actives, terminées, recherche) a désormais `variations`, au même format que le détail (`sku`, `attributes`, `price`, quantités ; `[]` pour une annonce simple). Plus besoin de lire le détail de chaque annonce à variations. Aucun appel eBay en plus. Règles : [API.md, « Annonces »](src/http/API.md#annonces).

## 1.8.0

Ajout, non cassant.

- **SKU de l'annonce** : chaque annonce a un champ `sku` (chaîne, ou `null` sans SKU), dans `GET /accounts/{id}/listings`, `GET /accounts/{id}/listings/{itemId}` et les réponses des écritures d'annonce qui relisent le détail. Annonce à variations : SKU de l'annonce elle-même s'il existe, sinon `null` ; ceux des variations restent dans `variations[].sku`. Règles : [API.md, « Annonces »](src/http/API.md#annonces).

## 1.7.0

Ajouts, non cassants.

- **Clés à périmètres** : l'exploitant peut donner à un client une clé qui n'ouvre que certains périmètres : `read` (`GET`, `HEAD`) et `accounts:connect` (`POST /accounts`, `POST /accounts/{id}/reauth`). Hors périmètre : `403 API_KEY_SCOPE_MISSING`, `details.requiredScope` = périmètre manquant ou `null`. La clé principale et la clé en lecture seule ne changent pas. Règles : [API.md, « Clés à périmètres »](src/http/API.md#clés-à-périmètres).
- **URL de retour** : `POST /accounts` et `POST /accounts/{id}/reauth` acceptent un `returnUrl` facultatif, à choisir parmi les URL déclarées par l'exploitant (sinon `400 VALIDATION_ERROR`, rien n'est créé). Le callback OAuth redirige alors le navigateur (`303`) vers cette URL avec `accountId`, `result` (`connected` ou `error`) et, en erreur, `code`. Sans `returnUrl`, rien ne change. Règles : [API.md, « URL de retour »](src/http/API.md#url-de-retour).
- `POST /accounts/{id}/reauth` accepte désormais un corps JSON facultatif (`{ "returnUrl"? }`), donc les erreurs de corps (`INVALID_JSON`, `VALIDATION_ERROR`…).

## 1.6.2

Correction, sans changement de forme.

- Écritures (`PATCH` d'annonce et de variation, fin d'annonce, envoi du suivi), avec ou sans `Idempotency-Key` : une erreur survenue après une écriture acceptée par eBay (à la relecture de la réponse) sort désormais en `502 EBAY_API_ERROR`, statut inconnu. Avant, le code de la relecture remontait tel quel (ex. `404 NOT_FOUND`) et pouvait faire croire à un refus avant écriture. Les erreurs avant l'écriture gardent leur code. Règles : [API.md, « Écritures »](src/http/API.md#écritures).

## 1.6.1

Durcissement de la validation des routes d'écriture, sans changement de forme.

- Routes d'écriture (`POST`, `PATCH`, `DELETE`) : un chemin terminé par `/` répond `404 NOT_FOUND`, sans appel eBay. Les lectures ne changent pas.
- `PATCH /accounts/{id}/listings/{itemId}/variations/{sku}` : SKU validé plus strictement (quelques valeurs réservées refusées en `404 NOT_FOUND`, comme un identifiant mal formé).

## 1.6.0

Ajout, avec un changement de comportement par défaut.

- `GET /accounts/{id}/listings?status=ended` : paramètre facultatif `endedSince` (date ISO 8601 UTC, pas dans le futur, au plus 90 jours en arrière), accepté seulement avec `status=ended`. Les annonces rendues sont celles terminées depuis cette date.
- **Changement de comportement** : sans `endedSince`, `status=ended` rend les annonces terminées des **30** derniers jours, et non plus des 90 derniers. Pour revenir au plus près de l'ancien comportement, passer `endedSince` = maintenant − 89 jours (maintenant − 90 jours arrive déjà au-delà de la limite quand la requête est lue, et serait refusé). Motif : une recherche (`q`) sur 90 jours dépassait la borne de 1 000 annonces sur un gros compte.
- `422 LISTING_SEARCH_TOO_LARGE` sur une recherche des terminées : le message suggère un `endedSince` plus récent. `details` ne change pas.

## 1.5.1

Corrections, sans changement de forme.

- `GET /accounts/{id}/listings?status=ended` : les descriptions HTML renvoyées par eBay ne font plus échouer la lecture (`500 INTERNAL_ERROR`). Une réponse eBay illisible donne désormais `502 EBAY_API_ERROR`, sur toutes les routes d'annonces.
- `GET /accounts/{id}/listings` (liste et recherche) : une annonce simple sans quantité totale chez eBay est lue avec sa quantité disponible, au lieu de faire échouer toute la page en `502 EBAY_API_ERROR`. Les autres anomalies de quantité donnent toujours `502 EBAY_API_ERROR`, avec le n° de l'annonce dans le message.

## 1.5.0

Ajout non cassant.

- `GET /accounts/{id}/listings` : `status` accepte aussi `ended` (annonces terminées depuis moins de 90 jours, vendues ou non) et un paramètre facultatif `q` cherche par titre (contient, sans casse) ou par SKU exact, variations comprises. Avec `q`, la gateway lit toutes les pages chez eBay et `total` compte les annonces trouvées. Sans paramètre, rien ne change. Règles et coût : [API.md, « Annonces »](src/http/API.md#get-accountsidlistings--annonces-actives-ou-terminées-recherche).
- Nouveau code `422 LISTING_SEARCH_TOO_LARGE` sur cette route : la recherche dépasserait la borne de la gateway (`details.limit` : 25 000 annonces actives, plafond d'eBay, ou 1 000 annonces terminées, soit 10 pages eBay de 100).

## 1.4.0

Ajout non cassant.

- En-tête facultatif `Idempotency-Key` sur `PATCH /accounts/{id}/listings/{itemId}`, `PATCH /accounts/{id}/listings/{itemId}/variations/{sku}` et `POST /accounts/{id}/orders/{orderId}/shipping` : même clé, même route et même corps dans les 24 h → une seule écriture eBay ; une relance après succès rend la ressource relue. Sans en-tête, rien ne change.
- Nouveaux codes sur ces trois opérations : `422 IDEMPOTENCY_KEY_REUSED` (clé déjà utilisée pour une autre route ou un autre corps) et `409 IDEMPOTENCY_IN_PROGRESS` (première requête en cours, ou à l'issue inconnue). Règles : [API.md, « Clé d'idempotence »](src/http/API.md#clé-didempotence-idempotency-key).

## 1.3.0

Ajout non cassant.

- Détail d'une commande (`GET /accounts/{id}/orders/{orderId}`) : nouveaux champs `refunds` (remboursements eBay de la commande : `amount`, `date`, `status` parmi `PENDING`, `REFUNDED`, `FAILED` ; `[]` sans remboursement) et `refundedTotal` (somme des remboursements `REFUNDED`, `"0.00"` sans remboursement), pour émettre un avoir total ou partiel. La liste et la réponse de l'envoi du suivi ne changent pas.

## 1.2.0

Ajout non cassant.

- Commandes : nouveau champ obligatoire `paymentStatus` (`PAID`, `PENDING`, `FAILED`, `PARTIALLY_REFUNDED`, `FULLY_REFUNDED`), statut de paiement eBay recopié tel quel. Présent dans la liste (`GET /accounts/{id}/orders`), le détail (`GET /accounts/{id}/orders/{orderId}`) et la réponse de `POST /accounts/{id}/orders/{orderId}/shipping`. Une commande remboursée garde son `status` d'expédition : seul `paymentStatus` le signale.

## 1.1.1

Corrections.

- Détail d'une commande (`GET /accounts/{id}/orders/{orderId}`) et envoi du suivi (`POST /accounts/{id}/orders/{orderId}/shipping`) : une commande inconnue répond `404 NOT_FOUND`, comme le contrat le déclare, et non plus `502 EBAY_API_ERROR`. eBay production répond à une commande inconnue par une erreur 400 (32100) et non par un 404.

## 1.1.0

Ajouts non cassants.

- Clé en lecture seule : toute opération authentifiée qui n'est pas un `GET` peut répondre `403 API_KEY_READ_ONLY` (nouveau code), quand le client utilise la clé en lecture seule.
- Détail d'une commande : `GET /accounts/{id}/orders/{orderId}` ajoute les champs de facturation : `buyer.email` (adresse relais d'eBay), `buyer.fullName`, `buyer.address` (adresse d'inscription eBay de l'acheteur, pays de l'acheteur pour la TVA), `deliveryCost`, `paidAt`, `shippedAt`, `shippingService` et, par ligne, `deliveryCost` et `ebayCollectedTaxes`. La liste des commandes et la réponse de `POST /accounts/{id}/orders/{orderId}/shipping` ne changent pas.

## 1.0.0

Premier contrat publié : comptes et connexion OAuth, identité du vendeur, annonces (liste, détail, prix et quantité, variations, fin d'annonce), commandes (liste, détail, envoi du suivi). Le corps de `POST /accounts/{id}/listings/{itemId}/end` est facultatif. Les lectures d'annonces (`GET /accounts/{id}/listings` et `GET /accounts/{id}/listings/{itemId}`, servies par la Trading API) déclarent `422 EBAY_REQUEST_REJECTED`, comme les écritures sur les annonces.
