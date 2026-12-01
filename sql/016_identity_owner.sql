-- F09-M016 — Fondation du rôle expiry_identity_owner (B10-A).
-- Idempotent au sens « rejouable si déjà conforme ».
-- ÉCHEC EXPLICITE si le rôle/membership existe avec une configuration incorrecte
-- (pas de ALTER ROLE / GRANT / REVOKE correctif silencieux).
--
-- Hors scope : GRANT table métier, EXECUTE security_audit_log_append, fonctions DEFINER,
-- policies RLS, transferts OWNER, secrets d'auth, bascule DATABASE_URL.
--
-- Dépendances dures : sql/001_multi_tenant.sql, sql/014_roles_foundation.sql.
-- Exécution : login de migration (typ. neondb_owner / DATABASE_URL), PostgreSQL ≥ 16.
-- Création STRICTEMENT via SQL (pas Console/API) pour éviter neon_superuser.

-- ---------------------------------------------------------------------------
-- 0) Garde version + identité session + probe CREATE ROLE
-- ---------------------------------------------------------------------------
DO $m016_guard$
DECLARE
  v_num integer := current_setting('server_version_num')::integer;
  v_probe text := format(
    'expiry_m016_probe_%s',
    substr(md5(random()::text || clock_timestamp()::text), 1, 16)
  );
BEGIN
  IF v_num < 160000 THEN
    RAISE EXCEPTION
      'F09-M016 requires PostgreSQL 16+ (role GRANT WITH INHERIT/SET/ADMIN). Got server_version_num=%',
      v_num;
  END IF;

  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M016: current_user (%) <> session_user (%); refuse SET ROLE before identity owner foundation',
      current_user,
      session_user;
  END IF;

  -- Preuve opérationnelle de capacité CREATE ROLE sous le login de migration.
  -- Ne repose PAS sur une appartenance à neon_superuser (membership ≠ attribut CREATEROLE).
  BEGIN
    EXECUTE format(
      'CREATE ROLE %I NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE',
      v_probe
    );
    EXECUTE format('DROP ROLE %I', v_probe);
  EXCEPTION
    WHEN insufficient_privilege THEN
      RAISE EXCEPTION
        'F09-M016: session_user=% cannot CREATE ROLE (need CREATEROLE as this login, without SET ROLE neon_superuser)',
        session_user;
    WHEN OTHERS THEN
      RAISE EXCEPTION
        'F09-M016: CREATEROLE capability probe failed for session_user=%: %',
        session_user,
        SQLERRM;
  END;
END
$m016_guard$;

-- ---------------------------------------------------------------------------
-- 1) Prérequis M014 — rôles fondation présents avec attributs attendus
-- ---------------------------------------------------------------------------
DO $m016_prereq$
DECLARE
  v_role pg_catalog.pg_roles%ROWTYPE;
  v_owner_names text[] := ARRAY[
    'expiry_audit_owner',
    'expiry_cleanup_owner',
    'expiry_parapharma_owner',
    'expiry_dashboard_owner'
  ];
  v_owner_name text;
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M016 prereq: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  SELECT * INTO v_role FROM pg_catalog.pg_roles WHERE rolname = 'expiry_app';
  IF NOT FOUND THEN
    RAISE EXCEPTION
      'F09-M016: role expiry_app is missing; sql/001_multi_tenant.sql + sql/014_roles_foundation.sql are hard prerequisites';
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
      'F09-M016: role expiry_app exists with unexpected attributes (login=%, inherit=%, super=%, bypassrls=%, createdb=%, createrole=%); refusing',
      v_role.rolcanlogin,
      v_role.rolinherit,
      v_role.rolsuper,
      v_role.rolbypassrls,
      v_role.rolcreatedb,
      v_role.rolcreaterole;
  END IF;

  SELECT * INTO v_role FROM pg_catalog.pg_roles WHERE rolname = 'expiry_runtime';
  IF NOT FOUND THEN
    RAISE EXCEPTION
      'F09-M016: role expiry_runtime is missing; sql/014_roles_foundation.sql is a hard prerequisite';
  END IF;
  IF NOT (
    v_role.rolcanlogin
    AND NOT v_role.rolinherit
    AND NOT v_role.rolsuper
    AND NOT v_role.rolbypassrls
    AND NOT v_role.rolcreatedb
    AND NOT v_role.rolcreaterole
  ) THEN
    RAISE EXCEPTION
      'F09-M016: role expiry_runtime exists with unexpected attributes (login=%, inherit=%, super=%, bypassrls=%, createdb=%, createrole=%); refusing',
      v_role.rolcanlogin,
      v_role.rolinherit,
      v_role.rolsuper,
      v_role.rolbypassrls,
      v_role.rolcreatedb,
      v_role.rolcreaterole;
  END IF;

  FOREACH v_owner_name IN ARRAY v_owner_names LOOP
    SELECT * INTO v_role FROM pg_catalog.pg_roles WHERE rolname = v_owner_name;
    IF NOT FOUND THEN
      RAISE EXCEPTION
        'F09-M016: role % is missing; sql/014_roles_foundation.sql is a hard prerequisite',
        v_owner_name;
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
        'F09-M016: role % exists with unexpected attributes (login=%, inherit=%, super=%, bypassrls=%, createdb=%, createrole=%); refusing',
        v_owner_name,
        v_role.rolcanlogin,
        v_role.rolinherit,
        v_role.rolsuper,
        v_role.rolbypassrls,
        v_role.rolcreatedb,
        v_role.rolcreaterole;
    END IF;
  END LOOP;
END
$m016_prereq$;

-- ---------------------------------------------------------------------------
-- 2) Création / assert expiry_identity_owner
--    NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE
-- ---------------------------------------------------------------------------
DO $m016_identity$
DECLARE
  v_role pg_catalog.pg_roles%ROWTYPE;
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M016 identity: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  SELECT * INTO v_role FROM pg_catalog.pg_roles WHERE rolname = 'expiry_identity_owner';
  IF FOUND THEN
    IF NOT (
      NOT v_role.rolcanlogin
      AND NOT v_role.rolinherit
      AND NOT v_role.rolsuper
      AND NOT v_role.rolbypassrls
      AND NOT v_role.rolcreatedb
      AND NOT v_role.rolcreaterole
    ) THEN
      RAISE EXCEPTION
        'F09-M016: role expiry_identity_owner exists with unexpected attributes (login=%, inherit=%, super=%, bypassrls=%, createdb=%, createrole=%); refusing silent repair',
        v_role.rolcanlogin,
        v_role.rolinherit,
        v_role.rolsuper,
        v_role.rolbypassrls,
        v_role.rolcreatedb,
        v_role.rolcreaterole;
    END IF;
  ELSE
    CREATE ROLE expiry_identity_owner
      NOLOGIN
      NOINHERIT
      NOSUPERUSER
      NOBYPASSRLS
      NOCREATEDB
      NOCREATEROLE;
  END IF;
END
$m016_identity$;

-- ---------------------------------------------------------------------------
-- 3) Membership opérationnel : expiry_identity_owner → session_user / current_user
--    Lignes autorisées uniquement (PG16) :
--      A. opérationnel : SET TRUE,  INHERIT FALSE, ADMIN FALSE
--      B. bootstrap    : SET FALSE, INHERIT FALSE, ADMIN TRUE
--    Bootstrap accepté mais insuffisant seul → GRANT opérationnel.
--    Toute autre combinaison → EXCEPTION (pas de GRANT/REVOKE/ALTER correctif).
-- ---------------------------------------------------------------------------
DO $m016_mem$
DECLARE
  v_session_name text := session_user::text;
  v_has_operational boolean;
  v_has_disallowed boolean;
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M016 mem: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  IF v_session_name IS NULL OR btrim(v_session_name) = '' THEN
    RAISE EXCEPTION 'F09-M016 mem: session_user is empty/ambiguous; refusing';
  END IF;

  -- Ambiguïté migrateur : current_user doit résoudre un oid unique dans pg_roles.
  IF (
    SELECT count(*)::integer
    FROM pg_catalog.pg_roles
    WHERE rolname = v_session_name
  ) IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION
      'F09-M016 mem: session_user=% does not resolve to exactly one pg_roles row',
      v_session_name;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles gr ON gr.oid = m.roleid
    JOIN pg_catalog.pg_roles mem ON mem.oid = m.member
    WHERE gr.rolname = 'expiry_identity_owner'
      AND mem.rolname = v_session_name
      AND NOT (
        (m.set_option IS TRUE
         AND m.inherit_option IS FALSE
         AND m.admin_option IS FALSE)
        OR
        (m.set_option IS FALSE
         AND m.inherit_option IS FALSE
         AND m.admin_option IS TRUE)
      )
  ) INTO v_has_disallowed;

  IF v_has_disallowed THEN
    RAISE EXCEPTION
      'F09-M016: membership expiry_identity_owner → % has a pg_auth_members row outside allowed (operational SET TRUE/INHERIT FALSE/ADMIN FALSE or bootstrap SET FALSE/INHERIT FALSE/ADMIN TRUE); refusing silent repair of incorrect membership rows',
      v_session_name;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles gr ON gr.oid = m.roleid
    JOIN pg_catalog.pg_roles mem ON mem.oid = m.member
    WHERE gr.rolname = 'expiry_identity_owner'
      AND mem.rolname = v_session_name
      AND m.set_option IS TRUE
      AND m.inherit_option IS FALSE
      AND m.admin_option IS FALSE
  ) INTO v_has_operational;

  IF NOT v_has_operational THEN
    EXECUTE format(
      'GRANT %I TO %I WITH INHERIT FALSE, SET TRUE, ADMIN FALSE',
      'expiry_identity_owner',
      v_session_name
    );
  END IF;
END
$m016_mem$;

-- ---------------------------------------------------------------------------
-- 4) Memberships interdits impliquant expiry_identity_owner
-- ---------------------------------------------------------------------------
DO $m016_forbid$
DECLARE
  v_peer_names text[] := ARRAY[
    'expiry_runtime',
    'expiry_app',
    'expiry_audit_owner',
    'expiry_cleanup_owner',
    'expiry_parapharma_owner',
    'expiry_dashboard_owner'
  ];
  v_peer text;
  v_bad text;
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M016 forbid: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  -- expiry_identity_owner ∈ peer (interdit)
  SELECT string_agg(r.rolname, ', ' ORDER BY r.rolname)
  INTO v_bad
  FROM pg_catalog.pg_auth_members m
  JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
  JOIN pg_catalog.pg_roles u ON u.oid = m.member
  WHERE u.rolname = 'expiry_identity_owner'
    AND r.rolname = ANY (v_peer_names);

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'F09-M016 forbidden membership: expiry_identity_owner member of: %',
      v_bad;
  END IF;

  -- peer ∈ expiry_identity_owner (interdit)
  SELECT string_agg(u.rolname, ', ' ORDER BY u.rolname)
  INTO v_bad
  FROM pg_catalog.pg_auth_members m
  JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
  JOIN pg_catalog.pg_roles u ON u.oid = m.member
  WHERE r.rolname = 'expiry_identity_owner'
    AND u.rolname = ANY (v_peer_names);

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'F09-M016 forbidden membership: role(s) member of expiry_identity_owner: %',
      v_bad;
  END IF;

  -- Garde explicite runtime/app (messages dédiés, redondants avec la boucle ci-dessus)
  FOREACH v_peer IN ARRAY ARRAY['expiry_runtime', 'expiry_app'] LOOP
    IF EXISTS (
      SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
      JOIN pg_catalog.pg_roles u ON u.oid = m.member
      WHERE (u.rolname = 'expiry_identity_owner' AND r.rolname = v_peer)
         OR (r.rolname = 'expiry_identity_owner' AND u.rolname = v_peer)
    ) THEN
      RAISE EXCEPTION
        'F09-M016 forbidden membership between expiry_identity_owner and %',
        v_peer;
    END IF;
  END LOOP;
END
$m016_forbid$;

-- ---------------------------------------------------------------------------
-- 5) expiry_identity_owner ne doit pas appartenir à neon_superuser (direct/indirect)
-- ---------------------------------------------------------------------------
DO $m016_nsu$
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M016 nsu: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  IF pg_catalog.pg_has_role(
       'expiry_identity_owner'::regrole,
       'neon_superuser'::regrole,
       'MEMBER'
     )
  THEN
    RAISE EXCEPTION
      'F09-M016: expiry_identity_owner must not be member of neon_superuser (direct or indirect)';
  END IF;
END
$m016_nsu$;

-- ---------------------------------------------------------------------------
-- 6) Post-conditions catalogues (fail-closed) — rôle + membership ; pas d’ACL table
-- ---------------------------------------------------------------------------
DO $m016_post$
DECLARE
  v_role pg_catalog.pg_roles%ROWTYPE;
  v_session_name text := session_user::text;
  v_session_oid oid;
  v_identity_oid oid;
  v_has_operational boolean;
  v_peer_names text[] := ARRAY[
    'expiry_runtime',
    'expiry_app',
    'expiry_audit_owner',
    'expiry_cleanup_owner',
    'expiry_parapharma_owner',
    'expiry_dashboard_owner'
  ];
  v_bad text;
  v_rel_name text;
  v_table_names text[] := ARRAY[
    'users',
    'pharmacies',
    'scans',
    'zones_stockage',
    'security_audit_logs',
    'medicaments_ref',
    'parapharma_ref',
    'parapharma_ref_creations'
  ];
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M016 post: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  SELECT oid INTO v_session_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = v_session_name;

  IF v_session_oid IS NULL THEN
    RAISE EXCEPTION 'F09-M016 post: session_user=% not found in pg_roles', v_session_name;
  END IF;

  SELECT * INTO v_role
  FROM pg_catalog.pg_roles
  WHERE rolname = 'expiry_identity_owner';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'F09-M016 post: role expiry_identity_owner missing';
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
      'F09-M016 post: expiry_identity_owner unexpected attributes (login=%, inherit=%, super=%, bypassrls=%, createdb=%, createrole=%)',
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
      'F09-M016 post: session_user=% lacks operational SET (INHERIT FALSE, ADMIN FALSE) on expiry_identity_owner',
      v_session_name;
  END IF;

  SELECT string_agg(format('%s→%s', r.rolname, u.rolname), ', ' ORDER BY r.rolname, u.rolname)
  INTO v_bad
  FROM pg_catalog.pg_auth_members m
  JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
  JOIN pg_catalog.pg_roles u ON u.oid = m.member
  WHERE (u.oid = v_identity_oid AND r.rolname = ANY (v_peer_names))
     OR (r.oid = v_identity_oid AND u.rolname = ANY (v_peer_names));

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'F09-M016 post: forbidden membership row(s) involving expiry_identity_owner: %',
      v_bad;
  END IF;

  IF pg_catalog.pg_has_role(v_identity_oid, 'neon_superuser'::regrole, 'MEMBER') THEN
    RAISE EXCEPTION
      'F09-M016 post: expiry_identity_owner is member of neon_superuser';
  END IF;

  -- Aucun privilege table EXPLICITE accordé à expiry_identity_owner sur les tables métier
  -- (aclexplode uniquement — ne pas utiliser has_table_privilege : héritage Neon).
  FOREACH v_rel_name IN ARRAY v_table_names LOOP
    IF EXISTS (
      SELECT 1
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) x
      WHERE n.nspname = 'public'
        AND c.relname = v_rel_name
        AND c.relkind = 'r'
        AND x.grantee = v_identity_oid
    ) THEN
      RAISE EXCEPTION
        'F09-M016 post: expiry_identity_owner has unexpected explicit privilege(s) on public.%',
        v_rel_name;
    END IF;
  END LOOP;

  -- Append : aucun EXECUTE explicite pour identity dans ce lot (M017+).
  -- Tolère l’absence de la fonction (M015 non appliquée) ; refuse un GRANT précoce.
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) x
    WHERE n.nspname = 'public'
      AND p.proname = 'security_audit_log_append'
      AND x.grantee = v_identity_oid
      AND x.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION
      'F09-M016 post: expiry_identity_owner already has explicit EXECUTE on security_audit_log_append; defer to later lot';
  END IF;
END
$m016_post$;

COMMENT ON ROLE expiry_identity_owner IS
  'F09 owner of future identity DEFINER helpers (users/pharmacies mutations); NOLOGIN; no table grants in M016';
