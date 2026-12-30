# Journal des décisions

Une entrée par décision déjà prise : contexte, choix, pourquoi. Les sources sont `PLAN.md`, `OPERATIONS.md`, les issues et les PR. Pour la vue d'ensemble, voir [ARCHITECTURE.md](ARCHITECTURE.md).

Ajouter une entrée quand une décision est prise. Ne jamais réécrire une entrée : si une décision change, en ajouter une nouvelle qui remplace l'ancienne.

## Sommaire

1. [Une écriture eBay n'est jamais rejouée](#1-une-écriture-ebay-nest-jamais-rejouée)
2. [Les écritures de fin de refresh sont conditionnelles](#2-les-écritures-de-fin-de-refresh-sont-conditionnelles)
3. [L'appartenance est contrôlée par la gateway](#3-lappartenance-est-contrôlée-par-la-gateway)
4. [Un compte = un vendeur eBay](#4-un-compte--un-vendeur-ebay)
5. [Les réponses passent par une liste blanche](#5-les-réponses-passent-par-une-liste-blanche)
6. [Une seule instance par environnement](#6-une-seule-instance-par-environnement)
7. [Les tokens sont lus à chaque appel](#7-les-tokens-sont-lus-à-chaque-appel)
8. [Refresh token chiffré, access token en clair](#8-refresh-token-chiffré-access-token-en-clair)
9. [Le refresh est fait par la gateway, pas par ebay-api](#9-le-refresh-est-fait-par-la-gateway-pas-par-ebay-api)
10. [401 est réservé à la clé de la gateway](#10-401-est-réservé-à-la-clé-de-la-gateway)
11. [Codes d'erreur stables, status HTTP dans une seule table](#11-codes-derreur-stables-status-http-dans-une-seule-table)
12. [Une instance = un environnement eBay](#12-une-instance--un-environnement-ebay)
13. [Périmètre d'écriture limité, sans dry-run](#13-périmètre-décriture-limité-sans-dry-run)
14. [Hébergement : VPS dans l'UE, pas de Railway](#14-hébergement--vps-dans-lue-pas-de-railway)
15. [Circuit Git par stories](#15-circuit-git-par-stories)
16. [Le contrat OpenAPI est généré depuis zod](#16-le-contrat-openapi-est-généré-depuis-zod)
17. [Le serveur MCP est un projet séparé, client de l'API REST](#17-le-serveur-mcp-est-un-projet-séparé-client-de-lapi-rest)
18. [Sauvegardes chiffrées hors serveur, sur une Storage Box](#18-sauvegardes-chiffrées-hors-serveur-sur-une-storage-box)
19. [Le VPS lance l'image par son digest](#19-le-vps-lance-limage-par-son-digest)
20. [Clé d'API en lecture seule pour une app hébergée chez un tiers](#20-clé-dapi-en-lecture-seule-pour-une-app-hébergée-chez-un-tiers)
21. [Le détail d'une commande expose l'e-mail relais et l'adresse de l'acheteur](#21-le-détail-dune-commande-expose-le-mail-relais-et-ladresse-de-lacheteur)
22. [L'API de production est joignable depuis Internet](#22-lapi-de-production-est-joignable-depuis-internet)
23. [Un compte connecté se reconnecte sans coupure](#23-un-compte-connecté-se-reconnecte-sans-coupure)
24. [Contrôle d'une annonce avant création, sans publication](#24-contrôle-dune-annonce-avant-création-sans-publication)
25. [Lire les messages privés derrière un périmètre à part](#25-lire-les-messages-privés-derrière-un-périmètre-à-part)
26. [Écrire à l'acheteur d'une commande, au plus une fois](#26-écrire-à-lacheteur-dune-commande-au-plus-une-fois)

---

## 1. Une écriture eBay n'est jamais rejouée

- **Contexte** : sur un 401 eBay, `withAccount` rafraîchit le token et rejoue l'appel une fois. Pour une écriture, eBay a pu l'appliquer avant de répondre. `createShippingFulfillment`, par exemple, n'est pas idempotent : un second appel crée un second envoi.
- **Choix** : une écriture se déclare (`withAccount(id, call, { write: true })`). Sur un 401, le refresh forcé a lieu, puis `EBAY_AUTH_EXPIRED` (502) remonte. Pas de rejeu non plus après un timeout ou un 5xx. C'est le client qui relance.
- **Pourquoi** : la gateway ne sait pas si l'écriture a eu lieu ; le client, lui, peut relire (`GET`) avant de relancer. Une fin d'annonce déjà terminée répond 200 sans écrire, pour qu'une relance soit sans risque.
- **Source** : PLAN.md (phase 5), PR #46 (2026-12-05), #30.

## 2. Les écritures de fin de refresh sont conditionnelles

- **Contexte** : un refresh dure le temps d'un appel eBay. Pendant ce temps, le compte peut être reconnecté ou supprimé. Une écriture aveugle écraserait les nouveaux tokens par les anciens, ou passerait un compte reconnecté en `NEEDS_REAUTH`.
- **Choix** : `TokenStore.replace(id, accessTokenLu, tokens)` et `AccountStore.markNeedsReauth(id, accessTokenLu?)` n'écrivent que si l'état n'a pas changé. Le filtre est dans la même écriture (`updateMany`), jamais lire puis écrire. Le marqueur est l'access token stocké, qui change à chaque refresh et à chaque connexion. Écriture refusée : on relit l'état.
- **Pourquoi** : une reconnexion doit toujours gagner sur un refresh. Le marqueur existait déjà : aucune migration.
- **Source** : issue #5, PR #18 (2026-12-04).

## 3. L'appartenance est contrôlée par la gateway

- **Contexte** : un `itemId` ou un `orderId` arrive du client. Rien ne garantit qu'il appartient au vendeur du compte appelé.
- **Choix** : chaque lecture compare le vendeur de la ressource (`Seller.UserID` pour Trading, `sellerId` pour Fulfillment) au `username` du compte, relu en direct dans le même `withAccount`, casse ignorée. Autre vendeur → `NOT_FOUND`, sans aucune donnée. Une liste de commandes contenant une commande d'un autre vendeur est rejetée en entier (`EBAY_API_ERROR`). Toute écriture est précédée de cette lecture.
- **Pourquoi** : Trading `GetItem` rend aussi les annonces publiques des autres vendeurs. Pour les commandes, eBay filtre déjà par token : le contrôle détecte une anomalie au lieu de la laisser passer. Trading et Fulfillment nomment le vendeur par son pseudo, pas par `ebayUserId` : d'où la relecture du pseudo. Filtrer la liste fausserait `total`.
- **Source** : PR #19 (annonces), issue #48 et PR #54 (commandes), 2026-12-05.

## 4. Un compte = un vendeur eBay

- **Contexte** : un compte `NEEDS_REAUTH` se reconnecte par OAuth. Rien n'empêche le vendeur de se connecter avec un autre compte eBay.
- **Choix** : `connect` n'accepte que `PENDING`, ou `NEEDS_REAUTH` avec le même `ebayUserId` (ou aucun connu), contrôlé dans le filtre de l'écriture. Autre vendeur → `EBAY_ACCOUNT_MISMATCH`. `ebayUserId` est unique en base : un vendeur déjà rattaché → `EBAY_ACCOUNT_ALREADY_LINKED`. Rien n'est écrit dans ces cas. L'URL d'autorisation force l'écran de connexion eBay (`prompt=login`).
- **Pourquoi** : un compte qui change de vendeur en silence mélangerait les annonces et commandes de deux vendeurs sous le même id.
- **Source** : p2-02, migration `unique_ebay_user_id` (2026-12-04).

## 5. Les réponses passent par une liste blanche

- **Contexte** : les réponses eBay contiennent des données qu'on ne veut pas exposer (téléphone et e-mail de l'acheteur…). Les objets internes contiennent des secrets (tokens, scopes).
- **Choix** : chaque réponse est construite champ par champ dans un type maison (`AccountSummary`, `SellerIdentity`, `Listing`, `Order`…). Jamais le JSON brut d'eBay. Les données eBay sont validées à la lecture : champ obligatoire absent → `EBAY_API_ERROR`. `noSecretLeak.test.ts` vérifie chaque route, corps et en-têtes.
- **Pourquoi** : un champ ajouté par eBay ou un champ interne ne fuit pas par défaut. Le format reste stable pour les clients.
- **Source** : p3-03 (2026-12-04), PLAN.md (phase 4).

## 6. Une seule instance par environnement

- **Contexte** : le verrou de refresh et les compteurs de rate limit sont en mémoire.
- **Choix** : une seule instance de la gateway par environnement eBay (décision 12), chacune avec sa base. Pas de réplicas, pas de déploiement bleu/vert qui chevauche.
- **Pourquoi** : deux instances pourraient rafraîchir le même compte en même temps ; eBay invaliderait l'ancien refresh token et le compte passerait en `NEEDS_REAUTH`. Les limites de débit seraient aussi multipliées.
- **Source** : OPERATIONS.md (« Une seule instance par environnement »), #34, #95.

## 7. Les tokens sont lus à chaque appel

- **Contexte** : il faut un client `ebay-api` par compte, avec ses tokens.
- **Choix** : les tokens sont lus dans le `TokenStore` à chaque appel (`withAccount`), jamais au démarrage. Le client `ebay-api` est recréé à chaque fois, sans cache.
- **Pourquoi** : un compte aux tokens illisibles ne bloque ni le démarrage ni les autres comptes. Rien n'est à invalider à la reconnexion. Le seul état en mémoire reste le verrou.
- **Source** : p2-03 (2026-12-04).

## 8. Refresh token chiffré, access token en clair

- **Contexte** : un refresh token eBay donne accès au compte pendant ~18 mois. Un access token vit ~2 h.
- **Choix** : le refresh token est chiffré (AES-256-GCM, `TOKEN_ENCRYPTION_KEY`) avec l'`accountId` en donnée authentifiée. L'access token est stocké en clair.
- **Pourquoi** : une copie de la base sans la clé est inutilisable, et un token ne peut pas être déplacé d'un compte à un autre. L'access token expire vite et sert de marqueur aux écritures conditionnelles (décision 2).
- **Source** : PLAN.md (choix techniques), OPERATIONS.md (« Stockage des tokens »).

## 9. Le refresh est fait par la gateway, pas par ebay-api

- **Contexte** : `ebay-api` sait rafraîchir les tokens tout seul.
- **Choix** : `autoRefreshToken: false`. La gateway rafraîchit 5 min avant l'échéance, sous un verrou par compte, et sauve les nouveaux tokens avant de s'en servir.
- **Pourquoi** : la lib ne connaît ni le verrou, ni le stockage, ni les écritures conditionnelles.
- **Source** : PLAN.md (choix techniques).

## 10. 401 est réservé à la clé de la gateway

- **Contexte** : les erreurs d'autorisation eBay (`EBAY_AUTH_REQUIRED`, `EBAY_AUTH_EXPIRED`) étaient d'abord en 401, comme le refus de la clé de la gateway. Un client MCP lit un 401 comme « démarrer l'authentification ».
- **Choix** : 401 = clé de la gateway seulement (`UNAUTHORIZED`). Compte à reconnecter → `EBAY_AUTH_REQUIRED` (409). Token refusé par eBay après refresh → `EBAY_AUTH_EXPIRED` (502).
- **Pourquoi** : le client doit savoir s'il doit changer sa clé ou reconnecter un compte.
- **Source** : p1-06.

## 11. Codes d'erreur stables, status HTTP dans une seule table

- **Contexte** : le status HTTP était choisi à chaque `throw`.
- **Choix** : `AppError` porte un code stable, sans status. La table `HTTP_STATUS_BY_CODE` (dans `http/`) est la seule correspondance. Seul le middleware d'erreurs fixe un status (vérifié par `architecture.test.ts`).
- **Pourquoi** : les services restent indépendants du transport, et les codes forment un contrat stable pour les clients.
- **Source** : p1-06.

## 12. Une instance = un environnement eBay

- **Contexte** : eBay a deux environnements, sandbox et production.
- **Choix** : une instance sert un seul environnement (`EBAY_SANDBOX`). Les comptes n'ont pas de champ d'environnement. Le marketplace, lui, est par compte (`EBAY_MARKETPLACE_ID` par défaut). Production et sandbox sont donc deux instances, avec chacune sa base (et son rôle Postgres), ses secrets et son callback.
- **Pourquoi** : les identifiants d'application eBay sont propres à chaque environnement. La sandbox reste allumée pour développer le client MCP.
- **Source** : PLAN.md, `prisma/schema.prisma`, #38, #95.

## 13. Périmètre d'écriture limité, sans dry-run

- **Contexte** : la phase 5 ouvre les écritures eBay.
- **Choix** : prix et quantité d'une annonce, fin d'annonce, numéro de suivi d'une commande. Rien d'autre. Pas de mode dry-run. Annonces à prix fixe seulement. Pas de liste fermée de transporteurs : eBay valide le code lui-même.
- **Pourquoi** : couvrir les besoins réels avec le moins de surface d'écriture possible. Une liste de transporteurs maison serait à maintenir et refuserait des codes valides.
- **Source** : PLAN.md (phase 5), PR #60.

## 14. Hébergement : VPS dans l'UE, pas de Railway

- **Contexte** : il fallait choisir où héberger la gateway et sa base.
- **Choix** : un VPS Hetzner dans l'UE (1 vCPU, 1 Go de RAM), Docker Compose. Deux instances sur le même VPS, sandbox et production, sur la même image, avec un seul Postgres (une base et un rôle par instance) et un budget mémoire fixe (OPERATIONS.md, « Mémoire »). Accès par Tailscale : seuls les deux callbacks OAuth sont publics (Funnel sur 443 et 10000). Railway est exclu.
- **Pourquoi** : peu coûteux, dans l'UE (des données d'acheteurs, dont des adresses, passent par la gateway), compatible avec l'instance unique par environnement. Romain a choisi de garder l'offre à 1 Go pour les deux instances. Railway a été écarté par Romain et retiré du code (p2-05).
- **Source** : issue #34 (décision du 2026-12-05), #36, #95 (décision du 2026-12-08), OPERATIONS.md.

## 15. Circuit Git par stories

- **Contexte** : chaque merge dans `main` publie l'image et la déploie sur le VPS.
- **Choix** : une branche `story/<nom>` par étape. Chaque sous-tâche a sa branche et sa PR vers la story. Une seule PR story → `main`, qui est la release. Les correctifs urgents passent par `hotfix/…`. On merge `main` dans les stories, jamais de rebase.
- **Pourquoi** : ne livrer qu'un ensemble cohérent, relu et testé, et non une release par petite tâche.
- **Source** : PR #83 (2026-12-07), CLAUDE.md (« Workflow Git »).

## 16. Le contrat OpenAPI est généré depuis zod

- **Contexte** : le serveur MCP externe (décision 17) a besoin d'un contrat lisible par une machine, qui ne diverge pas du code.
- **Choix** : `src/http/openapi.json` (OpenAPI 3.1) est généré par `npm run openapi` à partir des schémas zod existants. Un test de CI échoue s'il n'est plus à jour.
- **Pourquoi** : une seule source de vérité. Un contrat écrit à la main finirait par mentir.
- **État** : fait (#84).

## 17. Le serveur MCP est un projet séparé, client de l'API REST

- **Contexte** : le plan initial prévoyait un dossier `mcp/` dans la gateway, à côté de `http/`, sur les mêmes services.
- **Choix** : le serveur MCP sera un projet séparé qui consomme l'API REST de la gateway. Il n'y aura pas de `mcp/` interne.
- **Pourquoi** : pas de raison écrite au-delà de la décision. Conséquence : l'API REST, son contrat (#84) et son guide (#85) doivent suffire à un client externe.
- **Source** : décision de Romain du 2026-12-07, story documentation (#84 à #87).

## 18. Sauvegardes chiffrées hors serveur, sur une Storage Box

- **Contexte** : les sauvegardes nocturnes étaient sur le même volume que la base ; la perte du volume emportait tout.
- **Choix** : après `backup.sh`, `offsite.sh` chiffre la dernière sauvegarde de chaque base avec `age` (clé publique seule sur le VPS) et l'envoie par SFTP sur une Hetzner Storage Box dans l'UE. La clé privée n'est jamais sur le VPS : une sauvegarde se déchiffre ailleurs.
- **Pourquoi** : survivre à la perte du VPS ou du volume sans qu'un accès au VPS ou à la Storage Box suffise à lire les données. Rester dans l'UE.
- **Source** : #96, OPERATIONS.md (« Copie hors serveur (Storage Box) »).

## 19. Le VPS lance l'image par son digest

- **Contexte** : `deploy.sh` tirait l'image par le tag du commit, et un tag peut être réécrit.
- **Choix** : le job `publish` expose le digest poussé ; le job `deploy` passe `<sha> sha256:<digest>` à `deploy.sh` par la clé SSH à commande forcée. `deploy.sh` valide strictement les deux, tire et lance `image:<sha>@<digest>`, vérifie que chaque conteneur tourne sur ce digest, et revient sinon à la version précédente.
- **Pourquoi** : ce qui tourne en production est exactement ce que la CI a testé et publié.
- **Source** : #97, OPERATIONS.md (« Déploiement automatique »).

## 20. Clé d'API en lecture seule pour une app hébergée chez un tiers

- **Contexte** : l'app de facturation tourne sur Vercel et appelle l'API de production ; sa clé est stockée chez un tiers.
- **Choix** : une seconde clé facultative, `GATEWAY_READONLY_API_KEY`, qui n'ouvre que `GET` et `HEAD`. Toute autre méthode répond `403 API_KEY_READ_ONLY` avant la route. La clé principale garde tous les droits. Pas de système de rôles ni de clés multiples : une seule clé de plus, dans la config.
- **Pourquoi** : une fuite chez le tiers ne doit permettre ni d'écrire sur eBay ni de créer, modifier ou supprimer un compte. Décision de Romain du 2026-12-08.
- **Source** : #105, OPERATIONS.md (« Rotation des secrets »), [src/http/API.md](src/http/API.md) (« Authentification »).

## 21. Le détail d'une commande expose l'e-mail relais et l'adresse de l'acheteur

- **Contexte** : l'app de facturation de Romain (projet séparé) émettait ses factures depuis un export CSV d'eBay. Elle doit maintenant les émettre depuis ebay-core. Le détail d'une commande n'exposait ni e-mail ni adresse de l'acheteur (décision 5 : liste blanche, sans téléphone ni e-mail). Cette entrée remplace la décision 5 sur ce seul point.
- **Choix** : `GET /accounts/:id/orders/:orderId` ajoute l'e-mail de l'acheteur, son nom et son adresse d'inscription eBay (`buyer.address`, pas celle du moyen de paiement ; son pays sert à la TVA, à côté du pays de livraison de `shipTo`), les frais de port, les dates de paiement et d'expédition, le service d'expédition et la TVA collectée par eBay par ligne. Pas de route séparée. La réponse de l'envoi du suivi reste sans ces données. La liste ne les expose que sur demande (`include=details`, #186) : sans ce paramètre, elle reste sans donnée personnelle ; le téléphone n'est jamais exposé ; ebay-core ne stocke rien.
- **Pourquoi** : une facture a besoin du nom, de l'adresse de l'acheteur, des pays (acheteur et livraison, pour la TVA) et des montants. L'e-mail fourni par eBay est une adresse relais : il ne révèle pas la vraie adresse de l'acheteur. Le détail est déjà la seule route qui expose des données personnelles, derrière la clé de la gateway.
- **Liste avec détails (2026-12-13, #186)** : la facturation lisait le détail de chaque commande, un appel par commande. `getOrders` renvoie le même objet `Order` que `getOrder` (audit #185) : `GET /accounts/:id/orders?include=details` rend les commandes au format du détail, avec la même liste blanche, en un appel par page. Sur demande seulement, pour que les clients qui listent sans facturer (serveur MCP) ne reçoivent pas ces données. `shippedAt` y vaut `null` : il coûterait un `getShippingFulfillments` par commande.
- **Source** : décision de Romain du 2026-12-08, #104 ; liste avec détails, #186.

## 22. L'API de production est joignable depuis Internet

- **Contexte** : la décision 14 réservait les API au tailnet ; seuls les callbacks OAuth étaient publics. L'app de facturation tourne sur Vercel, hors du tailnet, et doit lire l'API de production.
- **Choix** : remplace la décision 14 pour l'accès à la production. Toute l'API de production est en Funnel sur le port 10000 (callback compris), et le `serve` 9443 est retiré : une seule porte. Elle reste protégée par les clés (la clé en lecture seule de la décision 20 pour l'app de facturation) et par les limites de débit, qui voient l'IP réelle du client (`TRUST_PROXY=1`). La sandbox ne change pas : son callback seul en Funnel sur 443, son API en tailnet sur 8443. Jamais de Funnel sur 8443, jamais `--ssh`.
- **Pourquoi** : Vercel ne peut pas rejoindre le tailnet simplement, et une clé en lecture seule limite une fuite à la lecture. La sandbox, qui n'a pas de client hors tailnet, n'a aucune raison de s'ouvrir. Décision de Romain du 2026-12-08.
- **Source** : #106, OPERATIONS.md (« Ce qui est exposé », « Ouvrir l'API de production sur Internet »).

## 23. Un compte connecté se reconnecte sans coupure

- **Contexte** : ajouter un scope impose de reconnecter chaque compte. `POST /accounts/:id/reauth` passait aussitôt un compte `CONNECTED` en `NEEDS_REAUTH` : ses appels étaient refusés jusqu'à la fin du parcours, et il restait coupé si le vendeur abandonnait.
- **Choix** : remplace la décision 4 sur la règle de `connect`, et complète la décision 2. `reauth` n'écrit plus rien. `connect` accepte `PENDING`, `NEEDS_REAUTH` avec le même `ebayUserId` (ou aucun connu), ou `CONNECTED` à qui il manque un scope demandé, avec le même `ebayUserId`, toujours dans le filtre de l'écriture. Autre vendeur → `EBAY_ACCOUNT_MISMATCH` ; compte qui a tous ses scopes → `ACCOUNT_ALREADY_CONNECTED`. Le reste de la décision 4 ne change pas. `markNeedsReauth` verrouille d'abord la ligne du compte, puis écrit si les tokens sont encore ceux observés (access token, ou date de la ligne s'ils sont illisibles).
- **Pourquoi** : les anciens tokens restent valables pendant le parcours, rien n'oblige à couper le compte. Un refresh peut donc échouer pendant que la reconnexion aboutit : sans le verrou, il remettrait en `NEEDS_REAUTH` un compte tout juste reconnecté. Aucune migration.
- **Source** : #208, PR #210 (2026-12-23).

## 24. Contrôle d'une annonce avant création, sans publication

- **Contexte** : la décision 13 excluait tout dry-run. eBay sait contrôler une annonce complète sans la créer (`createListing` en mode `VALIDATE`), mais cette même opération publie par défaut.
- **Choix** : amende la décision 13 sur ce seul point. `POST /accounts/:id/listings/validate` fait contrôler une annonce par eBay et rend ses erreurs, ses avertissements et les frais estimés. Le mode est fixé par le code : aucun paramètre ne le change, un champ en plus est refusé. Le texte exact de la demande est vérifié avant l'envoi. Un seul envoi, jamais rejoué, après tous les contrôles de la gateway. Un refus d'eBay est une réponse 200 (`valid: false`). Périmètre de clé séparé : `listings:validate`. Publier une annonce reste hors périmètre.
- **Pourquoi** : connaître les refus d'eBay avant de créer une annonce, sans rien risquer sur le compte. Si eBay annonce malgré tout une création, la gateway le dit (`502 LISTING_UNEXPECTEDLY_CREATED`) et le logue, sans rien terminer d'elle-même : c'est à l'exploitant de vérifier.
- **Source** : #220, #221, #222, #223 (2026-12-24).

## 25. Lire les messages privés derrière un périmètre à part

- **Contexte** : un client doit pouvoir lister et lire les conversations avec les acheteurs. Le périmètre `read` et la clé en lecture seule ouvraient tous les `GET` : une nouvelle lecture leur aurait donné les messages privés sans que personne ne le demande.
- **Choix** : complète la décision 20. Les deux lectures de conversations ne s'ouvrent qu'à la clé principale et à `messages:read`. Le contrôle est fait deux fois : par `requireApiKey` d'après le chemin, puis par la route atteinte elle-même (`requireScope`). Un chemin écrit autrement ne contourne donc rien. Réponses en `Cache-Control: no-store`, rien n'est stocké.
- **Texte et photos** : le texte est rendu tel quel et marqué non fiable, car le nettoyer l'abîmerait. L'adresse d'une photo n'est rendue que sur l'hôte d'images d'eBay. La gateway ne relaie aucun fichier.
- **Pourquoi** : ces messages sont privés, et une clé donnée pour lire des commandes ne doit pas les ouvrir.
- **Source** : #155, #156.

## 26. Écrire à l'acheteur d'une commande, au plus une fois

- **Contexte** : la décision 13 limite les écritures aux annonces et au suivi. Un client doit pouvoir écrire à un acheteur. Un message ne se rappelle pas. Relire les conversations (décision 25) ne prouve pas qu'il n'est pas parti : eBay ne documente aucun délai d'apparition.
- **Choix** : amende la décision 13 sur ce seul point. `POST /accounts/:id/messages` écrit à l'acheteur d'une commande du vendeur, jamais à un pseudo donné par le client. `Idempotency-Key` obligatoire, périmètre de clé séparé `messages:send`. Liens, e-mails et HTML refusés. La commande est lue avant la réservation de la clé : une panne de lecture ne bloque rien. Une fois l'envoi tenté, trois réponses seulement : envoyé, refusé (`EBAY_REQUEST_REJECTED`) ou inconnu (`MESSAGE_DELIVERY_UNKNOWN`).
- **401 à l'envoi** : amende la décision 1 pour cette route. Pas de refresh forcé : son échec masquerait que le message est peut-être parti. Le prochain appel en lecture rafraîchit le token.
- **Pourquoi** : dans le doute, un message perdu est moins grave qu'un message reçu deux fois.
- **Empreinte gardée** : comme pour les autres écritures, la base garde 24 h ou plus l'empreinte SHA-256 du corps, pas le texte. Avec un accès à la base et le modèle du message, un texte court pourrait être deviné puis confirmé : accepté.
- **Source** : #197, #149.
