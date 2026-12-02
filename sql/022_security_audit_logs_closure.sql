-- F09-M022 — Clôture INSERT migrateur tmp sur security_audit_logs.
-- Fail-closed. Idempotente (état cible). Pas de CASCADE.
-- Supprime uniquement security_audit_logs_insert_migrator_tmp.
-- Révoque uniquement l'INSERT explicite SESSION_USER accordé par expiry_audit_owner.
-- Conserve insert_owner, append, triggers, autres ACL, héritage Neon.
--
-- Dépendance dure : M015 (table owner + insert_owner + append).
-- Exécution : login migration (session_user), une seule transaction Neon HTTP.
-- PostgreSQL ≥ 16.

-- ---------------------------------------------------------------------------
-- Phase 0 — Guards
-- ---------------------------------------------------------------------------
DO $m022_guard$
DECLARE
  v_num integer := current_setting('server_version_num')::integer;
  v_session_oid oid;
  v_audit_oid oid;
  v_runtime_oid oid;
  v_owner name;
  v_relrowsecurity boolean;
  v_relforcerowsecurity boolean;
  v_has_operational boolean;
  v_append_oid regprocedure;
  v_polroles oid[];
  v_with_check text;
  v_polcmd "char";
  v_polpermissive boolean;
BEGIN
  IF v_num < 160000 THEN
    RAISE EXCEPTION
      'F09-M022 requires PostgreSQL 16+. Got server_version_num=%',
      v_num;
  END IF;

  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M022: current_user (%) <> session_user (%); refuse SET ROLE before migration',
      current_user,
      session_user;
  END IF;

  SELECT oid INTO v_session_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = session_user::text;

  IF v_session_oid IS NULL THEN
    RAISE EXCEPTION 'F09-M022: session_user=% not found in pg_roles', session_user;
  END IF;

  SELECT oid INTO v_audit_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = 'expiry_audit_owner';

  IF v_audit_oid IS NULL THEN
    RAISE EXCEPTION
      'F09-M022: role expiry_audit_owner missing (M014/M015 prerequisite)';
  END IF;

  SELECT oid INTO v_runtime_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = 'expiry_runtime';

  IF v_runtime_oid IS NULL THEN
    RAISE EXCEPTION 'F09-M022: role expiry_runtime missing (M014 prerequisite)';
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
      'F09-M022: session_user=% lacks operational SET on expiry_audit_owner (M014)',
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
      'F09-M022: table public.security_audit_logs missing (M013/M015 prerequisite)';
  END IF;

  IF v_owner IS DISTINCT FROM 'expiry_audit_owner' THEN
    RAISE EXCEPTION
      'F09-M022: table owner is %, expected expiry_audit_owner',
      v_owner;
  END IF;

  IF v_relrowsecurity IS DISTINCT FROM true
     OR v_relforcerowsecurity IS DISTINCT FROM true
  THEN
    RAISE EXCEPTION
      'F09-M022: security_audit_logs must have RLS ENABLE + FORCE';
  END IF;

  -- insert_owner obligatoire (ne jamais la supprimer)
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
      'F09-M022: policy security_audit_logs_insert_owner missing or contract mismatch (roles=%, with_check=%)',
      v_polroles,
      v_with_check;
  END IF;

  -- migrator_tmp : absente = rejeu OK ; présente = contrat M015 strict avant mutation
  SELECT pol.polcmd, pol.polroles, pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid),
         pol.polpermissive
  INTO v_polcmd, v_polroles, v_with_check, v_polpermissive
  FROM pg_catalog.pg_policy pol
  JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'security_audit_logs'
    AND pol.polname = 'security_audit_logs_insert_migrator_tmp';

  IF FOUND THEN
    IF v_polcmd IS DISTINCT FROM 'a'::"char"
       OR v_polroles IS DISTINCT FROM ARRAY[v_session_oid]::oid[]
       OR v_with_check IS DISTINCT FROM 'true'
       OR v_polpermissive IS DISTINCT FROM true
    THEN
      RAISE EXCEPTION
        'F09-M022: policy security_audit_logs_insert_migrator_tmp contract mismatch (cmd=%, roles=%, with_check=%, permissive=%)',
        v_polcmd,
        v_polroles,
        v_with_check,
        v_polpermissive;
    END IF;
  END IF;

  v_append_oid := pg_catalog.to_regprocedure(
    'public.security_audit_log_append(uuid, uuid, text, uuid, text, jsonb)'
  );

  IF v_append_oid IS NULL THEN
    RAISE EXCEPTION
      'F09-M022: public.security_audit_log_append(uuid,uuid,text,uuid,text,jsonb) missing (M015 prerequisite)';
  END IF;
END
$m022_guard$;

-- ---------------------------------------------------------------------------
-- Phase 1 — DROP policy tmp + REVOKE INSERT explicite ciblé
-- (owner table = grantor M015 ; FORCE RLS s'applique aussi à l'owner)
-- ---------------------------------------------------------------------------
SET LOCAL ROLE expiry_audit_owner;

DROP POLICY IF EXISTS security_audit_logs_insert_migrator_tmp
  ON public.security_audit_logs;

DO $m022_revoke$
DECLARE
  v_session_oid oid;
  v_audit_oid oid;
  v_relacl aclitem[];
  v_has_targeted_insert boolean;
BEGIN
  IF current_user IS DISTINCT FROM 'expiry_audit_owner' THEN
    RAISE EXCEPTION
      'F09-M022 revoke: expected current_user=expiry_audit_owner, got %',
      current_user;
  END IF;

  SELECT oid INTO v_session_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = session_user::text;

  SELECT oid INTO v_audit_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = 'expiry_audit_owner';

  SELECT c.relacl INTO v_relacl
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'security_audit_logs';

  -- Cible unique : INSERT explicite grantee=SESSION_USER, grantor=expiry_audit_owner
  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(COALESCE(v_relacl, '{}'::aclitem[])) x
    WHERE x.grantee = v_session_oid
      AND x.grantor = v_audit_oid
      AND x.privilege_type = 'INSERT'
  ) INTO v_has_targeted_insert;

  IF v_has_targeted_insert THEN
    EXECUTE format(
      'REVOKE INSERT ON TABLE public.security_audit_logs FROM %I',
      session_user
    );
  END IF;
END
$m022_revoke$;

RESET ROLE;

-- ---------------------------------------------------------------------------
-- Phase 2 — Post-conditions (état cible ; rejeu OK)
-- ---------------------------------------------------------------------------
DO $m022_post$
DECLARE
  v_session_oid oid;
  v_audit_oid oid;
  v_runtime_oid oid;
  v_names text[];
  v_polroles oid[];
  v_with_check text;
  v_relacl aclitem[];
  v_append_oid regprocedure;
  v_proowner oid;
  v_prosecdef boolean;
  v_proconfig text[];
  v_proacl aclitem[];
  v_tg text;
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M022 post: current_user (%) <> session_user (%)',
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

  -- Policy tmp absente ; insert_owner seule policy attendue
  SELECT array_agg(pol.polname ORDER BY pol.polname)
  INTO v_names
  FROM pg_catalog.pg_policy pol
  JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'security_audit_logs';

  IF v_names IS DISTINCT FROM ARRAY['security_audit_logs_insert_owner'] THEN
    RAISE EXCEPTION
      'F09-M022 post: unexpected policy set: %',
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
      'F09-M022 post: insert_owner contract mismatch (roles=%, with_check=%)',
      v_polroles,
      v_with_check;
  END IF;

  SELECT c.relacl INTO v_relacl
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'security_audit_logs';

  -- Uniquement l'INSERT explicite SESSION_USER accordé par expiry_audit_owner
  -- (ne pas exiger l'absence de toute ACL SESSION_USER ; héritage Neon hors scope)
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(COALESCE(v_relacl, '{}'::aclitem[])) x
    WHERE x.grantee = v_session_oid
      AND x.grantor = v_audit_oid
      AND x.privilege_type = 'INSERT'
  ) THEN
    RAISE EXCEPTION
      'F09-M022 post: SESSION_USER still has explicit INSERT on security_audit_logs granted by expiry_audit_owner';
  END IF;

  -- runtime : aucun privilège table EXPLICITE (inchangé vs M015)
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(COALESCE(v_relacl, '{}'::aclitem[])) x
    WHERE x.grantee = v_runtime_oid
  ) THEN
    RAISE EXCEPTION
      'F09-M022 post: expiry_runtime has explicit privilege(s) on security_audit_logs';
  END IF;

  v_append_oid := pg_catalog.to_regprocedure(
    'public.security_audit_log_append(uuid, uuid, text, uuid, text, jsonb)'
  );

  IF v_append_oid IS NULL THEN
    RAISE EXCEPTION
      'F09-M022 post: security_audit_log_append(...) missing';
  END IF;

  SELECT p.proowner, p.prosecdef, p.proconfig, p.proacl
  INTO v_proowner, v_prosecdef, v_proconfig, v_proacl
  FROM pg_catalog.pg_proc p
  WHERE p.oid = v_append_oid;

  IF v_proowner IS DISTINCT FROM v_audit_oid THEN
    RAISE EXCEPTION
      'F09-M022 post: security_audit_log_append owner altered';
  END IF;

  IF v_prosecdef IS DISTINCT FROM true THEN
    RAISE EXCEPTION
      'F09-M022 post: security_audit_log_append is not SECURITY DEFINER';
  END IF;

  IF v_proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog']::text[] THEN
    RAISE EXCEPTION
      'F09-M022 post: security_audit_log_append proconfig altered: %',
      v_proconfig;
  END IF;

  IF v_proacl IS NULL THEN
    RAISE EXCEPTION
      'F09-M022 post: security_audit_log_append proacl IS NULL';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(v_proacl) x
    WHERE x.grantee = v_runtime_oid
      AND x.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION
      'F09-M022 post: expiry_runtime lacks EXECUTE on security_audit_log_append';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(v_proacl) x
    WHERE x.grantee = v_session_oid
      AND x.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION
      'F09-M022 post: SESSION_USER lacks EXECUTE on security_audit_log_append';
  END IF;

  -- Triggers append-only inchangés (lecture catalogue uniquement)
  SELECT string_agg(t.tgname, ',' ORDER BY t.tgname)
  INTO v_tg
  FROM pg_catalog.pg_trigger t
  JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'security_audit_logs'
    AND NOT t.tgisinternal;

  IF v_tg IS DISTINCT FROM 'security_audit_logs_no_delete,security_audit_logs_no_update' THEN
    RAISE EXCEPTION
      'F09-M022 post: unexpected trigger set on security_audit_logs: %',
      v_tg;
  END IF;
END
$m022_post$;
