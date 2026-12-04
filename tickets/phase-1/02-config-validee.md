# 02 — Configuration validée au démarrage

**Type :** AFK · **Bloqué par :** 01

> Note (2026-12-04) : l'hébergement prévu à l'origine est abandonné et pas encore choisi (PLAN.md, phase 7). Le reste du ticket est conservé tel quel.

## Ce qu'il faut construire

Un module de configuration unique qui lit les variables d'environnement, les valide avec **zod** et expose un objet typé. Si une variable obligatoire manque ou est invalide, le serveur refuse de démarrer avec un message clair listant les problèmes.

- Variables couvertes : environnement eBay (sandbox/production), App ID, Cert ID, Dev ID, RuName, marketplace, port, chemin de stockage.
- Plus aucun `process.env` lu ailleurs que dans ce module.
- `.env.example` aligné sur le schéma.

## Critères d'acceptation

- [ ] Démarrage sans `EBAY_APP_ID` (ou équivalent) → arrêt immédiat avec un message qui nomme la variable.
- [ ] `EBAY_SANDBOX` invalide (ex. `"oui"`) → erreur explicite.
- [ ] Le marketplace vient de la config (aujourd'hui `EBAY_FR` est codé en dur alors que `EBAY_MARKETPLACE_ID` existe).
- [ ] Tests unitaires du schéma (valide, manquant, invalide).

## Décisions prises (modifiables)

- **Renommer les variables sans suffixe `_1`** (`EBAY_APP_ID`, `EBAY_CERT_ID`…) : en phase 2, une seule application eBay sert tous les comptes vendeur. ⚠️ Penser à mettre à jour `.env` local et les variables de l'hébergement.
- `EBAY_USERNAME_1` n'est utilisé nulle part → supprimé.
