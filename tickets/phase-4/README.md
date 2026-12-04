# Phase 4 — Fonctionnalités eBay (lecture)

**Archive : le suivi se fait dans les [issues GitHub](https://github.com/RomainDesson/ebay-core/milestone/1) ; les tickets ouverts renvoient vers leur issue.** Source : [PLAN.md](../../PLAN.md), phase 4. **Prérequis : phases 1 à 3 terminées** (client eBay par compte avec refresh, gestion des comptes, clé API).

| # | Ticket | Type | Bloqué par | Statut |
|---|---|---|---|---|
| 01 | [Annonces actives paginées](01-annonces-actives.md) | AFK | phases 1-3 | Fait |
<<<<<<< HEAD
| 02 | [Détail d'une annonce](02-detail-annonce.md) | AFK | 01 | À faire : [#1](https://github.com/RomainDesson/ebay-core/issues/1) |
| 03 | [Scope des commandes et reconnexion d'un compte connecté](03-scope-commandes.md) | AFK | phases 1-3 | En revue |
| 04 | [Liste des commandes paginée](04-liste-commandes.md) | AFK | 01, 03 | À faire : [#2](https://github.com/RomainDesson/ebay-core/issues/2) |
| 05 | [Détail d'une commande](05-detail-commande.md) | AFK | 04 | À faire : [#3](https://github.com/RomainDesson/ebay-core/issues/3) |
=======
| 02 | [Détail d'une annonce](02-detail-annonce.md) | AFK | 01 | À faire |
| 03 | [Scope des commandes et reconnexion d'un compte connecté](03-scope-commandes.md) | AFK | phases 1-3 | Fait |
| 04 | [Liste des commandes paginée](04-liste-commandes.md) | AFK | 01, 03 | À faire |
| 05 | [Détail d'une commande](05-detail-commande.md) | AFK | 04 | À faire |
>>>>>>> origin/main
| 06 | [Refresh forcé sur un 401 eBay](06-refresh-force-401.md) | AFK | phases 1-3 | Fait |
| 07 | [Recette sandbox et documentation](07-recette-sandbox.md) | HITL | 01 à 06 | À faire : [#12](https://github.com/RomainDesson/ebay-core/issues/12) |

01, 03 et 06 peuvent démarrer en parallèle (fichiers distincts, sauf `src/ebay/ebayGateway` et `src/index.ts` : rebaser sur `main` à jour avant le merge). 04 attend 01 pour réutiliser le format de pagination.

## Décisions prises (2026-12-04)

- **Statuts d'annonce** : actives seulement. `status=active` (défaut) est la seule valeur acceptée ; une autre → 400. Vendues, invendues et programmées pourront s'ajouter sans casser le format.
- **Scope OAuth** : ajout de `https://api.ebay.com/oauth/api_scope/sell.fulfillment` (lecture et écriture). Une seule reconnexion des comptes couvre la phase 4 et l'envoi du n° de suivi en phase 5.
- **Compte connecté sans ce scope** : `/orders` répond `EBAY_AUTH_REQUIRED` (409) sans appel eBay ; les annonces continuent de marcher. `POST /accounts/:id/reauth` est accepté pour ce compte : il passe `NEEDS_REAUTH`, puis suit le flux de connexion existant (même vendeur exigé). La garde de `connect` (PENDING ou NEEDS_REAUTH seulement) ne change pas.
- **Adresse de l'acheteur** : dans le détail d'une commande seulement (nom + adresse de livraison). La liste ne donne que le pseudo de l'acheteur.

## Choix par défaut (non soumis, à contester en revue)

- **Marketplace** : celui du compte (`Account.marketplaceId`, `EBAY_FR` par défaut). Pas de paramètre `marketplace` dans les routes.
- **Fraîcheur** : appel eBay direct à chaque requête, aucun cache (cohérent avec le client recréé à chaque appel).
- **Pagination** : `{ items, page, pageSize, total }` (PLAN.md). Paramètres `page` (≥ 1, défaut 1) et `pageSize` (1 à 100, défaut 25) ; valeur invalide → 400 `VALIDATION_ERROR`. Une page au-delà de la dernière → `items: []`, pas d'erreur.
- **Montants** : `{ amount: string, currency: string }`, montant en chaîne décimale telle qu'eBay la donne (`"12.50"`) : pas de flottant.
- **Dates** : ISO 8601 (UTC) dans les réponses.
- **Ressource d'un autre vendeur** : une annonce ou une commande qui n'appartient pas au vendeur du compte → `NOT_FOUND`, comme un id inconnu.
- **Validation d'entrée** : schémas zod à côté des services (réutilisables par le MCP) ; un id de compte non UUID → 404 sans appel eBay, comme en phase 2.

Workflow Git : une branche par ticket (`feat/p4-01-…`), commit, push de la branche, merge `--no-ff` dans `main`, push de `main`.
