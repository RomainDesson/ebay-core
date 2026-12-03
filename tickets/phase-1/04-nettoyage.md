# 04 — Nettoyage du code mort et des fuites

**Type :** AFK · **Bloqué par :** 01

## Ce qu'il faut construire

Retirer ce qui est cassé, inutile ou qui expose des informations.

- Supprimer `routes/api.js` (ébauche cassée : pas d'imports, jamais branchée, appelle `getInventory()` qui n'existe pas).
- Supprimer `GET /debug/config`.
- Retirer les logs qui exposent des données : réponse eBay complète dans `getActiveListings`, URL d'auth complète, headers.
- Corriger le chargement des tokens : `loadTokens()` est asynchrone mais appelé sans `await` dans le constructeur (course au démarrage) → chargement explicite et attendu avant usage.
- Encoder correctement les paramètres des requêtes OAuth (`code`, `refresh_token`, `redirect_uri` sont concaténés sans `URLSearchParams`).
- Ne **pas** corriger l'endpoint des annonces (`/sell/marketplace/v1/item`) : c'est la phase 4.

## Critères d'acceptation

- [ ] `routes/api.js` et `/debug/config` n'existent plus ; `/debug/config` → 404.
- [ ] Aucun log ne contient de token, de corps de réponse eBay complet ni d'identifiant d'application complet.
- [ ] Test : un service créé puis utilisé immédiatement a bien ses tokens chargés.
- [ ] Test : les paramètres OAuth envoyés sont correctement encodés (ex. code contenant `&` ou `#`).
- [ ] Tests validés par injection de bugs.
