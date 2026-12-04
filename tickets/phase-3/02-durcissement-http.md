# 02 — Durcissement HTTP derrière un proxy

**Type :** AFK · **Bloqué par :** 01

> Note (2026-12-04) : l'hébergement prévu à l'origine est abandonné et pas encore choisi (PLAN.md, phase 7). Le reste du ticket est conservé tel quel.

## Ce qu'il faut construire

Rendre les protections HTTP correctes une fois déployé derrière le proxy d'un hébergeur.

- **`trust proxy`** configuré (un hébergeur place souvent un proxy devant l'app) : sinon `req.ip` est l'IP du proxy, tous les clients partagent la même limite, et `express-rate-limit` lève une erreur de validation sur `X-Forwarded-For`. Valeur dans la config (`TRUST_PROXY`, défaut `1` à l'époque, `0` depuis p2-05 : aucun proxy tant que l'hébergement n'est pas choisi).
- **Limitation de débit** :
  - routes protégées : compteur par clé API (empreinte de la clé, jamais la clé brute) ;
  - routes publiques et requêtes rejetées en 401 : compteur par IP, plus strict (freine le bruteforce de la clé) ;
  - fenêtres et maximums configurables (`RATE_LIMIT_*`) avec des défauts raisonnables ; 429 au format d'erreur unifié, code `RATE_LIMITED`, en-têtes `RateLimit-*` standard.
- **CORS** : fermé par défaut ; `CORS_ORIGINS` (liste séparée par des virgules, vide par défaut) autorise des origines précises. Jamais `*`.
- **Corps de requête** limité (`express.json({ limit: '100kb' })`) → 413 au format unifié.
- `helmet` conservé ; `x-powered-by` désactivé ; 404 sans détail interne.

## Critères d'acceptation

- [ ] Derrière un proxy simulé (`X-Forwarded-For`), deux IP différentes ont des compteurs distincts (test).
- [ ] Dépassement → 429 au format unifié ; le compteur des requêtes rejetées (401, par IP) est distinct de celui des requêtes authentifiées (test).
- [ ] Requête avec `Origin` non listée → pas d'en-tête `Access-Control-Allow-Origin` ; origine listée → autorisée (test avec `CORS_ORIGINS` renseignée).
- [ ] Corps > limite → 413.
- [ ] typecheck, lint, tests passent.
