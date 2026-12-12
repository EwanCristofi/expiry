# Application manuelle M026–M028 sur clone

Protocole opératoire pour appliquer les migrations laboratoires sur une base **clone**
(branche Neon / instance hors Production).

Ce document ne modifie pas `sql/026_laboratoires_ref.sql`, `sql/027_laboratoires_owner.sql`
ni `sql/028_laboratoires_definer.sql`. Les fichiers SQL n’embarquent **pas** de
`BEGIN` / `COMMIT` / `ROLLBACK` de transaction : l’atomicité doit être fournie par
le client (`psql --single-transaction`, runner clone-only, ou équivalent explicite).

## Règles impératives

1. **Une transaction indépendante par migration** (M026, puis M027, puis M028).
2. **Runners M027 / M028 = clone-only** (`migrateLaboratoiresOwner.js`,
   `migrateLaboratoiresDefiner.js`) : ils lisent exclusivement `DATABASE_URL_CLONE`,
   n’acceptent que l’hôte/base du clone `test_labo`, et **refusent explicitement**
   le hostname Production. Ne jamais les pointer vers Production.
   `migrateLaboratoiresRef.js` (M026) reste un runner Production distinct — ne pas
   l’utiliser pour le protocole clone ; préférer `psql` ci-dessous pour M026.
3. **Ne jamais** lancer M028 en autocommit : le script repose sur `SET LOCAL ROLE`
   et un `GRANT`/`REVOKE CREATE` temporaires qui ne tiennent que dans **une**
   transaction unique.
4. Ne passer à la migration suivante **qu’après** validation des contrôles / post
   de la précédente.
5. Après **toute** erreur : ne **pas** rejouer aveuglément. Auditer l’état réel
   (`pg_roles`, `pg_auth_members`, `has_table_privilege`, objets DEFINER) avant
   toute nouvelle tentative.
6. Ne **pas** prétendre que la console Neon SQL garantit une transaction unique
   multi-statements sans preuve explicite pour l’outil utilisé.

## Prérequis

- PostgreSQL ≥ 16.
- Login migrateur : `current_user = session_user` (pas de `SET ROLE` préalable).
- Dépendances : M014 (`expiry_runtime` / `expiry_app`) déjà présentes ; pour M027
  les tables M026 ; pour M028 le rôle et les ACL M027.
- Variable d’environnement locale pointant vers le clone, ex. `DATABASE_URL_CLONE`
  (jamais une URL Production ; jamais de secret dans les tickets / logs).

## Commandes psql (transaction unique par fichier)

```bash
psql "$DATABASE_URL_CLONE" -X -v ON_ERROR_STOP=1 --single-transaction -f sql/026_laboratoires_ref.sql
```

Après succès et contrôles M026 :

```bash
psql "$DATABASE_URL_CLONE" -X -v ON_ERROR_STOP=1 --single-transaction -f sql/027_laboratoires_owner.sql
```

Après succès et contrôles M027 :

```bash
psql "$DATABASE_URL_CLONE" -X -v ON_ERROR_STOP=1 --single-transaction -f sql/028_laboratoires_definer.sql
```

Options :

- `-X` : ignore `.psqlrc` (évite des `SET` / autocommit surprises).
- `-v ON_ERROR_STOP=1` : arrête à la première erreur SQL.
- `--single-transaction` : enveloppe le fichier dans `BEGIN` … `COMMIT` ;
  en cas d’erreur, rollback de **tout** le fichier (sous réserve du support
  client / serveur ; vérifier le message d’échec).

Équivalent explicite si `--single-transaction` n’est pas disponible :

```text
BEGIN;
\i sql/026_laboratoires_ref.sql
COMMIT;   -- uniquement si tout le fichier a réussi
```

Répéter le même schéma pour M027 et M028, **chaque** migration dans sa propre
transaction.

## Contrôles minimaux entre migrations

### Après M026

- Tables `laboratoires_ref`, `laboratoires_aliases`, `laboratoires_medicaments`,
  `laboratoires_parapharma` présentes.
- Owner des tables = `session_user` (pas `expiry_app` / pas
  `expiry_laboratoires_owner`).
- `expiry_app` / `expiry_runtime` sans privilège table M026.

### Après M027

- Rôle `expiry_laboratoires_owner` : `NOLOGIN`, `NOINHERIT`, non-super, etc.
- Membership (contrat M014/M016/M018, adapté Neon) :
  - **A** obligatoire : membre = `session_user`, `SET TRUE`, `INHERIT FALSE`,
    `ADMIN FALSE`, grantor = `session_user` ;
  - **B** optionnel (bootstrap PG16+/Neon après `CREATE ROLE`) : même membre,
    `SET FALSE`, `INHERIT FALSE`, `ADMIN TRUE`, grantor = `cloud_admin` ;
  - A seul ou A+B acceptés ; aucun autre membre ; pas de ligne hors A|B.
- Ne **pas** tenter `REVOKE … GRANTED BY cloud_admin` (permission denied).
- `USAGE` schema `public` + `SELECT`/`INSERT` sur `laboratoires_ref` et
  `laboratoires_aliases` uniquement.
- Pas de transfert `OWNER` des tables vers `expiry_laboratoires_owner`.

### Après M028

- Quatre fonctions DEFINER présentes, owner = `expiry_laboratoires_owner`.
- `search_path` et volatilité conformes au SQL M028.
- `EXECUTE` pour `expiry_runtime` et `session_user` ; pas pour `PUBLIC` /
  `expiry_app`.
- Pas de `CREATE` résiduel sur `public` pour `expiry_laboratoires_owner`.

## En cas d’échec

1. Considérer la transaction du fichier courant comme **non validée** si
   `ON_ERROR_STOP` + `--single-transaction` ont bien produit un rollback.
2. **Auditer** l’état réel avant toute reprise (surtout si un outil tiers a pu
   auto-committer).
3. Ne pas relancer M027/M028 « pour réparer » : ces migrations sont fail-closed /
   non-rejouables après succès partiel ou ACL préexistantes.
4. Documenter l’écart observé ; intervenir manuellement seulement après audit.

## Hors scope

- Production (interdite pour M027/M028 ; hors protocole clone).
- Bascule `DATABASE_URL` applicative.
- Déploiement, commit, ou connexion depuis ce document.
