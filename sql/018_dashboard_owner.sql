-- F09-M018 — Fondation expiry_dashboard_owner (SELECT minimal + RLS policies).
-- Fail-closed. Pas de CASCADE. Pas de CREATE ROLE (rôle déjà M014).
-- Pas de bascule DATABASE_URL. Pas de droits d’écriture.
--
-- Dépendances dures : M001 (tables + RLS FORCE scans/zones), M014 (rôles).
-- Exécution : login migration (session_user), une seule transaction Neon HTTP.
-- PostgreSQL ≥ 16.

-- ---------------------------------------------------------------------------
-- Phase 0 — Guards
-- ---------------------------------------------------------------------------
DO $m018_guard$
DECLARE
  v_num integer := current_setting('server_version_num')::integer;
BEGIN
  IF v_num < 160000 THEN
    RAISE EXCEPTION
      'F09-M018 requires PostgreSQL 16+ (role GRANT WITH INHERIT/SET/ADMIN). Got server_version_num=%',
      v_num;
  END IF;

  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M018: current_user (%) <> session_user (%); refuse SET ROLE before dashboard owner foundation',
      current_user,
      session_user;
  END IF;
END
$m018_guard$;

-- ---------------------------------------------------------------------------
-- Phase 1 — Prérequis : rôle expiry_dashboard_owner (M014) attributs exacts
-- ---------------------------------------------------------------------------
DO $m018_prereq$
DECLARE
  v_role pg_catalog.pg_roles%ROWTYPE;
  v_peer text;
  v_peers text[] := ARRAY[
    'expiry_app',
    'expiry_runtime',
    'expiry_audit_owner',
    'expiry_cleanup_owner',
    'expiry_parapharma_owner',
    'expiry_identity_owner'
  ];
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M018 prereq: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  SELECT * INTO v_role FROM pg_catalog.pg_roles WHERE rolname = 'expiry_app';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'F09-M018: role expiry_app is missing (M014 prerequisite)';
  END IF;

  SELECT * INTO v_role FROM pg_catalog.pg_roles WHERE rolname = 'expiry_runtime';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'F09-M018: role expiry_runtime is missing (M014 prerequisite)';
  END IF;

  SELECT * INTO v_role
  FROM pg_catalog.pg_roles
  WHERE rolname = 'expiry_dashboard_owner';

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'F09-M018: role expiry_dashboard_owner is missing (M014 prerequisite); refusing silent CREATE';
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
      'F09-M018: role expiry_dashboard_owner exists with unexpected attributes (login=%, inherit=%, super=%, bypassrls=%, createdb=%, createrole=%); refusing silent repair',
      v_role.rolcanlogin,
      v_role.rolinherit,
      v_role.rolsuper,
      v_role.rolbypassrls,
      v_role.rolcreatedb,
      v_role.rolcreaterole;
  END IF;

  -- Tables cibles présentes
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'pharmacies' AND c.relkind = 'r'
  ) THEN
    RAISE EXCEPTION 'F09-M018: table public.pharmacies missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'users' AND c.relkind = 'r'
  ) THEN
    RAISE EXCEPTION 'F09-M018: table public.users missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'scans' AND c.relkind = 'r'
  ) THEN
    RAISE EXCEPTION 'F09-M018: table public.scans missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'zones_stockage' AND c.relkind = 'r'
  ) THEN
    RAISE EXCEPTION 'F09-M018: table public.zones_stockage missing';
  END IF;

  -- FORCE RLS sur scans / zones (M001)
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'scans'
      AND c.relrowsecurity AND c.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'F09-M018: public.scans must have RLS ENABLE + FORCE (M001)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'zones_stockage'
      AND c.relrowsecurity AND c.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION
      'F09-M018: public.zones_stockage must have RLS ENABLE + FORCE (M001)';
  END IF;

  FOREACH v_peer IN ARRAY v_peers LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_peer) THEN
      RAISE EXCEPTION 'F09-M018: peer role % missing (M014/M016 prerequisite)', v_peer;
    END IF;
  END LOOP;
END
$m018_prereq$;

-- ---------------------------------------------------------------------------
-- Phase 2 — Membership opérationnel migrateur → SET ROLE dashboard_owner
-- ---------------------------------------------------------------------------
DO $m018_mem$
DECLARE
  v_session_name text := session_user::text;
  v_has_operational boolean;
  v_has_disallowed boolean;
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M018 mem: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  IF v_session_name IS NULL OR btrim(v_session_name) = '' THEN
    RAISE EXCEPTION 'F09-M018 mem: session_user is empty/ambiguous; refusing';
  END IF;

  IF (
    SELECT count(*)::integer
    FROM pg_catalog.pg_roles
    WHERE rolname = v_session_name
  ) IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION
      'F09-M018 mem: session_user=% does not resolve to exactly one pg_roles row',
      v_session_name;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles gr ON gr.oid = m.roleid
    JOIN pg_catalog.pg_roles mem ON mem.oid = m.member
    WHERE gr.rolname = 'expiry_dashboard_owner'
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
      'F09-M018: membership expiry_dashboard_owner → % has a pg_auth_members row outside allowed (operational SET TRUE/INHERIT FALSE/ADMIN FALSE or bootstrap SET FALSE/INHERIT FALSE/ADMIN TRUE); refusing silent repair',
      v_session_name;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles gr ON gr.oid = m.roleid
    JOIN pg_catalog.pg_roles mem ON mem.oid = m.member
    WHERE gr.rolname = 'expiry_dashboard_owner'
      AND mem.rolname = v_session_name
      AND m.set_option IS TRUE
      AND m.inherit_option IS FALSE
      AND m.admin_option IS FALSE
  ) INTO v_has_operational;

  IF NOT v_has_operational THEN
    EXECUTE format(
      'GRANT %I TO %I WITH INHERIT FALSE, SET TRUE, ADMIN FALSE',
      'expiry_dashboard_owner',
      v_session_name
    );
  END IF;
END
$m018_mem$;

-- ---------------------------------------------------------------------------
-- Phase 3 — Memberships interdits
-- ---------------------------------------------------------------------------
DO $m018_forbid$
DECLARE
  v_peer_names text[] := ARRAY[
    'expiry_runtime',
    'expiry_app',
    'expiry_audit_owner',
    'expiry_cleanup_owner',
    'expiry_parapharma_owner',
    'expiry_identity_owner'
  ];
  v_peer text;
  v_bad text;
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M018 forbid: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  SELECT string_agg(r.rolname, ', ' ORDER BY r.rolname)
  INTO v_bad
  FROM pg_catalog.pg_auth_members m
  JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
  JOIN pg_catalog.pg_roles u ON u.oid = m.member
  WHERE u.rolname = 'expiry_dashboard_owner'
    AND r.rolname = ANY (v_peer_names);

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'F09-M018 forbidden membership: expiry_dashboard_owner member of: %',
      v_bad;
  END IF;

  SELECT string_agg(u.rolname, ', ' ORDER BY u.rolname)
  INTO v_bad
  FROM pg_catalog.pg_auth_members m
  JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
  JOIN pg_catalog.pg_roles u ON u.oid = m.member
  WHERE r.rolname = 'expiry_dashboard_owner'
    AND u.rolname = ANY (v_peer_names);

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'F09-M018 forbidden membership: role(s) member of expiry_dashboard_owner: %',
      v_bad;
  END IF;

  FOREACH v_peer IN ARRAY ARRAY['expiry_runtime', 'expiry_app'] LOOP
    IF EXISTS (
      SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
      JOIN pg_catalog.pg_roles u ON u.oid = m.member
      WHERE (u.rolname = 'expiry_dashboard_owner' AND r.rolname = v_peer)
         OR (r.rolname = 'expiry_dashboard_owner' AND u.rolname = v_peer)
    ) THEN
      RAISE EXCEPTION
        'F09-M018 forbidden membership between expiry_dashboard_owner and %',
        v_peer;
    END IF;
  END LOOP;

  IF pg_catalog.pg_has_role(
       'expiry_dashboard_owner'::regrole,
       'neon_superuser'::regrole,
       'MEMBER'
     )
  THEN
    RAISE EXCEPTION
      'F09-M018: expiry_dashboard_owner must not be member of neon_superuser (direct or indirect)';
  END IF;
END
$m018_forbid$;

-- ---------------------------------------------------------------------------
-- Phase 4 — Refus ACL / policies préexistantes inattendues
-- ---------------------------------------------------------------------------
DO $m018_preexist$
DECLARE
  v_owner_oid oid;
  v_bad text;
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M018 preexist: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  SELECT oid INTO v_owner_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = 'expiry_dashboard_owner';

  -- Aucun privilege table explicite déjà présent (relacl)
  SELECT string_agg(c.relname, ', ' ORDER BY c.relname)
  INTO v_bad
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl, '{}'::aclitem[])) x
  WHERE n.nspname = 'public'
    AND c.relkind = 'r'
    AND c.relname = ANY (ARRAY['pharmacies', 'users', 'scans', 'zones_stockage'])
    AND x.grantee = v_owner_oid;

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'F09-M018: expiry_dashboard_owner already has explicit table privilege(s) on: %; refusing silent repair',
      v_bad;
  END IF;

  -- Aucune policy dashboard préexistante
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_policy pol
    JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname IN ('scans', 'zones_stockage')
      AND pol.polname IN (
        'scans_dashboard_owner_select',
        'zones_dashboard_owner_select'
      )
  ) THEN
    RAISE EXCEPTION
      'F09-M018: dashboard SELECT policy already present on scans/zones_stockage; refusing re-run';
  END IF;
END
$m018_preexist$;

-- ---------------------------------------------------------------------------
-- Phase 5 — USAGE schema + SELECT colonnes strictement nécessaires
-- ---------------------------------------------------------------------------
GRANT USAGE ON SCHEMA public TO expiry_dashboard_owner;

-- pharmacies : id, nom, code_client, status, created_at, trial_ends_at (pas siret)
GRANT SELECT (id, nom, code_client, status, created_at, trial_ends_at)
  ON TABLE public.pharmacies TO expiry_dashboard_owner;

-- users : contact + comptage — JAMAIS password_hash / reset_* / session_version / is_active / nom
GRANT SELECT (id, pharmacy_id, email, role, created_at)
  ON TABLE public.users TO expiry_dashboard_owner;

-- scans : agrégats dashboard
GRANT SELECT (id, pharmacy_id, date_scan, date_peremption, is_manual)
  ON TABLE public.scans TO expiry_dashboard_owner;

-- zones_stockage : comptage uniquement
GRANT SELECT (id)
  ON TABLE public.zones_stockage TO expiry_dashboard_owner;

-- ---------------------------------------------------------------------------
-- Phase 6 — Policies SELECT (FORCE RLS) — expiry_dashboard_owner uniquement
-- ---------------------------------------------------------------------------
CREATE POLICY scans_dashboard_owner_select
  ON public.scans
  FOR SELECT
  TO expiry_dashboard_owner
  USING (true);

CREATE POLICY zones_dashboard_owner_select
  ON public.zones_stockage
  FOR SELECT
  TO expiry_dashboard_owner
  USING (true);

-- ---------------------------------------------------------------------------
-- Phase 7 — Post-conditions
-- ---------------------------------------------------------------------------
DO $m018_post$
DECLARE
  v_session_name text := session_user::text;
  v_session_oid oid;
  v_owner_oid oid;
  v_role pg_catalog.pg_roles%ROWTYPE;
  v_has_operational boolean;
  v_peer_names text[] := ARRAY[
    'expiry_runtime',
    'expiry_app',
    'expiry_audit_owner',
    'expiry_cleanup_owner',
    'expiry_parapharma_owner',
    'expiry_identity_owner'
  ];
  v_bad text;
  v_col text;
  v_forbidden_user_cols text[] := ARRAY[
    'password_hash',
    'reset_token',
    'reset_token_expires',
    'session_version',
    'is_active',
    'nom'
  ];
  v_allowed_user_cols text[] := ARRAY['id', 'pharmacy_id', 'email', 'role', 'created_at'];
  v_allowed_pharmacy_cols text[] := ARRAY[
    'id', 'nom', 'code_client', 'status', 'created_at', 'trial_ends_at'
  ];
  v_allowed_scan_cols text[] := ARRAY[
    'id', 'pharmacy_id', 'date_scan', 'date_peremption', 'is_manual'
  ];
  v_priv text;
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M018 post: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  SELECT oid INTO v_session_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = v_session_name;

  SELECT * INTO v_role
  FROM pg_catalog.pg_roles
  WHERE rolname = 'expiry_dashboard_owner';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'F09-M018 post: role expiry_dashboard_owner missing';
  END IF;

  v_owner_oid := v_role.oid;

  IF NOT (
    NOT v_role.rolcanlogin
    AND NOT v_role.rolinherit
    AND NOT v_role.rolsuper
    AND NOT v_role.rolbypassrls
    AND NOT v_role.rolcreatedb
    AND NOT v_role.rolcreaterole
  ) THEN
    RAISE EXCEPTION
      'F09-M018 post: expiry_dashboard_owner unexpected attributes';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    WHERE m.roleid = v_owner_oid
      AND m.member = v_session_oid
      AND m.set_option IS TRUE
      AND m.inherit_option IS FALSE
      AND m.admin_option IS FALSE
  ) INTO v_has_operational;

  IF NOT v_has_operational THEN
    RAISE EXCEPTION
      'F09-M018 post: session_user=% lacks operational SET on expiry_dashboard_owner',
      v_session_name;
  END IF;

  SELECT string_agg(format('%s→%s', r.rolname, u.rolname), ', ' ORDER BY 1)
  INTO v_bad
  FROM pg_catalog.pg_auth_members m
  JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
  JOIN pg_catalog.pg_roles u ON u.oid = m.member
  WHERE (u.oid = v_owner_oid AND r.rolname = ANY (v_peer_names))
     OR (r.oid = v_owner_oid AND u.rolname = ANY (v_peer_names));

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'F09-M018 post: forbidden membership row(s): %',
      v_bad;
  END IF;

  IF pg_catalog.pg_has_role(v_owner_oid, 'neon_superuser'::regrole, 'MEMBER') THEN
    RAISE EXCEPTION
      'F09-M018 post: expiry_dashboard_owner is member of neon_superuser';
  END IF;

  IF NOT has_schema_privilege('expiry_dashboard_owner', 'public', 'USAGE') THEN
    RAISE EXCEPTION 'F09-M018 post: expiry_dashboard_owner lacks USAGE on schema public';
  END IF;

  -- Aucun droit d’écriture table (explicite via has_table_privilege)
  FOREACH v_priv IN ARRAY ARRAY[
    'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'
  ] LOOP
    IF has_table_privilege('expiry_dashboard_owner', 'public.pharmacies', v_priv)
       OR has_table_privilege('expiry_dashboard_owner', 'public.users', v_priv)
       OR has_table_privilege('expiry_dashboard_owner', 'public.scans', v_priv)
       OR has_table_privilege('expiry_dashboard_owner', 'public.zones_stockage', v_priv)
    THEN
      RAISE EXCEPTION
        'F09-M018 post: expiry_dashboard_owner must not have % on dashboard tables',
        v_priv;
    END IF;
  END LOOP;

  -- Colonnes users autorisées
  FOREACH v_col IN ARRAY v_allowed_user_cols LOOP
    IF NOT has_column_privilege(
         'expiry_dashboard_owner', 'public.users', v_col, 'SELECT'
       )
    THEN
      RAISE EXCEPTION
        'F09-M018 post: missing SELECT on public.users.% for expiry_dashboard_owner',
        v_col;
    END IF;
  END LOOP;

  -- Colonnes users interdites (sensibles)
  FOREACH v_col IN ARRAY v_forbidden_user_cols LOOP
    IF has_column_privilege(
         'expiry_dashboard_owner', 'public.users', v_col, 'SELECT'
       )
    THEN
      RAISE EXCEPTION
        'F09-M018 post: unexpected SELECT on public.users.% for expiry_dashboard_owner',
        v_col;
    END IF;
  END LOOP;

  -- pharmacies : pas de siret
  IF has_column_privilege(
       'expiry_dashboard_owner', 'public.pharmacies', 'siret', 'SELECT'
     )
  THEN
    RAISE EXCEPTION
      'F09-M018 post: unexpected SELECT on public.pharmacies.siret';
  END IF;

  FOREACH v_col IN ARRAY v_allowed_pharmacy_cols LOOP
    IF NOT has_column_privilege(
         'expiry_dashboard_owner', 'public.pharmacies', v_col, 'SELECT'
       )
    THEN
      RAISE EXCEPTION
        'F09-M018 post: missing SELECT on public.pharmacies.%',
        v_col;
    END IF;
  END LOOP;

  FOREACH v_col IN ARRAY v_allowed_scan_cols LOOP
    IF NOT has_column_privilege(
         'expiry_dashboard_owner', 'public.scans', v_col, 'SELECT'
       )
    THEN
      RAISE EXCEPTION
        'F09-M018 post: missing SELECT on public.scans.%',
        v_col;
    END IF;
  END LOOP;

  IF NOT has_column_privilege(
       'expiry_dashboard_owner', 'public.zones_stockage', 'id', 'SELECT'
     )
  THEN
    RAISE EXCEPTION
      'F09-M018 post: missing SELECT on public.zones_stockage.id';
  END IF;

  -- Policies présentes, ciblées dashboard_owner, sans toucher tenant
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_policy pol
    JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'scans'
      AND pol.polname = 'scans_dashboard_owner_select'
      AND pol.polcmd = 'r'
  ) THEN
    RAISE EXCEPTION 'F09-M018 post: policy scans_dashboard_owner_select missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_policy pol
    JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'zones_stockage'
      AND pol.polname = 'zones_dashboard_owner_select'
      AND pol.polcmd = 'r'
  ) THEN
    RAISE EXCEPTION 'F09-M018 post: policy zones_dashboard_owner_select missing';
  END IF;

  -- Policies tenant expiry_app toujours présentes
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy pol
    JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'scans'
      AND pol.polname = 'scans_tenant_isolation'
  ) THEN
    RAISE EXCEPTION 'F09-M018 post: tenant policy scans_tenant_isolation missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy pol
    JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'zones_stockage'
      AND pol.polname = 'zones_tenant_isolation'
  ) THEN
    RAISE EXCEPTION 'F09-M018 post: tenant policy zones_tenant_isolation missing';
  END IF;

  -- expiry_runtime / expiry_app : pas de nouveau privilege explicite dashboard via cette migration
  -- (ne vérifie pas les GRANT historiques M001 sur expiry_app)
END
$m018_post$;

COMMENT ON ROLE expiry_dashboard_owner IS
  'F09 owner of admin dashboard DEFINER helpers; column SELECT only; no write privileges';
