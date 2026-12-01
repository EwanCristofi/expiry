-- F09-M014 — Fondation des rôles PostgreSQL (architecture F09).
-- Idempotent au sens « rejouable si déjà conforme ».
-- ÉCHEC EXPLICITE si un rôle/membership existe avec une configuration incorrecte
-- (pas de ALTER ROLE / GRANT correctif silencieux).
--
-- Hors scope : secrets d'auth runtime, GRANT CREATE sur public, transferts OWNER,
-- ACL tables/fonctions, M015+.
--
-- Exécution attendue : login de migration (typ. neondb_owner / DATABASE_URL),
-- PostgreSQL ≥ 16. Création STRICTEMENT via SQL (pas Console/API) pour éviter
-- neon_superuser sur les rôles applicatifs.
--
-- Dépendance dure : sql/001_multi_tenant.sql (rôle expiry_app déjà présent).

-- ---------------------------------------------------------------------------
-- 0) Garde version + identité session + probe CREATE ROLE
-- ---------------------------------------------------------------------------
DO $guard$
DECLARE
  v_num integer := current_setting('server_version_num')::integer;
  probe text := format(
    'expiry_m014_probe_%s',
    substr(md5(random()::text || clock_timestamp()::text), 1, 16)
  );
BEGIN
  IF v_num < 160000 THEN
    RAISE EXCEPTION
      'F09-M014 requires PostgreSQL 16+ (role GRANT WITH INHERIT/SET/ADMIN). Got server_version_num=%',
      v_num;
  END IF;

  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M014: current_user (%) <> session_user (%); refuse SET ROLE before role foundation',
      current_user,
      session_user;
  END IF;

  -- Preuve opérationnelle de capacité CREATE ROLE sous le login de migration.
  -- Ne repose PAS sur une appartenance à neon_superuser (membership ≠ attribut CREATEROLE).
  BEGIN
    EXECUTE format(
      'CREATE ROLE %I NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE',
      probe
    );
    EXECUTE format('DROP ROLE %I', probe);
  EXCEPTION
    WHEN insufficient_privilege THEN
      RAISE EXCEPTION
        'F09-M014: session_user=% cannot CREATE ROLE (need CREATEROLE as this login, without SET ROLE neon_superuser)',
        session_user;
    WHEN OTHERS THEN
      RAISE EXCEPTION
        'F09-M014: CREATEROLE capability probe failed for session_user=%: %',
        session_user,
        SQLERRM;
  END;
END
$guard$;

-- ---------------------------------------------------------------------------
-- 1) expiry_app — dépendance M001 obligatoire (jamais créé ici)
-- ---------------------------------------------------------------------------
DO $app$
DECLARE
  r pg_catalog.pg_roles%ROWTYPE;
BEGIN
  SELECT * INTO r FROM pg_catalog.pg_roles WHERE rolname = 'expiry_app';
  IF NOT FOUND THEN
    RAISE EXCEPTION
      'F09-M014: role expiry_app is missing; sql/001_multi_tenant.sql is a hard prerequisite';
  END IF;

  IF NOT (
    NOT r.rolcanlogin
    AND NOT r.rolinherit
    AND NOT r.rolsuper
    AND NOT r.rolbypassrls
    AND NOT r.rolcreatedb
    AND NOT r.rolcreaterole
  ) THEN
    RAISE EXCEPTION
      'F09-M014: role expiry_app exists with unexpected attributes (login=%, inherit=%, super=%, bypassrls=%, createdb=%, createrole=%); refusing silent ALTER ROLE',
      r.rolcanlogin,
      r.rolinherit,
      r.rolsuper,
      r.rolbypassrls,
      r.rolcreatedb,
      r.rolcreaterole;
  END IF;
END
$app$;

-- ---------------------------------------------------------------------------
-- 2) Création / assert des cinq rôles restants
--    expiry_runtime : LOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE
--    owners         : NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE
--    Aucun secret d'auth. Aucune appartenance neon_superuser (création SQL uniquement).
-- ---------------------------------------------------------------------------
DO $runtime$
DECLARE
  r pg_catalog.pg_roles%ROWTYPE;
BEGIN
  SELECT * INTO r FROM pg_catalog.pg_roles WHERE rolname = 'expiry_runtime';
  IF FOUND THEN
    IF NOT (
      r.rolcanlogin
      AND NOT r.rolinherit
      AND NOT r.rolsuper
      AND NOT r.rolbypassrls
      AND NOT r.rolcreatedb
      AND NOT r.rolcreaterole
    ) THEN
      RAISE EXCEPTION
        'F09-M014: role expiry_runtime exists with unexpected attributes (login=%, inherit=%, super=%, bypassrls=%, createdb=%, createrole=%); refusing silent repair',
        r.rolcanlogin,
        r.rolinherit,
        r.rolsuper,
        r.rolbypassrls,
        r.rolcreatedb,
        r.rolcreaterole;
    END IF;
  ELSE
    CREATE ROLE expiry_runtime
      LOGIN
      NOINHERIT
      NOSUPERUSER
      NOBYPASSRLS
      NOCREATEDB
      NOCREATEROLE;
  END IF;
END
$runtime$;

DO $owners$
DECLARE
  names text[] := ARRAY[
    'expiry_audit_owner',
    'expiry_cleanup_owner',
    'expiry_parapharma_owner',
    'expiry_dashboard_owner'
  ];
  n text;
  r pg_catalog.pg_roles%ROWTYPE;
BEGIN
  FOREACH n IN ARRAY names LOOP
    SELECT * INTO r FROM pg_catalog.pg_roles WHERE rolname = n;
    IF FOUND THEN
      IF NOT (
        NOT r.rolcanlogin
        AND NOT r.rolinherit
        AND NOT r.rolsuper
        AND NOT r.rolbypassrls
        AND NOT r.rolcreatedb
        AND NOT r.rolcreaterole
      ) THEN
        RAISE EXCEPTION
          'F09-M014: role % exists with unexpected attributes (login=%, inherit=%, super=%, bypassrls=%, createdb=%, createrole=%); refusing silent repair',
          n,
          r.rolcanlogin,
          r.rolinherit,
          r.rolsuper,
          r.rolbypassrls,
          r.rolcreatedb,
          r.rolcreaterole;
      END IF;
    ELSE
      EXECUTE format(
        'CREATE ROLE %I NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE',
        n
      );
    END IF;
  END LOOP;
END
$owners$;

-- ---------------------------------------------------------------------------
-- 3) ADMIN OPTION sur expiry_app requis avant GRANT à expiry_runtime
-- ---------------------------------------------------------------------------
DO $admin_app$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
    WHERE r.rolname = 'expiry_app'
      AND m.member = (
        SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user
      )
      AND m.admin_option IS TRUE
  ) THEN
    RAISE EXCEPTION
      'F09-M014: current_user=% lacks ADMIN OPTION on expiry_app; cannot GRANT expiry_app TO expiry_runtime. Historical M001 membership (SET only) is insufficient.',
      current_user;
  END IF;
END
$admin_app$;

-- ---------------------------------------------------------------------------
-- 4) Membership opérationnel : expiry_app → expiry_runtime
--    INHERIT FALSE, SET TRUE, ADMIN FALSE
--    Échec si une membership existe déjà avec d'autres options (pas de repair).
-- ---------------------------------------------------------------------------
DO $mem_runtime$
DECLARE
  has_exact boolean;
  has_any boolean;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
    JOIN pg_catalog.pg_roles u ON u.oid = m.member
    WHERE r.rolname = 'expiry_app'
      AND u.rolname = 'expiry_runtime'
      AND m.inherit_option IS FALSE
      AND m.set_option IS TRUE
      AND m.admin_option IS FALSE
  ) INTO has_exact;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
    JOIN pg_catalog.pg_roles u ON u.oid = m.member
    WHERE r.rolname = 'expiry_app'
      AND u.rolname = 'expiry_runtime'
  ) INTO has_any;

  IF has_exact THEN
    NULL;
  ELSIF has_any THEN
    RAISE EXCEPTION
      'F09-M014: membership expiry_runtime ∈ expiry_app exists with non-target INHERIT/SET/ADMIN; refusing silent GRANT repair';
  ELSE
    GRANT expiry_app TO expiry_runtime WITH INHERIT FALSE, SET TRUE, ADMIN FALSE;
  END IF;
END
$mem_runtime$;

-- ---------------------------------------------------------------------------
-- 5) Memberships opérationnels : chaque owner → current_user
--    Lignes autorisées uniquement (PG16 : plusieurs grantors possibles) :
--      A. opérationnel : SET TRUE,  INHERIT FALSE, ADMIN FALSE
--      B. bootstrap    : SET FALSE, INHERIT FALSE, ADMIN TRUE
--    Bootstrap accepté mais insuffisant seul → GRANT opérationnel.
--    Toute autre combinaison → EXCEPTION (pas de GRANT/REVOKE/ALTER correctif).
-- ---------------------------------------------------------------------------
DO $mem_owners$
DECLARE
  names text[] := ARRAY[
    'expiry_audit_owner',
    'expiry_cleanup_owner',
    'expiry_parapharma_owner',
    'expiry_dashboard_owner'
  ];
  n text;
  has_operational boolean;
  has_disallowed boolean;
BEGIN
  FOREACH n IN ARRAY names LOOP
    -- Toute ligne hors (A) et (B) est interdite ; aucune n'est ignorée.
    SELECT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
      JOIN pg_catalog.pg_roles u ON u.oid = m.member
      WHERE r.rolname = n
        AND u.rolname = current_user
        AND NOT (
          -- A. opérationnel exact
          (m.set_option IS TRUE
           AND m.inherit_option IS FALSE
           AND m.admin_option IS FALSE)
          OR
          -- B. bootstrap exact
          (m.set_option IS FALSE
           AND m.inherit_option IS FALSE
           AND m.admin_option IS TRUE)
        )
    ) INTO has_disallowed;

    IF has_disallowed THEN
      RAISE EXCEPTION
        'F09-M014: membership % → % has a pg_auth_members row outside allowed (operational SET TRUE/INHERIT FALSE/ADMIN FALSE or bootstrap SET FALSE/INHERIT FALSE/ADMIN TRUE); refusing silent repair of incorrect membership rows',
        n,
        current_user;
    END IF;

    SELECT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
      JOIN pg_catalog.pg_roles u ON u.oid = m.member
      WHERE r.rolname = n
        AND u.rolname = current_user
        AND m.set_option IS TRUE
        AND m.inherit_option IS FALSE
        AND m.admin_option IS FALSE
    ) INTO has_operational;

    -- Aucune ligne, ou uniquement bootstrap (B) : ajouter (A). Jamais si une ligne incorrecte existe.
    IF NOT has_operational THEN
      EXECUTE format(
        'GRANT %I TO %I WITH INHERIT FALSE, SET TRUE, ADMIN FALSE',
        n,
        current_user
      );
    END IF;
  END LOOP;
END
$mem_owners$;

-- ---------------------------------------------------------------------------
-- 6) Memberships interdits
-- ---------------------------------------------------------------------------
DO $forbid$
DECLARE
  owners text[] := ARRAY[
    'expiry_audit_owner',
    'expiry_cleanup_owner',
    'expiry_parapharma_owner',
    'expiry_dashboard_owner'
  ];
  a text;
  b text;
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
    JOIN pg_catalog.pg_roles u ON u.oid = m.member
    WHERE u.rolname = 'expiry_runtime'
      AND r.rolname = ANY (owners)
  ) THEN
    RAISE EXCEPTION
      'F09-M014 forbidden membership: expiry_runtime member of an owner role';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
    JOIN pg_catalog.pg_roles u ON u.oid = m.member
    WHERE u.rolname = 'expiry_app'
      AND r.rolname = ANY (owners)
  ) THEN
    RAISE EXCEPTION
      'F09-M014 forbidden membership: expiry_app member of an owner role';
  END IF;

  FOREACH a IN ARRAY owners LOOP
    FOREACH b IN ARRAY owners LOOP
      IF a <> b AND EXISTS (
        SELECT 1
        FROM pg_catalog.pg_auth_members m
        JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
        JOIN pg_catalog.pg_roles u ON u.oid = m.member
        WHERE r.rolname = a AND u.rolname = b
      ) THEN
        RAISE EXCEPTION
          'F09-M014 forbidden membership between owner roles: % ∈ %',
          b,
          a;
      END IF;
    END LOOP;
  END LOOP;
END
$forbid$;

-- ---------------------------------------------------------------------------
-- 7) Aucun des six rôles ne doit appartenir à neon_superuser (direct/indirect)
-- ---------------------------------------------------------------------------
DO $nsu$
DECLARE
  bad text;
BEGIN
  SELECT string_agg(r.rolname, ', ' ORDER BY r.rolname)
  INTO bad
  FROM (
    VALUES
      ('expiry_runtime'),
      ('expiry_app'),
      ('expiry_audit_owner'),
      ('expiry_cleanup_owner'),
      ('expiry_parapharma_owner'),
      ('expiry_dashboard_owner')
  ) AS t(rolname)
  JOIN pg_catalog.pg_roles r ON r.rolname = t.rolname
  WHERE pg_catalog.pg_has_role(r.oid, 'neon_superuser'::regrole, 'MEMBER');

  IF bad IS NOT NULL THEN
    RAISE EXCEPTION
      'F09-M014: role(s) must not be member of neon_superuser (direct or indirect): %',
      bad;
  END IF;
END
$nsu$;

COMMENT ON ROLE expiry_runtime IS
  'F09 login runtime; SET ROLE expiry_app only; no direct owner privileges; auth configured outside M014';
COMMENT ON ROLE expiry_app IS
  'F09 RLS tenant role; assumed via SET LOCAL ROLE; NOLOGIN';
COMMENT ON ROLE expiry_audit_owner IS
  'F09 owner of security_audit_logs + DEFINER append helper';
COMMENT ON ROLE expiry_cleanup_owner IS
  'F09 owner of cleanup DEFINER on scans';
COMMENT ON ROLE expiry_parapharma_owner IS
  'F09 owner of try_create_parapharma_ref DEFINER + related objects';
COMMENT ON ROLE expiry_dashboard_owner IS
  'F09 owner of admin dashboard DEFINER helpers';
