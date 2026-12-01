-- F09-M020 — try_create_parapharma_ref → SECURITY DEFINER (expiry_parapharma_owner).
-- Fail-closed. Pas de CASCADE. Pas de transfert OWNER tables.
-- Pas de bascule DATABASE_URL. Pas de dépendance à app.pharmacy_id.
--
-- Dépendances dures : sql/010_parapharma_ref_quota.sql, sql/014_roles_foundation.sql.
-- Exécution : login migration (session_user), une seule transaction Neon HTTP.
-- PostgreSQL ≥ 16.
-- Rejeu : refusé si déjà DEFINER owned by expiry_parapharma_owner.
--
-- Ownership (fonction existante) : CREATE OR REPLACE sous migrateur puis
-- ALTER FUNCTION … OWNER TO (mécanisme M015 deny_*), pas CREATE initial sous SET ROLE (M019).

-- ---------------------------------------------------------------------------
-- Phase 0 — Guards
-- ---------------------------------------------------------------------------
DO $m020_guard$
DECLARE
  v_num integer := current_setting('server_version_num')::integer;
  v_role pg_catalog.pg_roles%ROWTYPE;
  v_session_oid oid;
  v_has_operational boolean;
  v_oid oid;
  v_owner name;
  v_prosecdef boolean;
  v_nargs integer;
  v_rel name;
  v_col text;
BEGIN
  IF v_num < 160000 THEN
    RAISE EXCEPTION
      'F09-M020 requires PostgreSQL 16+. Got server_version_num=%',
      v_num;
  END IF;

  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M020: current_user (%) <> session_user (%); refuse SET ROLE before migration',
      current_user,
      session_user;
  END IF;

  SELECT oid INTO v_session_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = session_user::text;

  IF v_session_oid IS NULL THEN
    RAISE EXCEPTION 'F09-M020: session_user=% not found in pg_roles', session_user;
  END IF;

  SELECT * INTO v_role
  FROM pg_catalog.pg_roles
  WHERE rolname = 'expiry_parapharma_owner';

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'F09-M020: role expiry_parapharma_owner missing; sql/014_roles_foundation.sql is a hard prerequisite';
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
      'F09-M020: expiry_parapharma_owner unexpected attributes (login=%, inherit=%, super=%, bypassrls=%, createdb=%, createrole=%); refusing',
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
    WHERE m.roleid = v_role.oid
      AND m.member = v_session_oid
      AND m.set_option IS TRUE
      AND m.inherit_option IS FALSE
      AND m.admin_option IS FALSE
  ) INTO v_has_operational;

  IF NOT v_has_operational THEN
    RAISE EXCEPTION
      'F09-M020: session_user=% lacks operational SET on expiry_parapharma_owner (M014 prerequisite)',
      session_user;
  END IF;

  SELECT * INTO v_role FROM pg_catalog.pg_roles WHERE rolname = 'expiry_runtime';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'F09-M020: role expiry_runtime missing (M014 prerequisite)';
  END IF;

  SELECT * INTO v_role FROM pg_catalog.pg_roles WHERE rolname = 'expiry_app';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'F09-M020: role expiry_app missing (M014/M001 prerequisite)';
  END IF;

  -- Tables requises
  FOREACH v_rel IN ARRAY ARRAY[
    'pharmacies',
    'users',
    'parapharma_ref',
    'parapharma_ref_creations'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relname = v_rel
        AND c.relkind = 'r'
    ) THEN
      RAISE EXCEPTION 'F09-M020: table public.% missing (010/M001 prerequisite)', v_rel;
    END IF;
  END LOOP;

  -- Colonnes requises (corps 010 + grants least-privilege)
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'pharmacies' AND column_name = 'id'
  ) THEN
    RAISE EXCEPTION 'F09-M020: public.pharmacies.id missing';
  END IF;

  FOREACH v_col IN ARRAY ARRAY['id', 'pharmacy_id'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'users' AND column_name = v_col
    ) THEN
      RAISE EXCEPTION 'F09-M020: public.users.% missing', v_col;
    END IF;
  END LOOP;

  FOREACH v_col IN ARRAY ARRAY['gtin', 'nom_produit'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'parapharma_ref' AND column_name = v_col
    ) THEN
      RAISE EXCEPTION 'F09-M020: public.parapharma_ref.% missing', v_col;
    END IF;
  END LOOP;

  FOREACH v_col IN ARRAY ARRAY['gtin', 'pharmacy_id', 'user_id', 'created_at'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'parapharma_ref_creations'
        AND column_name = v_col
    ) THEN
      RAISE EXCEPTION 'F09-M020: public.parapharma_ref_creations.% missing', v_col;
    END IF;
  END LOOP;

  -- Fonction existante, signature exacte (010)
  v_oid := pg_catalog.to_regprocedure(
    'public.try_create_parapharma_ref(text,text,uuid,uuid,integer)'
  );
  IF v_oid IS NULL THEN
    RAISE EXCEPTION
      'F09-M020: public.try_create_parapharma_ref(text,text,uuid,uuid,integer) missing; sql/010_parapharma_ref_quota.sql is a hard prerequisite';
  END IF;

  SELECT p.pronargs INTO v_nargs FROM pg_catalog.pg_proc p WHERE p.oid = v_oid;
  IF v_nargs IS DISTINCT FROM 5 THEN
    RAISE EXCEPTION
      'F09-M020: try_create_parapharma_ref nargs=%; expected 5',
      v_nargs;
  END IF;

  SELECT r.rolname, p.prosecdef
  INTO v_owner, v_prosecdef
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
  WHERE p.oid = v_oid;

  -- Rejeu / état partiel : fail-closed, aucune réparation silencieuse
  IF v_prosecdef IS TRUE AND v_owner = 'expiry_parapharma_owner' THEN
    RAISE EXCEPTION
      'F09-M020: try_create_parapharma_ref already SECURITY DEFINER owned by expiry_parapharma_owner; refusing re-run / silent repair';
  END IF;

  IF v_prosecdef IS TRUE AND v_owner IS DISTINCT FROM 'expiry_parapharma_owner' THEN
    RAISE EXCEPTION
      'F09-M020: try_create_parapharma_ref is SECURITY DEFINER owned by %; unexpected state, refusing silent repair',
      v_owner;
  END IF;

  IF v_prosecdef IS NOT TRUE AND v_owner = 'expiry_parapharma_owner' THEN
    RAISE EXCEPTION
      'F09-M020: try_create_parapharma_ref owned by expiry_parapharma_owner but not SECURITY DEFINER; unexpected state, refusing silent repair';
  END IF;
END
$m020_guard$;

-- ---------------------------------------------------------------------------
-- Phase 1 — Privilèges table minimaux (pas de transfert OWNER)
-- ---------------------------------------------------------------------------
GRANT USAGE ON SCHEMA public TO expiry_parapharma_owner;

GRANT SELECT (id) ON TABLE public.pharmacies TO expiry_parapharma_owner;
GRANT SELECT (id, pharmacy_id) ON TABLE public.users TO expiry_parapharma_owner;
GRANT SELECT, INSERT ON TABLE public.parapharma_ref TO expiry_parapharma_owner;
GRANT SELECT, INSERT ON TABLE public.parapharma_ref_creations TO expiry_parapharma_owner;

-- ---------------------------------------------------------------------------
-- Phase 2 — Recreate DEFINER sous migrateur + transfert OWNER (pattern M015)
-- Corps métier = 010 (validations, lock, quota, INSERT, ON CONFLICT).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.try_create_parapharma_ref(
  p_gtin TEXT,
  p_nom_produit TEXT,
  p_pharmacy_id UUID,
  p_user_id UUID,
  p_monthly_limit INT DEFAULT 100
)
RETURNS TABLE (
  status TEXT,
  created BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_exists BOOLEAN;
  v_count INT;
  v_inserted_gtin TEXT;
  v_month_start TIMESTAMPTZ;
  v_month_end TIMESTAMPTZ;
  -- Namespace applicatif pour pg_advisory_xact_lock (évite collisions avec d'autres locks).
  c_lock_ns CONSTANT INT := 87201401;
BEGIN
  IF p_gtin IS NULL OR length(trim(p_gtin)) = 0 THEN
    RAISE EXCEPTION 'gtin obligatoire';
  END IF;
  IF p_nom_produit IS NULL OR length(trim(p_nom_produit)) = 0 THEN
    RAISE EXCEPTION 'nom_produit obligatoire';
  END IF;
  IF p_pharmacy_id IS NULL THEN
    RAISE EXCEPTION 'pharmacy_id obligatoire';
  END IF;
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'user_id obligatoire';
  END IF;
  IF p_monthly_limit IS NULL OR p_monthly_limit < 1 THEN
    RAISE EXCEPTION 'monthly_limit invalide';
  END IF;

  -- Identité (sans app.pharmacy_id : saveScan appelle en owner hors withPharmacy).
  IF NOT EXISTS (
    SELECT 1 FROM public.pharmacies WHERE id = p_pharmacy_id
  ) THEN
    RAISE EXCEPTION 'pharmacy_id inconnu';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM public.users
    WHERE id = p_user_id
      AND pharmacy_id = p_pharmacy_id
  ) THEN
    RAISE EXCEPTION 'user_id n''appartient pas à pharmacy_id';
  END IF;

  -- 1) Sérialise les créations d'une même pharmacie (transaction-scoped).
  --    Deux pharmacies différentes ne se bloquent pas entre elles.
  PERFORM pg_advisory_xact_lock(c_lock_ns, hashtext(p_pharmacy_id::text));

  -- 2) GTIN déjà présent (historique ou concurrent) → aucun quota.
  SELECT EXISTS (
    SELECT 1 FROM public.parapharma_ref WHERE gtin = p_gtin
  ) INTO v_exists;

  IF v_exists THEN
    status := 'already_exists';
    created := FALSE;
    RETURN NEXT;
    RETURN;
  END IF;

  -- 3) Bornes du mois calendaire Europe/Paris (stockage created_at en timestamptz UTC).
  v_month_start :=
    (date_trunc('month', timezone('Europe/Paris', now()))
      AT TIME ZONE 'Europe/Paris');
  v_month_end :=
    ((date_trunc('month', timezone('Europe/Paris', now())) + INTERVAL '1 month')
      AT TIME ZONE 'Europe/Paris');

  SELECT COUNT(*)::int INTO v_count
  FROM public.parapharma_ref_creations
  WHERE pharmacy_id = p_pharmacy_id
    AND created_at >= v_month_start
    AND created_at < v_month_end;

  IF v_count >= p_monthly_limit THEN
    status := 'quota_exceeded';
    created := FALSE;
    RETURN NEXT;
    RETURN;
  END IF;

  -- 4) Insertion globale ; conflit concurrent (autre pharmacie) → pas de quota.
  INSERT INTO public.parapharma_ref (gtin, nom_produit)
  VALUES (p_gtin, p_nom_produit)
  ON CONFLICT (gtin) DO NOTHING
  RETURNING gtin INTO v_inserted_gtin;

  IF v_inserted_gtin IS NULL THEN
    status := 'already_exists';
    created := FALSE;
    RETURN NEXT;
    RETURN;
  END IF;

  -- 5) Attribution ledger — même transaction que l'INSERT ref.
  --    Si cet INSERT échoue, toute la fonction rollback (pas de ref orpheline).
  INSERT INTO public.parapharma_ref_creations (gtin, pharmacy_id, user_id, created_at)
  VALUES (v_inserted_gtin, p_pharmacy_id, p_user_id, NOW());

  status := 'created';
  created := TRUE;
  RETURN NEXT;
  RETURN;
END;
$fn$;

DO $m020_owner$
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M020: refused ALTER FUNCTION OWNER under current_user=% (need session_user=%)',
      current_user,
      session_user;
  END IF;
END
$m020_owner$;

-- CREATE temporaire requis par PG pour ALTER FUNCTION … OWNER TO (non-superuser).
GRANT CREATE ON SCHEMA public TO expiry_parapharma_owner;

ALTER FUNCTION public.try_create_parapharma_ref(TEXT, TEXT, UUID, UUID, INT)
  OWNER TO expiry_parapharma_owner;

-- ---------------------------------------------------------------------------
-- Phase 3 — ACL EXECUTE sous propriétaire DEFINER
-- ---------------------------------------------------------------------------
SET LOCAL ROLE expiry_parapharma_owner;

REVOKE ALL ON FUNCTION public.try_create_parapharma_ref(TEXT, TEXT, UUID, UUID, INT)
  FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.try_create_parapharma_ref(TEXT, TEXT, UUID, UUID, INT)
  TO expiry_runtime;

DO $m020_grant_migrator$
BEGIN
  IF current_user IS DISTINCT FROM session_user
     AND current_user IS DISTINCT FROM 'expiry_parapharma_owner' THEN
    RAISE EXCEPTION
      'F09-M020 grant_migrator: unexpected current_user=%',
      current_user;
  END IF;

  EXECUTE format(
    'GRANT EXECUTE ON FUNCTION public.try_create_parapharma_ref(TEXT, TEXT, UUID, UUID, INT) TO %I',
    session_user
  );
END
$m020_grant_migrator$;

-- Défense en profondeur : expiry_app sans EXECUTE (sous propriétaire DEFINER)
REVOKE ALL ON FUNCTION public.try_create_parapharma_ref(TEXT, TEXT, UUID, UUID, INT)
  FROM expiry_app;

COMMENT ON FUNCTION public.try_create_parapharma_ref(TEXT, TEXT, UUID, UUID, INT) IS
  'F09-M020 SECURITY DEFINER owned by expiry_parapharma_owner; quota mensuel parapharma_ref + ledger; EXECUTE runtime/migrator only; no app.pharmacy_id';

RESET ROLE;

-- ---------------------------------------------------------------------------
-- Phase 3b — Révoquer CREATE temporaire (ownership déjà fixé)
-- ---------------------------------------------------------------------------
DO $m020_close$
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M020 close: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  REVOKE CREATE ON SCHEMA public FROM expiry_parapharma_owner;
END
$m020_close$;

-- ---------------------------------------------------------------------------
-- Phase 4 — Post-conditions
-- ---------------------------------------------------------------------------
DO $m020_post$
DECLARE
  v_oid oid;
  v_owner name;
  v_prosecdef boolean;
  v_provolatile "char";
  v_config text[];
  v_prosrc text;
  v_runtime_oid oid;
  v_app_oid oid;
  v_para_oid oid;
  v_session_oid oid;
  v_has_public boolean;
  v_has_runtime boolean;
  v_has_app boolean;
  v_has_migrator boolean;
  v_rel name;
  v_relowner name;
  v_acl_bad text;
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M020 post: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  IF has_schema_privilege('expiry_parapharma_owner', 'public', 'CREATE') THEN
    RAISE EXCEPTION
      'F09-M020 post: expiry_parapharma_owner still has CREATE on schema public';
  END IF;

  v_oid := pg_catalog.to_regprocedure(
    'public.try_create_parapharma_ref(text,text,uuid,uuid,integer)'
  );
  IF v_oid IS NULL THEN
    RAISE EXCEPTION
      'F09-M020 post: public.try_create_parapharma_ref(text,text,uuid,uuid,integer) missing';
  END IF;

  SELECT r.rolname, p.prosecdef, p.provolatile, p.proconfig, p.prosrc
  INTO v_owner, v_prosecdef, v_provolatile, v_config, v_prosrc
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
  WHERE p.oid = v_oid;

  IF v_owner IS DISTINCT FROM 'expiry_parapharma_owner' THEN
    RAISE EXCEPTION
      'F09-M020 post: owner is %, expected expiry_parapharma_owner',
      v_owner;
  END IF;

  IF v_prosecdef IS NOT TRUE THEN
    RAISE EXCEPTION 'F09-M020 post: try_create_parapharma_ref is not SECURITY DEFINER';
  END IF;

  IF v_provolatile IS DISTINCT FROM 'v' THEN
    RAISE EXCEPTION
      'F09-M020 post: try_create_parapharma_ref provolatile=%, expected VOLATILE (v)',
      v_provolatile;
  END IF;

  IF v_config IS NULL
     OR v_config IS DISTINCT FROM ARRAY['search_path=pg_catalog']::text[]
  THEN
    RAISE EXCEPTION
      'F09-M020 post: expected {search_path=pg_catalog}, got %',
      v_config;
  END IF;

  -- Dépendance runtime interdite (le commentaire historique 010 peut mentionner
  -- app.pharmacy_id sans l'utiliser).
  IF v_prosrc ~* 'current_setting\s*\(' THEN
    RAISE EXCEPTION
      'F09-M020 post: function body must not call current_setting (no app.pharmacy_id GUC)';
  END IF;

  SELECT oid INTO v_runtime_oid FROM pg_catalog.pg_roles WHERE rolname = 'expiry_runtime';
  SELECT oid INTO v_app_oid FROM pg_catalog.pg_roles WHERE rolname = 'expiry_app';
  SELECT oid INTO v_para_oid FROM pg_catalog.pg_roles WHERE rolname = 'expiry_parapharma_owner';
  SELECT oid INTO v_session_oid FROM pg_catalog.pg_roles WHERE rolname = session_user::text;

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
    RAISE EXCEPTION
      'F09-M020 post: would imply PUBLIC EXECUTE on try_create_parapharma_ref';
  END IF;

  IF v_has_runtime IS NOT TRUE THEN
    RAISE EXCEPTION
      'F09-M020 post: expiry_runtime lacks EXECUTE on try_create_parapharma_ref';
  END IF;

  IF v_has_app IS TRUE THEN
    RAISE EXCEPTION
      'F09-M020 post: expiry_app must not have EXECUTE on try_create_parapharma_ref';
  END IF;

  IF v_has_migrator IS NOT TRUE THEN
    RAISE EXCEPTION
      'F09-M020 post: session_user lacks EXECUTE on try_create_parapharma_ref';
  END IF;

  -- Pas de transfert OWNER tables
  FOREACH v_rel IN ARRAY ARRAY[
    'pharmacies',
    'users',
    'parapharma_ref',
    'parapharma_ref_creations'
  ] LOOP
    SELECT pg_catalog.pg_get_userbyid(c.relowner)
    INTO v_relowner
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = v_rel AND c.relkind = 'r';

    IF v_relowner = 'expiry_parapharma_owner' THEN
      RAISE EXCEPTION
        'F09-M020 post: public.% OWNER must not be expiry_parapharma_owner (no table ownership transfer)',
        v_rel;
    END IF;
  END LOOP;

  -- Privileges minimaux owner (effectifs)
  IF NOT has_schema_privilege('expiry_parapharma_owner', 'public', 'USAGE') THEN
    RAISE EXCEPTION 'F09-M020 post: expiry_parapharma_owner lacks USAGE on schema public';
  END IF;

  IF NOT has_column_privilege(
       'expiry_parapharma_owner', 'public.pharmacies', 'id', 'SELECT'
     )
  THEN
    RAISE EXCEPTION 'F09-M020 post: missing SELECT on public.pharmacies.id';
  END IF;

  IF NOT has_column_privilege(
       'expiry_parapharma_owner', 'public.users', 'id', 'SELECT'
     )
     OR NOT has_column_privilege(
          'expiry_parapharma_owner', 'public.users', 'pharmacy_id', 'SELECT'
        )
  THEN
    RAISE EXCEPTION
      'F09-M020 post: missing SELECT on public.users.id/pharmacy_id';
  END IF;

  IF NOT has_table_privilege('expiry_parapharma_owner', 'public.parapharma_ref', 'SELECT')
     OR NOT has_table_privilege('expiry_parapharma_owner', 'public.parapharma_ref', 'INSERT')
  THEN
    RAISE EXCEPTION
      'F09-M020 post: expiry_parapharma_owner lacks SELECT/INSERT on public.parapharma_ref';
  END IF;

  IF NOT has_table_privilege(
       'expiry_parapharma_owner', 'public.parapharma_ref_creations', 'SELECT'
     )
     OR NOT has_table_privilege(
          'expiry_parapharma_owner', 'public.parapharma_ref_creations', 'INSERT'
        )
  THEN
    RAISE EXCEPTION
      'F09-M020 post: expiry_parapharma_owner lacks SELECT/INSERT on public.parapharma_ref_creations';
  END IF;

  -- expiry_runtime : aucun privilege table explicite ajouté sur les 4 tables
  SELECT string_agg(format('%s:%s', c.relname, x.privilege_type), ', ' ORDER BY 1)
  INTO v_acl_bad
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl, '{}'::aclitem[])) x
  WHERE n.nspname = 'public'
    AND c.relkind = 'r'
    AND c.relname = ANY (
      ARRAY[
        'pharmacies',
        'users',
        'parapharma_ref',
        'parapharma_ref_creations'
      ]
    )
    AND x.grantee = v_runtime_oid;

  IF v_acl_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'F09-M020 post: expiry_runtime has unexpected explicit table privilege(s): %',
      v_acl_bad;
  END IF;

  -- expiry_app : pas de nouvel INSERT/UPDATE/DELETE explicite via ce lot
  -- (SELECT historique 010 toléré ; refuser écriture explicite)
  SELECT string_agg(format('%s:%s', c.relname, x.privilege_type), ', ' ORDER BY 1)
  INTO v_acl_bad
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl, '{}'::aclitem[])) x
  WHERE n.nspname = 'public'
    AND c.relkind = 'r'
    AND c.relname = ANY (ARRAY['parapharma_ref', 'parapharma_ref_creations'])
    AND x.grantee = v_app_oid
    AND x.privilege_type IN ('INSERT', 'UPDATE', 'DELETE');

  IF v_acl_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'F09-M020 post: expiry_app has unexpected write privilege(s): %',
      v_acl_bad;
  END IF;
END
$m020_post$;
