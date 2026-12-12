-- M028 — Admin laboratoires SECURITY DEFINER (Lot 1).
-- Fail-closed. Pas de CASCADE. Pas de transfert OWNER tables.
-- Pas de bascule DATABASE_URL.
--
-- Dépendances dures : M014, M026, M027 (expiry_laboratoires_owner + SELECT/INSERT).
-- Exécution : login migration (session_user), une seule transaction Neon HTTP.
-- PostgreSQL ≥ 16.
-- Rejeu : refusé si une des quatre fonctions est déjà présente.

-- ---------------------------------------------------------------------------
-- Phase 0 — Guards
-- ---------------------------------------------------------------------------
DO $m028_guard$
DECLARE
  v_num integer := current_setting('server_version_num')::integer;
  v_role pg_catalog.pg_roles%ROWTYPE;
  v_session_oid oid;
  v_has_operational boolean;
  v_fn text;
BEGIN
  IF v_num < 160000 THEN
    RAISE EXCEPTION
      'M028 requires PostgreSQL 16+. Got server_version_num=%',
      v_num;
  END IF;

  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'M028: current_user (%) <> session_user (%); refuse SET ROLE before migration',
      current_user,
      session_user;
  END IF;

  SELECT oid INTO v_session_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = session_user::text;

  IF v_session_oid IS NULL THEN
    RAISE EXCEPTION 'M028: session_user=% not found in pg_roles', session_user;
  END IF;

  SELECT * INTO v_role
  FROM pg_catalog.pg_roles
  WHERE rolname = 'expiry_laboratoires_owner';

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'M028: role expiry_laboratoires_owner missing; sql/027_laboratoires_owner.sql is a hard prerequisite';
  END IF;

  IF NOT (
    NOT v_role.rolcanlogin
    AND NOT v_role.rolinherit
    AND NOT v_role.rolsuper
    AND NOT v_role.rolbypassrls
    AND NOT v_role.rolcreatedb
    AND NOT v_role.rolcreaterole
  ) THEN
    RAISE EXCEPTION
      'M028: expiry_laboratoires_owner unexpected attributes';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'expiry_runtime') THEN
    RAISE EXCEPTION 'M028: role expiry_runtime missing (M014 prerequisite)';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'expiry_app') THEN
    RAISE EXCEPTION 'M028: role expiry_app missing (M014 prerequisite)';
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
      'M028: session_user=% lacks operational SET on expiry_laboratoires_owner (M027)',
      session_user;
  END IF;

  IF NOT has_table_privilege('expiry_laboratoires_owner', 'public.laboratoires_ref', 'SELECT')
     OR NOT has_table_privilege('expiry_laboratoires_owner', 'public.laboratoires_ref', 'INSERT')
     OR NOT has_table_privilege('expiry_laboratoires_owner', 'public.laboratoires_aliases', 'SELECT')
     OR NOT has_table_privilege('expiry_laboratoires_owner', 'public.laboratoires_aliases', 'INSERT')
  THEN
    RAISE EXCEPTION
      'M028: expiry_laboratoires_owner lacks SELECT/INSERT on laboratoires_ref/aliases (M027)';
  END IF;

  FOREACH v_fn IN ARRAY ARRAY[
    'admin_laboratoires_list(text,integer,integer)',
    'admin_laboratoire_get(uuid)',
    'admin_laboratoire_create(text)',
    'admin_laboratoire_alias_create(uuid,text)'
  ] LOOP
    IF pg_catalog.to_regprocedure('public.' || v_fn) IS NOT NULL THEN
      RAISE EXCEPTION
        'M028: public.% already present; refusing re-run / silent repair',
        v_fn;
    END IF;
  END LOOP;

  -- USAGE schema runtime (requis pour appeler des fonctions public.*) — vérifier, ne pas GRANT table
  IF NOT has_schema_privilege('expiry_runtime', 'public', 'USAGE') THEN
    RAISE EXCEPTION
      'M028: expiry_runtime lacks USAGE on schema public; fix schema ACL before DEFINER (do not GRANT table privileges)';
  END IF;
END
$m028_guard$;

-- ---------------------------------------------------------------------------
-- Phase 1 — CREATE temporaire + fonctions DEFINER
-- ---------------------------------------------------------------------------
GRANT CREATE ON SCHEMA public TO expiry_laboratoires_owner;

SET LOCAL ROLE expiry_laboratoires_owner;

CREATE FUNCTION public.admin_laboratoires_list(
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

  IF p_offset IS NULL THEN
    v_offset := 0;
  ELSIF p_offset < 0 THEN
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
    FROM public.laboratoires_ref;

    SELECT COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'id', x.id,
          'nom_canonique', x.nom_canonique,
          'nom_normalise', x.nom_normalise,
          'created_at', x.created_at,
          'updated_at', x.updated_at
        )
        ORDER BY x.nom_normalise ASC, x.id ASC
      ),
      '[]'::jsonb
    )
    INTO v_items
    FROM (
      SELECT
        r.id,
        r.nom_canonique,
        r.nom_normalise,
        r.created_at,
        r.updated_at
      FROM public.laboratoires_ref AS r
      ORDER BY r.nom_normalise ASC, r.id ASC
      LIMIT v_limit
      OFFSET v_offset
    ) AS x;
  ELSE
    SELECT COALESCE(COUNT(*)::integer, 0)
    INTO v_total
    FROM public.laboratoires_ref AS r
    WHERE r.nom_normalise LIKE v_pattern ESCAPE '!'
       OR lower(r.nom_canonique) LIKE v_pattern ESCAPE '!';

    SELECT COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'id', x.id,
          'nom_canonique', x.nom_canonique,
          'nom_normalise', x.nom_normalise,
          'created_at', x.created_at,
          'updated_at', x.updated_at
        )
        ORDER BY x.nom_normalise ASC, x.id ASC
      ),
      '[]'::jsonb
    )
    INTO v_items
    FROM (
      SELECT
        r.id,
        r.nom_canonique,
        r.nom_normalise,
        r.created_at,
        r.updated_at
      FROM public.laboratoires_ref AS r
      WHERE r.nom_normalise LIKE v_pattern ESCAPE '!'
         OR lower(r.nom_canonique) LIKE v_pattern ESCAPE '!'
      ORDER BY r.nom_normalise ASC, r.id ASC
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

CREATE FUNCTION public.admin_laboratoire_get(p_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $body$
DECLARE
  v_lab jsonb;
  v_aliases jsonb;
BEGIN
  IF p_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
  END IF;

  SELECT jsonb_build_object(
    'id', r.id,
    'nom_canonique', r.nom_canonique,
    'nom_normalise', r.nom_normalise,
    'created_at', r.created_at,
    'updated_at', r.updated_at
  )
  INTO v_lab
  FROM public.laboratoires_ref AS r
  WHERE r.id = p_id;

  IF v_lab IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'expiry:not_found';
  END IF;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', a.id,
        'laboratoire_id', a.laboratoire_id,
        'alias', a.alias,
        'alias_normalise', a.alias_normalise,
        'source', a.source,
        'created_at', a.created_at
      )
      ORDER BY a.alias_normalise ASC, a.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_aliases
  FROM public.laboratoires_aliases AS a
  WHERE a.laboratoire_id = p_id;

  RETURN jsonb_build_object(
    'laboratoire', v_lab,
    'aliases', COALESCE(v_aliases, '[]'::jsonb)
  );
END;
$body$;

CREATE FUNCTION public.admin_laboratoire_create(p_nom_canonique text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $body$
DECLARE
  v_nom text;
  v_norm text;
  v_row public.laboratoires_ref%ROWTYPE;
  v_existing jsonb;
  v_constraint text;
BEGIN
  IF p_nom_canonique IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
  END IF;

  v_nom := btrim(p_nom_canonique);
  IF v_nom = '' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
  END IF;
  IF char_length(v_nom) > 100 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
  END IF;

  v_norm := lower(v_nom);

  BEGIN
    INSERT INTO public.laboratoires_ref (nom_canonique, nom_normalise)
    VALUES (v_nom, v_norm)
    RETURNING * INTO v_row;
  EXCEPTION
    WHEN unique_violation THEN
      GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
      IF v_constraint IS DISTINCT FROM 'laboratoires_ref_nom_normalise_key'
         AND v_constraint IS DISTINCT FROM 'laboratoires_ref_nom_canonique_key'
      THEN
        RAISE;
      END IF;

      SELECT jsonb_build_object(
        'id', r.id,
        'nom_canonique', r.nom_canonique,
        'nom_normalise', r.nom_normalise,
        'created_at', r.created_at,
        'updated_at', r.updated_at
      )
      INTO v_existing
      FROM public.laboratoires_ref AS r
      WHERE r.nom_normalise = v_norm
      LIMIT 1;

      RETURN jsonb_build_object(
        'ok', false,
        'code', 'LABORATOIRE_NOM_CONFLICT',
        'existing', v_existing
      );
  END;

  RETURN jsonb_build_object(
    'ok', true,
    'laboratoire', jsonb_build_object(
      'id', v_row.id,
      'nom_canonique', v_row.nom_canonique,
      'nom_normalise', v_row.nom_normalise,
      'created_at', v_row.created_at,
      'updated_at', v_row.updated_at
    )
  );
END;
$body$;

CREATE FUNCTION public.admin_laboratoire_alias_create(
  p_laboratoire_id uuid,
  p_alias text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $body$
DECLARE
  v_alias text;
  v_norm text;
  v_lab_id uuid;
  v_row public.laboratoires_aliases%ROWTYPE;
  v_existing_alias jsonb;
  v_existing_lab jsonb;
  v_constraint text;
BEGIN
  IF p_laboratoire_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
  END IF;

  IF p_alias IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
  END IF;

  v_alias := btrim(p_alias);
  IF v_alias = '' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
  END IF;
  IF char_length(v_alias) > 100 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
  END IF;

  v_norm := lower(v_alias);

  SELECT r.id
  INTO v_lab_id
  FROM public.laboratoires_ref AS r
  WHERE r.id = p_laboratoire_id;

  IF v_lab_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'expiry:not_found';
  END IF;

  BEGIN
    INSERT INTO public.laboratoires_aliases (
      laboratoire_id,
      alias,
      alias_normalise,
      source
    )
    VALUES (
      p_laboratoire_id,
      v_alias,
      v_norm,
      'manuel'
    )
    RETURNING * INTO v_row;
  EXCEPTION
    WHEN unique_violation THEN
      GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
      IF v_constraint IS DISTINCT FROM 'laboratoires_aliases_alias_normalise_key'
         AND v_constraint IS DISTINCT FROM 'laboratoires_aliases_alias_key'
      THEN
        RAISE;
      END IF;

      SELECT jsonb_build_object(
        'id', a.id,
        'laboratoire_id', a.laboratoire_id,
        'alias', a.alias,
        'alias_normalise', a.alias_normalise,
        'source', a.source,
        'created_at', a.created_at
      )
      INTO v_existing_alias
      FROM public.laboratoires_aliases AS a
      WHERE a.alias_normalise = v_norm
      LIMIT 1;

      IF v_existing_alias IS NOT NULL THEN
        SELECT jsonb_build_object(
          'id', r.id,
          'nom_canonique', r.nom_canonique,
          'nom_normalise', r.nom_normalise,
          'created_at', r.created_at,
          'updated_at', r.updated_at
        )
        INTO v_existing_lab
        FROM public.laboratoires_ref AS r
        WHERE r.id = (v_existing_alias ->> 'laboratoire_id')::uuid
        LIMIT 1;
      END IF;

      RETURN jsonb_build_object(
        'ok', false,
        'code', 'LABORATOIRE_ALIAS_CONFLICT',
        'existing', v_existing_lab,
        'existing_alias', v_existing_alias
      );
    WHEN foreign_key_violation THEN
      -- Course : laboratoire disparu entre SELECT et INSERT.
      -- Uniquement la FK laboratoire_id → 404 métier ; toute autre FK remonte.
      GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
      IF v_constraint IS DISTINCT FROM 'laboratoires_aliases_laboratoire_id_fkey'
      THEN
        RAISE;
      END IF;
      RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'expiry:not_found';
  END;

  RETURN jsonb_build_object(
    'ok', true,
    'alias', jsonb_build_object(
      'id', v_row.id,
      'laboratoire_id', v_row.laboratoire_id,
      'alias', v_row.alias,
      'alias_normalise', v_row.alias_normalise,
      'source', v_row.source,
      'created_at', v_row.created_at
    )
  );
END;
$body$;

REVOKE ALL ON FUNCTION public.admin_laboratoires_list(text, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_laboratoire_get(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_laboratoire_create(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_laboratoire_alias_create(uuid, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.admin_laboratoires_list(text, integer, integer) TO expiry_runtime;
GRANT EXECUTE ON FUNCTION public.admin_laboratoire_get(uuid) TO expiry_runtime;
GRANT EXECUTE ON FUNCTION public.admin_laboratoire_create(text) TO expiry_runtime;
GRANT EXECUTE ON FUNCTION public.admin_laboratoire_alias_create(uuid, text) TO expiry_runtime;

DO $m028_grant_migrator$
BEGIN
  IF current_user IS DISTINCT FROM session_user
     AND current_user IS DISTINCT FROM 'expiry_laboratoires_owner' THEN
    RAISE EXCEPTION
      'M028 grant_migrator: unexpected current_user=%',
      current_user;
  END IF;

  EXECUTE format(
    'GRANT EXECUTE ON FUNCTION public.admin_laboratoires_list(text, integer, integer) TO %I',
    session_user
  );
  EXECUTE format(
    'GRANT EXECUTE ON FUNCTION public.admin_laboratoire_get(uuid) TO %I',
    session_user
  );
  EXECUTE format(
    'GRANT EXECUTE ON FUNCTION public.admin_laboratoire_create(text) TO %I',
    session_user
  );
  EXECUTE format(
    'GRANT EXECUTE ON FUNCTION public.admin_laboratoire_alias_create(uuid, text) TO %I',
    session_user
  );
END
$m028_grant_migrator$;

COMMENT ON FUNCTION public.admin_laboratoires_list(text, integer, integer) IS
  'M028 admin platform laboratoires list (q/limit/offset); SECURITY DEFINER owned by expiry_laboratoires_owner';
COMMENT ON FUNCTION public.admin_laboratoire_get(uuid) IS
  'M028 admin platform laboratoire detail + aliases; SECURITY DEFINER owned by expiry_laboratoires_owner';
COMMENT ON FUNCTION public.admin_laboratoire_create(text) IS
  'M028 admin platform laboratoire create; returns ok/conflict jsonb; SECURITY DEFINER owned by expiry_laboratoires_owner';
COMMENT ON FUNCTION public.admin_laboratoire_alias_create(uuid, text) IS
  'M028 admin platform laboratoire alias create (source=manuel); returns ok/conflict jsonb; SECURITY DEFINER owned by expiry_laboratoires_owner';

RESET ROLE;

-- ---------------------------------------------------------------------------
-- Phase 2 — Révoquer CREATE temporaire
-- ---------------------------------------------------------------------------
DO $m028_close$
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'M028 close: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  REVOKE CREATE ON SCHEMA public FROM expiry_laboratoires_owner;
END
$m028_close$;

-- ---------------------------------------------------------------------------
-- Phase 3 — Post-conditions
-- ---------------------------------------------------------------------------
DO $m028_post$
DECLARE
  v_sig text;
  v_oid oid;
  v_owner name;
  v_prosecdef boolean;
  v_provolatile "char";
  v_config text[];
  v_runtime_oid oid;
  v_app_oid oid;
  v_has_public boolean;
  v_has_runtime boolean;
  v_has_app boolean;
  v_has_migrator boolean;
  v_expect_vol "char";
  v_acl_bad text;
  v_rel text;
  v_priv text;
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'M028 post: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  SELECT oid INTO v_runtime_oid FROM pg_catalog.pg_roles WHERE rolname = 'expiry_runtime';
  SELECT oid INTO v_app_oid FROM pg_catalog.pg_roles WHERE rolname = 'expiry_app';

  FOREACH v_sig IN ARRAY ARRAY[
    'admin_laboratoires_list(text,integer,integer)',
    'admin_laboratoire_get(uuid)',
    'admin_laboratoire_create(text)',
    'admin_laboratoire_alias_create(uuid,text)'
  ] LOOP
    v_oid := pg_catalog.to_regprocedure('public.' || v_sig);
    IF v_oid IS NULL THEN
      RAISE EXCEPTION 'M028 post: public.% missing', v_sig;
    END IF;

    SELECT r.rolname, p.prosecdef, p.provolatile, p.proconfig
    INTO v_owner, v_prosecdef, v_provolatile, v_config
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
    WHERE p.oid = v_oid;

    IF v_owner IS DISTINCT FROM 'expiry_laboratoires_owner' THEN
      RAISE EXCEPTION
        'M028 post: % owner is %, expected expiry_laboratoires_owner',
        v_sig,
        v_owner;
    END IF;

    IF v_prosecdef IS NOT TRUE THEN
      RAISE EXCEPTION 'M028 post: % is not SECURITY DEFINER', v_sig;
    END IF;

    IF v_sig LIKE 'admin_laboratoire_create%'
       OR v_sig LIKE 'admin_laboratoire_alias_create%'
    THEN
      v_expect_vol := 'v';
    ELSE
      v_expect_vol := 's';
    END IF;

    IF v_provolatile IS DISTINCT FROM v_expect_vol THEN
      RAISE EXCEPTION
        'M028 post: % provolatile=%, expected %',
        v_sig,
        v_provolatile,
        v_expect_vol;
    END IF;

    IF v_config IS NULL
       OR NOT ('search_path=pg_catalog' = ANY (v_config))
    THEN
      RAISE EXCEPTION
        'M028 post: % expected {search_path=pg_catalog}, got %',
        v_sig,
        v_config;
    END IF;

    SELECT
      bool_or(x.grantee = 0 AND x.privilege_type = 'EXECUTE'),
      bool_or(x.grantee = v_runtime_oid AND x.privilege_type = 'EXECUTE'),
      bool_or(x.grantee = v_app_oid AND x.privilege_type = 'EXECUTE'),
      bool_or(
        x.grantee = (
          SELECT oid FROM pg_catalog.pg_roles WHERE rolname = session_user::text
        )
        AND x.privilege_type = 'EXECUTE'
      )
    INTO v_has_public, v_has_runtime, v_has_app, v_has_migrator
    FROM pg_catalog.pg_proc p
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))
    ) x
    WHERE p.oid = v_oid;

    IF v_has_public IS TRUE THEN
      RAISE EXCEPTION 'M028 post: PUBLIC EXECUTE on %', v_sig;
    END IF;
    IF v_has_runtime IS NOT TRUE THEN
      RAISE EXCEPTION 'M028 post: expiry_runtime lacks EXECUTE on %', v_sig;
    END IF;
    IF v_has_app IS TRUE THEN
      RAISE EXCEPTION 'M028 post: expiry_app must not have EXECUTE on %', v_sig;
    END IF;
    IF v_has_migrator IS NOT TRUE THEN
      RAISE EXCEPTION 'M028 post: session_user lacks EXECUTE on %', v_sig;
    END IF;
  END LOOP;

  IF has_schema_privilege('expiry_laboratoires_owner', 'public', 'CREATE') THEN
    RAISE EXCEPTION
      'M028 post: expiry_laboratoires_owner still has CREATE on schema public';
  END IF;

  IF NOT has_schema_privilege('expiry_runtime', 'public', 'USAGE') THEN
    RAISE EXCEPTION 'M028 post: expiry_runtime lacks USAGE on schema public';
  END IF;

  -- Tables M026 : runtime/app sans DML/lecture
  v_acl_bad := NULL;
  FOREACH v_rel IN ARRAY ARRAY[
    'laboratoires_ref',
    'laboratoires_aliases',
    'laboratoires_medicaments',
    'laboratoires_parapharma'
  ] LOOP
    FOREACH v_priv IN ARRAY ARRAY[
      'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'
    ] LOOP
      IF pg_catalog.has_table_privilege('expiry_runtime', format('public.%I', v_rel), v_priv)
         OR pg_catalog.has_table_privilege('expiry_app', format('public.%I', v_rel), v_priv)
      THEN
        v_acl_bad := COALESCE(v_acl_bad || ', ', '') || v_rel || ':' || v_priv;
      END IF;
    END LOOP;
  END LOOP;

  IF v_acl_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'M028 post: expiry_runtime/expiry_app have table privilege(s) on M026: %',
      v_acl_bad;
  END IF;

  -- Owner : toujours aucun privilege sur tables de liaison
  FOREACH v_rel IN ARRAY ARRAY['laboratoires_medicaments', 'laboratoires_parapharma'] LOOP
    FOREACH v_priv IN ARRAY ARRAY[
      'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'
    ] LOOP
      IF pg_catalog.has_table_privilege(
        'expiry_laboratoires_owner',
        format('public.%I', v_rel),
        v_priv
      ) THEN
        RAISE EXCEPTION
          'M028 post: expiry_laboratoires_owner must not have % on %',
          v_priv,
          v_rel;
      END IF;
    END LOOP;
  END LOOP;
END
$m028_post$;
