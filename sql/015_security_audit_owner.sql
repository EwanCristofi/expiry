-- F09-M015 — Transfert security_audit_logs → expiry_audit_owner + append DEFINER.
-- Fail-closed. Pas de CASCADE. Pas de modification de données historiques.
-- CREATE sur public : temporaire uniquement (REVOKE en fin de migration).
-- INSERT migrateur + policy tmp : conservés après M015 (clôture post Lot B).
--
-- Dépendances dures : sql/013_security_audit_logs.sql, sql/014_roles_foundation.sql.
-- Exécution : login migration (session_user), une seule transaction Neon HTTP.

-- ---------------------------------------------------------------------------
-- Phase A0 — Guards identité / M014 / ownership M013 / ACL / délégation CREATE
-- ---------------------------------------------------------------------------
DO $m015_guard$
DECLARE
  v_num integer := current_setting('server_version_num')::integer;
  v_role pg_catalog.pg_roles%ROWTYPE;
  v_table_owner name;
  v_deny_owner name;
  v_append_oid regprocedure;
  v_relrowsecurity boolean;
  v_relforcerowsecurity boolean;
  v_id_type text;
  v_relacl aclitem[];
  v_relowner oid;
  v_bad text;
  v_schema_owner name;
  v_nspowner oid;
  v_datdba oid;
  v_can_delegate boolean;
  v_session_oid oid;
  v_has_operational boolean;
  v_has_disallowed boolean;
  v_has_exact_runtime boolean;
  v_has_any_runtime boolean;
  owners text[] := ARRAY[
    'expiry_audit_owner',
    'expiry_cleanup_owner',
    'expiry_parapharma_owner',
    'expiry_dashboard_owner'
  ];
  a text;
  b text;
  bad_nsu text;
BEGIN
  IF v_num < 160000 THEN
    RAISE EXCEPTION
      'F09-M015 requires PostgreSQL 16+. Got server_version_num=%',
      v_num;
  END IF;

  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M015: current_user (%) <> session_user (%); refuse SET ROLE before migration',
      current_user,
      session_user;
  END IF;

  SELECT oid INTO v_session_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = session_user::text;

  IF v_session_oid IS NULL THEN
    RAISE EXCEPTION 'F09-M015: session_user=% not found in pg_roles', session_user;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'expiry_app') THEN
    RAISE EXCEPTION 'F09-M015: role expiry_app missing (M014/M001 prerequisite)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'expiry_runtime') THEN
    RAISE EXCEPTION 'F09-M015: role expiry_runtime missing (M014 prerequisite)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'expiry_audit_owner') THEN
    RAISE EXCEPTION 'F09-M015: role expiry_audit_owner missing (M014 prerequisite)';
  END IF;

  -- Attributs alignés M014
  SELECT * INTO v_role FROM pg_catalog.pg_roles WHERE rolname = 'expiry_app';
  IF NOT (
    NOT v_role.rolcanlogin
    AND NOT v_role.rolinherit
    AND NOT v_role.rolsuper
    AND NOT v_role.rolbypassrls
    AND NOT v_role.rolcreatedb
    AND NOT v_role.rolcreaterole
  ) THEN
    RAISE EXCEPTION
      'F09-M015: expiry_app unexpected attributes (login=%, inherit=%, super=%, bypassrls=%, createdb=%, createrole=%)',
      v_role.rolcanlogin, v_role.rolinherit, v_role.rolsuper, v_role.rolbypassrls, v_role.rolcreatedb, v_role.rolcreaterole;
  END IF;

  SELECT * INTO v_role FROM pg_catalog.pg_roles WHERE rolname = 'expiry_runtime';
  IF NOT (
    v_role.rolcanlogin
    AND NOT v_role.rolinherit
    AND NOT v_role.rolsuper
    AND NOT v_role.rolbypassrls
    AND NOT v_role.rolcreatedb
    AND NOT v_role.rolcreaterole
  ) THEN
    RAISE EXCEPTION
      'F09-M015: expiry_runtime unexpected attributes (login=%, inherit=%, super=%, bypassrls=%, createdb=%, createrole=%)',
      v_role.rolcanlogin, v_role.rolinherit, v_role.rolsuper, v_role.rolbypassrls, v_role.rolcreatedb, v_role.rolcreaterole;
  END IF;

  SELECT * INTO v_role FROM pg_catalog.pg_roles WHERE rolname = 'expiry_audit_owner';
  IF NOT (
    NOT v_role.rolcanlogin
    AND NOT v_role.rolinherit
    AND NOT v_role.rolsuper
    AND NOT v_role.rolbypassrls
    AND NOT v_role.rolcreatedb
    AND NOT v_role.rolcreaterole
  ) THEN
    RAISE EXCEPTION
      'F09-M015: expiry_audit_owner unexpected attributes (login=%, inherit=%, super=%, bypassrls=%, createdb=%, createrole=%)',
      v_role.rolcanlogin, v_role.rolinherit, v_role.rolsuper, v_role.rolbypassrls, v_role.rolcreatedb, v_role.rolcreaterole;
  END IF;

  -- Membership expiry_runtime ∈ expiry_app (direct, options exactes — logique M014 §4)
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
  ) INTO v_has_exact_runtime;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
    JOIN pg_catalog.pg_roles u ON u.oid = m.member
    WHERE r.rolname = 'expiry_app'
      AND u.rolname = 'expiry_runtime'
  ) INTO v_has_any_runtime;

  IF NOT v_has_exact_runtime THEN
    IF v_has_any_runtime THEN
      RAISE EXCEPTION
        'F09-M015: membership expiry_runtime ∈ expiry_app exists with non-target INHERIT/SET/ADMIN';
    END IF;
    RAISE EXCEPTION
      'F09-M015: membership expiry_runtime ∈ expiry_app missing (expected INHERIT FALSE, SET TRUE, ADMIN FALSE)';
  END IF;

  -- Membership migrateur → expiry_audit_owner (direct — logique M014 §5 : A/B only + opérationnel requis)
  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles gr ON gr.oid = m.roleid
    JOIN pg_catalog.pg_roles mem ON mem.oid = m.member
    WHERE gr.rolname = 'expiry_audit_owner'
      AND mem.rolname = session_user::text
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
      'F09-M015: membership expiry_audit_owner → % has a pg_auth_members row outside allowed (operational SET TRUE/INHERIT FALSE/ADMIN FALSE or bootstrap SET FALSE/INHERIT FALSE/ADMIN TRUE)',
      session_user;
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
      'F09-M015: session_user=% lacks operational SET (INHERIT FALSE, ADMIN FALSE) on expiry_audit_owner',
      session_user;
  END IF;

  -- Memberships interdits (direct — logique M014 §6)
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
    JOIN pg_catalog.pg_roles u ON u.oid = m.member
    WHERE u.rolname = 'expiry_runtime'
      AND r.rolname = ANY (owners)
  ) THEN
    RAISE EXCEPTION
      'F09-M015 forbidden membership: expiry_runtime member of an owner role';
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
      'F09-M015 forbidden membership: expiry_app member of an owner role';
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
          'F09-M015 forbidden membership between owner roles: % ∈ %',
          b,
          a;
      END IF;
    END LOOP;
  END LOOP;

  -- neon_superuser : membership directe ou transitive (pg_has_role MEMBER — logique M014 §7)
  SELECT string_agg(r.rolname, ', ' ORDER BY r.rolname)
  INTO bad_nsu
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

  IF bad_nsu IS NOT NULL THEN
    RAISE EXCEPTION
      'F09-M015: role(s) must not be member of neon_superuser (direct or indirect): %',
      bad_nsu;
  END IF;

  -- Table M013
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'security_audit_logs'
      AND c.relkind = 'r'
  ) THEN
    RAISE EXCEPTION 'F09-M015: table public.security_audit_logs missing (M013 prerequisite)';
  END IF;

  SELECT pg_catalog.pg_get_userbyid(c.relowner), c.relowner, c.relacl,
         c.relrowsecurity, c.relforcerowsecurity
  INTO v_table_owner, v_relowner, v_relacl, v_relrowsecurity, v_relforcerowsecurity
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'security_audit_logs';

  IF v_table_owner = 'expiry_audit_owner' THEN
    RAISE EXCEPTION
      'F09-M015: public.security_audit_logs already owned by expiry_audit_owner; refusing re-run';
  END IF;

  IF v_table_owner IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M015: public.security_audit_logs owner is %; expected session_user=%',
      v_table_owner,
      session_user;
  END IF;

  IF NOT v_relrowsecurity OR NOT v_relforcerowsecurity THEN
    RAISE EXCEPTION
      'F09-M015: public.security_audit_logs must have RLS ENABLE + FORCE (M013)';
  END IF;

  SELECT format_type(a.atttypid, a.atttypmod)
  INTO v_id_type
  FROM pg_catalog.pg_attribute a
  JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'security_audit_logs'
    AND a.attname = 'id'
    AND NOT a.attisdropped;

  IF v_id_type IS DISTINCT FROM 'uuid' THEN
    RAISE EXCEPTION
      'F09-M015: security_audit_logs.id type is %, expected uuid',
      v_id_type;
  END IF;

  -- Fonction deny M013
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'deny_security_audit_logs_mutation'
      AND pg_catalog.pg_get_function_identity_arguments(p.oid) = ''
  ) THEN
    RAISE EXCEPTION
      'F09-M015: function public.deny_security_audit_logs_mutation() missing (M013)';
  END IF;

  SELECT pg_catalog.pg_get_userbyid(p.proowner)
  INTO v_deny_owner
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = 'deny_security_audit_logs_mutation'
    AND pg_catalog.pg_get_function_identity_arguments(p.oid) = '';

  IF v_deny_owner IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M015: deny_security_audit_logs_mutation owner is %; expected session_user=%',
      v_deny_owner,
      session_user;
  END IF;

  -- Append ne doit pas déjà exister (fail-closed ; pas de replace silencieux d’un état inconnu)
  SELECT p.oid::regprocedure
  INTO v_append_oid
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = 'security_audit_log_append'
  LIMIT 1;

  IF v_append_oid IS NOT NULL THEN
    RAISE EXCEPTION
      'F09-M015: function public.security_audit_log_append already exists (%); refusing',
      v_append_oid;
  END IF;

  -- Aucune policy préexistante (tous noms)
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'security_audit_logs'
  ) THEN
    RAISE EXCEPTION
      'F09-M015: unexpected pre-existing RLS policy on public.security_audit_logs: %',
      (SELECT string_agg(policyname, ', ' ORDER BY policyname)
       FROM pg_catalog.pg_policies
       WHERE schemaname = 'public' AND tablename = 'security_audit_logs');
  END IF;

  -- ACL explicites inattendues : seuls self-grants du propriétaire sont tolérés.
  -- relacl NULL = aucun privilege explicite (droits owner implicites OK).
  SELECT string_agg(
           format(
             '%s:%s%s',
             CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE x.grantee::regrole::text END,
             x.privilege_type,
             CASE WHEN x.is_grantable THEN '*' ELSE '' END
           ),
           ', ' ORDER BY x.grantee, x.privilege_type
         )
  INTO v_bad
  FROM pg_catalog.aclexplode(v_relacl) AS x
  WHERE x.grantee = 0
     OR x.grantee IS DISTINCT FROM v_relowner;

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'F09-M015: unexpected explicit table ACL on public.security_audit_logs before mutation: %',
      v_bad;
  END IF;

  -- PUBLIC ne doit pas avoir CREATE sur public (sinon CREATE effectif pour expiry_audit_owner).
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_namespace n
    CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) x
    WHERE n.nspname = 'public'
      AND x.grantee = 0
      AND x.privilege_type = 'CREATE'
  ) THEN
    RAISE EXCEPTION
      'F09-M015: PUBLIC must not have CREATE on schema public (would transmit CREATE to expiry_audit_owner)';
  END IF;

  -- Délégation CREATE (iff) :
  --   A) nspowner = session_user (OID) ;
  --   B) CREATE WITH GRANT OPTION explicite pour le migrateur (hors PUBLIC) ;
  --   C) nspowner = pg_database_owner ET session_user OID = datdba(current_database()).
  -- Un simple CREATE (sans grant option) est insuffisant hors cas C.
  -- Un droit CREATE accordé à PUBLIC n'est PAS une preuve de délégation.
  -- has_schema_privilege(..., 'CREATE') n'est PAS une preuve de délégation.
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
      'F09-M015: session_user=% cannot GRANT CREATE on schema public (schema_owner=%; need direct ownership, CREATE WITH GRANT OPTION held by the migrator, or pg_database_owner+datdba match — PUBLIC grant / mere CREATE privilege is not sufficient)',
      session_user,
      v_schema_owner;
  END IF;
END
$m015_guard$;

-- ---------------------------------------------------------------------------
-- Phase A1 — CREATE temporaire sur public
-- ---------------------------------------------------------------------------
GRANT CREATE ON SCHEMA public TO expiry_audit_owner;

-- ---------------------------------------------------------------------------
-- Phase A2 — Durcir deny_* sous propriétaire actuel, puis transfert OWNER
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.deny_security_audit_logs_mutation()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SET search_path = pg_catalog
AS $deny$
BEGIN
  RAISE EXCEPTION 'security_audit_logs is append-only';
END;
$deny$;

ALTER FUNCTION public.deny_security_audit_logs_mutation() OWNER TO expiry_audit_owner;

-- ---------------------------------------------------------------------------
-- Phase A3 — FK pharmacy_id : SET NULL → RESTRICT (nom découvert, fail-closed)
-- Attendu M013 : pharmacy_id UUID REFERENCES pharmacies(id) ON DELETE SET NULL
--   → 1 col locale pharmacy_id ; ref public.pharmacies(id) ;
--   → ON DELETE SET NULL ; ON UPDATE NO ACTION (défaut) ;
--   → MATCH SIMPLE (défaut) ; NOT DEFERRABLE ; VALIDATED.
-- ---------------------------------------------------------------------------
DO $m015_fk$
DECLARE
  v_conname text;
  v_def text;
  v_count integer;
  v_conrelid oid;
  v_confrelid oid;
  v_conkey int2[];
  v_confkey int2[];
  v_confdeltype "char";
  v_confupdtype "char";
  v_confmatchtype "char";
  v_condeferrable boolean;
  v_condeferred boolean;
  v_convalidated boolean;
  v_local_cols text[];
  v_ref_nsp name;
  v_ref_rel name;
  v_ref_cols text[];
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M015 FK: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  SELECT count(*)::integer
  INTO v_count
  FROM pg_catalog.pg_constraint c
  JOIN pg_catalog.pg_class rel ON rel.oid = c.conrelid
  JOIN pg_catalog.pg_namespace nsp ON nsp.oid = rel.relnamespace
  JOIN pg_catalog.pg_attribute a
    ON a.attrelid = rel.oid
   AND a.attnum = ANY (c.conkey)
   AND NOT a.attisdropped
  WHERE nsp.nspname = 'public'
    AND rel.relname = 'security_audit_logs'
    AND c.contype = 'f'
    AND a.attname = 'pharmacy_id';

  IF v_count = 0 THEN
    RAISE EXCEPTION
      'F09-M015: no FOREIGN KEY on public.security_audit_logs(pharmacy_id)';
  END IF;

  IF v_count > 1 THEN
    RAISE EXCEPTION
      'F09-M015: ambiguous FOREIGN KEY count=% on security_audit_logs(pharmacy_id)',
      v_count;
  END IF;

  SELECT
    c.conname,
    pg_catalog.pg_get_constraintdef(c.oid),
    c.conrelid,
    c.confrelid,
    c.conkey,
    c.confkey,
    c.confdeltype,
    c.confupdtype,
    c.confmatchtype,
    c.condeferrable,
    c.condeferred,
    c.convalidated,
    ref_nsp.nspname,
    ref_rel.relname
  INTO
    v_conname,
    v_def,
    v_conrelid,
    v_confrelid,
    v_conkey,
    v_confkey,
    v_confdeltype,
    v_confupdtype,
    v_confmatchtype,
    v_condeferrable,
    v_condeferred,
    v_convalidated,
    v_ref_nsp,
    v_ref_rel
  FROM pg_catalog.pg_constraint c
  JOIN pg_catalog.pg_class rel ON rel.oid = c.conrelid
  JOIN pg_catalog.pg_namespace nsp ON nsp.oid = rel.relnamespace
  JOIN pg_catalog.pg_attribute a
    ON a.attrelid = rel.oid
   AND a.attnum = ANY (c.conkey)
   AND NOT a.attisdropped
  JOIN pg_catalog.pg_class ref_rel ON ref_rel.oid = c.confrelid
  JOIN pg_catalog.pg_namespace ref_nsp ON ref_nsp.oid = ref_rel.relnamespace
  WHERE nsp.nspname = 'public'
    AND rel.relname = 'security_audit_logs'
    AND c.contype = 'f'
    AND a.attname = 'pharmacy_id';

  SELECT array_agg(att.attname ORDER BY ord.ordinality)
  INTO v_local_cols
  FROM unnest(v_conkey) WITH ORDINALITY AS ord(attnum, ordinality)
  JOIN pg_catalog.pg_attribute att
    ON att.attrelid = v_conrelid
   AND att.attnum = ord.attnum
   AND NOT att.attisdropped;

  SELECT array_agg(att.attname ORDER BY ord.ordinality)
  INTO v_ref_cols
  FROM unnest(v_confkey) WITH ORDINALITY AS ord(attnum, ordinality)
  JOIN pg_catalog.pg_attribute att
    ON att.attrelid = v_confrelid
   AND att.attnum = ord.attnum
   AND NOT att.attisdropped;

  -- Propriétés exactes M013 (catalogues, pas seulement pg_get_constraintdef)
  IF v_conkey IS NULL OR cardinality(v_conkey) <> 1 OR v_local_cols IS DISTINCT FROM ARRAY['pharmacy_id']::text[] THEN
    RAISE EXCEPTION
      'F09-M015: FK % local columns unexpected (expected single pharmacy_id); got % / conkey=%',
      v_conname, v_local_cols, v_conkey;
  END IF;

  IF v_ref_nsp IS DISTINCT FROM 'public' OR v_ref_rel IS DISTINCT FROM 'pharmacies' THEN
    RAISE EXCEPTION
      'F09-M015: FK % referenced table is %.%; expected public.pharmacies',
      v_conname, v_ref_nsp, v_ref_rel;
  END IF;

  IF v_confkey IS NULL OR cardinality(v_confkey) <> 1 OR v_ref_cols IS DISTINCT FROM ARRAY['id']::text[] THEN
    RAISE EXCEPTION
      'F09-M015: FK % referenced columns unexpected (expected single id); got % / confkey=%',
      v_conname, v_ref_cols, v_confkey;
  END IF;

  -- confdeltype: n = SET NULL (M013)
  IF v_confdeltype IS DISTINCT FROM 'n' THEN
    RAISE EXCEPTION
      'F09-M015: FK % ON DELETE is ''%''; expected SET NULL (n) per M013; def=%',
      v_conname, v_confdeltype, v_def;
  END IF;

  -- confupdtype: a = NO ACTION (défaut M013, non spécifié)
  IF v_confupdtype IS DISTINCT FROM 'a' THEN
    RAISE EXCEPTION
      'F09-M015: FK % ON UPDATE is ''%''; expected NO ACTION (a) per M013; def=%',
      v_conname, v_confupdtype, v_def;
  END IF;

  -- confmatchtype: s = SIMPLE (défaut M013)
  IF v_confmatchtype IS DISTINCT FROM 's' THEN
    RAISE EXCEPTION
      'F09-M015: FK % MATCH is ''%''; expected SIMPLE (s) per M013; def=%',
      v_conname, v_confmatchtype, v_def;
  END IF;

  IF v_condeferrable IS DISTINCT FROM false OR v_condeferred IS DISTINCT FROM false THEN
    RAISE EXCEPTION
      'F09-M015: FK % deferrable=% deferred=%; expected NOT DEFERRABLE / IMMEDIATE per M013',
      v_conname, v_condeferrable, v_condeferred;
  END IF;

  IF v_convalidated IS DISTINCT FROM true THEN
    RAISE EXCEPTION
      'F09-M015: FK % is not VALIDATED; refusing DROP/replace',
      v_conname;
  END IF;

  -- Garde-texte complémentaire (CASCADE interdit)
  IF v_def IS NULL OR v_def ~* 'ON DELETE CASCADE' THEN
    RAISE EXCEPTION
      'F09-M015: unexpected FK % definition: %',
      v_conname,
      v_def;
  END IF;

  EXECUTE format(
    'ALTER TABLE public.security_audit_logs DROP CONSTRAINT %I',
    v_conname
  );

  ALTER TABLE public.security_audit_logs
    ADD CONSTRAINT security_audit_logs_pharmacy_id_fkey
    FOREIGN KEY (pharmacy_id)
    REFERENCES public.pharmacies (id)
    ON DELETE RESTRICT;
END
$m015_fk$;

-- ---------------------------------------------------------------------------
-- Phase A4 — ACL table (pas d’INSERT runtime/app)
-- ---------------------------------------------------------------------------
REVOKE ALL ON TABLE public.security_audit_logs FROM PUBLIC;
REVOKE ALL ON TABLE public.security_audit_logs FROM expiry_app;
REVOKE ALL ON TABLE public.security_audit_logs FROM expiry_runtime;

-- ---------------------------------------------------------------------------
-- Phase A5 — INSERT temporaire migrateur + policy FORCE RLS
-- (conservés après M015 ; clôture post Lot B uniquement)
-- ---------------------------------------------------------------------------
GRANT INSERT ON TABLE public.security_audit_logs TO SESSION_USER;

CREATE POLICY security_audit_logs_insert_migrator_tmp
  ON public.security_audit_logs
  FOR INSERT
  TO SESSION_USER
  WITH CHECK (true);

-- ---------------------------------------------------------------------------
-- Phase A5b — ACL intermédiaire (owner = SESSION_USER encore)
-- ---------------------------------------------------------------------------
DO $m015_acl_mid$
DECLARE
  v_owner name;
  v_relowner oid;
  v_relacl aclitem[];
  v_session_oid oid;
  v_bad text;
  v_priv text;
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M015 acl_mid: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;

  SELECT oid INTO v_session_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = session_user::text;

  SELECT pg_catalog.pg_get_userbyid(c.relowner), c.relowner, c.relacl
  INTO v_owner, v_relowner, v_relacl
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'security_audit_logs';

  IF v_owner IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M015 acl_mid: expected table owner=session_user=% before OWNER transfer; got %',
      session_user,
      v_owner;
  END IF;

  -- PUBLIC : catalogues uniquement (grantee = 0) — ne pas appeler has_table_privilege sur le grantee PUBLIC
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(v_relacl) x
    WHERE x.grantee = 0
  ) THEN
    RAISE EXCEPTION
      'F09-M015 acl_mid: PUBLIC still has explicit privileges on security_audit_logs';
  END IF;

  -- Grantees inattendus (hors propriétaire / session_user — identiques à ce stade)
  SELECT string_agg(
           format(
             '%s:%s%s',
             x.grantee::regrole::text,
             x.privilege_type,
             CASE WHEN x.is_grantable THEN '*' ELSE '' END
           ),
           ', ' ORDER BY x.grantee::regrole::text, x.privilege_type
         )
  INTO v_bad
  FROM pg_catalog.aclexplode(v_relacl) x
  WHERE x.grantee <> 0
    AND x.grantee IS DISTINCT FROM v_relowner
    AND x.grantee IS DISTINCT FROM v_session_oid;

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'F09-M015 acl_mid: unexpected explicit table ACL grantee(s): %',
      v_bad;
  END IF;

  -- expiry_app / expiry_runtime : privileges individuels (pas de CSV)
  FOREACH v_priv IN ARRAY ARRAY[
    'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'
  ]
  LOOP
    IF has_table_privilege('expiry_app', 'public.security_audit_logs', v_priv) THEN
      RAISE EXCEPTION
        'F09-M015 acl_mid: expiry_app has % on security_audit_logs',
        v_priv;
    END IF;
    IF has_table_privilege('expiry_runtime', 'public.security_audit_logs', v_priv) THEN
      RAISE EXCEPTION
        'F09-M015 acl_mid: expiry_runtime has % on security_audit_logs',
        v_priv;
    END IF;
  END LOOP;

  IF NOT has_table_privilege(session_user, 'public.security_audit_logs', 'INSERT') THEN
    RAISE EXCEPTION
      'F09-M015 acl_mid: SESSION_USER lacks INSERT on security_audit_logs';
  END IF;
  -- Pas d’exigence « INSERT uniquement » : session_user est encore propriétaire.
END
$m015_acl_mid$;

-- ---------------------------------------------------------------------------
-- Phase B — Création append sous expiry_audit_owner + EXECUTE ciblé
-- ---------------------------------------------------------------------------
SET LOCAL ROLE expiry_audit_owner;

CREATE FUNCTION public.security_audit_log_append(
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

  INSERT INTO public.security_audit_logs (
    pharmacy_id,
    actor_user_id,
    action,
    target_user_id,
    result,
    metadata
  ) VALUES (
    p_pharmacy_id,
    p_actor_user_id,
    v_action,
    p_target_user_id,
    v_result,
    v_metadata
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$append$;

REVOKE ALL ON FUNCTION public.security_audit_log_append(uuid, uuid, text, uuid, text, jsonb) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.security_audit_log_append(uuid, uuid, text, uuid, text, jsonb)
  TO SESSION_USER;

GRANT EXECUTE ON FUNCTION public.security_audit_log_append(uuid, uuid, text, uuid, text, jsonb)
  TO expiry_runtime;

RESET ROLE;

-- ---------------------------------------------------------------------------
-- Phase C — Transfert OWNER table (toujours sous session_user / migrateur)
-- ---------------------------------------------------------------------------
DO $m015_owner_check$
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M015: refused ALTER TABLE OWNER under current_user=% (need session_user=%)',
      current_user,
      session_user;
  END IF;
END
$m015_owner_check$;

ALTER TABLE public.security_audit_logs OWNER TO expiry_audit_owner;

-- ---------------------------------------------------------------------------
-- Phase D — ACL migrateur INSERT-only + policy INSERT définitive
-- (owner table = expiry_audit_owner ; purge self-grant ACL de l’ancien owner)
-- ---------------------------------------------------------------------------
SET LOCAL ROLE expiry_audit_owner;

REVOKE ALL ON TABLE public.security_audit_logs FROM SESSION_USER;
GRANT INSERT ON TABLE public.security_audit_logs TO SESSION_USER;

CREATE POLICY security_audit_logs_insert_owner
  ON public.security_audit_logs
  FOR INSERT
  TO expiry_audit_owner
  WITH CHECK (true);

COMMENT ON FUNCTION public.security_audit_log_append(uuid, uuid, text, uuid, text, jsonb) IS
  'F09-M015 SECURITY DEFINER append-only writer for security_audit_logs; owned by expiry_audit_owner';

COMMENT ON TABLE public.security_audit_logs IS
  'F-09 append-only security audit trail; owned by expiry_audit_owner; write via security_audit_log_append';

RESET ROLE;

-- ---------------------------------------------------------------------------
-- Phase E — Révoquer CREATE temporaire (INSERT/policy tmp migrator conservés)
-- ---------------------------------------------------------------------------
DO $m015_close$
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M015 close: current_user (%) <> session_user (%)',
      current_user,
      session_user;
  END IF;
END
$m015_close$;

REVOKE CREATE ON SCHEMA public FROM expiry_audit_owner;

-- ---------------------------------------------------------------------------
-- Phase F — Post-conditions finales fail-closed
-- ---------------------------------------------------------------------------
DO $m015_post$
DECLARE
  v_owner name;
  v_relowner oid;
  v_relacl aclitem[];
  v_nspacl aclitem[];
  v_session_oid oid;
  v_audit_oid oid;
  v_runtime_oid oid;
  v_app_oid oid;
  v_names text[];
  v_polroles oid[];
  v_with_check text;
  v_bad text;
  v_priv text;
  v_explicit_create boolean;
  v_effective_create boolean;
  v_append_oid oid;
  v_proowner oid;
  v_prosecdef boolean;
  v_provolatile "char";
  v_proconfig text[];
  v_proacl aclitem[];
BEGIN
  IF current_user IS DISTINCT FROM session_user THEN
    RAISE EXCEPTION
      'F09-M015 post: current_user (%) <> session_user (%)',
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

  SELECT oid INTO v_app_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = 'expiry_app';

  SELECT pg_catalog.pg_get_userbyid(c.relowner), c.relowner, c.relacl
  INTO v_owner, v_relowner, v_relacl
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'security_audit_logs';

  IF v_owner IS DISTINCT FROM 'expiry_audit_owner' THEN
    RAISE EXCEPTION
      'F09-M015 post: table owner is %, expected expiry_audit_owner',
      v_owner;
  END IF;

  SELECT array_agg(pol.polname ORDER BY pol.polname)
  INTO v_names
  FROM pg_catalog.pg_policy pol
  JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'security_audit_logs';

  IF v_names IS DISTINCT FROM ARRAY[
       'security_audit_logs_insert_migrator_tmp',
       'security_audit_logs_insert_owner'
     ]
  THEN
    RAISE EXCEPTION
      'F09-M015 post: unexpected policy set: %',
      v_names;
  END IF;

  -- Policy migrateur via pg_policy + pg_get_expr
  SELECT pol.polroles, pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid)
  INTO v_polroles, v_with_check
  FROM pg_catalog.pg_policy pol
  JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'security_audit_logs'
    AND pol.polname = 'security_audit_logs_insert_migrator_tmp'
    AND pol.polcmd = 'a';

  IF NOT FOUND
     OR v_polroles IS DISTINCT FROM ARRAY[v_session_oid]::oid[]
     OR v_with_check IS DISTINCT FROM 'true'
  THEN
    RAISE EXCEPTION
      'F09-M015 post: migrator_tmp policy contract mismatch (roles=%, with_check=%)',
      v_polroles,
      v_with_check;
  END IF;

  -- Policy owner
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
      'F09-M015 post: insert_owner policy contract mismatch (roles=%, with_check=%)',
      v_polroles,
      v_with_check;
  END IF;

  -- PUBLIC : ACL catalogues (grantee = 0)
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(v_relacl) x
    WHERE x.grantee = 0
  ) THEN
    RAISE EXCEPTION
      'F09-M015 post: PUBLIC still has explicit privileges on security_audit_logs';
  END IF;

  -- expiry_app / expiry_runtime : aucun privilège table EXPLICITE (aclexplode uniquement).
  -- Ne pas utiliser has_table_privilege ici : sur Neon, l’héritage global (ex. neon_superuser
  -- → pg_read_all_data / pg_write_all_data) fausse le contrat « pas de GRANT direct ».
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(v_relacl) x
    WHERE x.grantee = v_app_oid
  ) THEN
    RAISE EXCEPTION
      'F09-M015 post: expiry_app has explicit privilege(s) on security_audit_logs';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(v_relacl) x
    WHERE x.grantee = v_runtime_oid
  ) THEN
    RAISE EXCEPTION
      'F09-M015 post: expiry_runtime has explicit privilege(s) on security_audit_logs';
  END IF;

  -- Grantees explicites : owner + migrateur (INSERT) uniquement
  -- (v_relowner = expiry_audit_owner : privilèges owner implicites hors ACL, tolérés)
  SELECT string_agg(
           format(
             '%s:%s%s',
             x.grantee::regrole::text,
             x.privilege_type,
             CASE WHEN x.is_grantable THEN '*' ELSE '' END
           ),
           ', ' ORDER BY x.grantee::regrole::text, x.privilege_type
         )
  INTO v_bad
  FROM pg_catalog.aclexplode(v_relacl) x
  WHERE x.grantee <> 0
    AND x.grantee IS DISTINCT FROM v_relowner
    AND x.grantee IS DISTINCT FROM v_session_oid;

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'F09-M015 post: unexpected explicit table ACL grantee(s): %',
      v_bad;
  END IF;

  -- Migrateur : INSERT explicite obligatoire (ACL directe ; ignore héritage Neon)
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(v_relacl) x
    WHERE x.grantee = v_session_oid
      AND x.privilege_type = 'INSERT'
  ) THEN
    RAISE EXCEPTION
      'F09-M015 post: SESSION_USER must retain INSERT on security_audit_logs (Lot B)';
  END IF;

  -- Migrateur : aucun des privilèges table listés en ACL directe (hors INSERT)
  FOREACH v_priv IN ARRAY ARRAY[
    'SELECT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'
  ]
  LOOP
    IF EXISTS (
      SELECT 1
      FROM pg_catalog.aclexplode(v_relacl) x
      WHERE x.grantee = v_session_oid
        AND x.privilege_type = v_priv
    ) THEN
      RAISE EXCEPTION
        'F09-M015 post: SESSION_USER must have INSERT only; still has %',
        v_priv;
    END IF;
  END LOOP;

  -- Filet : toute entrée ACL migrateur hors INSERT (ex. MAINTAIN) + sans GRANT OPTION
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(v_relacl) x
    WHERE x.grantee = v_session_oid
      AND x.privilege_type IS DISTINCT FROM 'INSERT'
  ) THEN
    RAISE EXCEPTION
      'F09-M015 post: SESSION_USER has non-INSERT explicit privileges on security_audit_logs';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(v_relacl) x
    WHERE x.grantee = v_session_oid
      AND x.is_grantable IS TRUE
  ) THEN
    RAISE EXCEPTION
      'F09-M015 post: SESSION_USER INSERT must not be WITH GRANT OPTION';
  END IF;

  -- CREATE temporaire révoqué (explicite + effectif ; PUBLIC CREATE déjà refusé en guard)
  SELECT n.nspacl INTO v_nspacl
  FROM pg_catalog.pg_namespace n
  WHERE n.nspname = 'public';

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(v_nspacl) x
    WHERE x.grantee = v_audit_oid
      AND x.privilege_type = 'CREATE'
  ) INTO v_explicit_create;

  IF v_explicit_create THEN
    RAISE EXCEPTION
      'F09-M015 post: expiry_audit_owner still has explicit CREATE on schema public';
  END IF;

  v_effective_create := has_schema_privilege('expiry_audit_owner', 'public', 'CREATE');

  IF v_effective_create THEN
    RAISE EXCEPTION
      'F09-M015 post: expiry_audit_owner still has effective CREATE on schema public';
  END IF;

  -- Fonction append : résolution typée (regprocedure) + propriétés sécurité + ACL EXECUTE.
  -- Ne pas comparer pg_get_function_identity_arguments à une chaîne types-only :
  -- avec des paramètres nommés, identity_arguments inclut les noms → faux négatif.
  v_append_oid := pg_catalog.to_regprocedure(
    'public.security_audit_log_append(uuid, uuid, text, uuid, text, jsonb)'
  );

  IF v_append_oid IS NULL THEN
    RAISE EXCEPTION
      'F09-M015 post: function public.security_audit_log_append(uuid, uuid, text, uuid, text, jsonb) missing';
  END IF;

  -- Aucune autre surcharge public.security_audit_log_append (fail-closed)
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'security_audit_log_append'
      AND p.oid IS DISTINCT FROM v_append_oid
  ) THEN
    RAISE EXCEPTION
      'F09-M015 post: unexpected overload of public.security_audit_log_append (only exact signature allowed)';
  END IF;

  SELECT
    p.proowner,
    p.prosecdef,
    p.provolatile,
    p.proconfig,
    p.proacl
  INTO
    v_proowner,
    v_prosecdef,
    v_provolatile,
    v_proconfig,
    v_proacl
  FROM pg_catalog.pg_proc p
  WHERE p.oid = v_append_oid;

  IF v_proowner IS DISTINCT FROM v_audit_oid THEN
    RAISE EXCEPTION
      'F09-M015 post: security_audit_log_append owner oid=%; expected expiry_audit_owner oid=%',
      v_proowner,
      v_audit_oid;
  END IF;

  IF v_prosecdef IS DISTINCT FROM true THEN
    RAISE EXCEPTION
      'F09-M015 post: security_audit_log_append prosecdef=%; expected true (SECURITY DEFINER)',
      v_prosecdef;
  END IF;

  IF v_provolatile IS DISTINCT FROM 'v' THEN
    RAISE EXCEPTION
      'F09-M015 post: security_audit_log_append provolatile=''%''; expected ''v'' (VOLATILE)',
      v_provolatile;
  END IF;

  -- proconfig : exactement search_path=pg_catalog, aucune entrée supplémentaire
  IF v_proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog']::text[] THEN
    RAISE EXCEPTION
      'F09-M015 post: security_audit_log_append proconfig=%; expected exactly {search_path=pg_catalog}',
      v_proconfig;
  END IF;

  -- proacl NULL = privileges par défaut (PUBLIC EXECUTE) : non conforme, à analyser explicitement
  IF v_proacl IS NULL THEN
    RAISE EXCEPTION
      'F09-M015 post: security_audit_log_append proacl IS NULL (default ACL would grant PUBLIC EXECUTE; refusing)';
  END IF;

  -- PUBLIC : catalogues uniquement (grantee = 0) — jamais has_function_privilege sur le grantee PUBLIC
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(v_proacl) x
    WHERE x.grantee = 0
      AND x.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION
      'F09-M015 post: PUBLIC has explicit EXECUTE on security_audit_log_append';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(v_proacl) x
    WHERE x.grantee = 0
  ) THEN
    RAISE EXCEPTION
      'F09-M015 post: PUBLIC has unexpected explicit privilege(s) on security_audit_log_append';
  END IF;

  -- SESSION_USER : EXECUTE obligatoire, sans GRANT OPTION
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(v_proacl) x
    WHERE x.grantee = v_session_oid
      AND x.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION
      'F09-M015 post: SESSION_USER lacks explicit EXECUTE on security_audit_log_append';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(v_proacl) x
    WHERE x.grantee = v_session_oid
      AND x.privilege_type = 'EXECUTE'
      AND x.is_grantable IS TRUE
  ) THEN
    RAISE EXCEPTION
      'F09-M015 post: SESSION_USER EXECUTE on security_audit_log_append must not be WITH GRANT OPTION';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(v_proacl) x
    WHERE x.grantee = v_session_oid
      AND x.privilege_type IS DISTINCT FROM 'EXECUTE'
  ) THEN
    RAISE EXCEPTION
      'F09-M015 post: SESSION_USER has non-EXECUTE explicit privilege(s) on security_audit_log_append';
  END IF;

  -- expiry_runtime : EXECUTE obligatoire, sans GRANT OPTION
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(v_proacl) x
    WHERE x.grantee = v_runtime_oid
      AND x.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION
      'F09-M015 post: expiry_runtime lacks explicit EXECUTE on security_audit_log_append';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(v_proacl) x
    WHERE x.grantee = v_runtime_oid
      AND x.privilege_type = 'EXECUTE'
      AND x.is_grantable IS TRUE
  ) THEN
    RAISE EXCEPTION
      'F09-M015 post: expiry_runtime EXECUTE on security_audit_log_append must not be WITH GRANT OPTION';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(v_proacl) x
    WHERE x.grantee = v_runtime_oid
      AND x.privilege_type IS DISTINCT FROM 'EXECUTE'
  ) THEN
    RAISE EXCEPTION
      'F09-M015 post: expiry_runtime has non-EXECUTE explicit privilege(s) on security_audit_log_append';
  END IF;

  -- expiry_app : aucun EXECUTE explicite (droits owner implicites distincts des ACL)
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(v_proacl) x
    WHERE x.grantee = v_app_oid
      AND x.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION
      'F09-M015 post: expiry_app has explicit EXECUTE on security_audit_log_append';
  END IF;

  -- expiry_audit_owner (propriétaire) : entrée ACL EXECUTE tolérée (représentation PG
  -- après REVOKE/GRANT) ; seuls les privilèges explicites non-EXECUTE sont refusés.
  -- Ne pas confondre is_grantable propriétaire avec GRANT OPTION accordé à un tiers.
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(v_proacl) x
    WHERE x.grantee = v_audit_oid
      AND x.privilege_type IS DISTINCT FROM 'EXECUTE'
  ) THEN
    RAISE EXCEPTION
      'F09-M015 post: expiry_audit_owner has non-EXECUTE explicit privilege(s) on security_audit_log_append';
  END IF;

  -- Grantees explicites attendus : SESSION_USER + expiry_runtime + expiry_audit_owner
  SELECT string_agg(
           format(
             '%s:%s%s',
             CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE x.grantee::regrole::text END,
             x.privilege_type,
             CASE WHEN x.is_grantable THEN '*' ELSE '' END
           ),
           ', ' ORDER BY x.grantee, x.privilege_type
         )
  INTO v_bad
  FROM pg_catalog.aclexplode(v_proacl) x
  WHERE x.grantee IS DISTINCT FROM v_session_oid
    AND x.grantee IS DISTINCT FROM v_runtime_oid
    AND x.grantee IS DISTINCT FROM v_audit_oid;

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'F09-M015 post: unexpected explicit function ACL grantee(s) on security_audit_log_append: %',
      v_bad;
  END IF;

  -- Aucun WITH GRANT OPTION résiduel pour les tiers (hors propriétaire)
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.aclexplode(v_proacl) x
    WHERE x.privilege_type = 'EXECUTE'
      AND x.is_grantable IS TRUE
      AND x.grantee IS DISTINCT FROM v_audit_oid
  ) THEN
    RAISE EXCEPTION
      'F09-M015 post: EXECUTE WITH GRANT OPTION present on security_audit_log_append';
  END IF;
END
$m015_post$;
