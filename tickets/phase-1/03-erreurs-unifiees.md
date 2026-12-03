# 03 — Format d'erreur unifié

**Type :** AFK (après réponse à la question ouverte) · **Bloqué par :** 01

## Ce qu'il faut construire

Toutes les erreurs de l'API passent par un middleware central et ont le même format :

```json
{ "error": { "code": "EBAY_AUTH_REQUIRED", "message": "..." } }
```

- Une classe d'erreur applicative (`AppError` avec `code`, `status`, `message`) utilisée par les services et les routes.
- Les erreurs eBay (axios / ebay-api) sont traduites en codes stables : 401 → `EBAY_AUTH_EXPIRED`, 429 → `EBAY_RATE_LIMIT`, tokens absents → `EBAY_AUTH_REQUIRED`, autre → `EBAY_API_ERROR`.
- Erreur inattendue → 500 `INTERNAL_ERROR` sans fuite de stack ni de détail interne dans la réponse (le détail va dans les logs).
- 404 JSON pour les routes inconnues.
- Les routes n'ont plus de `try/catch` qui renvoient chacune leur propre format.

## Critères d'acceptation

- [ ] Toutes les routes existantes renvoient le format unifié en cas d'erreur.
- [ ] Tests : `AppError` → bon status/code ; erreur eBay 401/429 → bon code ; erreur inconnue → 500 sans stack ; route inconnue → 404.
- [ ] Tests validés par injection de bugs.

## Questions ouvertes (à poser à Romain avant de commencer)

1. **Langue des messages d'erreur de l'API et des logs :** anglais ou français ? (les `code` restent en anglais majuscule dans tous les cas)
