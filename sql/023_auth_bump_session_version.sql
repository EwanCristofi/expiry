-- F09-M023 — auth_bump_session_version (révocation globale logout, Option A).
-- Fail-closed. Pas de CASCADE. Pas de transfert OWNER tables.
-- Pas de bascule DATABASE_URL. Pas de nouveau privilege table pour expiry_runtime.
--
-- Dépendances dures : M011 (session_version), M014 (rôles), M016 (identity_owner),
--   M017 (grants identity_owner sur users).
-- Exécution : login migration (session_user), une seule transaction Neon HTTP.
-- PostgreSQL ≥ 16.
-- Rejeu : refusé si la fonction est déjà présente.

-- ---------------------------------------------------------------------------
-- Phase 0 — Guards
-- ---------------------------------------------------------------------------
DO $m023_guard$
DECLARE
  v_num integer := current_setting('server_version_num')::integer;
  v_role pg_catalog.pg_roles%ROWTYPE;
  v_session_oid oid;
  v_identity_oid oid;
  v_has_operational boolean;
BEGIN
  IF v_num < 160000 THEN
    RAISE EXCEPTION
      'F09-M023 requires PostgreSQL 16+. Got server_version_num=%',
      v_num;
  END IF;

  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M023: current_user (%) <> session_user (%); refuse SET ROLE before migration',
      current_user,
      session_user;
  END IF;

  SELECT oid INTO v_session_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = session_user::text;

  IF v_session_oid IS NULL THEN
    RAISE EXCEPTION 'F09-M023: session_user=% not found in pg_roles', session_user;
  END IF;

  SELECT * INTO v_role
  FROM pg_catalog.pg_roles
  WHERE rolname = 'expiry_identity_owner';

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'F09-M023: role expiry_identity_owner missing; sql/016_identity_owner.sql is a hard prerequisite';
  END IF;

  v_identity_oid := v_role.oid;

  IF NOT (
    NOT v_role.rolcanlogin
    AND NOT v_role.rolinherit
    AND NOT v_role.rolsuper
    AND NOT v_role.rolbypassrls
    AND NOT v_role.rolcreatedb
    AND NOT v_role.rolcreaterole
  ) THEN
    RAISE EXCEPTION
      'F09-M023: expiry_identity_owner unexpected attributes (login=%, inherit=%, super=%, bypassrls=%, createdb=%, createrole=%); refusing',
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
    WHERE m.roleid = v_identity_oid
      AND m.member = v_session_oid
      AND m.set_option IS TRUE
      AND m.inherit_option IS FALSE
      AND m.admin_option IS FALSE
  ) INTO v_has_operational;

  IF NOT v_has_operational THEN
    RAISE EXCEPTION
      'F09-M023: session_user=% lacks operational SET on expiry_identity_owner (M016)',
      session_user;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'expiry_runtime') THEN
    RAISE EXCEPTION 'F09-M023: role expiry_runtime missing (M014 prerequisite)';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'expiry_app') THEN
    RAISE EXCEPTION 'F09-M023: role expiry_app missing (M014 prerequisite)';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'users'
      AND c.relkind = 'r'
  ) THEN
    RAISE EXCEPTION 'F09-M023: table public.users missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'users'
      AND column_name = 'session_version'
  ) THEN
    RAISE EXCEPTION
      'F09-M023: public.users.session_version missing (M011 prerequisite)';
  END IF;

  IF NOT has_table_privilege('expiry_identity_owner', 'public.users', 'UPDATE') THEN
    RAISE EXCEPTION
      'F09-M023: expiry_identity_owner lacks UPDATE on public.users (M017 prerequisite)';
  END IF;
END
$m023_guard$;

-- ---------------------------------------------------------------------------
-- Phase 1 — Refus si déjà présent
-- ---------------------------------------------------------------------------
DO $m023_preexist$
BEGIN
  IF pg_catalog.to_regprocedure('public.auth_bump_session_version(uuid)') IS NOT NULL THEN
    RAISE EXCEPTION
      'F09-M023: public.auth_bump_session_version(uuid) already present; refusing re-run / silent repair';
  END IF;
END
$m023_preexist$;

-- ---------------------------------------------------------------------------
-- Phase 2 — CREATE temporaire + fonction DEFINER
-- ---------------------------------------------------------------------------
GRANT CREATE ON SCHEMA public TO expiry_identity_owner;

SET LOCAL ROLE expiry_identity_owner;

CREATE FUNCTION public.auth_bump_session_version(p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $body$
DECLARE
  v_id uuid;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
  END IF;

  UPDATE public.users AS u
  SET session_version = u.session_version + 1
  WHERE u.id = p_user_id
  RETURNING u.id INTO v_id;

  RETURN v_id IS NOT NULL;
END;
$body$;

REVOKE ALL ON FUNCTION public.auth_bump_session_version(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_bump_session_version(uuid) TO expiry_runtime;

DO $m023_grant_migrator$
BEGIN
  IF current_user IS DISTINCT FROM session_user
     AND current_user IS DISTINCT FROM 'expiry_identity_owner' THEN
    RAISE EXCEPTION
      'F09-M023 grant_migrator: unexpected current_user=%',
      current_user;
  END IF;

  EXECUTE format(
    'GRANT EXECUTE ON FUNCTION public.auth_bump_session_version(uuid) TO %I',
    session_user
  );
END
$m023_grant_migrator$;

COMMENT ON FUNCTION public.auth_bump_session_version(uuid) IS
  'F09-M023 logout global JWT revoke: session_version + 1 for one user; SECURITY DEFINER owned by expiry_identity_owner; EXECUTE runtime/migrator only';

RESET ROLE;

-- ---------------------------------------------------------------------------
-- Phase 3 — Révoquer CREATE temporaire
-- ---------------------------------------------------------------------------
DO $m023_close$
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M023 close: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  REVOKE CREATE ON SCHEMA public FROM expiry_identity_owner;
END
$m023_close$;

-- ---------------------------------------------------------------------------
-- Phase 4 — Post-conditions
-- ---------------------------------------------------------------------------
DO $m023_post$
DECLARE
  v_oid oid;
  v_owner name;
  v_prosecdef boolean;
  v_provolatile "char";
  v_config text[];
  v_runtime_oid oid;
  v_app_oid oid;
  v_identity_oid oid;
  v_session_oid oid;
  v_has_public boolean;
  v_has_runtime boolean;
  v_has_app boolean;
  v_has_migrator boolean;
  v_relacl aclitem[];
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M023 post: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  v_oid := pg_catalog.to_regprocedure('public.auth_bump_session_version(uuid)');
  IF v_oid IS NULL THEN
    RAISE EXCEPTION 'F09-M023 post: public.auth_bump_session_version(uuid) missing';
  END IF;

  SELECT r.rolname, p.prosecdef, p.provolatile, p.proconfig
  INTO v_owner, v_prosecdef, v_provolatile, v_config
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
  WHERE p.oid = v_oid;

  IF v_owner IS DISTINCT FROM 'expiry_identity_owner' THEN
    RAISE EXCEPTION
      'F09-M023 post: owner is %, expected expiry_identity_owner',
      v_owner;
  END IF;

  IF v_prosecdef IS NOT TRUE THEN
    RAISE EXCEPTION 'F09-M023 post: auth_bump_session_version is not SECURITY DEFINER';
  END IF;

  IF v_provolatile IS DISTINCT FROM 'v' THEN
    RAISE EXCEPTION
      'F09-M023 post: auth_bump_session_version provolatile=%, expected VOLATILE (v)',
      v_provolatile;
  END IF;

  IF v_config IS NULL
     OR NOT ('search_path=pg_catalog' = ANY (v_config))
  THEN
    RAISE EXCEPTION
      'F09-M023 post: expected {search_path=pg_catalog}, got %',
      v_config;
  END IF;

  SELECT oid INTO v_runtime_oid FROM pg_catalog.pg_roles WHERE rolname = 'expiry_runtime';
  SELECT oid INTO v_app_oid FROM pg_catalog.pg_roles WHERE rolname = 'expiry_app';
  SELECT oid INTO v_identity_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = 'expiry_identity_owner';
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
    RAISE EXCEPTION 'F09-M023 post: PUBLIC must not have EXECUTE on auth_bump_session_version';
  END IF;

  IF v_has_runtime IS NOT TRUE THEN
    RAISE EXCEPTION 'F09-M023 post: expiry_runtime lacks EXECUTE on auth_bump_session_version';
  END IF;

  IF v_has_app IS TRUE THEN
    RAISE EXCEPTION 'F09-M023 post: expiry_app must not have EXECUTE on auth_bump_session_version';
  END IF;

  IF v_has_migrator IS NOT TRUE THEN
    RAISE EXCEPTION
      'F09-M023 post: session_user lacks EXECUTE on auth_bump_session_version';
  END IF;

  IF has_schema_privilege('expiry_identity_owner', 'public', 'CREATE') THEN
    RAISE EXCEPTION
      'F09-M023 post: expiry_identity_owner still has CREATE on schema public';
  END IF;

  IF NOT has_table_privilege('expiry_identity_owner', 'public.users', 'UPDATE') THEN
    RAISE EXCEPTION
      'F09-M023 post: expiry_identity_owner lacks UPDATE on public.users';
  END IF;

  -- expiry_runtime : aucun nouveau privilege table users (INSERT/UPDATE/DELETE)
  SELECT c.relacl INTO v_relacl
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'users';

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(v_relacl) x
    WHERE x.grantee = v_runtime_oid
      AND x.privilege_type IN ('INSERT', 'UPDATE', 'DELETE')
  ) THEN
    RAISE EXCEPTION
      'F09-M023 post: expiry_runtime has unexpected INSERT/UPDATE/DELETE on public.users';
  END IF;
END
$m023_post$;
