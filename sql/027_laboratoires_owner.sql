-- M027 — Fondation expiry_laboratoires_owner (SELECT/INSERT minimal tables M026).
-- Fail-closed. Pas de CASCADE. Pas de transfert OWNER tables.
-- Pas de bascule DATABASE_URL. Pas de DEFINER (→ M028).
--
-- Dépendances dures : M014 (expiry_runtime / expiry_app), M026 (tables laboratoires).
-- Exécution : login migration (session_user), une seule transaction Neon HTTP.
-- PostgreSQL ≥ 16.
-- Crée le rôle NOLOGIN (absent de M014) si conforme ; refuse toute config divergente.
--
-- MEMBERSHIP (contrat aligné M014 / M016 / M018, adapté Neon) :
--   - seul membre autorisé : session_user ;
--   - forme A (opérationnelle, obligatoire) :
--       SET TRUE / INHERIT FALSE / ADMIN FALSE ; grantor = session_user ;
--   - forme B (bootstrap PG16+/Neon, optionnelle) :
--       SET FALSE / INHERIT FALSE / ADMIN TRUE ; grantor = cloud_admin ;
--   - A seul ou A+B acceptés ; B seul → GRANT A ; rien → GRANT A ;
--   - toute autre combinaison d’options ou grantor inattendu → abort (pas de repair) ;
--   - au plus une ligne A et au plus une ligne B pour session_user ;
--   - jamais de REVOKE du bootstrap (REVOKE … GRANTED BY cloud_admin interdit /
--     impossible pour neondb_owner) ; aucun REVOKE membership dans M027.
--
-- NON-REJEU : après un succès, M027 n’est PAS rejouable. Les ACL SELECT/INSERT
-- déjà présentes sur l’owner font échouer la phase préexistante (fail-closed,
-- aucune réparation silencieuse). Un état partiellement appliqué doit aussi
-- interrompre le runner. Toute reprise exige un audit manuel de l’état réel
-- (pg_roles / pg_auth_members / has_table_privilege) avant intervention.

-- ---------------------------------------------------------------------------
-- Phase 0 — Guards
-- ---------------------------------------------------------------------------
DO $m027_guard$
DECLARE
  v_num integer := current_setting('server_version_num')::integer;
BEGIN
  IF v_num < 160000 THEN
    RAISE EXCEPTION
      'M027 requires PostgreSQL 16+ (role GRANT WITH INHERIT/SET/ADMIN). Got server_version_num=%',
      v_num;
  END IF;

  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'M027: current_user (%) <> session_user (%); refuse SET ROLE before laboratoires owner foundation',
      current_user,
      session_user;
  END IF;
END
$m027_guard$;

-- ---------------------------------------------------------------------------
-- Phase 1 — Prérequis peers + tables M026 ; CREATE ROLE si absent
-- ---------------------------------------------------------------------------
DO $m027_prereq$
DECLARE
  v_role pg_catalog.pg_roles%ROWTYPE;
  v_rel text;
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'M027 prereq: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  SELECT * INTO v_role FROM pg_catalog.pg_roles WHERE rolname = 'expiry_app';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'M027: role expiry_app is missing (M014 prerequisite)';
  END IF;

  SELECT * INTO v_role FROM pg_catalog.pg_roles WHERE rolname = 'expiry_runtime';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'M027: role expiry_runtime is missing (M014 prerequisite)';
  END IF;

  FOREACH v_rel IN ARRAY ARRAY[
    'laboratoires_ref',
    'laboratoires_aliases',
    'laboratoires_medicaments',
    'laboratoires_parapharma'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relname = v_rel
        AND c.relkind = 'r'
    ) THEN
      RAISE EXCEPTION 'M027: table public.% missing (M026 prerequisite)', v_rel;
    END IF;
  END LOOP;

  SELECT * INTO v_role
  FROM pg_catalog.pg_roles
  WHERE rolname = 'expiry_laboratoires_owner';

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
        'M027: role expiry_laboratoires_owner exists with unexpected attributes (login=%, inherit=%, super=%, bypassrls=%, createdb=%, createrole=%); refusing silent repair',
        v_role.rolcanlogin,
        v_role.rolinherit,
        v_role.rolsuper,
        v_role.rolbypassrls,
        v_role.rolcreatedb,
        v_role.rolcreaterole;
    END IF;
  ELSE
    CREATE ROLE expiry_laboratoires_owner
      NOLOGIN
      NOINHERIT
      NOSUPERUSER
      NOBYPASSRLS
      NOCREATEDB
      NOCREATEROLE;
  END IF;
END
$m027_prereq$;

COMMENT ON ROLE expiry_laboratoires_owner IS
  'M027 owner of admin laboratoires SECURITY DEFINER helpers; NOLOGIN; no table ownership transfer';

-- ---------------------------------------------------------------------------
-- Phase 2 — Membership migrateur → SET ROLE laboratoires_owner
-- Contrat A+B Neon : A (grantor session_user) obligatoire ; B (grantor cloud_admin)
-- optionnel exact ; pas de REVOKE.
-- ---------------------------------------------------------------------------
DO $m027_mem$
DECLARE
  v_session_name text := session_user::text;
  v_has_operational boolean;
  v_has_disallowed boolean;
  v_count_operational integer;
  v_count_bootstrap integer;
  v_row_count integer;
  v_total_members integer;
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'M027 mem: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  IF v_session_name IS NULL OR btrim(v_session_name) = '' THEN
    RAISE EXCEPTION 'M027 mem: session_user is empty/ambiguous; refusing';
  END IF;

  IF (
    SELECT count(*)::integer
    FROM pg_catalog.pg_roles
    WHERE rolname = v_session_name
  ) IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION
      'M027 mem: session_user=% does not resolve to exactly one pg_roles row',
      v_session_name;
  END IF;

  -- Toute ligne session_user hors (A grantor=session_user) et
  -- (B grantor=cloud_admin) est interdite ; aucune n'est ignorée.
  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles gr ON gr.oid = m.roleid
    JOIN pg_catalog.pg_roles mem ON mem.oid = m.member
    JOIN pg_catalog.pg_roles g ON g.oid = m.grantor
    WHERE gr.rolname = 'expiry_laboratoires_owner'
      AND mem.rolname = v_session_name
      AND NOT (
        (m.set_option IS TRUE
         AND m.inherit_option IS FALSE
         AND m.admin_option IS FALSE
         AND g.rolname IS NOT DISTINCT FROM v_session_name)
        OR
        (m.set_option IS FALSE
         AND m.inherit_option IS FALSE
         AND m.admin_option IS TRUE
         AND g.rolname IS NOT DISTINCT FROM 'cloud_admin')
      )
  ) INTO v_has_disallowed;

  IF v_has_disallowed THEN
    RAISE EXCEPTION
      'M027: membership expiry_laboratoires_owner → % has a pg_auth_members row outside allowed (operational SET TRUE/INHERIT FALSE/ADMIN FALSE grantor=session_user or bootstrap SET FALSE/INHERIT FALSE/ADMIN TRUE grantor=cloud_admin); refusing silent repair',
      v_session_name;
  END IF;

  SELECT count(*)::integer
  INTO v_count_operational
  FROM pg_catalog.pg_auth_members m
  JOIN pg_catalog.pg_roles gr ON gr.oid = m.roleid
  JOIN pg_catalog.pg_roles mem ON mem.oid = m.member
  JOIN pg_catalog.pg_roles g ON g.oid = m.grantor
  WHERE gr.rolname = 'expiry_laboratoires_owner'
    AND mem.rolname = v_session_name
    AND m.set_option IS TRUE
    AND m.inherit_option IS FALSE
    AND m.admin_option IS FALSE
    AND g.rolname IS NOT DISTINCT FROM v_session_name;

  SELECT count(*)::integer
  INTO v_count_bootstrap
  FROM pg_catalog.pg_auth_members m
  JOIN pg_catalog.pg_roles gr ON gr.oid = m.roleid
  JOIN pg_catalog.pg_roles mem ON mem.oid = m.member
  JOIN pg_catalog.pg_roles g ON g.oid = m.grantor
  WHERE gr.rolname = 'expiry_laboratoires_owner'
    AND mem.rolname = v_session_name
    AND m.set_option IS FALSE
    AND m.inherit_option IS FALSE
    AND m.admin_option IS TRUE
    AND g.rolname IS NOT DISTINCT FROM 'cloud_admin';

  IF v_count_operational > 1 THEN
    RAISE EXCEPTION
      'M027: session_user=% has % operational membership row(s) on expiry_laboratoires_owner (expected 0 or 1); refusing duplicate/unexpected grantor rows',
      v_session_name,
      v_count_operational;
  END IF;

  IF v_count_bootstrap > 1 THEN
    RAISE EXCEPTION
      'M027: session_user=% has % bootstrap membership row(s) on expiry_laboratoires_owner (expected 0 or 1); refusing duplicate/unexpected grantor rows',
      v_session_name,
      v_count_bootstrap;
  END IF;

  SELECT count(*)::integer
  INTO v_row_count
  FROM pg_catalog.pg_auth_members m
  JOIN pg_catalog.pg_roles gr ON gr.oid = m.roleid
  JOIN pg_catalog.pg_roles mem ON mem.oid = m.member
  WHERE gr.rolname = 'expiry_laboratoires_owner'
    AND mem.rolname = v_session_name;

  SELECT count(*)::integer
  INTO v_total_members
  FROM pg_catalog.pg_auth_members m
  JOIN pg_catalog.pg_roles gr ON gr.oid = m.roleid
  WHERE gr.rolname = 'expiry_laboratoires_owner';

  IF v_total_members > v_row_count THEN
    RAISE EXCEPTION
      'M027: expiry_laboratoires_owner has unexpected member(s) besides session_user=%; refusing silent repair',
      v_session_name;
  END IF;

  v_has_operational := (v_count_operational IS NOT DISTINCT FROM 1);

  -- Aucune ligne A, ou uniquement bootstrap B : ajouter A. Jamais de REVOKE B.
  IF NOT v_has_operational THEN
    EXECUTE format(
      'GRANT %I TO %I WITH INHERIT FALSE, SET TRUE, ADMIN FALSE',
      'expiry_laboratoires_owner',
      v_session_name
    );
  END IF;

  -- Vérification post-GRANT : grantors A=session_user / B=cloud_admin toujours exigés.
  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles gr ON gr.oid = m.roleid
    JOIN pg_catalog.pg_roles mem ON mem.oid = m.member
    JOIN pg_catalog.pg_roles g ON g.oid = m.grantor
    WHERE gr.rolname = 'expiry_laboratoires_owner'
      AND mem.rolname = v_session_name
      AND NOT (
        (m.set_option IS TRUE
         AND m.inherit_option IS FALSE
         AND m.admin_option IS FALSE
         AND g.rolname IS NOT DISTINCT FROM v_session_name)
        OR
        (m.set_option IS FALSE
         AND m.inherit_option IS FALSE
         AND m.admin_option IS TRUE
         AND g.rolname IS NOT DISTINCT FROM 'cloud_admin')
      )
  ) INTO v_has_disallowed;

  IF v_has_disallowed THEN
    RAISE EXCEPTION
      'M027: after GRANT, membership expiry_laboratoires_owner → % still has a row outside allowed (A grantor=session_user or B grantor=cloud_admin); refusing',
      v_session_name;
  END IF;

  SELECT count(*)::integer
  INTO v_count_operational
  FROM pg_catalog.pg_auth_members m
  JOIN pg_catalog.pg_roles gr ON gr.oid = m.roleid
  JOIN pg_catalog.pg_roles mem ON mem.oid = m.member
  JOIN pg_catalog.pg_roles g ON g.oid = m.grantor
  WHERE gr.rolname = 'expiry_laboratoires_owner'
    AND mem.rolname = v_session_name
    AND m.set_option IS TRUE
    AND m.inherit_option IS FALSE
    AND m.admin_option IS FALSE
    AND g.rolname IS NOT DISTINCT FROM v_session_name;

  SELECT count(*)::integer
  INTO v_count_bootstrap
  FROM pg_catalog.pg_auth_members m
  JOIN pg_catalog.pg_roles gr ON gr.oid = m.roleid
  JOIN pg_catalog.pg_roles mem ON mem.oid = m.member
  JOIN pg_catalog.pg_roles g ON g.oid = m.grantor
  WHERE gr.rolname = 'expiry_laboratoires_owner'
    AND mem.rolname = v_session_name
    AND m.set_option IS FALSE
    AND m.inherit_option IS FALSE
    AND m.admin_option IS TRUE
    AND g.rolname IS NOT DISTINCT FROM 'cloud_admin';

  SELECT count(*)::integer
  INTO v_row_count
  FROM pg_catalog.pg_auth_members m
  JOIN pg_catalog.pg_roles gr ON gr.oid = m.roleid
  JOIN pg_catalog.pg_roles mem ON mem.oid = m.member
  WHERE gr.rolname = 'expiry_laboratoires_owner'
    AND mem.rolname = v_session_name;

  SELECT count(*)::integer
  INTO v_total_members
  FROM pg_catalog.pg_auth_members m
  JOIN pg_catalog.pg_roles gr ON gr.oid = m.roleid
  WHERE gr.rolname = 'expiry_laboratoires_owner';

  IF v_count_operational IS DISTINCT FROM 1
     OR v_count_bootstrap > 1
     OR v_row_count IS DISTINCT FROM (v_count_operational + v_count_bootstrap)
     OR v_total_members IS DISTINCT FROM v_row_count
  THEN
    RAISE EXCEPTION
      'M027: after membership phase, expected exactly one operational row (grantor=session_user) for % plus at most one bootstrap row (grantor=cloud_admin) (operational=%, bootstrap=%, session_rows=%, total=%); refusing',
      v_session_name,
      v_count_operational,
      v_count_bootstrap,
      v_row_count,
      v_total_members;
  END IF;
END
$m027_mem$;

-- ---------------------------------------------------------------------------
-- Phase 3 — Memberships interdits (runtime / app / peers owners)
-- ---------------------------------------------------------------------------
DO $m027_forbid$
DECLARE
  v_peer_names text[] := ARRAY[
    'expiry_runtime',
    'expiry_app',
    'expiry_audit_owner',
    'expiry_cleanup_owner',
    'expiry_parapharma_owner',
    'expiry_identity_owner',
    'expiry_dashboard_owner'
  ];
  v_peer text;
  v_bad text;
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'M027 forbid: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  SELECT string_agg(r.rolname, ', ' ORDER BY r.rolname)
  INTO v_bad
  FROM pg_catalog.pg_auth_members m
  JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
  JOIN pg_catalog.pg_roles u ON u.oid = m.member
  WHERE u.rolname = 'expiry_laboratoires_owner'
    AND r.rolname = ANY (v_peer_names);

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'M027 forbidden membership: expiry_laboratoires_owner member of: %',
      v_bad;
  END IF;

  SELECT string_agg(u.rolname, ', ' ORDER BY u.rolname)
  INTO v_bad
  FROM pg_catalog.pg_auth_members m
  JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
  JOIN pg_catalog.pg_roles u ON u.oid = m.member
  WHERE r.rolname = 'expiry_laboratoires_owner'
    AND u.rolname = ANY (v_peer_names);

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'M027 forbidden membership: role(s) member of expiry_laboratoires_owner: %',
      v_bad;
  END IF;

  FOREACH v_peer IN ARRAY ARRAY['expiry_runtime', 'expiry_app'] LOOP
    IF EXISTS (
      SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
      JOIN pg_catalog.pg_roles u ON u.oid = m.member
      WHERE (u.rolname = 'expiry_laboratoires_owner' AND r.rolname = v_peer)
         OR (r.rolname = 'expiry_laboratoires_owner' AND u.rolname = v_peer)
    ) THEN
      RAISE EXCEPTION
        'M027 forbidden membership between expiry_laboratoires_owner and %',
        v_peer;
    END IF;
  END LOOP;

  IF pg_catalog.pg_has_role(
       'expiry_laboratoires_owner'::regrole,
       'neon_superuser'::regrole,
       'MEMBER'
     )
  THEN
    RAISE EXCEPTION
      'M027: expiry_laboratoires_owner must not be member of neon_superuser (direct or indirect)';
  END IF;
END
$m027_forbid$;

-- ---------------------------------------------------------------------------
-- Phase 4 — Refus ACL table / colonne préexistantes inattendues sur l’owner
-- ---------------------------------------------------------------------------
DO $m027_preexist$
DECLARE
  v_owner_oid oid;
  v_bad text;
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'M027 preexist: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  SELECT oid INTO v_owner_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = 'expiry_laboratoires_owner';

  SELECT string_agg(c.relname, ', ' ORDER BY c.relname)
  INTO v_bad
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl, '{}'::aclitem[])) x
  WHERE n.nspname = 'public'
    AND c.relkind = 'r'
    AND c.relname = ANY (
      ARRAY[
        'laboratoires_ref',
        'laboratoires_aliases',
        'laboratoires_medicaments',
        'laboratoires_parapharma'
      ]
    )
    AND x.grantee = v_owner_oid;

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'M027: expiry_laboratoires_owner already has explicit table privilege(s) on: %; refusing silent repair',
      v_bad;
  END IF;

  -- Fail-closed : privilèges de colonnes préexistants (attacl) — aucune réparation.
  SELECT string_agg(
           format('%s.%s', c.relname, a.attname),
           ', ' ORDER BY c.relname, a.attname
         )
  INTO v_bad
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
  CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) x
  WHERE n.nspname = 'public'
    AND c.relkind = 'r'
    AND c.relname = ANY (
      ARRAY[
        'laboratoires_ref',
        'laboratoires_aliases',
        'laboratoires_medicaments',
        'laboratoires_parapharma'
      ]
    )
    AND a.attnum > 0
    AND NOT a.attisdropped
    AND a.attacl IS NOT NULL
    AND x.grantee = v_owner_oid;

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'M027: expiry_laboratoires_owner already has explicit column privilege(s) on: %; refusing silent repair',
      v_bad;
  END IF;
END
$m027_preexist$;

-- ---------------------------------------------------------------------------
-- Phase 5 — USAGE schema + SELECT/INSERT tables Lot 1 uniquement
-- ---------------------------------------------------------------------------
GRANT USAGE ON SCHEMA public TO expiry_laboratoires_owner;

GRANT SELECT, INSERT ON TABLE public.laboratoires_ref TO expiry_laboratoires_owner;
GRANT SELECT, INSERT ON TABLE public.laboratoires_aliases TO expiry_laboratoires_owner;

-- ---------------------------------------------------------------------------
-- Phase 6 — Post-conditions
-- ---------------------------------------------------------------------------
DO $m027_post$
DECLARE
  v_role pg_catalog.pg_roles%ROWTYPE;
  v_owner_oid oid;
  v_runtime_oid oid;
  v_app_oid oid;
  v_session_name text := session_user::text;
  v_has_operational boolean;
  v_priv text;
  v_rel text;
  v_eff_bad text;
  v_acl_bad text;
  v_members_bad text;
  v_membership_bad text;
  v_session_row_count integer;
  v_total_row_count integer;
  v_count_operational integer;
  v_count_bootstrap integer;
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'M027 post: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  SELECT * INTO v_role
  FROM pg_catalog.pg_roles
  WHERE rolname = 'expiry_laboratoires_owner';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'M027 post: role expiry_laboratoires_owner missing';
  END IF;

  IF NOT (
    NOT v_role.rolcanlogin
    AND NOT v_role.rolinherit
    AND NOT v_role.rolsuper
    AND NOT v_role.rolbypassrls
    AND NOT v_role.rolcreatedb
    AND NOT v_role.rolcreaterole
  ) THEN
    RAISE EXCEPTION 'M027 post: expiry_laboratoires_owner unexpected attributes';
  END IF;

  v_owner_oid := v_role.oid;
  SELECT oid INTO v_runtime_oid FROM pg_catalog.pg_roles WHERE rolname = 'expiry_runtime';
  SELECT oid INTO v_app_oid FROM pg_catalog.pg_roles WHERE rolname = 'expiry_app';

  SELECT count(*)::integer
  INTO v_count_operational
  FROM pg_catalog.pg_auth_members m
  JOIN pg_catalog.pg_roles gr ON gr.oid = m.roleid
  JOIN pg_catalog.pg_roles mem ON mem.oid = m.member
  JOIN pg_catalog.pg_roles g ON g.oid = m.grantor
  WHERE gr.rolname = 'expiry_laboratoires_owner'
    AND mem.rolname = v_session_name
    AND m.set_option IS TRUE
    AND m.inherit_option IS FALSE
    AND m.admin_option IS FALSE
    AND g.rolname IS NOT DISTINCT FROM v_session_name;

  SELECT count(*)::integer
  INTO v_count_bootstrap
  FROM pg_catalog.pg_auth_members m
  JOIN pg_catalog.pg_roles gr ON gr.oid = m.roleid
  JOIN pg_catalog.pg_roles mem ON mem.oid = m.member
  JOIN pg_catalog.pg_roles g ON g.oid = m.grantor
  WHERE gr.rolname = 'expiry_laboratoires_owner'
    AND mem.rolname = v_session_name
    AND m.set_option IS FALSE
    AND m.inherit_option IS FALSE
    AND m.admin_option IS TRUE
    AND g.rolname IS NOT DISTINCT FROM 'cloud_admin';

  IF v_count_operational IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION
      'M027 post: session_user=% must have exactly one operational membership on expiry_laboratoires_owner (SET TRUE/INHERIT FALSE/ADMIN FALSE grantor=session_user; got %); refusing silent repair',
      v_session_name,
      v_count_operational;
  END IF;

  IF v_count_bootstrap > 1 THEN
    RAISE EXCEPTION
      'M027 post: session_user=% has % bootstrap membership row(s) on expiry_laboratoires_owner (expected 0 or 1 grantor=cloud_admin); refusing silent repair',
      v_session_name,
      v_count_bootstrap;
  END IF;

  v_has_operational := TRUE;

  -- Exclusivité des membres : seul session_user (migrateur) peut être membre.
  -- Aucune réparation : membership inattendue → abort explicite (pas de REVOKE).
  SELECT string_agg(u.rolname, ', ' ORDER BY u.rolname)
  INTO v_members_bad
  FROM pg_catalog.pg_auth_members m
  JOIN pg_catalog.pg_roles gr ON gr.oid = m.roleid
  JOIN pg_catalog.pg_roles u ON u.oid = m.member
  WHERE gr.rolname = 'expiry_laboratoires_owner'
    AND u.rolname IS DISTINCT FROM v_session_name;

  IF v_members_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'M027 post: unexpected member(s) of expiry_laboratoires_owner: % (only session_user=% allowed); refusing silent repair',
      v_members_bad,
      v_session_name;
  END IF;

  SELECT count(*)::integer
  INTO v_session_row_count
  FROM pg_catalog.pg_auth_members m
  JOIN pg_catalog.pg_roles gr ON gr.oid = m.roleid
  JOIN pg_catalog.pg_roles mem ON mem.oid = m.member
  WHERE gr.rolname = 'expiry_laboratoires_owner'
    AND mem.rolname = v_session_name;

  SELECT count(*)::integer
  INTO v_total_row_count
  FROM pg_catalog.pg_auth_members m
  JOIN pg_catalog.pg_roles gr ON gr.oid = m.roleid
  WHERE gr.rolname = 'expiry_laboratoires_owner';

  -- A seul (1) ou A+B (2) ; total = lignes session_user uniquement.
  IF v_session_row_count IS DISTINCT FROM (v_count_operational + v_count_bootstrap)
     OR v_total_row_count IS DISTINCT FROM v_session_row_count
     OR v_session_row_count < 1
     OR v_session_row_count > 2
  THEN
    RAISE EXCEPTION
      'M027 post: expiry_laboratoires_owner membership shape invalid for % (session_rows=%, total=%, operational=%, bootstrap=%); expected A or A+B only; refusing silent repair',
      v_session_name,
      v_session_row_count,
      v_total_row_count,
      v_count_operational,
      v_count_bootstrap;
  END IF;

  -- Options/grantors hors contrat A|B sur session_user (défense en profondeur).
  SELECT string_agg(
           format(
             'grantor=%s set=%s inherit=%s admin=%s',
             g.rolname,
             m.set_option::text,
             m.inherit_option::text,
             m.admin_option::text
           ),
           '; ' ORDER BY g.rolname, m.set_option DESC, m.admin_option DESC
         )
  INTO v_membership_bad
  FROM pg_catalog.pg_auth_members m
  JOIN pg_catalog.pg_roles gr ON gr.oid = m.roleid
  JOIN pg_catalog.pg_roles mem ON mem.oid = m.member
  JOIN pg_catalog.pg_roles g ON g.oid = m.grantor
  WHERE gr.rolname = 'expiry_laboratoires_owner'
    AND mem.rolname = v_session_name
    AND NOT (
      (m.set_option IS TRUE
       AND m.inherit_option IS FALSE
       AND m.admin_option IS FALSE
       AND g.rolname IS NOT DISTINCT FROM v_session_name)
      OR
      (m.set_option IS FALSE
       AND m.inherit_option IS FALSE
       AND m.admin_option IS TRUE
       AND g.rolname IS NOT DISTINCT FROM 'cloud_admin')
    );

  IF v_membership_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'M027 post: session_user=% has disallowed membership option(s)/grantor(s) on expiry_laboratoires_owner: %; refusing silent repair',
      v_session_name,
      v_membership_bad;
  END IF;

  IF NOT has_schema_privilege('expiry_laboratoires_owner', 'public', 'USAGE') THEN
    RAISE EXCEPTION 'M027 post: expiry_laboratoires_owner lacks USAGE on schema public';
  END IF;

  IF has_schema_privilege('expiry_laboratoires_owner', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'M027 post: expiry_laboratoires_owner must not have CREATE on schema public';
  END IF;

  FOREACH v_rel IN ARRAY ARRAY['laboratoires_ref', 'laboratoires_aliases'] LOOP
    FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT'] LOOP
      IF NOT pg_catalog.has_table_privilege(
        'expiry_laboratoires_owner',
        format('public.%I', v_rel),
        v_priv
      ) THEN
        RAISE EXCEPTION
          'M027 post: expiry_laboratoires_owner lacks % on public.%',
          v_priv,
          v_rel;
      END IF;
    END LOOP;

    FOREACH v_priv IN ARRAY ARRAY['UPDATE', 'DELETE', 'TRUNCATE'] LOOP
      IF pg_catalog.has_table_privilege(
        'expiry_laboratoires_owner',
        format('public.%I', v_rel),
        v_priv
      ) THEN
        RAISE EXCEPTION
          'M027 post: expiry_laboratoires_owner must not have % on public.%',
          v_priv,
          v_rel;
      END IF;
    END LOOP;
  END LOOP;

  -- Aucun privilege owner sur tables de liaison
  v_eff_bad := NULL;
  FOREACH v_rel IN ARRAY ARRAY['laboratoires_medicaments', 'laboratoires_parapharma'] LOOP
    FOREACH v_priv IN ARRAY ARRAY[
      'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'
    ] LOOP
      IF pg_catalog.has_table_privilege(
        'expiry_laboratoires_owner',
        format('public.%I', v_rel),
        v_priv
      ) THEN
        v_eff_bad := COALESCE(v_eff_bad || ', ', '') || v_rel || ':' || v_priv;
      END IF;
    END LOOP;
  END LOOP;

  IF v_eff_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'M027 post: expiry_laboratoires_owner has privilege(s) on link tables: %',
      v_eff_bad;
  END IF;

  -- Runtime / app : toujours aucun privilege table M026 (contrat M026 + M027)
  v_acl_bad := NULL;
  FOREACH v_rel IN ARRAY ARRAY[
    'laboratoires_ref',
    'laboratoires_aliases',
    'laboratoires_medicaments',
    'laboratoires_parapharma'
  ] LOOP
    FOREACH v_priv IN ARRAY ARRAY[
      'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'
    ] LOOP
      IF pg_catalog.has_table_privilege('expiry_runtime', format('public.%I', v_rel), v_priv)
         OR pg_catalog.has_table_privilege('expiry_app', format('public.%I', v_rel), v_priv)
      THEN
        v_acl_bad := COALESCE(v_acl_bad || ', ', '') || v_rel || ':' || v_priv;
      END IF;
    END LOOP;
  END LOOP;

  IF v_acl_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'M027 post: expiry_runtime/expiry_app have table privilege(s) on M026: %',
      v_acl_bad;
  END IF;

  -- Pas de transfert OWNER vers laboratoires_owner
  FOREACH v_rel IN ARRAY ARRAY[
    'laboratoires_ref',
    'laboratoires_aliases',
    'laboratoires_medicaments',
    'laboratoires_parapharma'
  ] LOOP
    IF EXISTS (
      SELECT 1
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relname = v_rel
        AND c.relkind = 'r'
        AND c.relowner = v_owner_oid
    ) THEN
      RAISE EXCEPTION
        'M027 post: public.% must not be owned by expiry_laboratoires_owner',
        v_rel;
    END IF;
  END LOOP;
END
$m027_post$;
