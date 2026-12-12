-- M026 — Socle référentiel laboratoires + liaisons typées.
-- Idempotent (CREATE IF NOT EXISTS). Sans backfill. Sans ALTER des catalogues.
--
-- Ne modifie PAS :
--   medicaments_ref.laboratoire / parapharma_ref.laboratoire (colonnes texte),
--   scans, parapharma_ref_creations, try_create_parapharma_ref.
--
-- Dépendances dures : medicaments_ref.cip13 varchar(13), parapharma_ref.gtin varchar(14),
--   users.id uuid, sql/006_laboratoire.sql (colonnes laboratoire présentes).
-- Exécution : login migration (session_user = current_user), sans SET ROLE.
-- PostgreSQL ≥ 16 (aligné fondation rôles).

-- ---------------------------------------------------------------------------
-- 0) Gardes
-- ---------------------------------------------------------------------------
DO $m026_guard$
DECLARE
  v_num integer := current_setting('server_version_num')::integer;
  v_users_id_type text;
BEGIN
  IF v_num < 160000 THEN
    RAISE EXCEPTION
      'M026 requires PostgreSQL 16+. Got server_version_num=%',
      v_num;
  END IF;

  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'M026: current_user (%) <> session_user (%); refuse SET ROLE before migration',
      current_user,
      session_user;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'medicaments_ref'
      AND column_name = 'cip13'
      AND data_type = 'character varying'
      AND character_maximum_length = 13
  ) THEN
    RAISE EXCEPTION 'M026: medicaments_ref.cip13 varchar(13) missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'parapharma_ref'
      AND column_name = 'gtin'
      AND data_type = 'character varying'
      AND character_maximum_length = 14
  ) THEN
    RAISE EXCEPTION 'M026: parapharma_ref.gtin varchar(14) missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'medicaments_ref'
      AND column_name = 'laboratoire'
      AND data_type = 'text'
  ) THEN
    RAISE EXCEPTION 'M026: medicaments_ref.laboratoire missing (sql/006 prerequisite)';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'parapharma_ref'
      AND column_name = 'laboratoire'
      AND data_type = 'text'
  ) THEN
    RAISE EXCEPTION 'M026: parapharma_ref.laboratoire missing (sql/006 prerequisite)';
  END IF;

  SELECT c.data_type
  INTO v_users_id_type
  FROM information_schema.columns c
  WHERE c.table_schema = 'public'
    AND c.table_name = 'users'
    AND c.column_name = 'id';

  IF v_users_id_type IS DISTINCT FROM 'uuid' THEN
    RAISE EXCEPTION
      'M026: users.id must be uuid for linked_by FK; got %',
      COALESCE(v_users_id_type, '<missing>');
  END IF;
END
$m026_guard$;

-- ---------------------------------------------------------------------------
-- 1) laboratoires_ref — référentiel canonique
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.laboratoires_ref (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  nom_canonique   text NOT NULL,
  nom_normalise   text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT laboratoires_ref_nom_canonique_nonempty
    CHECK (length(btrim(nom_canonique)) > 0),
  CONSTRAINT laboratoires_ref_nom_normalise_nonempty
    CHECK (length(btrim(nom_normalise)) > 0),
  -- nom_normalise attendu = lower(btrim(nom_canonique)) côté application (pas plus agressif).
  CONSTRAINT laboratoires_ref_nom_canonique_key UNIQUE (nom_canonique),
  CONSTRAINT laboratoires_ref_nom_normalise_key UNIQUE (nom_normalise)
);

COMMENT ON TABLE public.laboratoires_ref IS
  'M026 référentiel canonique des laboratoires (admin plateforme). Aucune fusion automatique.';
COMMENT ON COLUMN public.laboratoires_ref.nom_canonique IS
  'Libellé d''affichage officiel (conservé tel que validé).';
COMMENT ON COLUMN public.laboratoires_ref.nom_normalise IS
  'Clé de dédoublonnage (typ. lower(btrim(nom_canonique))). UNIQUE.';

-- ---------------------------------------------------------------------------
-- 2) laboratoires_aliases — appellations sources
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.laboratoires_aliases (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  laboratoire_id   uuid NOT NULL
    REFERENCES public.laboratoires_ref (id)
    ON UPDATE NO ACTION
    ON DELETE CASCADE,
  alias            text NOT NULL,
  alias_normalise  text NOT NULL,
  source           text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT laboratoires_aliases_alias_nonempty
    CHECK (length(btrim(alias)) > 0),
  CONSTRAINT laboratoires_aliases_alias_normalise_nonempty
    CHECK (length(btrim(alias_normalise)) > 0),
  CONSTRAINT laboratoires_aliases_source_nonempty
    CHECK (length(btrim(source)) > 0),
  CONSTRAINT laboratoires_aliases_alias_key UNIQUE (alias),
  CONSTRAINT laboratoires_aliases_alias_normalise_key UNIQUE (alias_normalise)
);

COMMENT ON TABLE public.laboratoires_aliases IS
  'M026 appellations observées (BDPM, LGO, CSV, manuel). Rapprochement = INSERT alias validé.';
COMMENT ON COLUMN public.laboratoires_aliases.source IS
  'Origine contrôlée côté appli : bdpm | lgo | csv | manuel | seed | …';

CREATE INDEX IF NOT EXISTS laboratoires_aliases_laboratoire_id_idx
  ON public.laboratoires_aliases (laboratoire_id);

CREATE INDEX IF NOT EXISTS laboratoires_aliases_source_idx
  ON public.laboratoires_aliases (source);

-- ---------------------------------------------------------------------------
-- 3) laboratoires_medicaments — liaison 1–1 typée
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.laboratoires_medicaments (
  cip13            character varying(13) PRIMARY KEY
    REFERENCES public.medicaments_ref (cip13)
    ON UPDATE NO ACTION
    ON DELETE CASCADE,
  laboratoire_id   uuid NOT NULL
    REFERENCES public.laboratoires_ref (id)
    ON UPDATE NO ACTION
    ON DELETE RESTRICT,
  linked_at        timestamptz NOT NULL DEFAULT now(),
  link_source      text NOT NULL DEFAULT 'manuel',
  linked_by        uuid NULL
    REFERENCES public.users (id)
    ON UPDATE NO ACTION
    ON DELETE SET NULL,

  CONSTRAINT laboratoires_medicaments_link_source_nonempty
    CHECK (length(btrim(link_source)) > 0)
);

COMMENT ON TABLE public.laboratoires_medicaments IS
  'M026 association médicament → laboratoire. PK cip13 = au plus un labo. Pas d''UPSERT écrasant.';
COMMENT ON COLUMN public.laboratoires_medicaments.link_source IS
  'manuel | import_csv | backfill_seed | …';

CREATE INDEX IF NOT EXISTS laboratoires_medicaments_laboratoire_id_idx
  ON public.laboratoires_medicaments (laboratoire_id);

-- ---------------------------------------------------------------------------
-- 4) laboratoires_parapharma — liaison 1–1 typée
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.laboratoires_parapharma (
  gtin             character varying(14) PRIMARY KEY
    REFERENCES public.parapharma_ref (gtin)
    ON UPDATE NO ACTION
    ON DELETE CASCADE,
  laboratoire_id   uuid NOT NULL
    REFERENCES public.laboratoires_ref (id)
    ON UPDATE NO ACTION
    ON DELETE RESTRICT,
  linked_at        timestamptz NOT NULL DEFAULT now(),
  link_source      text NOT NULL DEFAULT 'manuel',
  linked_by        uuid NULL
    REFERENCES public.users (id)
    ON UPDATE NO ACTION
    ON DELETE SET NULL,

  CONSTRAINT laboratoires_parapharma_link_source_nonempty
    CHECK (length(btrim(link_source)) > 0)
);

COMMENT ON TABLE public.laboratoires_parapharma IS
  'M026 association parapharma → laboratoire. PK gtin = au plus un labo. Pas d''UPSERT écrasant.';

CREATE INDEX IF NOT EXISTS laboratoires_parapharma_laboratoire_id_idx
  ON public.laboratoires_parapharma (laboratoire_id);

-- ---------------------------------------------------------------------------
-- 5) Privileges — catalogues globaux, hors RLS pharmacie
-- Phase 1 : aucun GRANT SELECT/WRITE à expiry_app (lecture runtime non requise).
-- ---------------------------------------------------------------------------
REVOKE ALL ON TABLE public.laboratoires_ref FROM PUBLIC;
REVOKE ALL ON TABLE public.laboratoires_aliases FROM PUBLIC;
REVOKE ALL ON TABLE public.laboratoires_medicaments FROM PUBLIC;
REVOKE ALL ON TABLE public.laboratoires_parapharma FROM PUBLIC;

REVOKE ALL ON TABLE public.laboratoires_ref FROM expiry_app;
REVOKE ALL ON TABLE public.laboratoires_aliases FROM expiry_app;
REVOKE ALL ON TABLE public.laboratoires_medicaments FROM expiry_app;
REVOKE ALL ON TABLE public.laboratoires_parapharma FROM expiry_app;

-- ---------------------------------------------------------------------------
-- 6) Post-conditions — échouent si structure divergente (y compris IF NOT EXISTS)
-- ---------------------------------------------------------------------------
DO $m026_post$
DECLARE
  v_rel text;
  v_col text;
  v_app_oid oid;
  v_acl_bad text;
  v_confname text;
  v_idx text;
  v_relowner name;
  v_col_ok boolean;
  v_fk_ok boolean;
  v_priv text;
  v_eff_bad text;
  -- confdeltype / confupdtype : a=NO ACTION, r=RESTRICT, c=CASCADE, n=SET NULL
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'M026 post: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  FOREACH v_rel IN ARRAY ARRAY[
    'laboratoires_ref',
    'laboratoires_aliases',
    'laboratoires_medicaments',
    'laboratoires_parapharma'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relname = v_rel
        AND c.relkind = 'r'
    ) THEN
      RAISE EXCEPTION 'M026 post: table public.% missing', v_rel;
    END IF;

    SELECT pg_catalog.pg_get_userbyid(c.relowner)
    INTO v_relowner
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = v_rel
      AND c.relkind = 'r';

    IF v_relowner IS DISTINCT FROM session_user::text THEN
      RAISE EXCEPTION
        'M026 post: public.% owner is %, expected session_user=%',
        v_rel,
        COALESCE(v_relowner, '<missing>'),
        session_user;
    END IF;

    IF v_relowner = 'expiry_app' THEN
      RAISE EXCEPTION 'M026 post: public.% must not be owned by expiry_app', v_rel;
    END IF;
  END LOOP;

  -- Colonnes : type + nullabilité (échoue si table préexistante divergente)
  FOR v_rel, v_col, v_col_ok IN
    SELECT x.tbl, x.col,
      EXISTS (
        SELECT 1
        FROM information_schema.columns c
        WHERE c.table_schema = 'public'
          AND c.table_name = x.tbl
          AND c.column_name = x.col
          AND c.data_type = x.dtype
          AND c.is_nullable = x.nullable
          AND (
            x.char_len IS NULL
            OR c.character_maximum_length = x.char_len
          )
      )
    FROM (
      VALUES
        ('laboratoires_ref', 'id', 'uuid', NULL::integer, 'NO'),
        ('laboratoires_ref', 'nom_canonique', 'text', NULL, 'NO'),
        ('laboratoires_ref', 'nom_normalise', 'text', NULL, 'NO'),
        ('laboratoires_ref', 'created_at', 'timestamp with time zone', NULL, 'NO'),
        ('laboratoires_ref', 'updated_at', 'timestamp with time zone', NULL, 'NO'),
        ('laboratoires_aliases', 'id', 'uuid', NULL, 'NO'),
        ('laboratoires_aliases', 'laboratoire_id', 'uuid', NULL, 'NO'),
        ('laboratoires_aliases', 'alias', 'text', NULL, 'NO'),
        ('laboratoires_aliases', 'alias_normalise', 'text', NULL, 'NO'),
        ('laboratoires_aliases', 'source', 'text', NULL, 'NO'),
        ('laboratoires_aliases', 'created_at', 'timestamp with time zone', NULL, 'NO'),
        ('laboratoires_medicaments', 'cip13', 'character varying', 13, 'NO'),
        ('laboratoires_medicaments', 'laboratoire_id', 'uuid', NULL, 'NO'),
        ('laboratoires_medicaments', 'linked_at', 'timestamp with time zone', NULL, 'NO'),
        ('laboratoires_medicaments', 'link_source', 'text', NULL, 'NO'),
        ('laboratoires_medicaments', 'linked_by', 'uuid', NULL, 'YES'),
        ('laboratoires_parapharma', 'gtin', 'character varying', 14, 'NO'),
        ('laboratoires_parapharma', 'laboratoire_id', 'uuid', NULL, 'NO'),
        ('laboratoires_parapharma', 'linked_at', 'timestamp with time zone', NULL, 'NO'),
        ('laboratoires_parapharma', 'link_source', 'text', NULL, 'NO'),
        ('laboratoires_parapharma', 'linked_by', 'uuid', NULL, 'YES')
    ) AS x(tbl, col, dtype, char_len, nullable)
  LOOP
    IF v_col_ok IS NOT TRUE THEN
      RAISE EXCEPTION
        'M026 post: column %.% type/nullability mismatch (divergent preexisting table?)',
        v_rel,
        v_col;
    END IF;
  END LOOP;

  -- CHECK nonempty
  FOREACH v_confname IN ARRAY ARRAY[
    'laboratoires_ref_nom_canonique_nonempty',
    'laboratoires_ref_nom_normalise_nonempty',
    'laboratoires_aliases_alias_nonempty',
    'laboratoires_aliases_alias_normalise_nonempty',
    'laboratoires_aliases_source_nonempty',
    'laboratoires_medicaments_link_source_nonempty',
    'laboratoires_parapharma_link_source_nonempty'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint c
      WHERE c.conname = v_confname AND c.contype = 'c'
    ) THEN
      RAISE EXCEPTION 'M026 post: CHECK constraint % missing', v_confname;
    END IF;
  END LOOP;

  -- UNIQUE
  FOREACH v_confname IN ARRAY ARRAY[
    'laboratoires_ref_nom_normalise_key',
    'laboratoires_aliases_alias_normalise_key',
    'laboratoires_ref_nom_canonique_key',
    'laboratoires_aliases_alias_key'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint c
      WHERE c.conname = v_confname AND c.contype IN ('u', 'p')
    ) THEN
      RAISE EXCEPTION 'M026 post: unique constraint % missing', v_confname;
    END IF;
  END LOOP;

  -- PK
  FOREACH v_confname IN ARRAY ARRAY[
    'laboratoires_ref_pkey',
    'laboratoires_aliases_pkey',
    'laboratoires_medicaments_pkey',
    'laboratoires_parapharma_pkey'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint c
      WHERE c.conname = v_confname AND c.contype = 'p'
    ) THEN
      RAISE EXCEPTION 'M026 post: primary key % missing', v_confname;
    END IF;
  END LOOP;

  -- FK + ON UPDATE / ON DELETE + table référencée
  FOR v_confname, v_fk_ok IN
    SELECT x.conname,
      EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class rel ON rel.oid = c.conrelid
        JOIN pg_catalog.pg_namespace nrel ON nrel.oid = rel.relnamespace
        JOIN pg_catalog.pg_class frel ON frel.oid = c.confrelid
        JOIN pg_catalog.pg_namespace nfrel ON nfrel.oid = frel.relnamespace
        WHERE c.conname = x.conname
          AND c.contype = 'f'
          AND nrel.nspname = 'public'
          AND rel.relname = x.tbl
          AND nfrel.nspname = 'public'
          AND frel.relname = x.ftbl
          AND c.confupdtype = x.updtype
          AND c.confdeltype = x.deltype
      )
    FROM (
      VALUES
        (
          'laboratoires_aliases_laboratoire_id_fkey',
          'laboratoires_aliases',
          'laboratoires_ref',
          'a',
          'c'
        ),
        (
          'laboratoires_medicaments_cip13_fkey',
          'laboratoires_medicaments',
          'medicaments_ref',
          'a',
          'c'
        ),
        (
          'laboratoires_medicaments_laboratoire_id_fkey',
          'laboratoires_medicaments',
          'laboratoires_ref',
          'a',
          'r'
        ),
        (
          'laboratoires_medicaments_linked_by_fkey',
          'laboratoires_medicaments',
          'users',
          'a',
          'n'
        ),
        (
          'laboratoires_parapharma_gtin_fkey',
          'laboratoires_parapharma',
          'parapharma_ref',
          'a',
          'c'
        ),
        (
          'laboratoires_parapharma_laboratoire_id_fkey',
          'laboratoires_parapharma',
          'laboratoires_ref',
          'a',
          'r'
        ),
        (
          'laboratoires_parapharma_linked_by_fkey',
          'laboratoires_parapharma',
          'users',
          'a',
          'n'
        )
    ) AS x(conname, tbl, ftbl, updtype, deltype)
  LOOP
    IF v_fk_ok IS NOT TRUE THEN
      RAISE EXCEPTION
        'M026 post: FK % missing or ON UPDATE/DELETE/target mismatch',
        v_confname;
    END IF;
  END LOOP;

  -- Index non-PK attendus
  FOREACH v_idx IN ARRAY ARRAY[
    'laboratoires_aliases_laboratoire_id_idx',
    'laboratoires_aliases_source_idx',
    'laboratoires_medicaments_laboratoire_id_idx',
    'laboratoires_parapharma_laboratoire_id_idx'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_class idx
      JOIN pg_catalog.pg_namespace n ON n.oid = idx.relnamespace
      JOIN pg_catalog.pg_index i ON i.indexrelid = idx.oid
      WHERE n.nspname = 'public'
        AND idx.relname = v_idx
        AND idx.relkind = 'i'
        AND i.indisprimary IS NOT TRUE
    ) THEN
      RAISE EXCEPTION 'M026 post: index % missing', v_idx;
    END IF;
  END LOOP;

  SELECT oid INTO v_app_oid FROM pg_catalog.pg_roles WHERE rolname = 'expiry_app';
  IF v_app_oid IS NULL THEN
    RAISE EXCEPTION 'M026 post: role expiry_app missing';
  END IF;

  -- ACL explicites : aucun privilege table pour PUBLIC / expiry_app
  SELECT string_agg(format('%s:%s', c.relname, x.privilege_type), ', ' ORDER BY 1)
  INTO v_acl_bad
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL pg_catalog.aclexplode(
    COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))
  ) x
  WHERE n.nspname = 'public'
    AND c.relkind = 'r'
    AND c.relname = ANY (
      ARRAY[
        'laboratoires_ref',
        'laboratoires_aliases',
        'laboratoires_medicaments',
        'laboratoires_parapharma'
      ]
    )
    AND (
      x.grantee = 0 -- PUBLIC
      OR x.grantee = v_app_oid
    )
    AND x.privilege_type IN (
      'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'
    );

  IF v_acl_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'M026 post: unexpected PUBLIC/expiry_app privilege(s): %',
      v_acl_bad;
  END IF;

  -- Privilèges effectifs (memberships incluses) : expiry_app sans DML/lecture
  v_eff_bad := NULL;
  FOREACH v_rel IN ARRAY ARRAY[
    'laboratoires_ref',
    'laboratoires_aliases',
    'laboratoires_medicaments',
    'laboratoires_parapharma'
  ] LOOP
    FOREACH v_priv IN ARRAY ARRAY[
      'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'
    ] LOOP
      IF pg_catalog.has_table_privilege(
        'expiry_app',
        format('public.%I', v_rel),
        v_priv
      ) THEN
        v_eff_bad := COALESCE(v_eff_bad || ', ', '') || v_rel || ':' || v_priv;
      END IF;
    END LOOP;
  END LOOP;

  IF v_eff_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'M026 post: expiry_app has effective privilege(s): %',
      v_eff_bad;
  END IF;
END
$m026_post$;
