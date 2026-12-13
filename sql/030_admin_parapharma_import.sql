-- M030 — Import admin catalogue parapharmacie (DEFINER).
-- Clone/Production via runner dédié. Fail-closed. Pas de CASCADE.
--
-- Fonctions :
--   admin_parapharma_import_apply(jsonb)
--     → INSERT nouveaux GTIN ; UPDATE laboratoire uniquement (jamais nom_produit)
--   admin_laboratoires_ensure_parapharma_names(text[])
--     → Extension volontaire de M029 (pas une fonction M029 existante) :
--       INSERT laboratoires_ref (parapharma_ref, nom_generique NULL) si absent,
--       pour synchroniser les nouveaux noms pendant l’import parapharmacie.
--
-- Ne touche PAS medicaments_ref / scans / stocks.
-- EXECUTE → expiry_runtime uniquement (pas expiry_app).

DO $m030_guard$
DECLARE
  v_num integer := current_setting('server_version_num')::integer;
  v_role pg_catalog.pg_roles%ROWTYPE;
BEGIN
  IF v_num < 160000 THEN
    RAISE EXCEPTION 'M030 requires PostgreSQL 16+. Got server_version_num=%', v_num;
  END IF;

  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'M030: current_user (%) <> session_user (%); refuse SET ROLE before migration',
      current_user, session_user;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'expiry_runtime') THEN
    RAISE EXCEPTION 'M030: role expiry_runtime missing';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'expiry_app') THEN
    RAISE EXCEPTION 'M030: role expiry_app missing (M014 prerequisite)';
  END IF;

  SELECT * INTO v_role FROM pg_catalog.pg_roles WHERE rolname = 'expiry_parapharma_owner';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'M030: role expiry_parapharma_owner missing (M014/M020 prerequisite)';
  END IF;

  SELECT * INTO v_role FROM pg_catalog.pg_roles WHERE rolname = 'expiry_laboratoires_owner';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'M030: role expiry_laboratoires_owner missing (M027/M029 prerequisite)';
  END IF;

  IF to_regclass('public.parapharma_ref') IS NULL THEN
    RAISE EXCEPTION 'M030: public.parapharma_ref missing';
  END IF;

  IF to_regclass('public.laboratoires_ref') IS NULL THEN
    RAISE EXCEPTION 'M030: public.laboratoires_ref missing (M029 prerequisite)';
  END IF;

  IF pg_catalog.to_regprocedure('public.admin_parapharma_import_apply(jsonb)') IS NOT NULL THEN
    RAISE EXCEPTION
      'M030: public.admin_parapharma_import_apply(jsonb) already present; refusing re-run';
  END IF;

  IF pg_catalog.to_regprocedure('public.admin_laboratoires_ensure_parapharma_names(text[])') IS NOT NULL THEN
    RAISE EXCEPTION
      'M030: public.admin_laboratoires_ensure_parapharma_names(text[]) already present; refusing re-run';
  END IF;
END
$m030_guard$;

-- Privileges table for DEFINER owners (pas d’écriture directe runtime/app).
GRANT SELECT, INSERT, UPDATE ON TABLE public.parapharma_ref TO expiry_parapharma_owner;
GRANT SELECT, INSERT ON TABLE public.laboratoires_ref TO expiry_laboratoires_owner;

GRANT CREATE ON SCHEMA public TO expiry_parapharma_owner;
GRANT CREATE ON SCHEMA public TO expiry_laboratoires_owner;

SET LOCAL ROLE expiry_parapharma_owner;

CREATE FUNCTION public.admin_parapharma_import_apply(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $body$
DECLARE
  v_inserted integer := 0;
  v_updated integer := 0;
BEGIN
  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
  END IF;

  -- Nouveaux produits (désignation + labo optionnel). Idempotent : conflit → ignore.
  WITH incoming AS (
    SELECT
      btrim(x.gtin) AS gtin,
      btrim(x.nom_produit) AS nom_produit,
      NULLIF(btrim(x.laboratoire), '') AS laboratoire
    FROM jsonb_to_recordset(COALESCE(p_payload->'inserts', '[]'::jsonb))
      AS x(gtin text, nom_produit text, laboratoire text)
    WHERE x.gtin IS NOT NULL
      AND length(btrim(x.gtin)) > 0
      AND x.nom_produit IS NOT NULL
      AND length(btrim(x.nom_produit)) > 0
      AND length(btrim(x.nom_produit)) <= 255
      AND (
        x.laboratoire IS NULL
        OR length(btrim(x.laboratoire)) = 0
        OR length(btrim(x.laboratoire)) <= 100
      )
  ),
  ins AS (
    INSERT INTO public.parapharma_ref AS p (gtin, nom_produit, laboratoire)
    SELECT i.gtin, i.nom_produit, i.laboratoire
    FROM incoming i
    ON CONFLICT (gtin) DO NOTHING
    RETURNING 1
  )
  SELECT COUNT(*)::integer INTO v_inserted FROM ins;

  -- Compléter / remplacer laboratoire uniquement (jamais nom_produit).
  WITH incoming AS (
    SELECT
      btrim(x.gtin) AS gtin,
      btrim(x.laboratoire) AS laboratoire
    FROM jsonb_to_recordset(COALESCE(p_payload->'lab_updates', '[]'::jsonb))
      AS x(gtin text, laboratoire text)
    WHERE x.gtin IS NOT NULL
      AND length(btrim(x.gtin)) > 0
      AND x.laboratoire IS NOT NULL
      AND length(btrim(x.laboratoire)) > 0
      AND length(btrim(x.laboratoire)) <= 100
  ),
  upd AS (
    UPDATE public.parapharma_ref AS p
    SET laboratoire = i.laboratoire
    FROM incoming i
    WHERE p.gtin = i.gtin
      AND COALESCE(p.laboratoire, '') IS DISTINCT FROM i.laboratoire
    RETURNING 1
  )
  SELECT COUNT(*)::integer INTO v_updated FROM upd;

  RETURN jsonb_build_object(
    'inserted', v_inserted,
    'lab_updated', v_updated
  );
END;
$body$;

-- ACL sous propriétaire DEFINER (M029) — jamais après RESET ROLE (évite 42501).
REVOKE ALL ON FUNCTION public.admin_parapharma_import_apply(jsonb) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.admin_parapharma_import_apply(jsonb) TO expiry_runtime;

DO $m030_grant_migrator_apply$
BEGIN
  IF current_user IS DISTINCT FROM session_user
     AND current_user IS DISTINCT FROM 'expiry_parapharma_owner' THEN
    RAISE EXCEPTION
      'M030 grant_migrator_apply: unexpected current_user=%',
      current_user;
  END IF;

  EXECUTE format(
    'GRANT EXECUTE ON FUNCTION public.admin_parapharma_import_apply(jsonb) TO %I',
    session_user
  );
END
$m030_grant_migrator_apply$;

COMMENT ON FUNCTION public.admin_parapharma_import_apply(jsonb) IS
  'M030 admin import parapharma_ref: insert new GTIN; update laboratoire only; never overwrite nom_produit';

RESET ROLE;

SET LOCAL ROLE expiry_laboratoires_owner;

CREATE FUNCTION public.admin_laboratoires_ensure_parapharma_names(p_noms text[])
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $body$
DECLARE
  v_inserted integer := 0;
BEGIN
  IF p_noms IS NULL THEN
    RETURN jsonb_build_object('inserted', 0);
  END IF;

  WITH incoming AS (
    SELECT DISTINCT btrim(n) AS nom_laboratoire
    FROM unnest(p_noms) AS n
    WHERE n IS NOT NULL
      AND length(btrim(n)) > 0
      AND length(btrim(n)) <= 100
  ),
  ins AS (
    INSERT INTO public.laboratoires_ref AS r (
      nom_laboratoire,
      table_source,
      nom_generique
    )
    SELECT i.nom_laboratoire, 'parapharma_ref', NULL
    FROM incoming i
    ON CONFLICT ON CONSTRAINT laboratoires_ref_source_nom_key DO NOTHING
    RETURNING 1
  )
  SELECT COUNT(*)::integer INTO v_inserted FROM ins;

  RETURN jsonb_build_object('inserted', v_inserted);
END;
$body$;

REVOKE ALL ON FUNCTION public.admin_laboratoires_ensure_parapharma_names(text[]) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.admin_laboratoires_ensure_parapharma_names(text[]) TO expiry_runtime;

DO $m030_grant_migrator_ensure$
BEGIN
  IF current_user IS DISTINCT FROM session_user
     AND current_user IS DISTINCT FROM 'expiry_laboratoires_owner' THEN
    RAISE EXCEPTION
      'M030 grant_migrator_ensure: unexpected current_user=%',
      current_user;
  END IF;

  EXECUTE format(
    'GRANT EXECUTE ON FUNCTION public.admin_laboratoires_ensure_parapharma_names(text[]) TO %I',
    session_user
  );
END
$m030_grant_migrator_ensure$;

COMMENT ON FUNCTION public.admin_laboratoires_ensure_parapharma_names(text[]) IS
  'M030 extension volontaire de M029 (pas une fonction M029) : INSERT laboratoires_ref pour parapharma_ref (nom_generique NULL, no overwrite) pendant l’import admin';

RESET ROLE;

REVOKE CREATE ON SCHEMA public FROM expiry_parapharma_owner;
REVOKE CREATE ON SCHEMA public FROM expiry_laboratoires_owner;

DO $m030_post$
DECLARE
  v_oid oid;
  v_owner text;
  v_prosecdef boolean;
  v_provolatile "char";
  v_config text[];
  v_runtime_oid oid;
  v_app_oid oid;
  v_session_oid oid;
  v_has_public boolean;
  v_has_runtime boolean;
  v_has_app boolean;
  v_has_migrator boolean;
  v_sig text;
  v_expect_owner text;
  v_acl_bad text;
  v_rel text;
  v_priv text;
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION 'M030 post: role not reset';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'expiry_app') THEN
    RAISE EXCEPTION 'M030 post: role expiry_app missing';
  END IF;

  SELECT oid INTO v_runtime_oid FROM pg_catalog.pg_roles WHERE rolname = 'expiry_runtime';
  SELECT oid INTO v_app_oid FROM pg_catalog.pg_roles WHERE rolname = 'expiry_app';
  SELECT oid INTO v_session_oid FROM pg_catalog.pg_roles WHERE rolname = session_user::text;

  IF v_runtime_oid IS NULL OR v_app_oid IS NULL OR v_session_oid IS NULL THEN
    RAISE EXCEPTION 'M030 post: required roles missing (runtime/app/session_user)';
  END IF;

  -- admin_parapharma_import_apply
  v_sig := 'admin_parapharma_import_apply(jsonb)';
  v_expect_owner := 'expiry_parapharma_owner';
  v_oid := pg_catalog.to_regprocedure('public.' || v_sig);
  IF v_oid IS NULL THEN
    RAISE EXCEPTION 'M030 post: % missing', v_sig;
  END IF;

  SELECT r.rolname, p.prosecdef, p.provolatile, p.proconfig
  INTO v_owner, v_prosecdef, v_provolatile, v_config
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
  WHERE p.oid = v_oid;

  IF v_owner IS DISTINCT FROM v_expect_owner THEN
    RAISE EXCEPTION 'M030 post: % owner is %, expected %', v_sig, v_owner, v_expect_owner;
  END IF;
  IF v_prosecdef IS NOT TRUE THEN
    RAISE EXCEPTION 'M030 post: % is not SECURITY DEFINER', v_sig;
  END IF;
  IF v_provolatile IS DISTINCT FROM 'v' THEN
    RAISE EXCEPTION 'M030 post: % provolatile=%, expected VOLATILE (v)', v_sig, v_provolatile;
  END IF;
  IF v_config IS NULL
     OR v_config IS DISTINCT FROM ARRAY['search_path=pg_catalog']::text[]
  THEN
    RAISE EXCEPTION 'M030 post: % expected {search_path=pg_catalog}, got %', v_sig, v_config;
  END IF;

  SELECT
    bool_or(x.grantee = 0 AND x.privilege_type = 'EXECUTE'),
    bool_or(x.grantee = v_runtime_oid AND x.privilege_type = 'EXECUTE'),
    bool_or(x.grantee = v_app_oid AND x.privilege_type = 'EXECUTE'),
    bool_or(x.grantee = v_session_oid AND x.privilege_type = 'EXECUTE')
  INTO v_has_public, v_has_runtime, v_has_app, v_has_migrator
  FROM pg_catalog.pg_proc p
  CROSS JOIN LATERAL pg_catalog.aclexplode(
    COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))
  ) x
  WHERE p.oid = v_oid;

  IF v_has_public IS TRUE THEN
    RAISE EXCEPTION 'M030 post: PUBLIC EXECUTE on %', v_sig;
  END IF;
  IF v_has_runtime IS NOT TRUE THEN
    RAISE EXCEPTION 'M030 post: expiry_runtime lacks EXECUTE on %', v_sig;
  END IF;
  IF v_has_app IS TRUE THEN
    RAISE EXCEPTION 'M030 post: expiry_app must not have EXECUTE on %', v_sig;
  END IF;
  IF v_has_migrator IS NOT TRUE THEN
    RAISE EXCEPTION 'M030 post: session_user lacks EXECUTE on %', v_sig;
  END IF;

  -- admin_laboratoires_ensure_parapharma_names (extension volontaire M029)
  v_sig := 'admin_laboratoires_ensure_parapharma_names(text[])';
  v_expect_owner := 'expiry_laboratoires_owner';
  v_oid := pg_catalog.to_regprocedure('public.' || v_sig);
  IF v_oid IS NULL THEN
    RAISE EXCEPTION 'M030 post: % missing', v_sig;
  END IF;

  SELECT r.rolname, p.prosecdef, p.provolatile, p.proconfig
  INTO v_owner, v_prosecdef, v_provolatile, v_config
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
  WHERE p.oid = v_oid;

  IF v_owner IS DISTINCT FROM v_expect_owner THEN
    RAISE EXCEPTION 'M030 post: % owner is %, expected %', v_sig, v_owner, v_expect_owner;
  END IF;
  IF v_prosecdef IS NOT TRUE THEN
    RAISE EXCEPTION 'M030 post: % is not SECURITY DEFINER', v_sig;
  END IF;
  IF v_provolatile IS DISTINCT FROM 'v' THEN
    RAISE EXCEPTION 'M030 post: % provolatile=%, expected VOLATILE (v)', v_sig, v_provolatile;
  END IF;
  IF v_config IS NULL
     OR v_config IS DISTINCT FROM ARRAY['search_path=pg_catalog']::text[]
  THEN
    RAISE EXCEPTION 'M030 post: % expected {search_path=pg_catalog}, got %', v_sig, v_config;
  END IF;

  SELECT
    bool_or(x.grantee = 0 AND x.privilege_type = 'EXECUTE'),
    bool_or(x.grantee = v_runtime_oid AND x.privilege_type = 'EXECUTE'),
    bool_or(x.grantee = v_app_oid AND x.privilege_type = 'EXECUTE'),
    bool_or(x.grantee = v_session_oid AND x.privilege_type = 'EXECUTE')
  INTO v_has_public, v_has_runtime, v_has_app, v_has_migrator
  FROM pg_catalog.pg_proc p
  CROSS JOIN LATERAL pg_catalog.aclexplode(
    COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))
  ) x
  WHERE p.oid = v_oid;

  IF v_has_public IS TRUE THEN
    RAISE EXCEPTION 'M030 post: PUBLIC EXECUTE on %', v_sig;
  END IF;
  IF v_has_runtime IS NOT TRUE THEN
    RAISE EXCEPTION 'M030 post: expiry_runtime lacks EXECUTE on %', v_sig;
  END IF;
  IF v_has_app IS TRUE THEN
    RAISE EXCEPTION 'M030 post: expiry_app must not have EXECUTE on %', v_sig;
  END IF;
  IF v_has_migrator IS NOT TRUE THEN
    RAISE EXCEPTION 'M030 post: session_user lacks EXECUTE on %', v_sig;
  END IF;

  IF has_schema_privilege('expiry_parapharma_owner', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'M030 post: expiry_parapharma_owner must not retain CREATE on public';
  END IF;

  IF has_schema_privilege('expiry_laboratoires_owner', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'M030 post: expiry_laboratoires_owner must not retain CREATE on public';
  END IF;

  IF NOT has_table_privilege('expiry_parapharma_owner', 'public.parapharma_ref', 'SELECT')
     OR NOT has_table_privilege('expiry_parapharma_owner', 'public.parapharma_ref', 'INSERT')
     OR NOT has_table_privilege('expiry_parapharma_owner', 'public.parapharma_ref', 'UPDATE')
  THEN
    RAISE EXCEPTION
      'M030 post: expiry_parapharma_owner lacks SELECT/INSERT/UPDATE on parapharma_ref';
  END IF;

  IF NOT has_table_privilege('expiry_laboratoires_owner', 'public.laboratoires_ref', 'SELECT')
     OR NOT has_table_privilege('expiry_laboratoires_owner', 'public.laboratoires_ref', 'INSERT')
  THEN
    RAISE EXCEPTION
      'M030 post: expiry_laboratoires_owner lacks SELECT/INSERT on laboratoires_ref';
  END IF;

  -- expiry_runtime / expiry_app : aucun droit d’écriture direct sur les tables M030
  v_acl_bad := NULL;
  FOREACH v_rel IN ARRAY ARRAY['parapharma_ref', 'laboratoires_ref'] LOOP
    FOREACH v_priv IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'] LOOP
      IF pg_catalog.has_table_privilege(
           'expiry_runtime', format('public.%I', v_rel), v_priv
         )
      THEN
        v_acl_bad := COALESCE(v_acl_bad || ', ', '')
          || 'expiry_runtime:' || v_rel || ':' || v_priv;
      END IF;
      IF pg_catalog.has_table_privilege(
           'expiry_app', format('public.%I', v_rel), v_priv
         )
      THEN
        v_acl_bad := COALESCE(v_acl_bad || ', ', '')
          || 'expiry_app:' || v_rel || ':' || v_priv;
      END IF;
    END LOOP;
  END LOOP;

  IF v_acl_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'M030 post: unexpected direct write privilege(s): %',
      v_acl_bad;
  END IF;

  -- PUBLIC : pas de privilèges table excessifs sur les tables touchées
  SELECT string_agg(format('%s:%s', c.relname, x.privilege_type), ', ' ORDER BY 1)
  INTO v_acl_bad
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL pg_catalog.aclexplode(
    COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))
  ) x
  WHERE n.nspname = 'public'
    AND c.relkind = 'r'
    AND c.relname = ANY (ARRAY['parapharma_ref', 'laboratoires_ref'])
    AND x.grantee = 0
    AND x.privilege_type IN (
      'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'
    );

  IF v_acl_bad IS NOT NULL THEN
    RAISE EXCEPTION 'M030 post: unexpected PUBLIC table privilege(s): %', v_acl_bad;
  END IF;
END
$m030_post$;
