# Patch html5-qrcode 2.3.8

Expiry applique un patch versionné sur `html5-qrcode@2.3.8` pour lire les QR
blancs sur fond noir, sans changer la caméra ni le chemin de décodage classique.

## Mécanisme

- La dépendance est figée à `2.3.8` (plus de `^`).
- Le fichier `patches/html5-qrcode+2.3.8.patch` est la source de vérité.
- `postinstall` exécute `patch-package`, qui réapplique le patch après
  `npm install` / `npm ci`.
- npm 11 n’a pas le patch natif (`npm patch`) : `patch-package` est le
  mécanisme compatible avec ce projet.

Ne jamais modifier uniquement `node_modules`. Toute correction doit être
régénérée avec `npx patch-package html5-qrcode`.

## Réapplication

```bash
npm ci
# ou
npm install
```

Vérifier ensuite que `node_modules/html5-qrcode/esm/html5-qrcode.js` contient
`scanInvertedQrCanvas`.

`npm ci --ignore-scripts` **n’applique pas** le patch. Ne pas l’utiliser pour
ce dépôt, ou relancer `npx patch-package` ensuite.

## Mise à jour future de html5-qrcode

1. Retirer le pin `2.3.8` seulement après avoir relu `foreverScan`,
   `decodeAsync` / `decodeRobustlyAsync` et l’alternance BarcodeDetector / ZXing.
2. Réappliquer manuellement la logique des quatre essais (normal, normal après
   transform, inversé, inversé + miroir pixel).
3. Régénérer le patch pour la nouvelle version.
4. Relancer les tests `src/utils/qrCanvasInvert.test.js`, `npm test` et
   `npm run build`.
5. Revalider iPhone Safari, iPad Safari et Android Chrome.

Si la bibliothèque ajoute un support natif d’inversion, supprimer ce patch
plutôt que de le faire cohabiter avec un second traitement.
