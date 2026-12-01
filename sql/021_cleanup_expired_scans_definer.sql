-- F09-M021 — cleanup_expired_scans → SECURITY DEFINER (expiry_cleanup_owner).
-- Fail-closed. Pas de CASCADE. Pas de transfert OWNER de public.scans.
-- Pas de bascule DATABASE_URL.
--
-- Dépendances dures : M001 (scans + FORCE RLS + policy tenant), M014 (rôles).
-- Exécution : login migration (session_user), une seule transaction Neon HTTP.
-- PostgreSQL ≥ 16.
-- Rejeu : refusé si la fonction ou la policy cleanup est déjà présente.

-- ---------------------------------------------------------------------------
-- Phase 0 — Guards
-- ---------------------------------------------------------------------------
DO $m021_guard$
DECLARE
  v_num integer := current_setting('server_version_num')::integer;
  v_role pg_catalog.pg_roles%ROWTYPE;
  v_session_oid oid;
  v_app_oid oid;
  v_cleanup_oid oid;
  v_has_operational boolean;
  v_polcmd "char";
  v_polroles oid[];
  v_polqual text;
  v_polwithcheck text;
BEGIN
  IF v_num < 160000 THEN
    RAISE EXCEPTION
      'F09-M021 requires PostgreSQL 16+. Got server_version_num=%',
      v_num;
  END IF;

  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M021: current_user (%) <> session_user (%); refuse SET ROLE before migration',
      current_user,
      session_user;
  END IF;

  SELECT oid INTO v_session_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = session_user::text;

  IF v_session_oid IS NULL THEN
    RAISE EXCEPTION 'F09-M021: session_user=% not found in pg_roles', session_user;
  END IF;

  SELECT * INTO v_role
  FROM pg_catalog.pg_roles
  WHERE rolname = 'expiry_cleanup_owner';

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'F09-M021: role expiry_cleanup_owner missing; sql/014_roles_foundation.sql is a hard prerequisite';
  END IF;

  v_cleanup_oid := v_role.oid;

  IF NOT (
    NOT v_role.rolcanlogin
    AND NOT v_role.rolinherit
    AND NOT v_role.rolsuper
    AND NOT v_role.rolbypassrls
    AND NOT v_role.rolcreatedb
    AND NOT v_role.rolcreaterole
  ) THEN
    RAISE EXCEPTION
      'F09-M021: expiry_cleanup_owner unexpected attributes (login=%, inherit=%, super=%, bypassrls=%, createdb=%, createrole=%); refusing',
      v_role.rolcanlogin,
      v_role.rolinherit,
      v_role.rolsuper,
      v_role.rolbypassrls,
      v_role.rolcreatedb,
      v_role.rolcreaterole;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    WHERE m.roleid = v_cleanup_oid
      AND m.member = v_session_oid
      AND m.set_option IS TRUE
      AND m.inherit_option IS FALSE
      AND m.admin_option IS FALSE
  ) INTO v_has_operational;

  IF NOT v_has_operational THEN
    RAISE EXCEPTION
      'F09-M021: session_user=% lacks operational SET on expiry_cleanup_owner (M014)',
      session_user;
  END IF;

  SELECT * INTO v_role FROM pg_catalog.pg_roles WHERE rolname = 'expiry_runtime';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'F09-M021: role expiry_runtime missing (M014 prerequisite)';
  END IF;

  SELECT oid INTO v_app_oid FROM pg_catalog.pg_roles WHERE rolname = 'expiry_app';
  IF v_app_oid IS NULL THEN
    RAISE EXCEPTION 'F09-M021: role expiry_app missing (M001/M014 prerequisite)';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'scans'
      AND c.relkind = 'r'
  ) THEN
    RAISE EXCEPTION 'F09-M021: table public.scans missing (M001 prerequisite)';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'scans'
      AND column_name = 'date_peremption'
  ) THEN
    RAISE EXCEPTION 'F09-M021: public.scans.date_peremption missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'scans'
      AND c.relrowsecurity
      AND c.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION
      'F09-M021: public.scans must have RLS ENABLE + FORCE (M001)';
  END IF;

  -- Policy tenant attendue (M001), forme inchangée
  SELECT pol.polcmd, pol.polroles,
         pg_catalog.pg_get_expr(pol.polqual, pol.polrelid),
         pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid)
  INTO v_polcmd, v_polroles, v_polqual, v_polwithcheck
  FROM pg_catalog.pg_policy pol
  JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'scans'
    AND pol.polname = 'scans_tenant_isolation';

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'F09-M021: tenant policy scans_tenant_isolation missing (M001 prerequisite)';
  END IF;

  -- Forme M001 : FOR ALL TO expiry_app, USING/WITH CHECK sur app.pharmacy_id.
  -- Comparaison textuelle exacte de pg_get_expr évitée (déparse non contractuel).
  IF v_polcmd IS DISTINCT FROM '*'
     OR v_polroles IS DISTINCT FROM ARRAY[v_app_oid]::oid[]
     OR v_polqual IS NULL
     OR v_polqual !~ 'pharmacy_id'
     OR v_polqual !~ 'app\.pharmacy_id'
     OR v_polwithcheck IS NULL
     OR v_polwithcheck !~ 'pharmacy_id'
     OR v_polwithcheck !~ 'app\.pharmacy_id'
  THEN
    RAISE EXCEPTION
      'F09-M021: scans_tenant_isolation unexpected shape (cmd=%, roles=%, qual=%, with_check=%); refusing',
      v_polcmd,
      v_polroles,
      v_polqual,
      v_polwithcheck;
  END IF;
END
$m021_guard$;

-- ---------------------------------------------------------------------------
-- Phase 1 — Préexistence refusée (fonction + policy cleanup)
-- ---------------------------------------------------------------------------
DO $m021_preexist$
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M021 preexist: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'cleanup_expired_scans'
      AND pg_catalog.pg_get_function_identity_arguments(p.oid) = ''
  ) THEN
    RAISE EXCEPTION
      'F09-M021: public.cleanup_expired_scans() already present; refusing re-run / silent repair';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_policy pol
    JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'scans'
      AND pol.polname = 'scans_cleanup_owner_delete'
  ) THEN
    RAISE EXCEPTION
      'F09-M021: policy scans_cleanup_owner_delete already present; refusing re-run / silent repair';
  END IF;
END
$m021_preexist$;

-- ---------------------------------------------------------------------------
-- Phase 2 — Privileges table + policy DELETE (migrateur = propriétaire table)
-- ---------------------------------------------------------------------------
GRANT USAGE ON SCHEMA public TO expiry_cleanup_owner;

GRANT DELETE ON TABLE public.scans TO expiry_cleanup_owner;
GRANT SELECT (date_peremption) ON TABLE public.scans TO expiry_cleanup_owner;

CREATE POLICY scans_cleanup_owner_delete
  ON public.scans
  FOR DELETE
  TO expiry_cleanup_owner
  USING (date_peremption < (CURRENT_DATE - INTERVAL '3 months'));

-- ---------------------------------------------------------------------------
-- Phase 3 — CREATE temporaire + fonction DEFINER (pattern M019)
-- ---------------------------------------------------------------------------
GRANT CREATE ON SCHEMA public TO expiry_cleanup_owner;

SET LOCAL ROLE expiry_cleanup_owner;

CREATE FUNCTION public.cleanup_expired_scans()
RETURNS bigint
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $body$
DECLARE
  v_deleted bigint;
BEGIN
  DELETE FROM public.scans
  WHERE date_peremption < (CURRENT_DATE - INTERVAL '3 months');
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$body$;

REVOKE ALL ON FUNCTION public.cleanup_expired_scans() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_scans() TO expiry_runtime;

DO $m021_grant_migrator$
BEGIN
  IF current_user IS DISTINCT FROM session_user
     AND current_user IS DISTINCT FROM 'expiry_cleanup_owner' THEN
    RAISE EXCEPTION
      'F09-M021 grant_migrator: unexpected current_user=%',
      current_user;
  END IF;

  EXECUTE format(
    'GRANT EXECUTE ON FUNCTION public.cleanup_expired_scans() TO %I',
    session_user
  );
END
$m021_grant_migrator$;

COMMENT ON FUNCTION public.cleanup_expired_scans() IS
  'F09-M021 global purge scans date_peremption < CURRENT_DATE - 3 months; SECURITY DEFINER owned by expiry_cleanup_owner; EXECUTE runtime/migrator only';

RESET ROLE;

-- ---------------------------------------------------------------------------
-- Phase 4 — Révoquer CREATE temporaire
-- ---------------------------------------------------------------------------
DO $m021_close$
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M021 close: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  REVOKE CREATE ON SCHEMA public FROM expiry_cleanup_owner;
END
$m021_close$;

-- ---------------------------------------------------------------------------
-- Phase 5 — Post-conditions
-- ---------------------------------------------------------------------------
DO $m021_post$
DECLARE
  v_oid oid;
  v_owner name;
  v_prosecdef boolean;
  v_provolatile "char";
  v_config text[];
  v_runtime_oid oid;
  v_app_oid oid;
  v_cleanup_oid oid;
  v_session_oid oid;
  v_has_public boolean;
  v_has_runtime boolean;
  v_has_app boolean;
  v_has_migrator boolean;
  v_polcmd "char";
  v_polroles oid[];
  v_polqual text;
  v_polwithcheck text;
  v_acl_bad text;
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M021 post: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  v_oid := pg_catalog.to_regprocedure('public.cleanup_expired_scans()');
  IF v_oid IS NULL THEN
    RAISE EXCEPTION 'F09-M021 post: public.cleanup_expired_scans() missing';
  END IF;

  SELECT r.rolname, p.prosecdef, p.provolatile, p.proconfig
  INTO v_owner, v_prosecdef, v_provolatile, v_config
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
  WHERE p.oid = v_oid;

  IF v_owner IS DISTINCT FROM 'expiry_cleanup_owner' THEN
    RAISE EXCEPTION
      'F09-M021 post: owner is %, expected expiry_cleanup_owner',
      v_owner;
  END IF;

  IF v_prosecdef IS NOT TRUE THEN
    RAISE EXCEPTION 'F09-M021 post: cleanup_expired_scans is not SECURITY DEFINER';
  END IF;

  IF v_provolatile IS DISTINCT FROM 'v' THEN
    RAISE EXCEPTION
      'F09-M021 post: cleanup_expired_scans provolatile=%, expected VOLATILE (v)',
      v_provolatile;
  END IF;

  IF v_config IS NULL
     OR NOT ('search_path=pg_catalog' = ANY (v_config))
  THEN
    RAISE EXCEPTION
      'F09-M021 post: expected {search_path=pg_catalog}, got %',
      v_config;
  END IF;

  SELECT oid INTO v_runtime_oid FROM pg_catalog.pg_roles WHERE rolname = 'expiry_runtime';
  SELECT oid INTO v_app_oid FROM pg_catalog.pg_roles WHERE rolname = 'expiry_app';
  SELECT oid INTO v_cleanup_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = 'expiry_cleanup_owner';
  SELECT oid INTO v_session_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = session_user::text;

  SELECT
    bool_or(x.grantee = 0 AND x.privilege_type = 'EXECUTE'),
    bool_or(x.grantee = v_runtime_oid AND x.privilege_type = 'EXECUTE'),
    bool_or(x.grantee = v_app_oid AND x.privilege_type = 'EXECUTE'),
    bool_or(x.grantee = v_session_oid AND x.privilege_type = 'EXECUTE')
  INTO v_has_public, v_has_runtime, v_has_app, v_has_migrator
  FROM pg_catalog.pg_proc p
  CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
  WHERE p.oid = v_oid;

  IF v_has_public IS TRUE THEN
    RAISE EXCEPTION 'F09-M021 post: would imply PUBLIC EXECUTE on cleanup_expired_scans';
  END IF;

  IF v_has_runtime IS NOT TRUE THEN
    RAISE EXCEPTION 'F09-M021 post: expiry_runtime lacks EXECUTE on cleanup_expired_scans';
  END IF;

  IF v_has_app IS TRUE THEN
    RAISE EXCEPTION 'F09-M021 post: expiry_app must not have EXECUTE on cleanup_expired_scans';
  END IF;

  IF v_has_migrator IS NOT TRUE THEN
    RAISE EXCEPTION
      'F09-M021 post: session_user lacks EXECUTE on cleanup_expired_scans';
  END IF;

  IF NOT has_table_privilege('expiry_cleanup_owner', 'public.scans', 'DELETE') THEN
    RAISE EXCEPTION
      'F09-M021 post: expiry_cleanup_owner lacks DELETE on public.scans';
  END IF;

  IF NOT has_column_privilege(
       'expiry_cleanup_owner', 'public.scans', 'date_peremption', 'SELECT'
     )
  THEN
    RAISE EXCEPTION
      'F09-M021 post: expiry_cleanup_owner lacks SELECT on public.scans.date_peremption';
  END IF;

  -- Policy cleanup : DELETE, ciblée expiry_cleanup_owner, prédicat rétention
  SELECT pol.polcmd, pol.polroles,
         pg_catalog.pg_get_expr(pol.polqual, pol.polrelid)
  INTO v_polcmd, v_polroles, v_polqual
  FROM pg_catalog.pg_policy pol
  JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'scans'
    AND pol.polname = 'scans_cleanup_owner_delete';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'F09-M021 post: policy scans_cleanup_owner_delete missing';
  END IF;

  IF v_polcmd IS DISTINCT FROM 'd'
     OR v_polroles IS DISTINCT FROM ARRAY[v_cleanup_oid]::oid[]
     OR v_polqual IS NULL
     OR v_polqual !~ 'date_peremption'
     OR v_polqual !~ 'CURRENT_DATE'
     OR v_polqual !~ '(3 mons|3 months)'
  THEN
    RAISE EXCEPTION
      'F09-M021 post: scans_cleanup_owner_delete unexpected shape (cmd=%, roles=%, qual=%); refusing',
      v_polcmd,
      v_polroles,
      v_polqual;
  END IF;

  -- Policy tenant toujours présente et inchangée (même forme que le guard)
  SELECT pol.polcmd, pol.polroles,
         pg_catalog.pg_get_expr(pol.polqual, pol.polrelid),
         pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid)
  INTO v_polcmd, v_polroles, v_polqual, v_polwithcheck
  FROM pg_catalog.pg_policy pol
  JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'scans'
    AND pol.polname = 'scans_tenant_isolation';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'F09-M021 post: tenant policy scans_tenant_isolation missing';
  END IF;

  IF v_polcmd IS DISTINCT FROM '*'
     OR v_polroles IS DISTINCT FROM ARRAY[v_app_oid]::oid[]
     OR v_polqual IS NULL
     OR v_polqual !~ 'pharmacy_id'
     OR v_polqual !~ 'app\.pharmacy_id'
     OR v_polwithcheck IS NULL
     OR v_polwithcheck !~ 'pharmacy_id'
     OR v_polwithcheck !~ 'app\.pharmacy_id'
  THEN
    RAISE EXCEPTION
      'F09-M021 post: scans_tenant_isolation changed (cmd=%, roles=%, qual=%, with_check=%)',
      v_polcmd,
      v_polroles,
      v_polqual,
      v_polwithcheck;
  END IF;

  -- CREATE schema révoqué
  IF has_schema_privilege('expiry_cleanup_owner', 'public', 'CREATE') THEN
    RAISE EXCEPTION
      'F09-M021 post: expiry_cleanup_owner still has CREATE on schema public';
  END IF;

  -- expiry_runtime : aucun privilege table explicite sur scans (dont DELETE)
  SELECT string_agg(format('%s', x.privilege_type), ', ' ORDER BY 1)
  INTO v_acl_bad
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl, '{}'::aclitem[])) x
  WHERE n.nspname = 'public'
    AND c.relkind = 'r'
    AND c.relname = 'scans'
    AND x.grantee = v_runtime_oid;

  IF v_acl_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'F09-M021 post: expiry_runtime has unexpected explicit privilege(s) on scans: %',
      v_acl_bad;
  END IF;

  IF has_table_privilege('expiry_runtime', 'public.scans', 'DELETE') THEN
    RAISE EXCEPTION
      'F09-M021 post: expiry_runtime must not have DELETE on public.scans';
  END IF;
END
$m021_post$;
