-- F09-M019 — Admin dashboard SECURITY DEFINER (admin_dashboard_snapshot).
-- Fail-closed. Pas de CASCADE. Pas de transfert OWNER tables.
-- Pas de bascule DATABASE_URL.
--
-- Dépendances dures : M014, M018 (SELECT colonnes + policies dashboard).
-- Exécution : login migration (session_user), une seule transaction Neon HTTP.
-- PostgreSQL ≥ 16.
-- Rejeu : refusé si la fonction est déjà présente.

-- ---------------------------------------------------------------------------
-- Phase 0 — Guards
-- ---------------------------------------------------------------------------
DO $m019_guard$
DECLARE
  v_num integer := current_setting('server_version_num')::integer;
  v_role pg_catalog.pg_roles%ROWTYPE;
  v_session_oid oid;
  v_has_operational boolean;
BEGIN
  IF v_num < 160000 THEN
    RAISE EXCEPTION
      'F09-M019 requires PostgreSQL 16+. Got server_version_num=%',
      v_num;
  END IF;

  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M019: current_user (%) <> session_user (%); refuse SET ROLE before migration',
      current_user,
      session_user;
  END IF;

  SELECT oid INTO v_session_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = session_user::text;

  IF v_session_oid IS NULL THEN
    RAISE EXCEPTION 'F09-M019: session_user=% not found in pg_roles', session_user;
  END IF;

  SELECT * INTO v_role
  FROM pg_catalog.pg_roles
  WHERE rolname = 'expiry_dashboard_owner';

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'F09-M019: role expiry_dashboard_owner missing; sql/018_dashboard_owner.sql is a hard prerequisite';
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
      'F09-M019: expiry_dashboard_owner unexpected attributes; refusing';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    WHERE m.roleid = v_role.oid
      AND m.member = v_session_oid
      AND m.set_option IS TRUE
      AND m.inherit_option IS FALSE
      AND m.admin_option IS FALSE
  ) INTO v_has_operational;

  IF NOT v_has_operational THEN
    RAISE EXCEPTION
      'F09-M019: session_user=% lacks operational SET on expiry_dashboard_owner (M018)',
      session_user;
  END IF;

  SELECT * INTO v_role FROM pg_catalog.pg_roles WHERE rolname = 'expiry_runtime';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'F09-M019: role expiry_runtime missing (M014 prerequisite)';
  END IF;
END
$m019_guard$;

-- ---------------------------------------------------------------------------
-- Phase 1 — Préexistence refusée
-- ---------------------------------------------------------------------------
DO $m019_preexist$
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M019 preexist: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'admin_dashboard_snapshot'
      AND pg_catalog.pg_get_function_identity_arguments(p.oid) = ''
  ) THEN
    RAISE EXCEPTION
      'F09-M019: public.admin_dashboard_snapshot() already present; refusing re-run / silent repair';
  END IF;
END
$m019_preexist$;

-- ---------------------------------------------------------------------------
-- Phase 2 — CREATE temporaire + fonction DEFINER
-- ---------------------------------------------------------------------------
GRANT CREATE ON SCHEMA public TO expiry_dashboard_owner;

SET LOCAL ROLE expiry_dashboard_owner;

CREATE FUNCTION public.admin_dashboard_snapshot()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $body$
  WITH scan_base AS (
    SELECT
      s.id,
      s.pharmacy_id,
      s.date_scan,
      s.date_peremption,
      s.is_manual
    FROM public.scans AS s
  ),
  active_window AS (
    SELECT sb.id
    FROM scan_base AS sb
    WHERE sb.date_peremption >= (CURRENT_DATE - INTERVAL '3 months')
      AND sb.date_peremption < (
        date_trunc('month', CURRENT_DATE) + INTERVAL '15 months'
      )
  ),
  kpi AS (
    SELECT
      (SELECT COUNT(p.id)::integer FROM public.pharmacies AS p) AS pharmacies_total,
      (
        SELECT COUNT(DISTINCT sb.pharmacy_id)::integer
        FROM scan_base AS sb
        WHERE sb.date_scan >= NOW() - INTERVAL '7 days'
      ) AS pharmacies_active_7d,
      (
        SELECT COUNT(sb.id)::integer
        FROM scan_base AS sb
        WHERE sb.date_scan >= NOW() - INTERVAL '7 days'
      ) AS scans_7d,
      (SELECT COUNT(aw.id)::integer FROM active_window AS aw) AS active_lines,
      (
        SELECT COALESCE(
          ROUND(
            (SELECT COUNT(aw.id)::numeric FROM active_window AS aw)
              / NULLIF((SELECT COUNT(p.id) FROM public.pharmacies AS p), 0),
            1
          ),
          0
        )
      ) AS active_lines_avg_per_pharmacy,
      (
        SELECT COUNT(sb.id)::integer
        FROM scan_base AS sb
        WHERE sb.is_manual IS TRUE
      ) AS manual_entries,
      (SELECT COUNT(sb.id)::integer FROM scan_base AS sb) AS scans_total,
      (
        SELECT ROUND(
          100.0 * COUNT(sb.id) FILTER (WHERE sb.is_manual IS TRUE)
            / NULLIF(COUNT(sb.id), 0),
          1
        )
        FROM scan_base AS sb
      ) AS manual_rate_pct,
      (
        SELECT MIN(sb.date_peremption)::text
        FROM scan_base AS sb
      ) AS oldest_expiry_date,
      (
        SELECT MIN(sb.date_scan)
        FROM scan_base AS sb
      ) AS oldest_scan_at,
      (SELECT COUNT(p.id)::integer FROM public.pharmacies AS p) AS pharmacies_rows,
      (SELECT COUNT(u.id)::integer FROM public.users AS u) AS users_rows,
      (
        SELECT COUNT(z.id)::integer FROM public.zones_stockage AS z
      ) AS zones_rows,
      (SELECT COUNT(sb.id)::integer FROM scan_base AS sb) AS scans_rows
  ),
  contact AS (
    SELECT DISTINCT ON (u.pharmacy_id)
      u.pharmacy_id,
      u.email AS contact_email
    FROM public.users AS u
    ORDER BY
      u.pharmacy_id,
      CASE WHEN lower(u.role) = 'admin' THEN 0 ELSE 1 END,
      u.created_at ASC
  ),
  activity AS (
    SELECT
      sb.pharmacy_id,
      MAX(sb.date_scan) AS last_activity_at,
      COUNT(sb.id) FILTER (
        WHERE sb.date_scan >= NOW() - INTERVAL '7 days'
      )::integer AS scans_7d,
      COUNT(sb.id) FILTER (
        WHERE sb.date_scan >= NOW() - INTERVAL '30 days'
      )::integer AS scans_30d
    FROM scan_base AS sb
    GROUP BY sb.pharmacy_id
  ),
  inventory AS (
    SELECT
      sb.pharmacy_id,
      COUNT(sb.id) FILTER (
        WHERE sb.date_peremption >= (CURRENT_DATE - INTERVAL '3 months')
          AND sb.date_peremption < (
            date_trunc('month', CURRENT_DATE) + INTERVAL '15 months'
          )
      )::integer AS active_lines,
      COUNT(sb.id) FILTER (
        WHERE sb.date_peremption >= CURRENT_DATE
          AND sb.date_peremption < (CURRENT_DATE + INTERVAL '90 days')
      )::integer AS due_90d
    FROM scan_base AS sb
    GROUP BY sb.pharmacy_id
  ),
  pharmacy_rows AS (
    SELECT
      p.id,
      p.nom,
      p.code_client,
      p.status,
      p.created_at,
      p.trial_ends_at,
      c.contact_email,
      a.last_activity_at,
      COALESCE(a.scans_7d, 0)::integer AS scans_7d,
      COALESCE(a.scans_30d, 0)::integer AS scans_30d,
      COALESCE(i.active_lines, 0)::integer AS active_lines,
      COALESCE(i.due_90d, 0)::integer AS due_90d
    FROM public.pharmacies AS p
    LEFT JOIN contact AS c ON c.pharmacy_id = p.id
    LEFT JOIN activity AS a ON a.pharmacy_id = p.id
    LEFT JOIN inventory AS i ON i.pharmacy_id = p.id
  )
  SELECT jsonb_build_object(
    'kpis',
    jsonb_build_object(
      'pharmacies_active_7d', k.pharmacies_active_7d,
      'pharmacies_total', k.pharmacies_total,
      'scans_7d', k.scans_7d,
      'active_lines', k.active_lines,
      'active_lines_avg_per_pharmacy', k.active_lines_avg_per_pharmacy,
      'manual_entries', k.manual_entries,
      'scans_total', k.scans_total,
      'manual_rate_pct', k.manual_rate_pct
    ),
    'pharmacies',
    COALESCE(
      (
        SELECT jsonb_agg(
          jsonb_build_object(
            'id', pr.id,
            'nom', pr.nom,
            'code_client', pr.code_client,
            'contact_email', pr.contact_email,
            'status', pr.status,
            'created_at', pr.created_at,
            'trial_ends_at', pr.trial_ends_at,
            'last_activity_at', pr.last_activity_at,
            'scans_7d', pr.scans_7d,
            'scans_30d', pr.scans_30d,
            'active_lines', pr.active_lines,
            'due_90d', pr.due_90d
          )
          ORDER BY pr.created_at DESC
        )
        FROM pharmacy_rows AS pr
      ),
      '[]'::jsonb
    ),
    'health',
    jsonb_build_object(
      'oldest_expiry_date', k.oldest_expiry_date,
      'oldest_scan_at', k.oldest_scan_at,
      'table_counts',
      jsonb_build_object(
        'pharmacies', k.pharmacies_rows,
        'users', k.users_rows,
        'zones_stockage', k.zones_rows,
        'scans', k.scans_rows
      )
    )
  )
  FROM kpi AS k;
$body$;

REVOKE ALL ON FUNCTION public.admin_dashboard_snapshot() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_dashboard_snapshot() TO expiry_runtime;

DO $m019_grant_migrator$
BEGIN
  IF current_user IS DISTINCT FROM session_user
     AND current_user IS DISTINCT FROM 'expiry_dashboard_owner' THEN
    RAISE EXCEPTION
      'F09-M019 grant_migrator: unexpected current_user=%',
      current_user;
  END IF;

  EXECUTE format(
    'GRANT EXECUTE ON FUNCTION public.admin_dashboard_snapshot() TO %I',
    session_user
  );
END
$m019_grant_migrator$;

COMMENT ON FUNCTION public.admin_dashboard_snapshot() IS
  'F09-M019 admin platform dashboard snapshot (kpis + pharmacies + health); SECURITY DEFINER owned by expiry_dashboard_owner';

RESET ROLE;

-- ---------------------------------------------------------------------------
-- Phase 3 — Révoquer CREATE temporaire
-- ---------------------------------------------------------------------------
DO $m019_close$
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M019 close: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  REVOKE CREATE ON SCHEMA public FROM expiry_dashboard_owner;
END
$m019_close$;

-- ---------------------------------------------------------------------------
-- Phase 4 — Post-conditions
-- ---------------------------------------------------------------------------
DO $m019_post$
DECLARE
  v_oid oid;
  v_owner name;
  v_prosecdef boolean;
  v_provolatile "char";
  v_config text[];
  v_runtime_oid oid;
  v_app_oid oid;
  v_dashboard_oid oid;
  v_has_public boolean;
  v_has_runtime boolean;
  v_has_app boolean;
  v_has_migrator boolean;
  v_acl_bad text;
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M019 post: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  v_oid := pg_catalog.to_regprocedure('public.admin_dashboard_snapshot()');
  IF v_oid IS NULL THEN
    RAISE EXCEPTION 'F09-M019 post: public.admin_dashboard_snapshot() missing';
  END IF;

  SELECT r.rolname, p.prosecdef, p.provolatile, p.proconfig
  INTO v_owner, v_prosecdef, v_provolatile, v_config
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
  WHERE p.oid = v_oid;

  IF v_owner IS DISTINCT FROM 'expiry_dashboard_owner' THEN
    RAISE EXCEPTION
      'F09-M019 post: owner is %, expected expiry_dashboard_owner',
      v_owner;
  END IF;

  IF v_prosecdef IS NOT TRUE THEN
    RAISE EXCEPTION 'F09-M019 post: admin_dashboard_snapshot is not SECURITY DEFINER';
  END IF;

  IF v_provolatile IS DISTINCT FROM 's' THEN
    RAISE EXCEPTION
      'F09-M019 post: admin_dashboard_snapshot provolatile=%, expected STABLE (s)',
      v_provolatile;
  END IF;

  IF v_config IS NULL
     OR NOT ('search_path=pg_catalog' = ANY (v_config))
  THEN
    RAISE EXCEPTION
      'F09-M019 post: expected {search_path=pg_catalog}, got %',
      v_config;
  END IF;

  SELECT oid INTO v_runtime_oid FROM pg_catalog.pg_roles WHERE rolname = 'expiry_runtime';
  SELECT oid INTO v_app_oid FROM pg_catalog.pg_roles WHERE rolname = 'expiry_app';
  SELECT oid INTO v_dashboard_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = 'expiry_dashboard_owner';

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
  CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
  WHERE p.oid = v_oid;

  IF v_has_public IS TRUE THEN
    RAISE EXCEPTION 'F09-M019 post: would imply PUBLIC EXECUTE on admin_dashboard_snapshot';
  END IF;

  IF v_has_runtime IS NOT TRUE THEN
    RAISE EXCEPTION 'F09-M019 post: expiry_runtime lacks EXECUTE on admin_dashboard_snapshot';
  END IF;

  IF v_has_app IS TRUE THEN
    RAISE EXCEPTION 'F09-M019 post: expiry_app must not have EXECUTE on admin_dashboard_snapshot';
  END IF;

  IF v_has_migrator IS NOT TRUE THEN
    RAISE EXCEPTION
      'F09-M019 post: session_user lacks EXECUTE on admin_dashboard_snapshot';
  END IF;

  -- expiry_runtime : aucun SELECT table dashboard explicite ajouté ici
  SELECT string_agg(format('%s:%s', c.relname, x.privilege_type), ', ' ORDER BY 1)
  INTO v_acl_bad
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl, '{}'::aclitem[])) x
  WHERE n.nspname = 'public'
    AND c.relkind = 'r'
    AND c.relname = ANY (ARRAY['pharmacies', 'users', 'scans', 'zones_stockage'])
    AND x.grantee = v_runtime_oid;

  IF v_acl_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'F09-M019 post: expiry_runtime has unexpected explicit table privilege(s): %',
      v_acl_bad;
  END IF;

  -- CREATE schema révoqué
  IF has_schema_privilege('expiry_dashboard_owner', 'public', 'CREATE') THEN
    RAISE EXCEPTION
      'F09-M019 post: expiry_dashboard_owner still has CREATE on schema public';
  END IF;

  -- Pas de SELECT password_hash / reset pour dashboard_owner (contrat M018 conservé)
  IF has_column_privilege(
       'expiry_dashboard_owner', 'public.users', 'password_hash', 'SELECT'
     )
     OR has_column_privilege(
          'expiry_dashboard_owner', 'public.users', 'reset_token', 'SELECT'
        )
     OR has_column_privilege(
          'expiry_dashboard_owner', 'public.users', 'reset_token_expires', 'SELECT'
        )
  THEN
    RAISE EXCEPTION
      'F09-M019 post: expiry_dashboard_owner must not SELECT password_hash/reset columns';
  END IF;
END
$m019_post$;
