# M029 — Simplification laboratoires_ref (clone test_labo)

Remplace le modèle M026 (ref + aliases + liaisons CIP/GTIN) par **une seule table**
`laboratoires_ref(nom_generique, nom_laboratoire, table_source)`.

## Règles

1. Travailler **uniquement** sur le clone `test_labo` via `DATABASE_URL_CLONE`.
2. Ne **jamais** pointer vers Production.
3. Une **transaction unique** pour `sql/029_laboratoires_ref_simple.sql`
   (`SET LOCAL ROLE` + `GRANT/REVOKE CREATE` temporaires).
4. Après erreur : auditer avant toute reprise (non-rejeu des fonctions M029).
5. Ne pas modifier `medicaments_ref` / `parapharma_ref` / `scans`.

## Prérequis

- M014 (`expiry_runtime` / `expiry_app`)
- M027 (`expiry_laboratoires_owner` + membership SET opérationnelle)
- M026/M028 peuvent être présents : M029 les remplace (drop tables/fonctions obsolètes)

## Commandes (à lancer manuellement)

### 1. Migration schéma + DEFINER

```bash
CONFIRM=LABORATOIRES_REF_SIMPLE \
  node scripts/migrateLaboratoiresRefSimple.js
```

Équivalent psql :

```bash
psql "$DATABASE_URL_CLONE" -X -v ON_ERROR_STOP=1 --single-transaction \
  -f sql/029_laboratoires_ref_simple.sql
```

### 2. Import CSV de classification (optionnel)

CSV : `nom_generique,nom_laboratoire,table_source`
`table_source` ∈ `medicaments_ref` | `parapharma_ref`
`nom_generique` vide → `NULL` (non classé).

```bash
# dry-run
node scripts/importLaboratoiresRefCsv.js chemin/vers/labs.csv

# apply
CONFIRM=LABORATOIRES_REF_CSV \
  node scripts/importLaboratoiresRefCsv.js chemin/vers/labs.csv --apply
```

### 3. Contrôles minimaux

```sql
SELECT column_name FROM information_schema.columns
WHERE table_name = 'laboratoires_ref' ORDER BY 1;

SELECT to_regprocedure('public.admin_laboratoires_generiques_list(text,integer,integer)');

SELECT COUNT(*) FROM laboratoires_ref WHERE nom_generique IS NULL;
```

## Obsolète après M029

- Tables : `laboratoires_aliases`, `laboratoires_medicaments`, `laboratoires_parapharma`
- Fonctions M028 : `admin_laboratoires_list`, `admin_laboratoire_get`,
  `admin_laboratoire_create`, `admin_laboratoire_alias_create`
- Scripts init/merge/reset M026 (ne plus utiliser sur le nouveau schéma)

## Hors scope

- Production, déploiement, bascule `DATABASE_URL` applicative.
