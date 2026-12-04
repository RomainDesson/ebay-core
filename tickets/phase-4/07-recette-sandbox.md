# 07 — Recette sandbox et documentation

**Type :** HITL (connexion eBay dans le navigateur par Romain) · **Bloqué par :** 01 à 06

## Ce qu'il faut construire

Prouver le critère de la phase (« les annonces et commandes du compte sandbox s'affichent via la gateway ») sur le vrai sandbox eBay, puis documenter.

- **Préparation (Claude)** : Postgres jetable sur un port libre (pas celui de Romain), `.env` sandbox de Romain, serveur lancé sur un port libre, PID noté et arrêté à la fin.
- **Connexion (Romain)** : `POST /accounts`, ouvrir `authUrl`, se connecter avec un utilisateur vendeur sandbox. Vérifier que l'URL demande `sell.fulfillment`.
- **Données sandbox** : au moins une annonce active (créée sur le site sandbox ou via l'API) et, si possible, une commande passée avec un utilisateur acheteur sandbox. Si le sandbox ne permet pas de créer une commande, le noter et ne valider que la forme vide (`items: []`).
- **Vérifications** (`curl` avec la clé) :
  - `GET /accounts/:id/listings` et `/listings/:itemId` ;
  - `GET /accounts/:id/orders` (avec et sans `status`, `since`) et `/orders/:orderId` ;
  - un id d'annonce d'un autre vendeur → 404 ;
  - reconnexion d'un compte connecté sans le scope (`reauth`), si un tel compte existe.
- **Documentation** :
  - `README.md` : les 4 routes, leurs paramètres, un exemple de réponse, exemples `curl` vérifiés en les exécutant ;
  - `CLAUDE.md` : retirer la mention du `501`, décrire les services `listingService` / `orderService`, la règle « ressource d'un autre vendeur → `NOT_FOUND` », le contrôle de scope ;
  - `PLAN.md` : phase 4 faite (avec les réserves éventuelles).

## Critères d'acceptation

- [ ] Annonces du compte sandbox visibles via la gateway (sortie `curl` notée dans le ticket, sans token).
- [ ] Commandes visibles via la gateway, ou limite du sandbox documentée.
- [ ] Aucun token ni clé dans les sorties notées.
- [ ] README, CLAUDE.md et PLAN.md à jour ; commandes du README vérifiées.
- [ ] Postgres jetable et serveur arrêtés (PID notés, rien d'autre tué).
