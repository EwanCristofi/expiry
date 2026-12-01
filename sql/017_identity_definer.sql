-- F09-M017 — Identity SECURITY DEFINER (B10-B2).
-- Fail-closed. Pas de CASCADE. Pas de transfert OWNER tables.
-- Pas de bascule DATABASE_URL. Pas de révocation INSERT tmp M015.
--
-- Dépendances dures : M001 (users/pharmacies), M014, M015 (append), M016 (identity_owner).
-- Exécution : login migration (session_user), une seule transaction Neon HTTP.
-- PostgreSQL ≥ 16.
-- Rejeu : refusé si types/fonctions déjà présents (pas de repair silencieux).

-- ---------------------------------------------------------------------------
-- Phase 0 — Guards
-- ---------------------------------------------------------------------------
DO $m017_guard$
DECLARE
  v_num integer := current_setting('server_version_num')::integer;
  v_role pg_catalog.pg_roles%ROWTYPE;
  v_append_oid oid;
  v_session_oid oid;
  v_has_operational boolean;
  v_nspowner oid;
  v_datdba oid;
  v_can_delegate boolean;
  v_schema_owner name;
BEGIN
  IF v_num < 160000 THEN
    RAISE EXCEPTION
      'F09-M017 requires PostgreSQL 16+. Got server_version_num=%',
      v_num;
  END IF;

  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M017: current_user (%) <> session_user (%); refuse SET ROLE before migration',
      current_user,
      session_user;
  END IF;

  SELECT oid INTO v_session_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = session_user::text;

  IF v_session_oid IS NULL THEN
    RAISE EXCEPTION 'F09-M017: session_user=% not found in pg_roles', session_user;
  END IF;

  -- expiry_identity_owner (M016)
  SELECT * INTO v_role FROM pg_catalog.pg_roles WHERE rolname = 'expiry_identity_owner';
  IF NOT FOUND THEN
    RAISE EXCEPTION
      'F09-M017: role expiry_identity_owner missing; sql/016_identity_owner.sql is a hard prerequisite';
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
      'F09-M017: expiry_identity_owner unexpected attributes (login=%, inherit=%, super=%, bypassrls=%, createdb=%, createrole=%)',
      v_role.rolcanlogin, v_role.rolinherit, v_role.rolsuper,
      v_role.rolbypassrls, v_role.rolcreatedb, v_role.rolcreaterole;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles gr ON gr.oid = m.roleid
    JOIN pg_catalog.pg_roles mem ON mem.oid = m.member
    WHERE gr.rolname = 'expiry_identity_owner'
      AND mem.rolname = session_user::text
      AND m.set_option IS TRUE
      AND m.inherit_option IS FALSE
      AND m.admin_option IS FALSE
  ) INTO v_has_operational;

  IF NOT v_has_operational THEN
    RAISE EXCEPTION
      'F09-M017: session_user=% lacks operational SET on expiry_identity_owner (M016 prerequisite)',
      session_user;
  END IF;

  -- expiry_runtime / expiry_app / expiry_audit_owner
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'expiry_runtime') THEN
    RAISE EXCEPTION 'F09-M017: role expiry_runtime missing (M014 prerequisite)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'expiry_app') THEN
    RAISE EXCEPTION 'F09-M017: role expiry_app missing (M014 prerequisite)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'expiry_audit_owner') THEN
    RAISE EXCEPTION 'F09-M017: role expiry_audit_owner missing (M014/M015 prerequisite)';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles gr ON gr.oid = m.roleid
    JOIN pg_catalog.pg_roles mem ON mem.oid = m.member
    WHERE gr.rolname = 'expiry_audit_owner'
      AND mem.rolname = session_user::text
      AND m.set_option IS TRUE
      AND m.inherit_option IS FALSE
      AND m.admin_option IS FALSE
  ) INTO v_has_operational;

  IF NOT v_has_operational THEN
    RAISE EXCEPTION
      'F09-M017: session_user=% lacks operational SET on expiry_audit_owner (need GRANT EXECUTE append)',
      session_user;
  END IF;

  -- Tables
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'users' AND c.relkind = 'r'
  ) THEN
    RAISE EXCEPTION 'F09-M017: table public.users missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'pharmacies' AND c.relkind = 'r'
  ) THEN
    RAISE EXCEPTION 'F09-M017: table public.pharmacies missing';
  END IF;

  -- Append exact signature (M015)
  v_append_oid := pg_catalog.to_regprocedure(
    'public.security_audit_log_append(uuid, uuid, text, uuid, text, jsonb)'
  );
  IF v_append_oid IS NULL THEN
    RAISE EXCEPTION
      'F09-M017: public.security_audit_log_append(uuid,uuid,text,uuid,text,jsonb) missing (M015 prerequisite)';
  END IF;

  -- Délégation CREATE schema public (même logique M015) pour CREATE TYPE/FUNCTION sous identity_owner
  SELECT n.nspowner, pg_catalog.pg_get_userbyid(n.nspowner)
  INTO v_nspowner, v_schema_owner
  FROM pg_catalog.pg_namespace n
  WHERE n.nspname = 'public';

  SELECT d.datdba INTO v_datdba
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
      'F09-M017: session_user=% cannot GRANT CREATE on schema public (schema_owner=%); needed to create DEFINER objects under expiry_identity_owner',
      session_user,
      v_schema_owner;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_namespace n
    CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) x
    WHERE n.nspname = 'public'
      AND x.grantee = 0
      AND x.privilege_type = 'CREATE'
  ) THEN
    RAISE EXCEPTION
      'F09-M017: PUBLIC must not have CREATE on schema public';
  END IF;
END
$m017_guard$;

-- ---------------------------------------------------------------------------
-- Phase 1 — Préexistence (fail-closed)
-- ---------------------------------------------------------------------------
DO $m017_preexist$
DECLARE
  v_expected text[] := ARRAY[
    'team_member_create',
    'team_member_update',
    'team_member_set_active',
    'team_member_delete',
    'team_member_list',
    'team_member_find',
    'pharmacy_set_status',
    'pharmacy_register',
    'auth_find_user_by_email',
    'auth_find_user_by_id',
    'auth_get_user_profile',
    'auth_find_email_id',
    'trial_get_pharmacy',
    'password_reset_save_token',
    'password_reset_clear_token',
    'password_reset_consume',
    'password_reset_find_by_hash'
  ];
  v_types text[] := ARRAY[
    'team_member_public',
    'team_member_internal',
    'pharmacy_public',
    'auth_login_row',
    'auth_user_row',
    'auth_profile_row',
    'pharmacy_trial_row',
    'auth_register_row'
  ];
  v_found_fn integer;
  v_found_ty integer;
  v_names text;
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M017 preexist: current_user (%) <> session_user (%)',
      current_user, session_user;
  END IF;

  SELECT count(*)::integer INTO v_found_fn
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = ANY (v_expected);

  SELECT count(*)::integer INTO v_found_ty
  FROM pg_catalog.pg_type t
  JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
  WHERE n.nspname = 'public'
    AND t.typname = ANY (v_types)
    AND t.typtype = 'c';

  IF v_found_fn <> 0 OR v_found_ty <> 0 THEN
    SELECT string_agg(x, ', ' ORDER BY x) INTO v_names
    FROM (
      SELECT p.proname AS x
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = ANY (v_expected)
      UNION ALL
      SELECT t.typname
      FROM pg_catalog.pg_type t
      JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = 'public' AND t.typname = ANY (v_types) AND t.typtype = 'c'
    ) s;
    RAISE EXCEPTION
      'F09-M017: identity DEFINER objects already present (%); refusing re-run / silent repair (functions=%, types=%)',
      v_names, v_found_fn, v_found_ty;
  END IF;
END
$m017_preexist$;

-- ---------------------------------------------------------------------------
-- Phase 2 — GRANT tables → expiry_identity_owner
-- ---------------------------------------------------------------------------
GRANT SELECT, INSERT, UPDATE ON TABLE public.pharmacies TO expiry_identity_owner;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.users TO expiry_identity_owner;
GRANT USAGE ON SCHEMA public TO expiry_identity_owner;

-- ---------------------------------------------------------------------------
-- Phase 3 — GRANT EXECUTE append → expiry_identity_owner
-- ---------------------------------------------------------------------------
SET LOCAL ROLE expiry_audit_owner;

GRANT EXECUTE ON FUNCTION public.security_audit_log_append(uuid, uuid, text, uuid, text, jsonb)
  TO expiry_identity_owner;

RESET ROLE;

-- ---------------------------------------------------------------------------
-- Phase 4 — CREATE temporaire + types + fonctions DEFINER
-- ---------------------------------------------------------------------------
GRANT CREATE ON SCHEMA public TO expiry_identity_owner;

SET LOCAL ROLE expiry_identity_owner;

CREATE TYPE public.team_member_public AS (
  id uuid,
  email text,
  nom text,
  role text,
  is_active boolean,
  created_at timestamptz
);

CREATE TYPE public.team_member_internal AS (
  id uuid,
  email text,
  nom text,
  role text,
  is_active boolean,
  session_version integer,
  created_at timestamptz
);

CREATE TYPE public.pharmacy_public AS (
  id uuid,
  nom text,
  code_client text,
  siret text,
  status text,
  trial_ends_at timestamptz,
  created_at timestamptz
);

CREATE TYPE public.auth_login_row AS (
  id uuid,
  email text,
  password_hash text,
  nom text,
  role text,
  pharmacy_id uuid,
  session_version integer,
  is_active boolean,
  pharmacy_nom text,
  pharmacy_code_client text,
  pharmacy_siret text,
  pharmacy_status text,
  pharmacy_trial_ends_at timestamptz
);

CREATE TYPE public.auth_user_row AS (
  id uuid,
  email text,
  role text,
  pharmacy_id uuid,
  session_version integer,
  is_active boolean
);

CREATE TYPE public.auth_profile_row AS (
  id uuid,
  email text,
  nom text,
  role text,
  pharmacy_id uuid,
  pharmacy_nom text,
  pharmacy_code_client text,
  pharmacy_siret text,
  pharmacy_status text,
  pharmacy_trial_ends_at timestamptz
);

CREATE TYPE public.pharmacy_trial_row AS (
  id uuid,
  status text,
  trial_ends_at timestamptz
);

CREATE TYPE public.auth_register_row AS (
  id uuid,
  email text,
  nom text,
  role text,
  pharmacy_id uuid,
  session_version integer,
  pharmacy_nom text,
  pharmacy_code_client text,
  pharmacy_siret text,
  pharmacy_status text,
  pharmacy_trial_ends_at timestamptz
);

CREATE FUNCTION public.team_member_create(
      p_pharmacy_id uuid,
      p_actor_user_id uuid,
      p_email text,
      p_nom text,
      p_role text,
      p_password_hash text
    )
    RETURNS public.team_member_public
    LANGUAGE plpgsql
    SECURITY DEFINER
    VOLATILE
    SET search_path = pg_catalog
    AS $body$
    DECLARE
      v_email text;
      v_nom text;
      v_role text;
      v_hash text;
      v_pharmacy_id uuid;
      v_row public.team_member_public;
    BEGIN
      IF p_pharmacy_id IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
      END IF;

      v_email := lower(btrim(COALESCE(p_email, '')));
      v_nom := btrim(COALESCE(p_nom, ''));
      v_role := lower(btrim(COALESCE(p_role, '')));
      v_hash := COALESCE(p_password_hash, '');

      IF v_email = '' OR v_nom = '' OR v_hash = '' THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
      END IF;
      IF v_role IS DISTINCT FROM 'admin' AND v_role IS DISTINCT FROM 'staff' THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
      END IF;

      SELECT p.id INTO v_pharmacy_id
      FROM public.pharmacies AS p
      WHERE p.id = p_pharmacy_id
      FOR UPDATE;

      IF v_pharmacy_id IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'expiry:not_found';
      END IF;

      INSERT INTO public.users (email, password_hash, pharmacy_id, nom, role)
      VALUES (v_email, v_hash, v_pharmacy_id, v_nom, v_role)
      RETURNING
        id, email, nom, role, is_active, created_at
      INTO v_row;

      PERFORM public.security_audit_log_append(
        v_pharmacy_id,
        p_actor_user_id,
        'team_member_created',
        v_row.id,
        'success',
        jsonb_build_object('role', v_role)
      );

      RETURN v_row;
    END;
    $body$;

CREATE FUNCTION public.team_member_update(
      p_pharmacy_id uuid,
      p_actor_user_id uuid,
      p_target_user_id uuid,
      p_has_nom boolean,
      p_nom text,
      p_has_role boolean,
      p_role text,
      p_has_active boolean,
      p_next_active boolean,
      p_has_password boolean,
      p_password_hash text
    )
    RETURNS public.team_member_internal
    LANGUAGE plpgsql
    SECURITY DEFINER
    VOLATILE
    SET search_path = pg_catalog
    AS $body$
    DECLARE
      v_pharmacy_id uuid;
      v_target public.users%ROWTYPE;
      v_eff_role text;
      v_eff_active boolean;
      v_active_admins integer;
      v_bump integer := 0;
      v_row public.team_member_internal;
      v_has_nom boolean := COALESCE(p_has_nom, false);
      v_has_role boolean := COALESCE(p_has_role, false);
      v_has_active boolean := COALESCE(p_has_active, false);
      v_has_password boolean := COALESCE(p_has_password, false);
      v_nom text;
      v_role text;
    BEGIN
      IF p_pharmacy_id IS NULL OR p_target_user_id IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
      END IF;

      IF NOT (v_has_nom OR v_has_role OR v_has_active OR v_has_password) THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
      END IF;

      IF v_has_nom THEN
        v_nom := btrim(COALESCE(p_nom, ''));
        IF v_nom = '' THEN
          RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
        END IF;
      END IF;

      IF v_has_role THEN
        v_role := lower(btrim(COALESCE(p_role, '')));
        IF v_role IS DISTINCT FROM 'admin' AND v_role IS DISTINCT FROM 'staff' THEN
          RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
        END IF;
      END IF;

      IF v_has_active AND p_next_active IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
      END IF;

      IF v_has_password AND (p_password_hash IS NULL OR p_password_hash = '') THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
      END IF;

      SELECT p.id INTO v_pharmacy_id
      FROM public.pharmacies AS p
      WHERE p.id = p_pharmacy_id
      FOR UPDATE;

      IF v_pharmacy_id IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'expiry:not_found';
      END IF;

      SELECT * INTO v_target
      FROM public.users AS u
      WHERE u.id = p_target_user_id
        AND u.pharmacy_id = v_pharmacy_id;

      IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'expiry:not_found';
      END IF;

      v_eff_role := CASE WHEN v_has_role THEN v_role ELSE v_target.role END;
      v_eff_active := CASE
        WHEN v_has_active THEN p_next_active
        ELSE v_target.is_active
      END;

      IF v_target.role = 'admin' AND v_target.is_active IS TRUE THEN
        IF NOT (v_eff_role = 'admin' AND v_eff_active IS TRUE) THEN
          SELECT count(*)::integer INTO v_active_admins
          FROM public.users AS u
          WHERE u.pharmacy_id = v_pharmacy_id
            AND u.role = 'admin'
            AND u.is_active IS TRUE;

          IF v_active_admins <= 1 THEN
            RAISE EXCEPTION USING ERRCODE = 'P0409', MESSAGE = 'expiry:last_admin_active';
          END IF;
        END IF;
      END IF;

      IF v_has_password THEN
        v_bump := v_bump + 1;
      END IF;
      IF v_has_active AND p_next_active IS FALSE AND v_target.is_active IS TRUE THEN
        v_bump := v_bump + 1;
      END IF;

      UPDATE public.users AS u
      SET
        nom = CASE WHEN v_has_nom THEN v_nom ELSE u.nom END,
        role = CASE WHEN v_has_role THEN v_role ELSE u.role END,
        password_hash = CASE
          WHEN v_has_password THEN p_password_hash
          ELSE u.password_hash
        END,
        is_active = CASE
          WHEN v_has_active THEN p_next_active
          ELSE u.is_active
        END,
        session_version = u.session_version + v_bump
      WHERE u.id = v_target.id
        AND u.pharmacy_id = v_pharmacy_id
      RETURNING
        u.id, u.email, u.nom, u.role, u.is_active, u.session_version, u.created_at
      INTO v_row;

      IF v_row.id IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = 'P0409', MESSAGE = 'expiry:conflict';
      END IF;

      IF v_has_nom THEN
        PERFORM public.security_audit_log_append(
          v_pharmacy_id, p_actor_user_id, 'team_member_updated',
          v_row.id, 'success',
          jsonb_build_object('changed_fields', jsonb_build_array('nom'))
        );
      END IF;
      IF v_has_role THEN
        PERFORM public.security_audit_log_append(
          v_pharmacy_id, p_actor_user_id, 'team_member_role_changed',
          v_row.id, 'success',
          jsonb_build_object('changed_fields', jsonb_build_array('role'))
        );
      END IF;
      IF v_has_password THEN
        PERFORM public.security_audit_log_append(
          v_pharmacy_id, p_actor_user_id, 'team_member_password_changed',
          v_row.id, 'success',
          jsonb_build_object('changed_fields', jsonb_build_array('password'))
        );
      END IF;
      IF v_has_active AND p_next_active IS TRUE THEN
        PERFORM public.security_audit_log_append(
          v_pharmacy_id, p_actor_user_id, 'team_member_activated',
          v_row.id, 'success',
          jsonb_build_object('changed_fields', jsonb_build_array('is_active'))
        );
      END IF;
      IF v_has_active AND p_next_active IS FALSE THEN
        PERFORM public.security_audit_log_append(
          v_pharmacy_id, p_actor_user_id, 'team_member_deactivated',
          v_row.id, 'success',
          jsonb_build_object('changed_fields', jsonb_build_array('is_active'))
        );
      END IF;

      RETURN v_row;
    END;
    $body$;

CREATE FUNCTION public.team_member_set_active(
      p_pharmacy_id uuid,
      p_actor_user_id uuid,
      p_target_user_id uuid,
      p_next_active boolean
    )
    RETURNS public.team_member_internal
    LANGUAGE plpgsql
    SECURITY DEFINER
    VOLATILE
    SET search_path = pg_catalog
    AS $body$
    DECLARE
      v_pharmacy_id uuid;
      v_target public.users%ROWTYPE;
      v_active_admins integer;
      v_row public.team_member_internal;
    BEGIN
      IF p_pharmacy_id IS NULL OR p_target_user_id IS NULL OR p_next_active IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
      END IF;

      SELECT p.id INTO v_pharmacy_id
      FROM public.pharmacies AS p
      WHERE p.id = p_pharmacy_id
      FOR UPDATE;

      IF v_pharmacy_id IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'expiry:not_found';
      END IF;

      SELECT * INTO v_target
      FROM public.users AS u
      WHERE u.id = p_target_user_id
        AND u.pharmacy_id = v_pharmacy_id;

      IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'expiry:not_found';
      END IF;

      -- Idempotence : déjà dans l'état demandé → pas de mutation ni audit.
      IF v_target.is_active IS NOT DISTINCT FROM p_next_active THEN
        RETURN (v_target.id, v_target.email, v_target.nom, v_target.role,
                v_target.is_active, v_target.session_version, v_target.created_at);
      END IF;

      IF p_next_active IS FALSE THEN
        IF v_target.role = 'admin' AND v_target.is_active IS TRUE THEN
          SELECT count(*)::integer INTO v_active_admins
          FROM public.users AS u
          WHERE u.pharmacy_id = v_pharmacy_id
            AND u.role = 'admin'
            AND u.is_active IS TRUE;

          IF v_active_admins <= 1 THEN
            RAISE EXCEPTION USING ERRCODE = 'P0409', MESSAGE = 'expiry:last_admin_active';
          END IF;
        END IF;

        UPDATE public.users AS u
        SET
          is_active = false,
          session_version = u.session_version + 1
        WHERE u.id = v_target.id
          AND u.pharmacy_id = v_pharmacy_id
          AND u.is_active IS TRUE
        RETURNING
          u.id, u.email, u.nom, u.role, u.is_active, u.session_version, u.created_at
        INTO v_row;

        IF v_row.id IS NULL THEN
          RAISE EXCEPTION USING ERRCODE = 'P0409', MESSAGE = 'expiry:conflict';
        END IF;

        PERFORM public.security_audit_log_append(
          v_pharmacy_id, p_actor_user_id, 'team_member_deactivated',
          v_row.id, 'success',
          jsonb_build_object('changed_fields', jsonb_build_array('is_active'))
        );
      ELSE
        UPDATE public.users AS u
        SET is_active = true
        WHERE u.id = v_target.id
          AND u.pharmacy_id = v_pharmacy_id
          AND u.is_active IS FALSE
        RETURNING
          u.id, u.email, u.nom, u.role, u.is_active, u.session_version, u.created_at
        INTO v_row;

        IF v_row.id IS NULL THEN
          RAISE EXCEPTION USING ERRCODE = 'P0409', MESSAGE = 'expiry:conflict';
        END IF;

        PERFORM public.security_audit_log_append(
          v_pharmacy_id, p_actor_user_id, 'team_member_activated',
          v_row.id, 'success',
          jsonb_build_object('changed_fields', jsonb_build_array('is_active'))
        );
      END IF;

      RETURN v_row;
    END;
    $body$;

CREATE FUNCTION public.team_member_delete(
      p_pharmacy_id uuid,
      p_actor_user_id uuid,
      p_target_user_id uuid
    )
    RETURNS uuid
    LANGUAGE plpgsql
    SECURITY DEFINER
    VOLATILE
    SET search_path = pg_catalog
    AS $body$
    DECLARE
      v_pharmacy_id uuid;
      v_target public.users%ROWTYPE;
      v_admin_count integer;
      v_deleted uuid;
    BEGIN
      IF p_pharmacy_id IS NULL OR p_target_user_id IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
      END IF;

      SELECT p.id INTO v_pharmacy_id
      FROM public.pharmacies AS p
      WHERE p.id = p_pharmacy_id
      FOR UPDATE;

      IF v_pharmacy_id IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'expiry:not_found';
      END IF;

      SELECT * INTO v_target
      FROM public.users AS u
      WHERE u.id = p_target_user_id
        AND u.pharmacy_id = v_pharmacy_id;

      IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'expiry:not_found';
      END IF;

      -- Asymétrie : DELETE compte TOUS les admins (y compris inactifs).
      IF v_target.role = 'admin' THEN
        SELECT count(*)::integer INTO v_admin_count
        FROM public.users AS u
        WHERE u.pharmacy_id = v_pharmacy_id
          AND u.role = 'admin';

        IF v_admin_count <= 1 THEN
          RAISE EXCEPTION USING ERRCODE = 'P0409', MESSAGE = 'expiry:last_admin';
        END IF;
      END IF;

      DELETE FROM public.users AS u
      WHERE u.id = v_target.id
        AND u.pharmacy_id = v_pharmacy_id
      RETURNING u.id INTO v_deleted;

      IF v_deleted IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'expiry:not_found';
      END IF;

      PERFORM public.security_audit_log_append(
        v_pharmacy_id, p_actor_user_id, 'team_member_deleted',
        v_deleted, 'success', '{}'::jsonb
      );

      RETURN v_deleted;
    END;
    $body$;

CREATE FUNCTION public.team_member_list(p_pharmacy_id uuid)
    RETURNS SETOF public.team_member_public
    LANGUAGE plpgsql
    SECURITY DEFINER
    VOLATILE
    SET search_path = pg_catalog
    AS $body$
    BEGIN
      IF p_pharmacy_id IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
      END IF;

      RETURN QUERY
      SELECT u.id, u.email, u.nom, u.role, u.is_active, u.created_at
      FROM public.users AS u
      WHERE u.pharmacy_id = p_pharmacy_id
      ORDER BY
        CASE WHEN u.role = 'admin' THEN 0 ELSE 1 END,
        u.created_at ASC;
    END;
    $body$;

CREATE FUNCTION public.team_member_find(
      p_pharmacy_id uuid,
      p_user_id uuid
    )
    RETURNS public.team_member_internal
    LANGUAGE plpgsql
    SECURITY DEFINER
    VOLATILE
    SET search_path = pg_catalog
    AS $body$
    DECLARE
      v_row public.team_member_internal;
    BEGIN
      IF p_pharmacy_id IS NULL OR p_user_id IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
      END IF;

      SELECT u.id, u.email, u.nom, u.role, u.is_active, u.session_version, u.created_at
      INTO v_row
      FROM public.users AS u
      WHERE u.id = p_user_id
        AND u.pharmacy_id = p_pharmacy_id;

      IF NOT FOUND THEN
        RETURN NULL;
      END IF;

      RETURN v_row;
    END;
    $body$;

CREATE FUNCTION public.pharmacy_set_status(
      p_pharmacy_id uuid,
      p_actor_user_id uuid,
      p_status text
    )
    RETURNS public.pharmacy_public
    LANGUAGE plpgsql
    SECURITY DEFINER
    VOLATILE
    SET search_path = pg_catalog
    AS $body$
    DECLARE
      v_status text;
      v_prev text;
      v_row public.pharmacy_public;
      v_action text;
    BEGIN
      IF p_pharmacy_id IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
      END IF;

      v_status := upper(btrim(COALESCE(p_status, '')));
      IF v_status IS DISTINCT FROM 'ACTIVE' AND v_status IS DISTINCT FROM 'SUSPENDED' THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
      END IF;

      SELECT
        p.id,
        p.nom,
        p.code_client,
        p.siret::text,
        p.status,
        p.trial_ends_at,
        p.created_at
      INTO v_row
      FROM public.pharmacies AS p
      WHERE p.id = p_pharmacy_id
      FOR UPDATE;

      IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'expiry:not_found';
      END IF;

      v_prev := upper(btrim(COALESCE(v_row.status, '')));

      -- No-op : statut déjà présent → représentation actuelle, sans UPDATE ni audit.
      IF v_prev IS NOT DISTINCT FROM v_status THEN
        RETURN v_row;
      END IF;

      UPDATE public.pharmacies AS p
      SET status = v_status
      WHERE p.id = p_pharmacy_id
      RETURNING
        p.id,
        p.nom,
        p.code_client,
        p.siret::text,
        p.status,
        p.trial_ends_at,
        p.created_at
      INTO v_row;

      IF v_prev IS DISTINCT FROM 'SUSPENDED'
         AND v_status = 'SUSPENDED' THEN
        UPDATE public.users AS u
        SET session_version = u.session_version + 1
        WHERE u.pharmacy_id = p_pharmacy_id;
      END IF;

      v_action := CASE
        WHEN v_status = 'SUSPENDED' THEN 'pharmacy_suspended'
        ELSE 'pharmacy_reactivated'
      END;

      PERFORM public.security_audit_log_append(
        p_pharmacy_id,
        p_actor_user_id,
        v_action,
        NULL::uuid,
        'success',
        '{}'::jsonb
      );

      RETURN v_row;
    END;
    $body$;

CREATE FUNCTION public.pharmacy_register(
  p_nom text,
  p_email text,
  p_password_hash text,
  p_siret text,
  p_code_client text,
  p_trial_ends_at timestamptz
)
RETURNS public.auth_register_row
LANGUAGE plpgsql
SECURITY DEFINER
VOLATILE
SET search_path = pg_catalog
AS $body$
DECLARE
  v_nom text;
  v_email text;
  v_hash text;
  v_siret text;
  v_code text;
  v_pharmacy_id uuid;
  v_user_id uuid;
  v_row public.auth_register_row;
BEGIN
  v_nom := btrim(COALESCE(p_nom, ''));
  v_email := lower(btrim(COALESCE(p_email, '')));
  v_hash := COALESCE(p_password_hash, '');
  v_siret := btrim(COALESCE(p_siret, ''));
  v_code := btrim(COALESCE(p_code_client, ''));

  IF v_nom = '' OR v_email = '' OR v_hash = '' OR v_siret = '' OR v_code = ''
     OR p_trial_ends_at IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
  END IF;

  INSERT INTO public.pharmacies (nom, code_client, siret, status, trial_ends_at)
  VALUES (v_nom, v_code, v_siret, 'TRIAL', p_trial_ends_at)
  RETURNING id INTO v_pharmacy_id;

  INSERT INTO public.users (email, password_hash, pharmacy_id, role)
  VALUES (v_email, v_hash, v_pharmacy_id, 'admin')
  RETURNING id INTO v_user_id;

  SELECT
    u.id,
    u.email,
    u.nom,
    u.role,
    u.pharmacy_id,
    u.session_version,
    p.nom,
    p.code_client,
    p.siret::text,
    p.status,
    p.trial_ends_at
  INTO v_row
  FROM public.users AS u
  JOIN public.pharmacies AS p ON p.id = u.pharmacy_id
  WHERE u.id = v_user_id;

  RETURN v_row;
END;
$body$;

CREATE FUNCTION public.auth_find_user_by_email(p_email text)
    RETURNS public.auth_login_row
    LANGUAGE plpgsql
    SECURITY DEFINER
    VOLATILE
    SET search_path = pg_catalog
    AS $body$
    DECLARE
      v_email text;
      v_row public.auth_login_row;
    BEGIN
      v_email := lower(btrim(COALESCE(p_email, '')));
      IF v_email = '' THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
      END IF;

      SELECT
        u.id,
        u.email,
        u.password_hash,
        u.nom,
        u.role,
        u.pharmacy_id,
        u.session_version,
        u.is_active,
        p.nom,
        p.code_client,
        p.siret::text,
        p.status,
        p.trial_ends_at
      INTO v_row
      FROM public.users AS u
      JOIN public.pharmacies AS p ON p.id = u.pharmacy_id
      WHERE u.email = v_email
      LIMIT 1;

      IF NOT FOUND THEN
        RETURN NULL;
      END IF;

      RETURN v_row;
    END;
    $body$;

CREATE FUNCTION public.auth_find_user_by_id(p_user_id uuid)
    RETURNS public.auth_user_row
    LANGUAGE plpgsql
    SECURITY DEFINER
    VOLATILE
    SET search_path = pg_catalog
    AS $body$
    DECLARE
      v_row public.auth_user_row;
    BEGIN
      IF p_user_id IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
      END IF;

      SELECT u.id, u.email, u.role, u.pharmacy_id, u.session_version, u.is_active
      INTO v_row
      FROM public.users AS u
      WHERE u.id = p_user_id
      LIMIT 1;

      IF NOT FOUND THEN
        RETURN NULL;
      END IF;

      RETURN v_row;
    END;
    $body$;

CREATE FUNCTION public.auth_get_user_profile(p_user_id uuid)
    RETURNS public.auth_profile_row
    LANGUAGE plpgsql
    SECURITY DEFINER
    VOLATILE
    SET search_path = pg_catalog
    AS $body$
    DECLARE
      v_row public.auth_profile_row;
    BEGIN
      IF p_user_id IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
      END IF;

      SELECT
        u.id,
        u.email,
        u.nom,
        u.role,
        u.pharmacy_id,
        p.nom,
        p.code_client,
        p.siret::text,
        p.status,
        p.trial_ends_at
      INTO v_row
      FROM public.users AS u
      JOIN public.pharmacies AS p ON p.id = u.pharmacy_id
      WHERE u.id = p_user_id
      LIMIT 1;

      IF NOT FOUND THEN
        RETURN NULL;
      END IF;

      RETURN v_row;
    END;
    $body$;

CREATE FUNCTION public.auth_find_email_id(p_email text)
    RETURNS TABLE(id uuid, email text)
    LANGUAGE plpgsql
    SECURITY DEFINER
    VOLATILE
    SET search_path = pg_catalog
    AS $body$
    DECLARE
      v_email text;
    BEGIN
      v_email := lower(btrim(COALESCE(p_email, '')));
      IF v_email = '' THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
      END IF;

      RETURN QUERY
      SELECT u.id, u.email
      FROM public.users AS u
      WHERE lower(u.email) = v_email
      LIMIT 1;
    END;
    $body$;

CREATE FUNCTION public.trial_get_pharmacy(p_pharmacy_id uuid)
    RETURNS public.pharmacy_trial_row
    LANGUAGE plpgsql
    SECURITY DEFINER
    VOLATILE
    SET search_path = pg_catalog
    AS $body$
    DECLARE
      v_row public.pharmacy_trial_row;
    BEGIN
      IF p_pharmacy_id IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
      END IF;

      SELECT p.id, p.status, p.trial_ends_at
      INTO v_row
      FROM public.pharmacies AS p
      WHERE p.id = p_pharmacy_id
      LIMIT 1;

      IF NOT FOUND THEN
        RETURN NULL;
      END IF;

      RETURN v_row;
    END;
    $body$;

CREATE FUNCTION public.password_reset_save_token(
      p_user_id uuid,
      p_token_hash text,
      p_expires_at timestamptz
    )
    RETURNS boolean
    LANGUAGE plpgsql
    SECURITY DEFINER
    VOLATILE
    SET search_path = pg_catalog
    AS $body$
    DECLARE
      v_id uuid;
    BEGIN
      IF p_user_id IS NULL
         OR p_token_hash IS NULL OR btrim(p_token_hash) = ''
         OR p_expires_at IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
      END IF;

      UPDATE public.users AS u
      SET
        reset_token = p_token_hash,
        reset_token_expires = p_expires_at
      WHERE u.id = p_user_id
      RETURNING u.id INTO v_id;

      RETURN v_id IS NOT NULL;
    END;
    $body$;

CREATE FUNCTION public.password_reset_clear_token(
      p_user_id uuid,
      p_token_hash text
    )
    RETURNS boolean
    LANGUAGE plpgsql
    SECURITY DEFINER
    VOLATILE
    SET search_path = pg_catalog
    AS $body$
    DECLARE
      v_id uuid;
    BEGIN
      IF p_user_id IS NULL OR p_token_hash IS NULL OR btrim(p_token_hash) = '' THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
      END IF;

      UPDATE public.users AS u
      SET
        reset_token = NULL,
        reset_token_expires = NULL
      WHERE u.id = p_user_id
        AND u.reset_token = p_token_hash
      RETURNING u.id INTO v_id;

      RETURN v_id IS NOT NULL;
    END;
    $body$;

CREATE FUNCTION public.password_reset_consume(
      p_user_id uuid,
      p_password_hash text,
      p_token_hash text,
      p_now timestamptz
    )
    RETURNS boolean
    LANGUAGE plpgsql
    SECURITY DEFINER
    VOLATILE
    SET search_path = pg_catalog
    AS $body$
    DECLARE
      v_id uuid;
      v_pharmacy_id uuid;
    BEGIN
      IF p_user_id IS NULL
         OR p_password_hash IS NULL OR p_password_hash = ''
         OR p_token_hash IS NULL OR btrim(p_token_hash) = ''
         OR p_now IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
      END IF;

      UPDATE public.users AS u
      SET
        password_hash = p_password_hash,
        reset_token = NULL,
        reset_token_expires = NULL,
        session_version = u.session_version + 1
      WHERE u.id = p_user_id
        AND u.reset_token = p_token_hash
        AND u.reset_token_expires IS NOT NULL
        AND u.reset_token_expires > p_now
      RETURNING u.id, u.pharmacy_id INTO v_id, v_pharmacy_id;

      IF v_id IS NULL THEN
        RETURN false;
      END IF;

      PERFORM public.security_audit_log_append(
        v_pharmacy_id,
        v_id,
        'password_reset_completed',
        v_id,
        'success',
        '{}'::jsonb
      );

      RETURN true;
    END;
    $body$;

CREATE FUNCTION public.password_reset_find_by_hash(p_token_hash text)
    RETURNS TABLE(id uuid, reset_token_expires timestamptz)
    LANGUAGE plpgsql
    SECURITY DEFINER
    VOLATILE
    SET search_path = pg_catalog
    AS $body$
    BEGIN
      IF p_token_hash IS NULL OR btrim(p_token_hash) = '' THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'expiry:bad_param';
      END IF;

      RETURN QUERY
      SELECT u.id, u.reset_token_expires
      FROM public.users AS u
      WHERE u.reset_token = p_token_hash
      LIMIT 1;
    END;
    $body$;

-- ACL types composites (sous identity_owner) — explicite, indépendant des défauts PG
REVOKE ALL ON TYPE public.team_member_public FROM PUBLIC;
GRANT USAGE ON TYPE public.team_member_public TO expiry_runtime;
REVOKE ALL ON TYPE public.team_member_internal FROM PUBLIC;
GRANT USAGE ON TYPE public.team_member_internal TO expiry_runtime;
REVOKE ALL ON TYPE public.pharmacy_public FROM PUBLIC;
GRANT USAGE ON TYPE public.pharmacy_public TO expiry_runtime;
REVOKE ALL ON TYPE public.auth_login_row FROM PUBLIC;
GRANT USAGE ON TYPE public.auth_login_row TO expiry_runtime;
REVOKE ALL ON TYPE public.auth_user_row FROM PUBLIC;
GRANT USAGE ON TYPE public.auth_user_row TO expiry_runtime;
REVOKE ALL ON TYPE public.auth_profile_row FROM PUBLIC;
GRANT USAGE ON TYPE public.auth_profile_row TO expiry_runtime;
REVOKE ALL ON TYPE public.pharmacy_trial_row FROM PUBLIC;
GRANT USAGE ON TYPE public.pharmacy_trial_row TO expiry_runtime;
REVOKE ALL ON TYPE public.auth_register_row FROM PUBLIC;
GRANT USAGE ON TYPE public.auth_register_row TO expiry_runtime;

-- ACL fonctions (sous identity_owner)
REVOKE ALL ON FUNCTION public.team_member_create(uuid, uuid, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.team_member_create(uuid, uuid, text, text, text, text) TO expiry_runtime;
REVOKE ALL ON FUNCTION public.team_member_update(uuid, uuid, uuid, boolean, text, boolean, text, boolean, boolean, boolean, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.team_member_update(uuid, uuid, uuid, boolean, text, boolean, text, boolean, boolean, boolean, text) TO expiry_runtime;
REVOKE ALL ON FUNCTION public.team_member_set_active(uuid, uuid, uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.team_member_set_active(uuid, uuid, uuid, boolean) TO expiry_runtime;
REVOKE ALL ON FUNCTION public.team_member_delete(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.team_member_delete(uuid, uuid, uuid) TO expiry_runtime;
REVOKE ALL ON FUNCTION public.team_member_list(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.team_member_list(uuid) TO expiry_runtime;
REVOKE ALL ON FUNCTION public.team_member_find(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.team_member_find(uuid, uuid) TO expiry_runtime;
REVOKE ALL ON FUNCTION public.pharmacy_set_status(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pharmacy_set_status(uuid, uuid, text) TO expiry_runtime;
REVOKE ALL ON FUNCTION public.pharmacy_register(text, text, text, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pharmacy_register(text, text, text, text, text, timestamptz) TO expiry_runtime;
REVOKE ALL ON FUNCTION public.auth_find_user_by_email(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_find_user_by_email(text) TO expiry_runtime;
REVOKE ALL ON FUNCTION public.auth_find_user_by_id(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_find_user_by_id(uuid) TO expiry_runtime;
REVOKE ALL ON FUNCTION public.auth_get_user_profile(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_get_user_profile(uuid) TO expiry_runtime;
REVOKE ALL ON FUNCTION public.auth_find_email_id(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_find_email_id(text) TO expiry_runtime;
REVOKE ALL ON FUNCTION public.trial_get_pharmacy(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.trial_get_pharmacy(uuid) TO expiry_runtime;
REVOKE ALL ON FUNCTION public.password_reset_save_token(uuid, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.password_reset_save_token(uuid, text, timestamptz) TO expiry_runtime;
REVOKE ALL ON FUNCTION public.password_reset_clear_token(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.password_reset_clear_token(uuid, text) TO expiry_runtime;
REVOKE ALL ON FUNCTION public.password_reset_consume(uuid, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.password_reset_consume(uuid, text, text, timestamptz) TO expiry_runtime;
REVOKE ALL ON FUNCTION public.password_reset_find_by_hash(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.password_reset_find_by_hash(text) TO expiry_runtime;

DO $m017_grant_migrator$
DECLARE
  v_sigs text[] := ARRAY[
    'public.team_member_create(uuid,uuid,text,text,text,text)',
    'public.team_member_update(uuid,uuid,uuid,boolean,text,boolean,text,boolean,boolean,boolean,text)',
    'public.team_member_set_active(uuid,uuid,uuid,boolean)',
    'public.team_member_delete(uuid,uuid,uuid)',
    'public.team_member_list(uuid)',
    'public.team_member_find(uuid,uuid)',
    'public.pharmacy_set_status(uuid,uuid,text)',
    'public.pharmacy_register(text,text,text,text,text,timestamptz)',
    'public.auth_find_user_by_email(text)',
    'public.auth_find_user_by_id(uuid)',
    'public.auth_get_user_profile(uuid)',
    'public.auth_find_email_id(text)',
    'public.trial_get_pharmacy(uuid)',
    'public.password_reset_save_token(uuid,text,timestamptz)',
    'public.password_reset_clear_token(uuid,text)',
    'public.password_reset_consume(uuid,text,text,timestamptz)',
    'public.password_reset_find_by_hash(text)'
  ];
  v_type_names text[] := ARRAY[
    'team_member_public',
    'team_member_internal',
    'pharmacy_public',
    'auth_login_row',
    'auth_user_row',
    'auth_profile_row',
    'pharmacy_trial_row',
    'auth_register_row'
  ];
  v_sig text;
  v_oid oid;
  v_tname text;
  v_tyoid oid;
BEGIN
  IF current_user IS DISTINCT FROM session_user
     AND current_user IS DISTINCT FROM 'expiry_identity_owner' THEN
    RAISE EXCEPTION
      'F09-M017 grant_migrator: unexpected current_user=%',
      current_user;
  END IF;

  FOREACH v_sig IN ARRAY v_sigs LOOP
    v_oid := pg_catalog.to_regprocedure(v_sig);
    IF v_oid IS NULL THEN
      RAISE EXCEPTION 'F09-M017 grant_migrator: missing %', v_sig;
    END IF;
    EXECUTE format(
      'GRANT EXECUTE ON FUNCTION %s TO %I',
      v_oid::regprocedure,
      session_user
    );
  END LOOP;

  -- USAGE types → migrateur (SESSION_USER) ; ne pas toucher aux droits inhérents du typowner
  FOREACH v_tname IN ARRAY v_type_names LOOP
    SELECT t.oid INTO v_tyoid
    FROM pg_catalog.pg_type t
    JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public'
      AND t.typname = v_tname
      AND t.typtype = 'c';
    IF v_tyoid IS NULL THEN
      RAISE EXCEPTION 'F09-M017 grant_migrator: missing type public.%', v_tname;
    END IF;
    EXECUTE format(
      'GRANT USAGE ON TYPE public.%I TO %I',
      v_tname,
      session_user
    );
  END LOOP;
END
$m017_grant_migrator$;

COMMENT ON TYPE public.team_member_public IS
  'F09-M017 composite for team list/create public projection';
COMMENT ON FUNCTION public.auth_find_user_by_email(text) IS
  'F09-M017 login lookup; only identity DEFINER allowed to return password_hash';
COMMENT ON FUNCTION public.password_reset_consume(uuid, text, text, timestamptz) IS
  'F09-M017 atomic reset consume + audit; single-winner under concurrent callers';

RESET ROLE;

-- ---------------------------------------------------------------------------
-- Phase 5 — Révoquer CREATE temporaire
-- ---------------------------------------------------------------------------
DO $m017_close$
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M017 close: current_user (%) <> session_user (%)',
      current_user, session_user;
  END IF;
END
$m017_close$;

REVOKE CREATE ON SCHEMA public FROM expiry_identity_owner;

-- ---------------------------------------------------------------------------
-- Phase 6 — Post-conditions
-- ---------------------------------------------------------------------------
DO $m017_post$
DECLARE
  v_identity_oid oid;
  v_runtime_oid oid;
  v_app_oid oid;
  v_session_oid oid;
  v_audit_oid oid;
  v_sig text;
  v_sigs text[] := ARRAY[
    'public.team_member_create(uuid,uuid,text,text,text,text)',
    'public.team_member_update(uuid,uuid,uuid,boolean,text,boolean,text,boolean,boolean,boolean,text)',
    'public.team_member_set_active(uuid,uuid,uuid,boolean)',
    'public.team_member_delete(uuid,uuid,uuid)',
    'public.team_member_list(uuid)',
    'public.team_member_find(uuid,uuid)',
    'public.pharmacy_set_status(uuid,uuid,text)',
    'public.pharmacy_register(text,text,text,text,text,timestamptz)',
    'public.auth_find_user_by_email(text)',
    'public.auth_find_user_by_id(uuid)',
    'public.auth_get_user_profile(uuid)',
    'public.auth_find_email_id(text)',
    'public.trial_get_pharmacy(uuid)',
    'public.password_reset_save_token(uuid,text,timestamptz)',
    'public.password_reset_clear_token(uuid,text)',
    'public.password_reset_consume(uuid,text,text,timestamptz)',
    'public.password_reset_find_by_hash(text)'
  ];
  v_oid oid;
  v_proowner oid;
  v_prosecdef boolean;
  v_provolatile "char";
  v_proconfig text[];
  v_proacl aclitem[];
  v_relacl aclitem[];
  v_relowner oid;
  v_owner name;
  v_priv text;
  v_bad text;
  v_explicit_create boolean;
  v_append_oid oid;
  v_type_names text[] := ARRAY[
    'team_member_public',
    'team_member_internal',
    'pharmacy_public',
    'auth_login_row',
    'auth_user_row',
    'auth_profile_row',
    'pharmacy_trial_row',
    'auth_register_row'
  ];
  v_tname text;
  v_typowner oid;
  v_typacl aclitem[];
  v_forbidden_tables text[] := ARRAY[
    'scans',
    'zones_stockage',
    'security_audit_logs',
    'medicaments_ref',
    'parapharma_ref',
    'parapharma_ref_creations'
  ];
  v_ft text;
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M017 post: current_user (%) <> session_user (%)',
      current_user, session_user;
  END IF;

  SELECT oid INTO v_session_oid FROM pg_catalog.pg_roles WHERE rolname = session_user::text;
  SELECT oid INTO v_identity_oid FROM pg_catalog.pg_roles WHERE rolname = 'expiry_identity_owner';
  SELECT oid INTO v_runtime_oid FROM pg_catalog.pg_roles WHERE rolname = 'expiry_runtime';
  SELECT oid INTO v_app_oid FROM pg_catalog.pg_roles WHERE rolname = 'expiry_app';
  SELECT oid INTO v_audit_oid FROM pg_catalog.pg_roles WHERE rolname = 'expiry_audit_owner';

  -- Types : ownership + ACL USAGE (catalogues / aclexplode ; pas has_type_privilege)
  FOREACH v_tname IN ARRAY v_type_names LOOP
    SELECT t.typowner, t.typacl
    INTO v_typowner, v_typacl
    FROM pg_catalog.pg_type t
    JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public'
      AND t.typname = v_tname
      AND t.typtype = 'c';

    IF NOT FOUND THEN
      RAISE EXCEPTION 'F09-M017 post: composite type public.% missing', v_tname;
    END IF;

    IF v_typowner IS DISTINCT FROM v_identity_oid THEN
      RAISE EXCEPTION
        'F09-M017 post: type public.% owner oid=%; expected expiry_identity_owner',
        v_tname, v_typowner;
    END IF;

    IF v_typacl IS NULL THEN
      RAISE EXCEPTION
        'F09-M017 post: type public.% typacl IS NULL (would imply PUBLIC USAGE)',
        v_tname;
    END IF;

    IF EXISTS (
      SELECT 1 FROM pg_catalog.aclexplode(v_typacl) x
      WHERE x.grantee = 0 AND x.privilege_type = 'USAGE'
    ) THEN
      RAISE EXCEPTION
        'F09-M017 post: PUBLIC has USAGE on type public.%',
        v_tname;
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.aclexplode(v_typacl) x
      WHERE x.grantee = v_runtime_oid AND x.privilege_type = 'USAGE'
    ) THEN
      RAISE EXCEPTION
        'F09-M017 post: expiry_runtime lacks USAGE on type public.%',
        v_tname;
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.aclexplode(v_typacl) x
      WHERE x.grantee = v_session_oid AND x.privilege_type = 'USAGE'
    ) THEN
      RAISE EXCEPTION
        'F09-M017 post: SESSION_USER lacks USAGE on type public.%',
        v_tname;
    END IF;

    IF EXISTS (
      SELECT 1 FROM pg_catalog.aclexplode(v_typacl) x
      WHERE x.grantee = v_app_oid AND x.privilege_type = 'USAGE'
    ) THEN
      RAISE EXCEPTION
        'F09-M017 post: expiry_app has USAGE on type public.%',
        v_tname;
    END IF;
  END LOOP;

  -- Fonctions : owner / DEFINER / VOLATILE / search_path / ACL
  FOREACH v_sig IN ARRAY v_sigs LOOP
    v_oid := pg_catalog.to_regprocedure(v_sig);
    IF v_oid IS NULL THEN
      RAISE EXCEPTION 'F09-M017 post: function % missing', v_sig;
    END IF;

    SELECT p.proowner, p.prosecdef, p.provolatile, p.proconfig, p.proacl
    INTO v_proowner, v_prosecdef, v_provolatile, v_proconfig, v_proacl
    FROM pg_catalog.pg_proc p
    WHERE p.oid = v_oid;

    IF v_proowner IS DISTINCT FROM v_identity_oid THEN
      RAISE EXCEPTION
        'F09-M017 post: % owner oid=%; expected expiry_identity_owner',
        v_sig, v_proowner;
    END IF;
    IF v_prosecdef IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'F09-M017 post: % not SECURITY DEFINER', v_sig;
    END IF;
    IF v_provolatile IS DISTINCT FROM 'v' THEN
      RAISE EXCEPTION 'F09-M017 post: % not VOLATILE', v_sig;
    END IF;
    IF v_proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog']::text[] THEN
      RAISE EXCEPTION
        'F09-M017 post: % proconfig=%; expected {search_path=pg_catalog}',
        v_sig, v_proconfig;
    END IF;
    IF v_proacl IS NULL THEN
      RAISE EXCEPTION
        'F09-M017 post: % proacl IS NULL (would imply PUBLIC EXECUTE)',
        v_sig;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.aclexplode(v_proacl) x
      WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE'
    ) THEN
      RAISE EXCEPTION 'F09-M017 post: PUBLIC has EXECUTE on %', v_sig;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.aclexplode(v_proacl) x
      WHERE x.grantee = v_app_oid AND x.privilege_type = 'EXECUTE'
    ) THEN
      RAISE EXCEPTION 'F09-M017 post: expiry_app has EXECUTE on %', v_sig;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.aclexplode(v_proacl) x
      WHERE x.grantee = v_runtime_oid AND x.privilege_type = 'EXECUTE'
    ) THEN
      RAISE EXCEPTION 'F09-M017 post: expiry_runtime lacks EXECUTE on %', v_sig;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.aclexplode(v_proacl) x
      WHERE x.grantee = v_session_oid AND x.privilege_type = 'EXECUTE'
    ) THEN
      RAISE EXCEPTION 'F09-M017 post: SESSION_USER lacks EXECUTE on %', v_sig;
    END IF;
  END LOOP;

  -- password_hash uniquement dans auth_find_user_by_email (contrat source : typname)
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_catalog.pg_type t ON t.oid = p.prorettype
    WHERE n.nspname = 'public'
      AND p.proname IN (
        'auth_find_user_by_id',
        'auth_get_user_profile',
        'auth_find_email_id',
        'password_reset_find_by_hash',
        'team_member_list',
        'team_member_find',
        'team_member_create',
        'team_member_update',
        'team_member_set_active'
      )
      AND pg_catalog.pg_get_function_result(p.oid) ILIKE '%password_hash%'
  ) THEN
    RAISE EXCEPTION
      'F09-M017 post: unexpected password_hash in non-login function result type';
  END IF;

  -- Tables users / pharmacies : privileges identity exacts ; pas d'OWNER transfer
  SELECT pg_catalog.pg_get_userbyid(c.relowner), c.relowner, c.relacl
  INTO v_owner, v_relowner, v_relacl
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'users';

  IF v_owner = 'expiry_identity_owner' THEN
    RAISE EXCEPTION 'F09-M017 post: public.users OWNER must not be expiry_identity_owner';
  END IF;

  FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.aclexplode(v_relacl) x
      WHERE x.grantee = v_identity_oid AND x.privilege_type = v_priv
    ) THEN
      RAISE EXCEPTION
        'F09-M017 post: expiry_identity_owner lacks % on public.users',
        v_priv;
    END IF;
  END LOOP;

  -- runtime : pas de nouveau privilege explicite users via ce lot
  -- (ne pas exiger absence totale : historique possible ; refuser INSERT/UPDATE/DELETE)
  FOREACH v_priv IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE'] LOOP
    IF EXISTS (
      SELECT 1 FROM pg_catalog.aclexplode(v_relacl) x
      WHERE x.grantee = v_runtime_oid AND x.privilege_type = v_priv
    ) THEN
      RAISE EXCEPTION
        'F09-M017 post: expiry_runtime has unexpected % on public.users',
        v_priv;
    END IF;
  END LOOP;

  SELECT pg_catalog.pg_get_userbyid(c.relowner), c.relowner, c.relacl
  INTO v_owner, v_relowner, v_relacl
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'pharmacies';

  IF v_owner = 'expiry_identity_owner' THEN
    RAISE EXCEPTION
      'F09-M017 post: public.pharmacies OWNER must not be expiry_identity_owner';
  END IF;

  FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.aclexplode(v_relacl) x
      WHERE x.grantee = v_identity_oid AND x.privilege_type = v_priv
    ) THEN
      RAISE EXCEPTION
        'F09-M017 post: expiry_identity_owner lacks % on public.pharmacies',
        v_priv;
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.aclexplode(v_relacl) x
    WHERE x.grantee = v_identity_oid AND x.privilege_type = 'DELETE'
  ) THEN
    RAISE EXCEPTION
      'F09-M017 post: expiry_identity_owner must not have DELETE on public.pharmacies';
  END IF;

  FOREACH v_priv IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE'] LOOP
    IF EXISTS (
      SELECT 1 FROM pg_catalog.aclexplode(v_relacl) x
      WHERE x.grantee = v_runtime_oid AND x.privilege_type = v_priv
    ) THEN
      RAISE EXCEPTION
        'F09-M017 post: expiry_runtime has unexpected % on public.pharmacies',
        v_priv;
    END IF;
  END LOOP;

  -- Tables hors périmètre : pas de privilege explicite identity
  FOREACH v_ft IN ARRAY v_forbidden_tables LOOP
    IF EXISTS (
      SELECT 1
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) x
      WHERE n.nspname = 'public'
        AND c.relname = v_ft
        AND c.relkind = 'r'
        AND x.grantee = v_identity_oid
    ) THEN
      RAISE EXCEPTION
        'F09-M017 post: expiry_identity_owner has unexpected privilege(s) on public.%',
        v_ft;
    END IF;
  END LOOP;

  -- Append : EXECUTE identity présent ; pas app/PUBLIC ; runtime conservé (transition)
  v_append_oid := pg_catalog.to_regprocedure(
    'public.security_audit_log_append(uuid, uuid, text, uuid, text, jsonb)'
  );
  IF v_append_oid IS NULL THEN
    RAISE EXCEPTION 'F09-M017 post: append function missing';
  END IF;

  SELECT p.proacl INTO v_proacl FROM pg_catalog.pg_proc p WHERE p.oid = v_append_oid;

  IF v_proacl IS NULL THEN
    RAISE EXCEPTION 'F09-M017 post: append proacl IS NULL';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.aclexplode(v_proacl) x
    WHERE x.grantee = v_identity_oid AND x.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION
      'F09-M017 post: expiry_identity_owner lacks EXECUTE on security_audit_log_append';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.aclexplode(v_proacl) x
    WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION
      'F09-M017 post: PUBLIC has EXECUTE on security_audit_log_append';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.aclexplode(v_proacl) x
    WHERE x.grantee = v_app_oid AND x.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION
      'F09-M017 post: expiry_app has EXECUTE on security_audit_log_append';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.aclexplode(v_proacl) x
    WHERE x.grantee = v_runtime_oid AND x.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION
      'F09-M017 post: expiry_runtime EXECUTE on append must be preserved (transition)';
  END IF;

  -- CREATE schema révoqué
  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_namespace n
    CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) x
    WHERE n.nspname = 'public'
      AND x.grantee = v_identity_oid
      AND x.privilege_type = 'CREATE'
  ) INTO v_explicit_create;

  IF v_explicit_create THEN
    RAISE EXCEPTION
      'F09-M017 post: expiry_identity_owner still has explicit CREATE on schema public';
  END IF;

  IF has_schema_privilege('expiry_identity_owner', 'public', 'CREATE') THEN
    RAISE EXCEPTION
      'F09-M017 post: expiry_identity_owner still has effective CREATE on schema public';
  END IF;
END
$m017_post$;
