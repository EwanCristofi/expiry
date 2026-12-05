-- F09-M025 — security_audit_log_append : UUID pré-généré, sans RETURNING.
-- Fail-closed. Idempotente (CREATE OR REPLACE ; état cible). Pas de CASCADE.
-- Corrige SQLSTATE 42501 sous RLS FORCE sans policy SELECT (INSERT … RETURNING).
-- Ne crée aucune policy SELECT. Aucun GRANT table pharmacies / security_audit_logs.
-- Conserve signature, validations, SECURITY DEFINER, search_path, owner, ACL EXECUTE.
--
-- Dépendances dures : M015 (append + insert_owner), M022 (policy set = insert_owner seul).
-- Exécution : login migration (session_user), une seule transaction Neon HTTP.
-- PostgreSQL ≥ 16.

-- ---------------------------------------------------------------------------
-- Phase 0 — Guards
-- ---------------------------------------------------------------------------
DO $m025_guard$
DECLARE
  v_num integer := current_setting('server_version_num')::integer;
  v_session_oid oid;
  v_audit_oid oid;
  v_runtime_oid oid;
  v_datdba oid;
  v_nspowner oid;
  v_schema_owner name;
  v_can_delegate boolean;
  v_has_operational boolean;
  v_owner name;
  v_relrowsecurity boolean;
  v_relforcerowsecurity boolean;
  v_append_oid regprocedure;
  v_proowner oid;
  v_prosecdef boolean;
  v_proconfig text[];
  v_names text[];
  v_polroles oid[];
  v_with_check text;
BEGIN
  IF v_num < 160000 THEN
    RAISE EXCEPTION
      'F09-M025 requires PostgreSQL 16+. Got server_version_num=%',
      v_num;
  END IF;

  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M025: current_user (%) <> session_user (%); refuse SET ROLE before migration',
      current_user,
      session_user;
  END IF;

  SELECT oid INTO v_session_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = session_user::text;

  IF v_session_oid IS NULL THEN
    RAISE EXCEPTION 'F09-M025: session_user=% not found in pg_roles', session_user;
  END IF;

  SELECT oid INTO v_audit_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = 'expiry_audit_owner';

  IF v_audit_oid IS NULL THEN
    RAISE EXCEPTION
      'F09-M025: role expiry_audit_owner missing (M014/M015 prerequisite)';
  END IF;

  SELECT oid INTO v_runtime_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = 'expiry_runtime';

  IF v_runtime_oid IS NULL THEN
    RAISE EXCEPTION 'F09-M025: role expiry_runtime missing (M014 prerequisite)';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    WHERE m.roleid = v_audit_oid
      AND m.member = v_session_oid
      AND m.set_option IS TRUE
      AND m.inherit_option IS FALSE
      AND m.admin_option IS FALSE
  ) INTO v_has_operational;

  IF NOT v_has_operational THEN
    RAISE EXCEPTION
      'F09-M025: session_user=% lacks operational SET on expiry_audit_owner (M014)',
      session_user;
  END IF;

  SELECT
    pg_catalog.pg_get_userbyid(c.relowner),
    c.relrowsecurity,
    c.relforcerowsecurity
  INTO v_owner, v_relrowsecurity, v_relforcerowsecurity
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'security_audit_logs';

  IF v_owner IS NULL THEN
    RAISE EXCEPTION
      'F09-M025: table public.security_audit_logs missing (M013/M015 prerequisite)';
  END IF;

  IF v_owner IS DISTINCT FROM 'expiry_audit_owner' THEN
    RAISE EXCEPTION
      'F09-M025: table owner is %, expected expiry_audit_owner',
      v_owner;
  END IF;

  IF v_relrowsecurity IS DISTINCT FROM true
     OR v_relforcerowsecurity IS DISTINCT FROM true
  THEN
    RAISE EXCEPTION
      'F09-M025: security_audit_logs must have RLS ENABLE + FORCE';
  END IF;

  SELECT array_agg(pol.polname ORDER BY pol.polname)
  INTO v_names
  FROM pg_catalog.pg_policy pol
  JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'security_audit_logs';

  IF v_names IS DISTINCT FROM ARRAY['security_audit_logs_insert_owner'] THEN
    RAISE EXCEPTION
      'F09-M025: unexpected policy set (expected insert_owner only / M022): %',
      v_names;
  END IF;

  SELECT pol.polroles, pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid)
  INTO v_polroles, v_with_check
  FROM pg_catalog.pg_policy pol
  JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'security_audit_logs'
    AND pol.polname = 'security_audit_logs_insert_owner'
    AND pol.polcmd = 'a';

  IF NOT FOUND
     OR v_polroles IS DISTINCT FROM ARRAY[v_audit_oid]::oid[]
     OR v_with_check IS DISTINCT FROM 'true'
  THEN
    RAISE EXCEPTION
      'F09-M025: policy security_audit_logs_insert_owner missing or contract mismatch (roles=%, with_check=%)',
      v_polroles,
      v_with_check;
  END IF;

  v_append_oid := pg_catalog.to_regprocedure(
    'public.security_audit_log_append(uuid, uuid, text, uuid, text, jsonb)'
  );

  IF v_append_oid IS NULL THEN
    RAISE EXCEPTION
      'F09-M025: public.security_audit_log_append(uuid,uuid,text,uuid,text,jsonb) missing (M015 prerequisite)';
  END IF;

  SELECT p.proowner, p.prosecdef, p.proconfig
  INTO v_proowner, v_prosecdef, v_proconfig
  FROM pg_catalog.pg_proc p
  WHERE p.oid = v_append_oid;

  IF v_proowner IS DISTINCT FROM v_audit_oid THEN
    RAISE EXCEPTION
      'F09-M025: security_audit_log_append owner oid=%; expected expiry_audit_owner oid=%',
      v_proowner,
      v_audit_oid;
  END IF;

  IF v_prosecdef IS DISTINCT FROM true THEN
    RAISE EXCEPTION
      'F09-M025: security_audit_log_append is not SECURITY DEFINER';
  END IF;

  IF v_proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog']::text[] THEN
    RAISE EXCEPTION
      'F09-M025: security_audit_log_append proconfig=%; expected exactly {search_path=pg_catalog}',
      v_proconfig;
  END IF;

  -- Délégation CREATE temporaire (même contrat M015) pour CREATE OR REPLACE.
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_namespace n
    CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) x
    WHERE n.nspname = 'public'
      AND x.grantee = 0
      AND x.privilege_type = 'CREATE'
  ) THEN
    RAISE EXCEPTION
      'F09-M025: PUBLIC must not have CREATE on schema public (would transmit CREATE to expiry_audit_owner)';
  END IF;

  SELECT n.nspowner, pg_catalog.pg_get_userbyid(n.nspowner)
  INTO v_nspowner, v_schema_owner
  FROM pg_catalog.pg_namespace n
  WHERE n.nspname = 'public';

  SELECT d.datdba
  INTO v_datdba
  FROM pg_catalog.pg_database d
  WHERE d.datname = pg_catalog.current_database();

  SELECT
    (v_nspowner IS NOT DISTINCT FROM v_session_oid)
    OR EXISTS (
      SELECT 1
      FROM pg_catalog.pg_namespace n
      CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) x
      WHERE n.nspname = 'public'
        AND x.privilege_type = 'CREATE'
        AND x.is_grantable IS TRUE
        AND x.grantee = v_session_oid
    )
    OR (
      v_nspowner IS NOT DISTINCT FROM 'pg_database_owner'::regrole::oid
      AND v_session_oid IS NOT DISTINCT FROM v_datdba
    )
  INTO v_can_delegate;

  IF NOT COALESCE(v_can_delegate, false) THEN
    RAISE EXCEPTION
      'F09-M025: session_user=% cannot GRANT CREATE on schema public (schema_owner=%; need direct ownership, CREATE WITH GRANT OPTION held by the migrator, or pg_database_owner+datdba match — PUBLIC grant / mere CREATE privilege is not sufficient)',
      session_user,
      v_schema_owner;
  END IF;
END
$m025_guard$;

-- ---------------------------------------------------------------------------
-- Phase 1 — CREATE temporaire + REPLACE append (sous expiry_audit_owner)
-- ---------------------------------------------------------------------------
GRANT CREATE ON SCHEMA public TO expiry_audit_owner;

SET LOCAL ROLE expiry_audit_owner;

CREATE OR REPLACE FUNCTION public.security_audit_log_append(
  p_pharmacy_id uuid,
  p_actor_user_id uuid,
  p_action text,
  p_target_user_id uuid,
  p_result text,
  p_metadata jsonb DEFAULT '{}'::jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
VOLATILE
SET search_path = pg_catalog
AS $append$
DECLARE
  v_id uuid;
  v_action text;
  v_result text;
  v_metadata jsonb;
BEGIN
  v_action := btrim(COALESCE(p_action, ''));
  IF v_action IS NULL OR v_action = '' THEN
    RAISE EXCEPTION 'security_audit_log_append: action required';
  END IF;
  IF v_action NOT IN (
    'team_member_created',
    'team_member_updated',
    'team_member_role_changed',
    'team_member_password_changed',
    'team_member_activated',
    'team_member_deactivated',
    'team_member_deleted',
    'pharmacy_suspended',
    'pharmacy_reactivated',
    'password_reset_completed'
  ) THEN
    RAISE EXCEPTION 'security_audit_log_append: action not allowed: %', v_action;
  END IF;

  v_result := btrim(COALESCE(p_result, ''));
  IF v_result IS NULL OR v_result = '' THEN
    RAISE EXCEPTION 'security_audit_log_append: result required';
  END IF;
  IF v_result NOT IN ('success', 'failure') THEN
    RAISE EXCEPTION 'security_audit_log_append: result not allowed: %', v_result;
  END IF;

  v_metadata := COALESCE(p_metadata, '{}'::jsonb);
  IF jsonb_typeof(v_metadata) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'security_audit_log_append: metadata must be a JSON object';
  END IF;

  v_id := pg_catalog.gen_random_uuid();

  INSERT INTO public.security_audit_logs (
    id,
    pharmacy_id,
    actor_user_id,
    action,
    target_user_id,
    result,
    metadata
  ) VALUES (
    v_id,
    p_pharmacy_id,
    p_actor_user_id,
    v_action,
    p_target_user_id,
    v_result,
    v_metadata
  );

  RETURN v_id;
END;
$append$;

COMMENT ON FUNCTION public.security_audit_log_append(uuid, uuid, text, uuid, text, jsonb) IS
  'F09-M025 SECURITY DEFINER append-only writer for security_audit_logs; owned by expiry_audit_owner; UUID pre-generated (no RETURNING)';

RESET ROLE;

DO $m025_close$
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M025 close: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;
END
$m025_close$;

REVOKE CREATE ON SCHEMA public FROM expiry_audit_owner;

-- ---------------------------------------------------------------------------
-- Phase 2 — Post-conditions (état cible ; rejeu OK)
-- ---------------------------------------------------------------------------
DO $m025_post$
DECLARE
  v_session_oid oid;
  v_audit_oid oid;
  v_runtime_oid oid;
  v_identity_oid oid;
  v_names text[];
  v_polroles oid[];
  v_with_check text;
  v_append_oid regprocedure;
  v_proowner oid;
  v_prosecdef boolean;
  v_provolatile "char";
  v_proconfig text[];
  v_proacl aclitem[];
  v_prosrc text;
  v_def text;
  v_nspacl aclitem[];
  v_explicit_create boolean;
  v_effective_create boolean;
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M025 post: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  SELECT oid INTO v_session_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = session_user::text;

  SELECT oid INTO v_audit_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = 'expiry_audit_owner';

  SELECT oid INTO v_runtime_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = 'expiry_runtime';

  SELECT oid INTO v_identity_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = 'expiry_identity_owner';

  -- Policy INSERT seule (aucune SELECT)
  SELECT array_agg(pol.polname ORDER BY pol.polname)
  INTO v_names
  FROM pg_catalog.pg_policy pol
  JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'security_audit_logs';

  IF v_names IS DISTINCT FROM ARRAY['security_audit_logs_insert_owner'] THEN
    RAISE EXCEPTION
      'F09-M025 post: unexpected policy set: %',
      v_names;
  END IF;

  SELECT pol.polroles, pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid)
  INTO v_polroles, v_with_check
  FROM pg_catalog.pg_policy pol
  JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'security_audit_logs'
    AND pol.polname = 'security_audit_logs_insert_owner'
    AND pol.polcmd = 'a';

  IF NOT FOUND
     OR v_polroles IS DISTINCT FROM ARRAY[v_audit_oid]::oid[]
     OR v_with_check IS DISTINCT FROM 'true'
  THEN
    RAISE EXCEPTION
      'F09-M025 post: insert_owner contract mismatch (roles=%, with_check=%)',
      v_polroles,
      v_with_check;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_policy pol
    JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'security_audit_logs'
      AND pol.polcmd IN ('r', '*')
  ) THEN
    RAISE EXCEPTION
      'F09-M025 post: SELECT/ALL policy present on security_audit_logs; refusing';
  END IF;

  v_append_oid := pg_catalog.to_regprocedure(
    'public.security_audit_log_append(uuid, uuid, text, uuid, text, jsonb)'
  );

  IF v_append_oid IS NULL THEN
    RAISE EXCEPTION
      'F09-M025 post: security_audit_log_append(...) missing';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'security_audit_log_append'
      AND p.oid IS DISTINCT FROM v_append_oid
  ) THEN
    RAISE EXCEPTION
      'F09-M025 post: unexpected overload of public.security_audit_log_append (only exact signature allowed)';
  END IF;

  SELECT p.proowner, p.prosecdef, p.provolatile, p.proconfig, p.proacl, p.prosrc
  INTO v_proowner, v_prosecdef, v_provolatile, v_proconfig, v_proacl, v_prosrc
  FROM pg_catalog.pg_proc p
  WHERE p.oid = v_append_oid;

  IF v_proowner IS DISTINCT FROM v_audit_oid THEN
    RAISE EXCEPTION
      'F09-M025 post: security_audit_log_append owner altered';
  END IF;

  IF v_prosecdef IS DISTINCT FROM true THEN
    RAISE EXCEPTION
      'F09-M025 post: security_audit_log_append is not SECURITY DEFINER';
  END IF;

  IF v_provolatile IS DISTINCT FROM 'v'::"char" THEN
    RAISE EXCEPTION
      'F09-M025 post: security_audit_log_append provolatile=''%''; expected ''v'' (VOLATILE)',
      v_provolatile;
  END IF;

  IF v_proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog']::text[] THEN
    RAISE EXCEPTION
      'F09-M025 post: security_audit_log_append proconfig altered: %',
      v_proconfig;
  END IF;

  IF v_proacl IS NULL THEN
    RAISE EXCEPTION
      'F09-M025 post: security_audit_log_append proacl IS NULL';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(v_proacl) x
    WHERE x.grantee = v_runtime_oid
      AND x.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION
      'F09-M025 post: expiry_runtime lacks EXECUTE on security_audit_log_append';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(v_proacl) x
    WHERE x.grantee = v_session_oid
      AND x.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION
      'F09-M025 post: SESSION_USER lacks EXECUTE on security_audit_log_append';
  END IF;

  IF v_identity_oid IS NOT NULL
     AND NOT EXISTS (
       SELECT 1
       FROM pg_catalog.aclexplode(v_proacl) x
       WHERE x.grantee = v_identity_oid
         AND x.privilege_type = 'EXECUTE'
     )
  THEN
    RAISE EXCEPTION
      'F09-M025 post: expiry_identity_owner lacks EXECUTE on security_audit_log_append';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(v_proacl) x
    WHERE x.grantee = 0
      AND x.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION
      'F09-M025 post: PUBLIC has EXECUTE on security_audit_log_append';
  END IF;

  -- Corps : UUID pré-généré, INSERT explicite id, aucun RETURNING
  IF v_prosrc !~* 'pg_catalog\.gen_random_uuid\s*\(' THEN
    RAISE EXCEPTION
      'F09-M025 post: security_audit_log_append body missing pg_catalog.gen_random_uuid()';
  END IF;

  IF v_prosrc ~* 'RETURNING' THEN
    RAISE EXCEPTION
      'F09-M025 post: security_audit_log_append body still contains RETURNING';
  END IF;

  v_def := pg_catalog.pg_get_functiondef(v_append_oid);

  IF v_def ~* 'RETURNING' THEN
    RAISE EXCEPTION
      'F09-M025 post: security_audit_log_append definition still contains RETURNING';
  END IF;

  IF position('pg_catalog.gen_random_uuid()' in v_prosrc) >
     position('INSERT INTO public.security_audit_logs' in v_prosrc)
  THEN
    RAISE EXCEPTION
      'F09-M025 post: gen_random_uuid() must be generated before INSERT';
  END IF;

  -- CREATE temporaire révoqué
  SELECT n.nspacl INTO v_nspacl
  FROM pg_catalog.pg_namespace n
  WHERE n.nspname = 'public';

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(COALESCE(v_nspacl, '{}'::aclitem[])) x
    WHERE x.grantee = v_audit_oid
      AND x.privilege_type = 'CREATE'
  ) INTO v_explicit_create;

  IF v_explicit_create THEN
    RAISE EXCEPTION
      'F09-M025 post: expiry_audit_owner still has explicit CREATE on schema public';
  END IF;

  v_effective_create := has_schema_privilege('expiry_audit_owner', 'public', 'CREATE');

  IF v_effective_create THEN
    RAISE EXCEPTION
      'F09-M025 post: expiry_audit_owner still has effective CREATE on schema public';
  END IF;
END
$m025_post$;
