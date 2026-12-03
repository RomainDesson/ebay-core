# 03 — Test de non-fuite et documentation

**Type :** HITL (variable Railway à définir par Romain) · **Bloqué par :** 01, 02

## Ce qu'il faut construire

- **Test transversal de non-fuite** : pour chaque route enregistrée dans l'app (énumérée automatiquement, pas une liste à maintenir), appeler la route avec un service eBay/stockage mocké contenant des tokens et une clé reconnaissables, et vérifier qu'aucune réponse (corps et en-têtes) ne contient : access token, refresh token, `GATEWAY_API_KEY`, Cert ID.
- **Logs** : vérifier que le middleware de clé et le logger masquent l'en-tête `Authorization`.
- **Documentation** :
  - `README.md` : comment appeler la gateway (`curl -H "Authorization: Bearer $GATEWAY_API_KEY" …`), quelles routes sont publiques, comment générer et changer la clé.
  - `CLAUDE.md` du projet : routes protégées par défaut, comment déclarer une route publique, règle « aucun secret dans les réponses ni les logs ».
  - `.env.example` : `GATEWAY_API_KEY`, `TRUST_PROXY`, `RATE_LIMIT_*`, `CORS_ORIGINS`.
  - `PLAN.md` : phase 3 faite.
- **Railway (avec Romain)** : générer une clé, la définir dans les variables du service, vérifier en production qu'un appel sans clé → 401 et avec clé → 200.

## Critères d'acceptation

- [ ] Le test de non-fuite échoue si l'on ajoute une route qui renvoie un token (vérifié en l'essayant).
- [ ] Documentation à jour et commandes du README vérifiées en les exécutant.
- [ ] Vérification sur Railway faite avec Romain.
