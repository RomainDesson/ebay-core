# crypto/

Chiffrement des secrets stockés en base : aujourd'hui, le refresh token eBay.

Vue d'ensemble : [ARCHITECTURE.md](../../ARCHITECTURE.md). Clé et rotation : [OPERATIONS.md](../../OPERATIONS.md#stockage-des-tokens).

## Rôle

- `createTokenCipher(key)` : chiffreur AES-256-GCM. La clé doit faire 32 octets (`TOKEN_ENCRYPTION_KEY`, validée par `config/`).
- `encrypt(texte, donnéeAssociée)` / `decrypt(payload, donnéeAssociée)`. La donnée associée est l'`accountId` : authentifiée mais non chiffrée. Un token ne se déchiffre que pour son compte.
- Format : `v1:<iv base64>:<tag base64>:<chiffré base64>`, IV aléatoire de 12 octets à chaque chiffrement.
- Tout échec de déchiffrement (altéré, tronqué, mauvaise clé, autre compte) lève `TokenDecryptionError`.

## Imports

| Peut importer                                      | Ne doit pas importer                        |
| -------------------------------------------------- | ------------------------------------------- |
| des paquets et `node:` (en pratique `node:crypto`) | aucun dossier de `src/`, pas même `errors/` |

Vérifié par `architecture.test.ts` : « should only import packages and node: builtins from src/crypto ». Dans l'autre sens, `http/` et `services/` n'importent jamais `crypto/` (vérifié aussi).

Qui l'importe : `index.ts` (création) et `store/` (type `TokenCipher`).

## Fichiers clés

- [tokenCipher/index.ts](tokenCipher/index.ts) : `createTokenCipher`, `TokenCipher`, `TokenDecryptionError`.

## Pièges

- **Changer la clé rend tous les refresh tokens illisibles** : les comptes passent en `NEEDS_REAUTH` au premier appel et doivent être reconnectés.
- **L'access token n'est pas chiffré** : il vit ~2 h et sert de marqueur aux écritures conditionnelles du refresh (voir [DECISIONS.md](../../DECISIONS.md)).
- Le préfixe `v1` permet de changer de format plus tard ; tout autre préfixe est refusé.
- Le base64 est décodé strictement : `Buffer.from` ignore les caractères invalides, d'où la vérification par ré-encodage.
