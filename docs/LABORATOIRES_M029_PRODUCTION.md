# M029 — Migration définitive Production

Remplace M026 (ref + aliases + liaisons CIP/GTIN) par **une seule table**
`laboratoires_ref(nom_generique, nom_laboratoire, table_source)`.

## Cible

| Élément | Valeur |
|---|---|
| Host | `ep-crimson-unit-b9zox3wx-pooler.c-7.eu-central-1.aws.neon.tech` |
| Database | `neondb` |
| User migration | `neondb_owner` |
| Variable URL | `DATABASE_URL_PRODUCTION` **uniquement** |

Ne jamais utiliser les UUID du clone `test_labo` comme références Production.

## État Production réel (audit lecture seule — 2026-12-12)

Sources : `auditLaboratoiresProduction` +
`reports/laboratoires-m026-snapshot-production.json`.

| Objet | Volume |
|---|---|
| `laboratoires_ref` | 938 |
| `laboratoires_aliases` | **1** |
| `laboratoires_medicaments` | 20 344 |
| `laboratoires_parapharma` | 29 006 |
| Catalogues distincts | med **659** / para **298** |
| Fonctions M028 | présentes |
| Fonctions M029 | **absentes** (migration pas encore faite) |
| `expiry_laboratoires_owner` | OK (M027) |

Alias manuel unique :

| alias | nom_canonique cible |
|---|---|
| `3M` | `3 M SANTE` |

Conséquences :

- Les liaisons CIP/GTIN sont **reconstructibles** depuis les catalogues →
  abandonnées en M029 sans perte métier.
- Les fusions ABBVIE n’existent **pas** en aliases Production ; elles viennent
  du CSV `data/laboratoires_ref_initial.csv` (validé sur clone).
- L’alias Production `3M` → `3 M SANTE` est **inversé** par rapport au choix
  métier retenu (`nom_generique = 3M` pour `3M` et `3 M SANTE`). Le CSV prime.
- Seed M029 attendu ≈ **957** lignes (`659 + 298`), puis classification CSV.
- Les catalogues sources **ne sont pas modifiés**.
- UUID Production / clone : ne jamais les réutiliser comme clés d’apply.

## Données conservées / abandonnées

| Donnée | Sort |
|---|---|
| Noms distincts catalogues | Recréés au seed M029 (`nom_generique NULL`) |
| Correspondances génériques CSV | Importées après migration |
| Aliases manuels éventuels | Snapshot puis rejeu CSV (si `aliases > 0`) |
| Liaisons CIP/GTIN M026 | Abandonnées (recherche par texte catalogue) |
| UUID M026 / clone | Non réutilisés |

## Dépendances à supprimer (par M029)

**Tables** (DROP sans CASCADE dans `sql/029_laboratoires_ref_simple.sql`) :

- `laboratoires_aliases`
- `laboratoires_medicaments`
- `laboratoires_parapharma`
- ancienne `laboratoires_ref` (recréée)

**Fonctions M028** (DROP IF EXISTS) :

- `admin_laboratoires_list`
- `admin_laboratoire_get`
- `admin_laboratoire_create`
- `admin_laboratoire_alias_create`

**Rôles** : **conserver** `expiry_laboratoires_owner` (requis par les DEFINER M029).

**Code applicatif** : déjà branché M029 (admin + recherche). Ne pas réintroduire M026.

## Plan d’exécution (manuel)

### 0. Prérequis

- M014 (`expiry_app` / `expiry_runtime`)
- M027 (`expiry_laboratoires_owner` + membership SET)
- M026/M028 présents en Production
- Snapshot Neon / point-in-time disponible (restauration)
- Code Expiry déployable avec les routes M029 (après migration SQL)

### 1. Audit + snapshot lecture seule

```bash
export DATABASE_URL_PRODUCTION='postgresql://neondb_owner:…@ep-crimson-unit-b9zox3wx-pooler.c-7.eu-central-1.aws.neon.tech/neondb?sslmode=require'

node scripts/auditLaboratoiresProduction.js

node scripts/exportLaboratoiresM026SnapshotProduction.js \
  --write-report reports/laboratoires-m026-snapshot-production.json
```

Vérifier dans le snapshot :

- `counts.aliases` (si > 0 → enrichir le CSV avant apply)
- `functions.m029_*` = false (sinon migration déjà faite)
- `owner_role_present` = true
- volumes catalogues cohérents

### 2. Dry-run CSV

Fichier : `data/laboratoires_ref_initial.csv` (5 lignes ABBVIE / 3M).
`nom_generique=3M` pour `3M` et `3 M SANTE` (choix métier ; pas la cible
d’alias M026 Production `3 M SANTE`).

```bash
node scripts/importLaboratoiresRefCsvProduction.js \
  data/laboratoires_ref_initial.csv
```

### 3. Migration schéma M029 (écriture)

```bash
CONFIRM=LABORATOIRES_REF_SIMPLE_PRODUCTION \
  node scripts/migrateLaboratoiresRefSimpleProduction.js
```

Une seule transaction : garde d’identité + `sql/029_laboratoires_ref_simple.sql`.

### 4. Import CSV classifications (écriture)

```bash
CONFIRM=LABORATOIRES_REF_CSV_PRODUCTION \
  node scripts/importLaboratoiresRefCsvProduction.js \
  data/laboratoires_ref_initial.csv --apply
```

### 5. Contrôles post

```sql
-- Schéma
SELECT column_name FROM information_schema.columns
WHERE table_name = 'laboratoires_ref' ORDER BY 1;

-- Volumes
SELECT count(*) AS total,
       count(*) FILTER (WHERE nom_generique IS NOT NULL) AS classified,
       count(*) FILTER (WHERE nom_generique IS NULL) AS unclassified
FROM laboratoires_ref;

-- Pas de doublons (contrainte UNIQUE)
SELECT table_source, nom_laboratoire, count(*)
FROM laboratoires_ref
GROUP BY 1, 2 HAVING count(*) > 1;

-- ABBVIE / 3M
SELECT nom_generique, nom_laboratoire, table_source
FROM laboratoires_ref
WHERE nom_generique IN ('ABBVIE', '3M')
ORDER BY 1, 3, 2;

-- Anciennes tables absentes
SELECT to_regclass('public.laboratoires_aliases');
SELECT to_regprocedure('public.admin_laboratoires_list(text,integer,integer)');
SELECT to_regprocedure('public.admin_laboratoires_generiques_list(text,integer,integer)');
```

### 6. Tests applicatifs

- Suggestions autocomplétion : ABBVIE, 3M, labo ordinaire
- Recherche produits ABBVIE → noms associés
- Recherche 3M → `3M` + `3 M SANTE`
- Admin `/admin/laboratoires` (génériques / non classés)
- Suite : `npm test`

## Restauration en cas d’échec

1. **Avant toute écriture** : s’appuyer sur un restore Neon (PITR / branche) pris juste avant l’étape 3.
2. Si M029 a partiellement échoué : la TX Neon HTTP doit rollback ; sinon restaurer puis auditer (`functions.m029_*`, tables présentes).
3. **Non-rejeu** : un second `migrateLaboratoiresRefSimpleProduction` échoue si les fonctions M029 existent — ne pas « réparer à la main » sans audit.
4. Rejeu CSV possible à tout moment (upsert sur `(table_source, nom_laboratoire)`).

## Sécurité

- `expiry_app` : SELECT seul sur `laboratoires_ref` (pas d’écriture)
- `expiry_runtime` : EXECUTE DEFINER uniquement (pas de privilege table)
- `table_source` : CHECK allowlist ; jamais interpolé en SQL dynamique
- Pas de `DROP … CASCADE`
- Confirmations distinctes clone / Production

## Hors scope de cette préparation

- Exécution de la migration
- Déploiement applicatif
- Écriture Neon
- Suppression du rôle `expiry_laboratoires_owner`
