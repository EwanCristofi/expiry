-- M029 — Simplification référentiel laboratoires (une seule table).
-- Clone-first. Fail-closed. Pas de CASCADE sur DROP ROLE.
--
-- Remplace le modèle M026 (ref + aliases + liaisons CIP/GTIN) par :
--   laboratoires_ref(id, nom_generique, nom_laboratoire, table_source, …)
--
-- Ne modifie PAS medicaments_ref / parapharma_ref (colonnes texte inchangées).
-- Ne touche PAS aux scans ni aux données produits.
--
-- Dépendances dures : M014 (expiry_runtime / expiry_app), M027
--   (expiry_laboratoires_owner + membership SET opérationnelle).
-- Exécution : login migration (session_user = current_user), UNE transaction
--   (SET LOCAL ROLE + GRANT/REVOKE CREATE temporaires).
-- PostgreSQL ≥ 16.

-- ---------------------------------------------------------------------------
-- Phase 0 — Guards
-- ---------------------------------------------------------------------------
DO $m029_guard$
DECLARE
  v_num integer := current_setting('server_version_num')::integer;
  v_role pg_catalog.pg_roles%ROWTYPE;
  v_has_operational boolean;
  v_fn text;
BEGIN
  IF v_num < 160000 THEN
    RAISE EXCEPTION
      'M029 requires PostgreSQL 16+. Got server_version_num=%',
      v_num;
  END IF;

  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'M029: current_user (%) <> session_user (%); refuse SET ROLE before migration',
      current_user,
      session_user;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'expiry_app') THEN
    RAISE EXCEPTION 'M029: role expiry_app missing (M014 prerequisite)';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'expiry_runtime') THEN
    RAISE EXCEPTION 'M029: role expiry_runtime missing (M014 prerequisite)';
  END IF;

  SELECT * INTO v_role
  FROM pg_catalog.pg_roles
  WHERE rolname = 'expiry_laboratoires_owner';

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'M029: role expiry_laboratoires_owner missing; sql/027_laboratoires_owner.sql is a hard prerequisite';
  END IF;

  IF NOT (
    NOT v_role.rolcanlogin
    AND NOT v_role.rolinherit
    AND NOT v_role.rolsuper
    AND NOT v_role.rolbypassrls
    AND NOT v_role.rolcreatedb
    AND NOT v_role.rolcreaterole
  ) THEN
    RAISE EXCEPTION 'M029: expiry_laboratoires_owner unexpected attributes';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles gr ON gr.oid = m.roleid
    JOIN pg_catalog.pg_roles mem ON mem.oid = m.member
    WHERE gr.rolname = 'expiry_laboratoires_owner'
      AND mem.rolname = session_user::text
      AND m.set_option IS TRUE
      AND m.inherit_option IS FALSE
      AND m.admin_option IS FALSE
  ) INTO v_has_operational;

  IF v_has_operational IS NOT TRUE THEN
    RAISE EXCEPTION
      'M029: session_user=% lacks operational SET on expiry_laboratoires_owner (M027)',
      session_user;
  END IF;

  IF NOT has_schema_privilege('expiry_runtime', 'public', 'USAGE') THEN
    RAISE EXCEPTION
      'M029: expiry_runtime lacks USAGE on schema public';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'medicaments_ref'
      AND column_name = 'laboratoire'
      AND data_type = 'text'
  ) THEN
    RAISE EXCEPTION 'M029: medicaments_ref.laboratoire missing (sql/006 prerequisite)';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'parapharma_ref'
      AND column_name = 'laboratoire'
      AND data_type = 'text'
  ) THEN
    RAISE EXCEPTION 'M029: parapharma_ref.laboratoire missing (sql/006 prerequisite)';
  END IF;

  -- Refuse si une fonction M029 est déjà présente (non-rejeu partiel).
  FOREACH v_fn IN ARRAY ARRAY[
    'admin_laboratoires_generiques_list(text,integer,integer)',
    'admin_laboratoire_generique_get(text)',
    'admin_laboratoires_unclassified_list(text,integer,integer)',
    'admin_laboratoire_set_generique(uuid,text)'
  ] LOOP
    IF pg_catalog.to_regprocedure('public.' || v_fn) IS NOT NULL THEN
      RAISE EXCEPTION
        'M029: public.% already present; refusing re-run / silent repair',
        v_fn;
    END IF;
  END LOOP;
END
$m029_guard$;

-- ---------------------------------------------------------------------------
-- Phase 1 — Drop DEFINER M028 (si présents)
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.admin_laboratoires_list(text, integer, integer);
DROP FUNCTION IF EXISTS public.admin_laboratoire_get(uuid);
DROP FUNCTION IF EXISTS public.admin_laboratoire_create(text);
DROP FUNCTION IF EXISTS public.admin_laboratoire_alias_create(uuid, text);

-- ---------------------------------------------------------------------------
-- Phase 2 — Drop tables liaison / aliases M026
-- ---------------------------------------------------------------------------
DROP TABLE IF EXISTS public.laboratoires_medicaments;
DROP TABLE IF EXISTS public.laboratoires_parapharma;
DROP TABLE IF EXISTS public.laboratoires_aliases;

-- ---------------------------------------------------------------------------
-- Phase 3 — Remplacer laboratoires_ref
-- ---------------------------------------------------------------------------
DROP TABLE IF EXISTS public.laboratoires_ref;

CREATE TABLE public.laboratoires_ref (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  nom_generique    text NULL,
  nom_laboratoire  text NOT NULL,
  table_source     text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT laboratoires_ref_nom_laboratoire_nonempty
    CHECK (length(btrim(nom_laboratoire)) > 0),
  CONSTRAINT laboratoires_ref_nom_generique_nonempty
    CHECK (
      nom_generique IS NULL
      OR length(btrim(nom_generique)) > 0
    ),
  CONSTRAINT laboratoires_ref_table_source_check
    CHECK (table_source IN ('medicaments_ref', 'parapharma_ref')),
  CONSTRAINT laboratoires_ref_source_nom_key
    UNIQUE (table_source, nom_laboratoire)
);

COMMENT ON TABLE public.laboratoires_ref IS
  'M029 mapping nom générique ↔ nom catalogue + table source. Pas de fusion automatique.';
COMMENT ON COLUMN public.laboratoires_ref.nom_generique IS
  'Libellé canonique pour la liste déroulante. NULL = non classé.';
COMMENT ON COLUMN public.laboratoires_ref.nom_laboratoire IS
  'Nom exact tel que présent dans medicaments_ref.laboratoire ou parapharma_ref.laboratoire.';
COMMENT ON COLUMN public.laboratoires_ref.table_source IS
  'Origine contrôlée : medicaments_ref | parapharma_ref (jamais interpolé en SQL dynamique).';

CREATE INDEX laboratoires_ref_nom_generique_idx
  ON public.laboratoires_ref (nom_generique)
  WHERE nom_generique IS NOT NULL;

CREATE INDEX laboratoires_ref_nom_laboratoire_idx
  ON public.laboratoires_ref (nom_laboratoire);

-- ---------------------------------------------------------------------------
-- Phase 4 — Seed depuis catalogues (nom_generique = NULL, jamais auto-classé)
-- ---------------------------------------------------------------------------
INSERT INTO public.laboratoires_ref (nom_laboratoire, table_source, nom_generique)
SELECT DISTINCT btrim(m.laboratoire), 'medicaments_ref', NULL
FROM public.medicaments_ref AS m
WHERE m.laboratoire IS NOT NULL
  AND length(btrim(m.laboratoire)) > 0
ON CONFLICT ON CONSTRAINT laboratoires_ref_source_nom_key DO NOTHING;

INSERT INTO public.laboratoires_ref (nom_laboratoire, table_source, nom_generique)
SELECT DISTINCT btrim(p.laboratoire), 'parapharma_ref', NULL
FROM public.parapharma_ref AS p
WHERE p.laboratoire IS NOT NULL
  AND length(btrim(p.laboratoire)) > 0
ON CONFLICT ON CONSTRAINT laboratoires_ref_source_nom_key DO NOTHING;

-- ---------------------------------------------------------------------------
-- Phase 5 — Privileges table
-- ---------------------------------------------------------------------------
REVOKE ALL ON TABLE public.laboratoires_ref FROM PUBLIC;
REVOKE ALL ON TABLE public.laboratoires_ref FROM expiry_app;
REVOKE ALL ON TABLE public.laboratoires_ref FROM expiry_runtime;
REVOKE ALL ON TABLE public.laboratoires_ref FROM expiry_laboratoires_owner;

GRANT SELECT ON TABLE public.laboratoires_ref TO expiry_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.laboratoires_ref TO expiry_laboratoires_owner;
GRANT USAGE ON SCHEMA public TO expiry_laboratoires_owner;

-- ---------------------------------------------------------------------------
-- Phase 6 — CREATE temporaire + fonctions DEFINER
-- ---------------------------------------------------------------------------
GRANT CREATE ON SCHEMA public TO expiry_laboratoires_owner;

SET LOCAL ROLE expiry_laboratoires_owner;

CREATE FUNCTION public.admin_laboratoires_generiques_list(
  p_q text,
  p_limit integer,
  p_offset integer
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $body$
DECLARE
  v_limit integer;
  v_offset integer;
  v_key text;
  v_pattern text;
  v_total integer;
  v_items jsonb;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 THEN
    v_limit := 50;
  ELSIF p_limit > 100 THEN
    v_limit := 100;
  ELSE
    v_limit := p_limit;
  END IF;

  IF p_offset IS NULL OR p_offset < 0 THEN
    v_offset := 0;
  ELSIF p_offset > 10000 THEN
    RAISE EXCEPTION USING
      ERRCODE = '22023',
      MESSAGE = 'expiry:offset_too_large';
  ELSE
    v_offset := p_offset;
  END IF;

  IF p_q IS NULL OR btrim(p_q) = '' THEN
    v_key := NULL;
  ELSE
    IF char_length(btrim(p_q)) > 200 THEN
      RAISE EXCEPTION USING
        ERRCODE = '22023',
        MESSAGE = 'expiry:bad_param';
    END IF;
    v_key := lower(btrim(p_q));
    v_pattern :=
      '%'
      || replace(replace(replace(v_key, '!', '!!'), '%', '!%'), '_', '!_')
      || '%';
  END IF;

  IF v_pattern IS NULL THEN
    SELECT COALESCE(COUNT(DISTINCT r.nom_generique)::integer, 0)
    INTO v_total
    FROM public.laboratoires_ref AS r
    WHERE r.nom_generique IS NOT NULL;

    SELECT COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'nom_generique', x.nom_generique,
          'nb_noms', x.nb_noms
        )
        ORDER BY lower(x.nom_generique) ASC
      ),
      '[]'::jsonb
    )
    INTO v_items
    FROM (
      SELECT r.nom_generique, COUNT(*)::integer AS nb_noms
      FROM public.laboratoires_ref AS r
      WHERE r.nom_generique IS NOT NULL
      GROUP BY r.nom_generique
      ORDER BY lower(r.nom_generique) ASC
      LIMIT v_limit
      OFFSET v_offset
    ) AS x;
  ELSE
    SELECT COALESCE(COUNT(DISTINCT r.nom_generique)::integer, 0)
    INTO v_total
    FROM public.laboratoires_ref AS r
    WHERE r.nom_generique IS NOT NULL
      AND lower(r.nom_generique) LIKE v_pattern ESCAPE '!';

    SELECT COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'nom_generique', x.nom_generique,
          'nb_noms', x.nb_noms
        )
        ORDER BY lower(x.nom_generique) ASC
      ),
      '[]'::jsonb
    )
    INTO v_items
    FROM (
      SELECT r.nom_generique, COUNT(*)::integer AS nb_noms
      FROM public.laboratoires_ref AS r
      WHERE r.nom_generique IS NOT NULL
        AND lower(r.nom_generique) LIKE v_pattern ESCAPE '!'
      GROUP BY r.nom_generique
      ORDER BY lower(r.nom_generique) ASC
      LIMIT v_limit
      OFFSET v_offset
    ) AS x;
  END IF;

  RETURN jsonb_build_object(
    'total', v_total,
    'limit', v_limit,
    'offset', v_offset,
    'items', COALESCE(v_items, '[]'::jsonb)
  );
END;
$body$;

CREATE FUNCTION public.admin_laboratoire_generique_get(p_nom_generique text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $body$
DECLARE
  v_nom text;
  v_rows jsonb;
BEGIN
  IF p_nom_generique IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
  END IF;
  v_nom := btrim(p_nom_generique);
  IF v_nom = '' OR char_length(v_nom) > 100 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
  END IF;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', r.id,
        'nom_generique', r.nom_generique,
        'nom_laboratoire', r.nom_laboratoire,
        'table_source', r.table_source,
        'created_at', r.created_at,
        'updated_at', r.updated_at
      )
      ORDER BY r.table_source ASC, lower(r.nom_laboratoire) ASC, r.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_rows
  FROM public.laboratoires_ref AS r
  WHERE r.nom_generique = v_nom;

  IF v_rows = '[]'::jsonb THEN
    RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'expiry:not_found';
  END IF;

  RETURN jsonb_build_object(
    'nom_generique', v_nom,
    'rows', v_rows
  );
END;
$body$;

CREATE FUNCTION public.admin_laboratoires_unclassified_list(
  p_q text,
  p_limit integer,
  p_offset integer
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $body$
DECLARE
  v_limit integer;
  v_offset integer;
  v_key text;
  v_pattern text;
  v_total integer;
  v_items jsonb;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 THEN
    v_limit := 50;
  ELSIF p_limit > 100 THEN
    v_limit := 100;
  ELSE
    v_limit := p_limit;
  END IF;

  IF p_offset IS NULL OR p_offset < 0 THEN
    v_offset := 0;
  ELSIF p_offset > 10000 THEN
    RAISE EXCEPTION USING
      ERRCODE = '22023',
      MESSAGE = 'expiry:offset_too_large';
  ELSE
    v_offset := p_offset;
  END IF;

  IF p_q IS NULL OR btrim(p_q) = '' THEN
    v_key := NULL;
  ELSE
    IF char_length(btrim(p_q)) > 200 THEN
      RAISE EXCEPTION USING
        ERRCODE = '22023',
        MESSAGE = 'expiry:bad_param';
    END IF;
    v_key := lower(btrim(p_q));
    v_pattern :=
      '%'
      || replace(replace(replace(v_key, '!', '!!'), '%', '!%'), '_', '!_')
      || '%';
  END IF;

  IF v_pattern IS NULL THEN
    SELECT COALESCE(COUNT(*)::integer, 0)
    INTO v_total
    FROM public.laboratoires_ref AS r
    WHERE r.nom_generique IS NULL;

    SELECT COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'id', x.id,
          'nom_generique', x.nom_generique,
          'nom_laboratoire', x.nom_laboratoire,
          'table_source', x.table_source,
          'created_at', x.created_at,
          'updated_at', x.updated_at
        )
        ORDER BY x.table_source ASC, lower(x.nom_laboratoire) ASC, x.id ASC
      ),
      '[]'::jsonb
    )
    INTO v_items
    FROM (
      SELECT *
      FROM public.laboratoires_ref AS r
      WHERE r.nom_generique IS NULL
      ORDER BY r.table_source ASC, lower(r.nom_laboratoire) ASC, r.id ASC
      LIMIT v_limit
      OFFSET v_offset
    ) AS x;
  ELSE
    SELECT COALESCE(COUNT(*)::integer, 0)
    INTO v_total
    FROM public.laboratoires_ref AS r
    WHERE r.nom_generique IS NULL
      AND lower(r.nom_laboratoire) LIKE v_pattern ESCAPE '!';

    SELECT COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'id', x.id,
          'nom_generique', x.nom_generique,
          'nom_laboratoire', x.nom_laboratoire,
          'table_source', x.table_source,
          'created_at', x.created_at,
          'updated_at', x.updated_at
        )
        ORDER BY x.table_source ASC, lower(x.nom_laboratoire) ASC, x.id ASC
      ),
      '[]'::jsonb
    )
    INTO v_items
    FROM (
      SELECT *
      FROM public.laboratoires_ref AS r
      WHERE r.nom_generique IS NULL
        AND lower(r.nom_laboratoire) LIKE v_pattern ESCAPE '!'
      ORDER BY r.table_source ASC, lower(r.nom_laboratoire) ASC, r.id ASC
      LIMIT v_limit
      OFFSET v_offset
    ) AS x;
  END IF;

  RETURN jsonb_build_object(
    'total', v_total,
    'limit', v_limit,
    'offset', v_offset,
    'items', COALESCE(v_items, '[]'::jsonb)
  );
END;
$body$;

CREATE FUNCTION public.admin_laboratoire_set_generique(
  p_id uuid,
  p_nom_generique text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $body$
DECLARE
  v_nom text;
  v_row public.laboratoires_ref%ROWTYPE;
BEGIN
  IF p_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
  END IF;

  IF p_nom_generique IS NULL OR btrim(p_nom_generique) = '' THEN
    v_nom := NULL;
  ELSE
    v_nom := btrim(p_nom_generique);
    IF char_length(v_nom) > 100 THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
    END IF;
  END IF;

  UPDATE public.laboratoires_ref AS r
  SET
    nom_generique = v_nom,
    updated_at = now()
  WHERE r.id = p_id
  RETURNING * INTO v_row;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'expiry:not_found';
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'row', jsonb_build_object(
      'id', v_row.id,
      'nom_generique', v_row.nom_generique,
      'nom_laboratoire', v_row.nom_laboratoire,
      'table_source', v_row.table_source,
      'created_at', v_row.created_at,
      'updated_at', v_row.updated_at
    )
  );
END;
$body$;

REVOKE ALL ON FUNCTION public.admin_laboratoires_generiques_list(text, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_laboratoire_generique_get(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_laboratoires_unclassified_list(text, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_laboratoire_set_generique(uuid, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.admin_laboratoires_generiques_list(text, integer, integer) TO expiry_runtime;
GRANT EXECUTE ON FUNCTION public.admin_laboratoire_generique_get(text) TO expiry_runtime;
GRANT EXECUTE ON FUNCTION public.admin_laboratoires_unclassified_list(text, integer, integer) TO expiry_runtime;
GRANT EXECUTE ON FUNCTION public.admin_laboratoire_set_generique(uuid, text) TO expiry_runtime;

DO $m029_grant_migrator$
BEGIN
  IF current_user IS DISTINCT FROM session_user
     AND current_user IS DISTINCT FROM 'expiry_laboratoires_owner' THEN
    RAISE EXCEPTION
      'M029 grant_migrator: unexpected current_user=%',
      current_user;
  END IF;

  EXECUTE format(
    'GRANT EXECUTE ON FUNCTION public.admin_laboratoires_generiques_list(text, integer, integer) TO %I',
    session_user
  );
  EXECUTE format(
    'GRANT EXECUTE ON FUNCTION public.admin_laboratoire_generique_get(text) TO %I',
    session_user
  );
  EXECUTE format(
    'GRANT EXECUTE ON FUNCTION public.admin_laboratoires_unclassified_list(text, integer, integer) TO %I',
    session_user
  );
  EXECUTE format(
    'GRANT EXECUTE ON FUNCTION public.admin_laboratoire_set_generique(uuid, text) TO %I',
    session_user
  );
END
$m029_grant_migrator$;

RESET ROLE;

REVOKE CREATE ON SCHEMA public FROM expiry_laboratoires_owner;

-- ---------------------------------------------------------------------------
-- Phase 7 — Post-conditions
-- ---------------------------------------------------------------------------
DO $m029_post$
DECLARE
  v_relowner name;
  v_col_ok boolean;
  v_confname text;
  v_fn text;
  v_acl_bad text;
  v_owner name;
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'M029 post: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind = 'r'
      AND c.relname IN (
        'laboratoires_aliases',
        'laboratoires_medicaments',
        'laboratoires_parapharma'
      )
  ) THEN
    RAISE EXCEPTION 'M029 post: old M026 link/alias tables still present';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'laboratoires_ref'
      AND c.relkind = 'r'
  ) THEN
    RAISE EXCEPTION 'M029 post: table public.laboratoires_ref missing';
  END IF;

  SELECT pg_catalog.pg_get_userbyid(c.relowner)
  INTO v_relowner
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'laboratoires_ref'
    AND c.relkind = 'r';

  IF v_relowner IS DISTINCT FROM session_user::text THEN
    RAISE EXCEPTION
      'M029 post: laboratoires_ref owner is %, expected session_user=%',
      COALESCE(v_relowner, '<missing>'),
      session_user;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'laboratoires_ref'
      AND column_name IN ('nom_canonique', 'nom_normalise')
  ) THEN
    RAISE EXCEPTION 'M029 post: legacy columns nom_canonique/nom_normalise still present';
  END IF;

  FOREACH v_confname IN ARRAY ARRAY[
    'id',
    'nom_generique',
    'nom_laboratoire',
    'table_source',
    'created_at',
    'updated_at'
  ] LOOP
    SELECT EXISTS (
      SELECT 1
      FROM information_schema.columns c
      WHERE c.table_schema = 'public'
        AND c.table_name = 'laboratoires_ref'
        AND c.column_name = v_confname
    ) INTO v_col_ok;
    IF v_col_ok IS NOT TRUE THEN
      RAISE EXCEPTION 'M029 post: column laboratoires_ref.% missing', v_confname;
    END IF;
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conname = 'laboratoires_ref_source_nom_key'
      AND c.contype = 'u'
  ) THEN
    RAISE EXCEPTION 'M029 post: unique (table_source, nom_laboratoire) missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conname = 'laboratoires_ref_table_source_check'
      AND c.contype = 'c'
  ) THEN
    RAISE EXCEPTION 'M029 post: table_source CHECK missing';
  END IF;

  IF NOT pg_catalog.has_table_privilege('expiry_app', 'public.laboratoires_ref', 'SELECT') THEN
    RAISE EXCEPTION 'M029 post: expiry_app lacks SELECT on laboratoires_ref';
  END IF;

  IF pg_catalog.has_table_privilege('expiry_app', 'public.laboratoires_ref', 'INSERT')
     OR pg_catalog.has_table_privilege('expiry_app', 'public.laboratoires_ref', 'UPDATE')
     OR pg_catalog.has_table_privilege('expiry_app', 'public.laboratoires_ref', 'DELETE')
  THEN
    RAISE EXCEPTION 'M029 post: expiry_app must not write laboratoires_ref';
  END IF;

  IF pg_catalog.has_table_privilege('expiry_runtime', 'public.laboratoires_ref', 'SELECT')
     OR pg_catalog.has_table_privilege('expiry_runtime', 'public.laboratoires_ref', 'INSERT')
     OR pg_catalog.has_table_privilege('expiry_runtime', 'public.laboratoires_ref', 'UPDATE')
     OR pg_catalog.has_table_privilege('expiry_runtime', 'public.laboratoires_ref', 'DELETE')
  THEN
    RAISE EXCEPTION 'M029 post: expiry_runtime must not have table privileges on laboratoires_ref';
  END IF;

  IF NOT pg_catalog.has_table_privilege(
       'expiry_laboratoires_owner', 'public.laboratoires_ref', 'SELECT'
     )
     OR NOT pg_catalog.has_table_privilege(
       'expiry_laboratoires_owner', 'public.laboratoires_ref', 'INSERT'
     )
     OR NOT pg_catalog.has_table_privilege(
       'expiry_laboratoires_owner', 'public.laboratoires_ref', 'UPDATE'
     )
  THEN
    RAISE EXCEPTION
      'M029 post: expiry_laboratoires_owner lacks SELECT/INSERT/UPDATE on laboratoires_ref';
  END IF;

  IF pg_catalog.has_table_privilege(
       'expiry_laboratoires_owner', 'public.laboratoires_ref', 'DELETE'
     )
  THEN
    RAISE EXCEPTION
      'M029 post: expiry_laboratoires_owner must not have DELETE on laboratoires_ref';
  END IF;

  FOREACH v_fn IN ARRAY ARRAY[
    'admin_laboratoires_generiques_list(text,integer,integer)',
    'admin_laboratoire_generique_get(text)',
    'admin_laboratoires_unclassified_list(text,integer,integer)',
    'admin_laboratoire_set_generique(uuid,text)'
  ] LOOP
    IF pg_catalog.to_regprocedure('public.' || v_fn) IS NULL THEN
      RAISE EXCEPTION 'M029 post: function public.% missing', v_fn;
    END IF;

    SELECT pg_catalog.pg_get_userbyid(p.proowner)
    INTO v_owner
    FROM pg_catalog.pg_proc p
    WHERE p.oid = pg_catalog.to_regprocedure('public.' || v_fn);

    IF v_owner IS DISTINCT FROM 'expiry_laboratoires_owner' THEN
      RAISE EXCEPTION
        'M029 post: % owner is %, expected expiry_laboratoires_owner',
        v_fn,
        COALESCE(v_owner, '<missing>');
    END IF;
  END LOOP;

  IF has_schema_privilege('expiry_laboratoires_owner', 'public', 'CREATE') THEN
    RAISE EXCEPTION
      'M029 post: expiry_laboratoires_owner must not retain CREATE on public';
  END IF;

  SELECT string_agg(format('%s:%s', c.relname, x.privilege_type), ', ')
  INTO v_acl_bad
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL pg_catalog.aclexplode(
    COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))
  ) x
  WHERE n.nspname = 'public'
    AND c.relname = 'laboratoires_ref'
    AND c.relkind = 'r'
    AND x.grantee = 0
    AND x.privilege_type IN (
      'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'
    );

  IF v_acl_bad IS NOT NULL THEN
    RAISE EXCEPTION 'M029 post: unexpected PUBLIC privilege(s): %', v_acl_bad;
  END IF;
END
$m029_post$;
