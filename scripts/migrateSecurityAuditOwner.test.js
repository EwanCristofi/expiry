/**
 * Tests du runner migrateSecurityAuditOwner (F09-M015) — sans connexion Neon.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import fs from 'node:fs'
import { CliSafeError, formatCliFailure } from './cliSafeError.js'
import {
  CONFIRM_VALUE,
  DEFAULT_SQL_FILE,
  parseDatabaseTarget,
  requireDatabaseUrl,
  requireMigrationConfirm,
  runSecurityAuditOwnerMigration,
  splitSqlStatements,
} from './migrateSecurityAuditOwner.js'

describe('migrateSecurityAuditOwner — garde-fous runner', () => {
  it('exige DATABASE_URL', () => {
    assert.throws(() => requireDatabaseUrl({}), /DATABASE_URL manquante/)
    assert.throws(
      () => requireDatabaseUrl({ VITE_DATABASE_URL: 'postgresql://u:p@h/db' }),
      /DATABASE_URL manquante/,
    )
  })

  it('exige CONFIRM=SECURITY_AUDIT_OWNER', () => {
    assert.throws(() => requireMigrationConfirm({}), /Confirmation refusée/)
    assert.throws(
      () => requireMigrationConfirm({ CONFIRM: 'YES' }),
      /Confirmation refusée/,
    )
    assert.throws(
      () => requireMigrationConfirm({ CONFIRM: 'SECURITY_AUDIT_LOGS' }),
      /Confirmation refusée/,
    )
    assert.doesNotThrow(() =>
      requireMigrationConfirm({ CONFIRM: CONFIRM_VALUE }),
    )
    assert.equal(CONFIRM_VALUE, 'SECURITY_AUDIT_OWNER')
  })

  it('parse la cible sans secrets', () => {
    const target = parseDatabaseTarget(
      'postgresql://u:secret@ep-x.eu-central-1.aws.neon.tech/neondb?sslmode=require',
    )
    assert.deepEqual(target, {
      hostname: 'ep-x.eu-central-1.aws.neon.tech',
      database: 'neondb',
    })
    assert.doesNotMatch(JSON.stringify(target), /secret/)
  })

  it('refuse sans confirmation (aucune requête / pas de client Neon)', async () => {
    let clientBuilt = false
    let queried = false
    await assert.rejects(
      () =>
        runSecurityAuditOwnerMigration({
          env: {
            DATABASE_URL:
              'postgresql://u:p@ep-x.eu-central-1.aws.neon.tech/neondb',
          },
          createClient: () => {
            clientBuilt = true
            return {
              query: () => {
                queried = true
              },
              transaction: async () => {
                queried = true
              },
            }
          },
          log: () => {},
          error: () => {},
        }),
      /Confirmation refusée/,
    )
    assert.equal(clientBuilt, false)
    assert.equal(queried, false)
  })

  it('refuse DATABASE_URL absente avant tout client', async () => {
    let clientBuilt = false
    await assert.rejects(
      () =>
        runSecurityAuditOwnerMigration({
          env: { CONFIRM: CONFIRM_VALUE },
          createClient: () => {
            clientBuilt = true
            return { query: () => {}, transaction: async () => {} }
          },
          log: () => {},
          error: () => {},
        }),
      /DATABASE_URL manquante/,
    )
    assert.equal(clientBuilt, false)
  })

  it('exécute une seule transaction (client mock)', async () => {
    /** @type {unknown[][]} */
    const transactions = []
    const result = await runSecurityAuditOwnerMigration({
      env: {
        DATABASE_URL:
          'postgresql://u:p@ep-x.eu-central-1.aws.neon.tech/neondb',
        CONFIRM: CONFIRM_VALUE,
      },
      createClient: () => ({
        query: (s) => ({ __stmt: String(s) }),
        transaction: async (queries) => {
          transactions.push(queries)
        },
      }),
      readSqlFile: () =>
        "DO $x$ BEGIN RAISE NOTICE 'ok'; END $x$;\nREVOKE CREATE ON SCHEMA public FROM expiry_audit_owner;",
      log: () => {},
      error: () => {},
    })
    assert.equal(result.ok, true)
    assert.equal(result.statementCount, 2)
    assert.equal(transactions.length, 1)
    assert.equal(transactions[0].length, 2)
  })

  it('échec transaction : CliSafeError sans fuite sentinelle', async () => {
    const cause = new Error(
      "ALTER TABLE fail postgresql://user:PASSWORD@host/db DATABASE_URL=secret Bearer tok_live_xxx",
    )
    cause.name = 'NeonDbError'
    cause.code = '42501'

    await assert.rejects(
      () =>
        runSecurityAuditOwnerMigration({
          env: {
            DATABASE_URL:
              'postgresql://u:p@ep-x.eu-central-1.aws.neon.tech/neondb',
            CONFIRM: CONFIRM_VALUE,
          },
          createClient: () => ({
            query: (s) => s,
            transaction: async () => {
              throw cause
            },
          }),
          readSqlFile: () => 'SELECT 1;',
          log: () => {},
          error: () => {},
        }),
      (err) => {
        assert.ok(err instanceof CliSafeError)
        assert.equal(err.code, 'MIGRATION_TRANSACTION_FAILED')
        const out = formatCliFailure({
          script: 'migrateSecurityAuditOwner',
          err,
        })
        assert.match(out, /pgCode=42501/)
        assert.doesNotMatch(out, /PASSWORD/)
        assert.doesNotMatch(out, /tok_live_xxx/)
        assert.doesNotMatch(out, /DATABASE_URL=secret/)
        return true
      },
    )
  })
})

describe('migrateSecurityAuditOwner — contrat SQL 015', () => {
  const raw = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')
  const stmts = splitSqlStatements(raw)

  it('découpe le fichier 015 (dollar-quotes PL/pgSQL)', () => {
    assert.ok(stmts.length >= 10)
    assert.ok(stmts.some((s) => /\$m015_guard\$/i.test(s)))
    assert.ok(stmts.some((s) => /\$m015_fk\$/i.test(s)))
    assert.ok(stmts.some((s) => /\$append\$/i.test(s)))
    assert.ok(stmts.some((s) => /\$deny\$/i.test(s)))
  })

  it('exige current_user = session_user (fail-closed)', () => {
    assert.match(raw, /current_user IS DISTINCT FROM session_user/)
    assert.match(raw, /refuse SET ROLE before migration/)
  })

  it('ordre : CREATE OR REPLACE deny avant ALTER FUNCTION OWNER', () => {
    const replaceIdx = raw.indexOf(
      'CREATE OR REPLACE FUNCTION public.deny_security_audit_logs_mutation',
    )
    const alterDenyIdx = raw.indexOf(
      'ALTER FUNCTION public.deny_security_audit_logs_mutation() OWNER TO expiry_audit_owner',
    )
    assert.ok(replaceIdx >= 0)
    assert.ok(alterDenyIdx > replaceIdx)
  })

  it('ordre : GRANT CREATE puis SET ROLE puis CREATE append puis RESET puis ALTER TABLE OWNER', () => {
    const grantCreateIdx = raw.indexOf(
      'GRANT CREATE ON SCHEMA public TO expiry_audit_owner',
    )
    const setRoleAppendIdx = raw.indexOf('SET LOCAL ROLE expiry_audit_owner')
    const createAppendIdx = raw.indexOf(
      'CREATE FUNCTION public.security_audit_log_append',
    )
    const resetAfterAppendIdx = raw.indexOf('RESET ROLE', createAppendIdx)
    const alterTableIdx = raw.indexOf(
      'ALTER TABLE public.security_audit_logs OWNER TO expiry_audit_owner',
    )
    const setRolePolicyIdx = raw.indexOf(
      'SET LOCAL ROLE expiry_audit_owner',
      alterTableIdx,
    )
    const policyOwnerIdx = raw.indexOf(
      'CREATE POLICY security_audit_logs_insert_owner',
    )
    const revokeCreateIdx = raw.indexOf(
      'REVOKE CREATE ON SCHEMA public FROM expiry_audit_owner',
    )

    assert.ok(grantCreateIdx >= 0)
    assert.ok(setRoleAppendIdx > grantCreateIdx)
    assert.ok(createAppendIdx > setRoleAppendIdx)
    assert.ok(resetAfterAppendIdx > createAppendIdx)
    assert.ok(alterTableIdx > resetAfterAppendIdx)
    assert.ok(setRolePolicyIdx > alterTableIdx)
    assert.ok(policyOwnerIdx > setRolePolicyIdx)
    assert.ok(revokeCreateIdx > policyOwnerIdx)
  })

  it('ALTER TABLE OWNER n’est pas sous le premier bloc SET ROLE append', () => {
    const setRoleAppendIdx = raw.indexOf('SET LOCAL ROLE expiry_audit_owner')
    const resetAfterAppendIdx = raw.indexOf('RESET ROLE', setRoleAppendIdx)
    const alterTableIdx = raw.indexOf(
      'ALTER TABLE public.security_audit_logs OWNER TO expiry_audit_owner',
    )
    assert.ok(alterTableIdx > resetAfterAppendIdx)
    const between = raw.slice(setRoleAppendIdx, resetAfterAppendIdx)
    assert.doesNotMatch(
      between,
      /ALTER TABLE public\.security_audit_logs OWNER TO/,
    )
  })

  it('garde explicite session_user avant ALTER TABLE OWNER', () => {
    assert.match(
      raw,
      /refused ALTER TABLE OWNER under current_user=[\s\S]*ALTER TABLE public\.security_audit_logs OWNER TO expiry_audit_owner/,
    )
  })

  it('CREATE temporaire puis REVOKE dans la même migration', () => {
    assert.match(raw, /GRANT CREATE ON SCHEMA public TO expiry_audit_owner/)
    assert.match(raw, /REVOKE CREATE ON SCHEMA public FROM expiry_audit_owner/)
    assert.ok(
      raw.indexOf('GRANT CREATE ON SCHEMA public TO expiry_audit_owner') <
        raw.indexOf('REVOKE CREATE ON SCHEMA public FROM expiry_audit_owner'),
    )
  })

  it('INSERT temporaire migrateur + policy FORCE RLS', () => {
    assert.match(
      raw,
      /GRANT INSERT ON TABLE public\.security_audit_logs TO SESSION_USER/,
    )
    assert.match(
      raw,
      /CREATE POLICY security_audit_logs_insert_migrator_tmp[\s\S]*FOR INSERT[\s\S]*TO SESSION_USER[\s\S]*WITH CHECK \(true\)/,
    )
    assert.match(raw, /conservés après M015|clôture post Lot B/i)
    assert.doesNotMatch(
      raw,
      /DROP POLICY[\s\S]*security_audit_logs_insert_migrator_tmp/,
    )
    assert.doesNotMatch(
      raw,
      /REVOKE INSERT ON TABLE public\.security_audit_logs FROM SESSION_USER/,
    )
  })

  it('absence de GRANT INSERT à runtime/app', () => {
    assert.doesNotMatch(
      raw,
      /GRANT\s+INSERT\b[\s\S]{0,80}\bexpiry_runtime\b/i,
    )
    assert.doesNotMatch(
      raw,
      /GRANT\s+INSERT\b[\s\S]{0,80}\bexpiry_app\b/i,
    )
    assert.match(
      raw,
      /REVOKE ALL ON TABLE public\.security_audit_logs FROM expiry_runtime/,
    )
    assert.match(
      raw,
      /REVOKE ALL ON TABLE public\.security_audit_logs FROM expiry_app/,
    )
  })

  it('EXECUTE ciblé SESSION_USER + expiry_runtime ; pas PUBLIC', () => {
    assert.match(
      raw,
      /REVOKE ALL ON FUNCTION public\.security_audit_log_append\(uuid, uuid, text, uuid, text, jsonb\) FROM PUBLIC/,
    )
    assert.match(
      raw,
      /GRANT EXECUTE ON FUNCTION public\.security_audit_log_append\(uuid, uuid, text, uuid, text, jsonb\)\s+TO SESSION_USER/,
    )
    assert.match(
      raw,
      /GRANT EXECUTE ON FUNCTION public\.security_audit_log_append\(uuid, uuid, text, uuid, text, jsonb\)\s+TO expiry_runtime/,
    )
    assert.doesNotMatch(
      raw,
      /GRANT EXECUTE ON FUNCTION public\.security_audit_log_append[\s\S]{0,120}TO PUBLIC/i,
    )
    assert.doesNotMatch(
      raw,
      /GRANT EXECUTE ON FUNCTION public\.security_audit_log_append[\s\S]{0,120}TO expiry_app/i,
    )
  })

  it('absence de droits SELECT/UPDATE/DELETE runtime/app', () => {
    assert.doesNotMatch(
      raw,
      /GRANT\s+(SELECT|UPDATE|DELETE)\b[\s\S]{0,100}security_audit_logs[\s\S]{0,40}expiry_runtime/i,
    )
    assert.doesNotMatch(
      raw,
      /GRANT\s+(SELECT|UPDATE|DELETE)\b[\s\S]{0,100}security_audit_logs[\s\S]{0,40}expiry_app/i,
    )
  })

  it('FK RESTRICT sans CASCADE ; découverte dynamique', () => {
    assert.match(raw, /\$m015_fk\$/)
    assert.match(raw, /ON DELETE SET NULL/)
    assert.match(raw, /ON DELETE RESTRICT/)
    assert.match(raw, /ADD CONSTRAINT security_audit_logs_pharmacy_id_fkey/)
    assert.match(raw, /DROP CONSTRAINT %I/)
    assert.match(raw, /unexpected FK/)
    // CASCADE n’apparaît que comme motif de refus de la définition actuelle.
    assert.match(raw, /v_def ~\* 'ON DELETE CASCADE'/)
    assert.doesNotMatch(
      raw,
      /ADD CONSTRAINT[\s\S]{0,200}ON DELETE CASCADE/i,
    )
  })

  it('refuse FK aux propriétés inattendues avant DROP (contrat M013 catalogue)', () => {
    assert.match(raw, /expected single pharmacy_id/)
    assert.match(raw, /expected public\.pharmacies/)
    assert.match(raw, /expected single id/)
    assert.match(raw, /expected SET NULL \(n\) per M013/)
    assert.match(raw, /expected NO ACTION \(a\) per M013/)
    assert.match(raw, /expected SIMPLE \(s\) per M013/)
    assert.match(raw, /expected NOT DEFERRABLE \/ IMMEDIATE per M013/)
    assert.match(raw, /is not VALIDATED; refusing DROP\/replace/)
    assert.match(raw, /c\.confdeltype/)
    assert.match(raw, /c\.confupdtype/)
    assert.match(raw, /c\.confmatchtype/)
    assert.match(raw, /c\.convalidated/)
  })

  it('fonction SECURITY DEFINER + search_path + VOLATILE + RETURNS uuid', () => {
    assert.match(
      raw,
      /CREATE FUNCTION public\.security_audit_log_append\([\s\S]*?RETURNS uuid[\s\S]*?SECURITY DEFINER[\s\S]*?VOLATILE[\s\S]*?SET search_path = pg_catalog/,
    )
    assert.match(raw, /INSERT INTO public\.security_audit_logs/)
  })

  it('validation stricte des actions et résultats (miroir M013)', () => {
    for (const action of [
      'team_member_created',
      'team_member_updated',
      'team_member_role_changed',
      'team_member_password_changed',
      'team_member_activated',
      'team_member_deactivated',
      'team_member_deleted',
      'pharmacy_suspended',
      'pharmacy_reactivated',
      'password_reset_completed',
    ]) {
      assert.match(raw, new RegExp(`'${action}'`))
    }
    assert.match(raw, /'success'/)
    assert.match(raw, /'failure'/)
    assert.match(raw, /action not allowed/)
    assert.match(raw, /result not allowed/)
  })

  it('deny_* search_path sécurisé', () => {
    assert.match(
      raw,
      /CREATE OR REPLACE FUNCTION public\.deny_security_audit_logs_mutation\(\)[\s\S]*?SET search_path = pg_catalog/,
    )
  })

  it('policy owner après transfert table', () => {
    const alterTableIdx = raw.indexOf(
      'ALTER TABLE public.security_audit_logs OWNER TO expiry_audit_owner',
    )
    const policyOwnerIdx = raw.indexOf(
      'CREATE POLICY security_audit_logs_insert_owner',
    )
    assert.ok(policyOwnerIdx > alterTableIdx)
    assert.match(
      raw,
      /CREATE POLICY security_audit_logs_insert_owner[\s\S]*FOR INSERT[\s\S]*TO expiry_audit_owner[\s\S]*WITH CHECK \(true\)/,
    )
  })

  it('ordre : OWNER → SET ROLE → REVOKE ALL → GRANT INSERT → policy owner', () => {
    const alterTableIdx = raw.indexOf(
      'ALTER TABLE public.security_audit_logs OWNER TO expiry_audit_owner',
    )
    assert.ok(alterTableIdx >= 0)

    const setRolePhaseDIdx = raw.indexOf(
      'SET LOCAL ROLE expiry_audit_owner',
      alterTableIdx,
    )
    const revokeAllMigratorIdx = raw.indexOf(
      'REVOKE ALL ON TABLE public.security_audit_logs FROM SESSION_USER',
      alterTableIdx,
    )
    const grantInsertAfterRevokeIdx = raw.indexOf(
      'GRANT INSERT ON TABLE public.security_audit_logs TO SESSION_USER',
      revokeAllMigratorIdx,
    )
    const policyOwnerIdx = raw.indexOf(
      'CREATE POLICY security_audit_logs_insert_owner',
      alterTableIdx,
    )

    assert.ok(setRolePhaseDIdx > alterTableIdx)
    assert.ok(revokeAllMigratorIdx > setRolePhaseDIdx)
    assert.ok(grantInsertAfterRevokeIdx > revokeAllMigratorIdx)
    assert.ok(policyOwnerIdx > grantInsertAfterRevokeIdx)

    // Un REVOKE avant OWNER n’est pas un substitut au correctif.
    const revokeBeforeOwner = raw.indexOf(
      'REVOKE ALL ON TABLE public.security_audit_logs FROM SESSION_USER',
    )
    assert.equal(revokeBeforeOwner, revokeAllMigratorIdx)
    assert.ok(revokeBeforeOwner > alterTableIdx)
  })

  it('append créée sous SET LOCAL ROLE expiry_audit_owner', () => {
    const setIdx = raw.indexOf('SET LOCAL ROLE expiry_audit_owner')
    const createIdx = raw.indexOf('CREATE FUNCTION public.security_audit_log_append')
    const resetIdx = raw.indexOf('RESET ROLE', createIdx)
    assert.ok(setIdx < createIdx && createIdx < resetIdx)
  })

  it('pas de CASCADE destructif / pas de DELETE données', () => {
    assert.doesNotMatch(raw, /DROP\s+TABLE/i)
    // Privilege name 'TRUNCATE' in ACL checks is OK; forbid TRUNCATE statements.
    assert.doesNotMatch(raw, /\bTRUNCATE\s+/i)
    assert.doesNotMatch(raw, /DELETE\s+FROM\s+public\.security_audit_logs/i)
    assert.doesNotMatch(raw, /DROP\s+CONSTRAINT[\s\S]{0,40}CASCADE/i)
    assert.doesNotMatch(
      raw,
      /ADD CONSTRAINT[\s\S]{0,200}ON DELETE CASCADE/i,
    )
  })

  // --- Contrats textuels des garde-fous fail-closed (≠ validation PostgreSQL réelle) ---

  it('refuse toute policy préexistante (pas seulement deux noms)', () => {
    assert.match(raw, /unexpected pre-existing RLS policy/)
    assert.match(
      raw,
      /FROM pg_catalog\.pg_policies[\s\S]*tablename = 'security_audit_logs'/,
    )
    assert.doesNotMatch(
      raw,
      /policy security_audit_logs_insert_migrator_tmp already exists; refusing/,
    )
  })

  it('refuse toute ACL explicite inattendue avant mutation', () => {
    assert.match(raw, /unexpected explicit table ACL on public\.security_audit_logs before mutation/)
    assert.match(raw, /aclexplode\(v_relacl\)/)
    assert.match(raw, /x\.grantee = 0/)
    assert.match(raw, /x\.grantee IS DISTINCT FROM v_relowner/)
  })

  it('vérifie la délégation CREATE (A owner | B GRANT OPTION | C pg_database_owner+datdba)', () => {
    const guard = raw.slice(
      raw.indexOf('DO $m015_guard$'),
      raw.indexOf('$m015_guard$;'),
    )
    const delegation = guard.slice(guard.indexOf('-- Délégation CREATE'))

    // Cas A : propriétaire direct via OID
    assert.match(
      delegation,
      /v_nspowner IS NOT DISTINCT FROM v_session_oid/,
    )

    // Cas B : CREATE WITH GRANT OPTION explicite migrateur (grantee = session OID, pas PUBLIC)
    assert.match(
      delegation,
      /x\.privilege_type = 'CREATE'[\s\S]*x\.is_grantable IS TRUE[\s\S]*x\.grantee = v_session_oid/,
    )

    // Cas C : pg_database_owner + datdba(current_database()) — comparaisons OID
    assert.match(
      delegation,
      /v_nspowner IS NOT DISTINCT FROM 'pg_database_owner'::regrole::oid/,
    )
    assert.match(
      delegation,
      /d\.datname = pg_catalog\.current_database\(\)/,
    )
    assert.match(
      delegation,
      /v_session_oid IS NOT DISTINCT FROM v_datdba/,
    )
    assert.match(
      delegation,
      /SELECT d\.datdba[\s\S]*FROM pg_catalog\.pg_database d/,
    )

    assert.match(delegation, /cannot GRANT CREATE on schema public/)
    assert.match(
      delegation,
      /need direct ownership, CREATE WITH GRANT OPTION held by the migrator, or pg_database_owner\+datdba match/,
    )
    assert.match(
      delegation,
      /PUBLIC grant \/ mere CREATE privilege is not sufficient/,
    )

    // has_schema_privilege(..., CREATE) n'est pas une preuve de délégation.
    assert.match(
      delegation,
      /has_schema_privilege\(\.\.\., 'CREATE'\) n'est PAS une preuve de délégation/,
    )
    // Expression alimentant v_can_delegate : catalogues OID/ACL seulement.
    const canDelegateExpr = delegation.slice(
      delegation.indexOf('SELECT\n    (v_nspowner'),
      delegation.indexOf('INTO v_can_delegate'),
    )
    assert.match(canDelegateExpr, /v_nspowner IS NOT DISTINCT FROM v_session_oid/)
    assert.match(canDelegateExpr, /x\.is_grantable IS TRUE/)
    assert.match(canDelegateExpr, /pg_database_owner'::regrole::oid/)
    assert.doesNotMatch(canDelegateExpr, /has_schema_privilege/)
  })

  it('délégation CREATE : refuse pg_database_owner sans match datdba ; refuse CREATE sans grant option hors C ; refuse PUBLIC', () => {
    const guard = raw.slice(
      raw.indexOf('DO $m015_guard$'),
      raw.indexOf('$m015_guard$;'),
    )
    const delegation = guard.slice(guard.indexOf('-- Délégation CREATE'))

    // C exige les DEUX conditions (AND) — schéma pg_database_owner seul insuffisant
    assert.match(
      delegation,
      /v_nspowner IS NOT DISTINCT FROM 'pg_database_owner'::regrole::oid[\s\S]*AND[\s\S]*v_session_oid IS NOT DISTINCT FROM v_datdba/,
    )

    // B exige is_grantable IS TRUE (CREATE nu insuffisant hors C)
    assert.match(
      delegation,
      /x\.is_grantable IS TRUE/,
    )

    // PUBLIC CREATE est refusé séparément (grantee = 0) avant la délégation
    assert.ok(guard.indexOf('PUBLIC must not have CREATE') < guard.indexOf('-- Délégation CREATE'))
    assert.match(
      guard,
      /x\.grantee = 0[\s\S]*x\.privilege_type = 'CREATE'[\s\S]*PUBLIC must not have CREATE/,
    )

    // Branche B ne prend jamais grantee = 0 (PUBLIC)
    const grantOptStart = delegation.indexOf('OR EXISTS (')
    const caseCStart = delegation.indexOf("OR (", grantOptStart + 1)
    const grantOptBranch = delegation.slice(grantOptStart, caseCStart)
    assert.match(grantOptBranch, /x\.grantee = v_session_oid/)
    assert.doesNotMatch(grantOptBranch, /x\.grantee = 0/)
    assert.doesNotMatch(grantOptBranch, /has_schema_privilege/)

    // Hors A/B/C : échec fail-closed (rôle non propriétaire sans grant option)
    assert.match(delegation, /IF NOT COALESCE\(v_can_delegate, false\)/)
  })

  it('refuse PUBLIC CREATE sur schema public avant mutation', () => {
    assert.match(
      raw,
      /PUBLIC must not have CREATE on schema public \(would transmit CREATE to expiry_audit_owner\)/,
    )
    const guard = raw.slice(
      raw.indexOf('DO $m015_guard$'),
      raw.indexOf('$m015_guard$;'),
    )
    assert.match(
      guard,
      /x\.grantee = 0[\s\S]*x\.privilege_type = 'CREATE'/,
    )
  })

  it('assert attributs complets expiry_app / expiry_runtime / expiry_audit_owner', () => {
    assert.match(
      raw,
      /expiry_app unexpected attributes[\s\S]*createdb=%[\s\S]*createrole=%/,
    )
    assert.match(
      raw,
      /expiry_runtime unexpected attributes[\s\S]*createdb=%[\s\S]*createrole=%/,
    )
    assert.match(
      raw,
      /expiry_audit_owner unexpected attributes[\s\S]*createdb=%[\s\S]*createrole=%/,
    )
    assert.match(
      raw,
      /v_role\.rolcanlogin[\s\S]*NOT v_role\.rolinherit[\s\S]*NOT v_role\.rolcreatedb[\s\S]*NOT v_role\.rolcreaterole/,
    )
  })

  it('ré-assert memberships M014 (options exactes + interdits + neon_superuser)', () => {
    assert.match(
      raw,
      /membership expiry_runtime ∈ expiry_app missing \(expected INHERIT FALSE, SET TRUE, ADMIN FALSE\)/,
    )
    assert.match(
      raw,
      /lacks operational SET \(INHERIT FALSE, ADMIN FALSE\) on expiry_audit_owner/,
    )
    assert.match(
      raw,
      /outside allowed \(operational SET TRUE\/INHERIT FALSE\/ADMIN FALSE or bootstrap/,
    )
    assert.match(raw, /forbidden membership: expiry_runtime member of an owner role/)
    assert.match(raw, /forbidden membership: expiry_app member of an owner role/)
    assert.match(raw, /forbidden membership between owner roles/)
    assert.match(
      raw,
      /must not be member of neon_superuser \(direct or indirect\)/,
    )
    assert.match(raw, /pg_catalog\.pg_has_role\([\s\S]*neon_superuser/)
  })

  it('contrôle ACL intermédiaire $m015_acl_mid$ (owner encore SESSION_USER)', () => {
    assert.ok(stmts.some((s) => /\$m015_acl_mid\$/i.test(s)))
    assert.match(raw, /expected table owner=session_user=/)
    assert.match(
      raw,
      /acl_mid: PUBLIC still has explicit privileges on security_audit_logs/,
    )
    assert.match(raw, /acl_mid: unexpected explicit table ACL grantee/)
    assert.match(raw, /acl_mid: expiry_app has % on security_audit_logs/)
    assert.match(raw, /acl_mid: expiry_runtime has % on security_audit_logs/)
    assert.match(raw, /acl_mid: SESSION_USER lacks INSERT/)
    assert.match(
      raw,
      /Pas d’exigence « INSERT uniquement » : session_user est encore propriétaire/,
    )
    // Forbid calling has_table_privilege with PUBLIC as role argument.
    assert.doesNotMatch(raw, /has_table_privilege\(\s*'public'\s*,/)
    assert.match(raw, /x\.grantee = 0/)
    assert.match(
      raw,
      /has_table_privilege\('expiry_app', 'public\.security_audit_logs'/,
    )
  })

  it('post-conditions finales $m015_post$', () => {
    assert.ok(stmts.some((s) => /\$m015_post\$/i.test(s)))
    assert.match(raw, /table owner is %, expected expiry_audit_owner/)
    assert.match(raw, /unexpected policy set/)
    assert.match(raw, /pg_catalog\.pg_policy/)
    assert.match(raw, /pg_catalog\.pg_get_expr\(pol\.polwithcheck/)
    assert.match(raw, /migrator_tmp policy contract mismatch/)
    assert.match(raw, /insert_owner policy contract mismatch/)
    assert.match(raw, /SESSION_USER must retain INSERT[\s\S]*Lot B/)
    assert.match(raw, /SESSION_USER must have INSERT only/)
    assert.match(
      raw,
      /expiry_audit_owner still has explicit CREATE on schema public/,
    )
    assert.match(
      raw,
      /expiry_audit_owner still has effective CREATE on schema public/,
    )
  })

  it('post table ACL : contrôles SESSION_USER / app / runtime via aclexplode (pas has_table_privilege effectif)', () => {
    const post = raw.slice(raw.indexOf('DO $m015_post$'), raw.indexOf('$m015_post$;'))

    // Pas de has_table_privilege(session_user|expiry_*) dans le post (héritage Neon).
    assert.doesNotMatch(post, /has_table_privilege\(\s*session_user/)
    assert.doesNotMatch(
      post,
      /has_table_privilege\(\s*'expiry_app'\s*,\s*'public\.security_audit_logs'/,
    )
    assert.doesNotMatch(
      post,
      /has_table_privilege\(\s*'expiry_runtime'\s*,\s*'public\.security_audit_logs'/,
    )

    // INSERT Lot B : présence ACL directe grantee = session OID
    assert.match(
      post,
      /aclexplode\(v_relacl\)[\s\S]*x\.grantee = v_session_oid[\s\S]*privilege_type = 'INSERT'[\s\S]*must retain INSERT/,
    )

    // INSERT only : boucle sur privilèges non-INSERT via aclexplode (pas has_table_privilege)
    assert.match(
      post,
      /'SELECT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'[\s\S]*aclexplode\(v_relacl\)[\s\S]*x\.grantee = v_session_oid[\s\S]*must have INSERT only/,
    )

    // Filet non-INSERT + sans GRANT OPTION
    assert.match(post, /SESSION_USER has non-INSERT explicit privileges on security_audit_logs/)
    assert.match(post, /SESSION_USER INSERT must not be WITH GRANT OPTION/)

    // app / runtime : aucune entrée ACL directe
    assert.match(
      post,
      /x\.grantee = v_app_oid[\s\S]*expiry_app has explicit privilege\(s\) on security_audit_logs/,
    )
    assert.match(
      post,
      /x\.grantee = v_runtime_oid[\s\S]*expiry_runtime has explicit privilege\(s\) on security_audit_logs/,
    )

    // Owner implicite toléré : filtre grantees hors v_relowner / v_session_oid
    assert.match(
      post,
      /x\.grantee IS DISTINCT FROM v_relowner[\s\S]*x\.grantee IS DISTINCT FROM v_session_oid/,
    )

    // Commentaire / intent : ne pas rejeter l’héritage neon_superuser via has_table_privilege
    assert.match(post, /ignore héritage Neon|héritage global[\s\S]*neon_superuser/i)
  })

  it('refuse CREATE effectif conservé après migration (sans tolérance PUBLIC)', () => {
    const post = raw.slice(raw.indexOf('DO $m015_post$'), raw.indexOf('$m015_post$;'))
    assert.match(
      post,
      /v_effective_create := has_schema_privilege\('expiry_audit_owner', 'public', 'CREATE'\)/,
    )
    assert.match(
      post,
      /IF v_effective_create THEN[\s\S]*still has effective CREATE on schema public/,
    )
    assert.doesNotMatch(post, /v_public_create/)
    assert.doesNotMatch(
      post,
      /NOT v_public_create[\s\S]*v_effective_create/,
    )
  })

  it('refuse INSERT migrateur WITH GRANT OPTION', () => {
    assert.match(
      raw,
      /SESSION_USER INSERT must not be WITH GRANT OPTION/,
    )
    assert.match(
      raw,
      /x\.grantee = v_session_oid[\s\S]*x\.is_grantable IS TRUE/,
    )
    assert.doesNotMatch(
      raw,
      /REVOKE INSERT ON TABLE public\.security_audit_logs FROM SESSION_USER/,
    )
  })

  it('ordre : acl_mid après policy migrator ; post après REVOKE CREATE', () => {
    const policyMigratorIdx = raw.indexOf(
      'CREATE POLICY security_audit_logs_insert_migrator_tmp',
    )
    const aclMidIdx = raw.indexOf('DO $m015_acl_mid$')
    const setRoleAppendIdx = raw.indexOf('SET LOCAL ROLE expiry_audit_owner')
    const revokeCreateIdx = raw.indexOf(
      'REVOKE CREATE ON SCHEMA public FROM expiry_audit_owner',
    )
    const postIdx = raw.indexOf('DO $m015_post$')

    assert.ok(policyMigratorIdx >= 0)
    assert.ok(aclMidIdx > policyMigratorIdx)
    assert.ok(setRoleAppendIdx > aclMidIdx)
    assert.ok(revokeCreateIdx > setRoleAppendIdx)
    assert.ok(postIdx > revokeCreateIdx)
  })

  it('conserve INSERT migrateur Lot B (GRANT initial + reset ACL post-OWNER)', () => {
    const grantInsertLotAIdx = raw.indexOf(
      'GRANT INSERT ON TABLE public.security_audit_logs TO SESSION_USER',
    )
    const alterTableIdx = raw.indexOf(
      'ALTER TABLE public.security_audit_logs OWNER TO expiry_audit_owner',
    )
    const revokeAllMigratorIdx = raw.indexOf(
      'REVOKE ALL ON TABLE public.security_audit_logs FROM SESSION_USER',
    )
    const grantInsertFinalIdx = raw.indexOf(
      'GRANT INSERT ON TABLE public.security_audit_logs TO SESSION_USER',
      revokeAllMigratorIdx,
    )

    assert.ok(grantInsertLotAIdx >= 0)
    assert.ok(grantInsertLotAIdx < alterTableIdx)
    assert.ok(revokeAllMigratorIdx > alterTableIdx)
    assert.ok(grantInsertFinalIdx > revokeAllMigratorIdx)
    assert.notEqual(grantInsertLotAIdx, grantInsertFinalIdx)

    assert.doesNotMatch(
      raw,
      /REVOKE INSERT ON TABLE public\.security_audit_logs FROM SESSION_USER/,
    )
    assert.match(raw, /SESSION_USER must retain INSERT on security_audit_logs \(Lot B\)/)
    assert.match(raw, /SESSION_USER must have INSERT only/)

    // État final : aucun GRANT non-INSERT table vers SESSION_USER ;
    // aucun GRANT table direct vers expiry_app / expiry_runtime.
    assert.doesNotMatch(
      raw,
      /GRANT\s+(SELECT|UPDATE|DELETE|TRUNCATE|REFERENCES|TRIGGER)\b[\s\S]{0,80}security_audit_logs[\s\S]{0,40}SESSION_USER/i,
    )
    assert.doesNotMatch(
      raw,
      /GRANT\s+\w+\b[\s\S]{0,80}security_audit_logs[\s\S]{0,40}expiry_app/i,
    )
    assert.doesNotMatch(
      raw,
      /GRANT\s+\w+\b[\s\S]{0,80}security_audit_logs[\s\S]{0,40}expiry_runtime/i,
    )
  })

  // --- Contrats textuels postconditions append (≠ validation PostgreSQL réelle) ---

  it('post append : résolution typée to_regprocedure + branche IS NULL (fonction absente)', () => {
    const post = raw.slice(raw.indexOf('DO $m015_post$'), raw.indexOf('$m015_post$;'))
    assert.match(
      post,
      /v_append_oid\s*:=\s*pg_catalog\.to_regprocedure\(\s*'public\.security_audit_log_append\(uuid, uuid, text, uuid, text, jsonb\)'\s*\)/,
    )
    assert.match(post, /IF v_append_oid IS NULL THEN/)
    assert.match(
      post,
      /function public\.security_audit_log_append\(uuid, uuid, text, uuid, text, jsonb\) missing/,
    )
    // Ancien filtre textuel types-only sur identity_arguments : interdit
    assert.doesNotMatch(
      post,
      /pg_get_function_identity_arguments\([^)]*\)[\s\S]{0,40}=\s*'uuid, uuid, text, uuid, text, jsonb'/,
    )
    assert.doesNotMatch(post, /v_append_count/)
  })

  it('post append : lecture pg_proc par OID + refus des surcharges publiques', () => {
    const post = raw.slice(raw.indexOf('DO $m015_post$'), raw.indexOf('$m015_post$;'))
    assert.match(
      post,
      /FROM pg_catalog\.pg_proc p\s+WHERE p\.oid = v_append_oid/,
    )
    assert.match(
      post,
      /proname = 'security_audit_log_append'[\s\S]*p\.oid IS DISTINCT FROM v_append_oid/,
    )
    assert.match(
      post,
      /unexpected overload of public\.security_audit_log_append \(only exact signature allowed\)/,
    )
  })

  it('post append : propriétaire expiry_audit_owner + prosecdef + provolatile', () => {
    const post = raw.slice(raw.indexOf('DO $m015_post$'), raw.indexOf('$m015_post$;'))
    assert.match(post, /p\.proowner/)
    assert.match(
      post,
      /v_proowner IS DISTINCT FROM v_audit_oid/,
    )
    assert.match(
      post,
      /security_audit_log_append owner oid=%; expected expiry_audit_owner oid=%/,
    )
    assert.match(post, /p\.prosecdef/)
    assert.match(post, /v_prosecdef IS DISTINCT FROM true/)
    assert.match(
      post,
      /security_audit_log_append prosecdef=%; expected true \(SECURITY DEFINER\)/,
    )
    assert.match(post, /p\.provolatile/)
    assert.match(post, /v_provolatile IS DISTINCT FROM 'v'/)
    assert.match(
      post,
      /security_audit_log_append provolatile=''%''; expected ''v'' \(VOLATILE\)/,
    )
  })

  it('post append : proconfig exactement search_path=pg_catalog', () => {
    const post = raw.slice(raw.indexOf('DO $m015_post$'), raw.indexOf('$m015_post$;'))
    assert.match(post, /p\.proconfig/)
    assert.match(
      post,
      /v_proconfig IS DISTINCT FROM ARRAY\['search_path=pg_catalog'\]::text\[\]/,
    )
    assert.match(
      post,
      /security_audit_log_append proconfig=%; expected exactly \{search_path=pg_catalog\}/,
    )
  })

  it('post append : ACL via aclexplode(proacl) ; refuse PUBLIC / expiry_app ; exige SESSION_USER + runtime', () => {
    const post = raw.slice(raw.indexOf('DO $m015_post$'), raw.indexOf('$m015_post$;'))
    assert.match(post, /pg_catalog\.aclexplode\(v_proacl\)/)
    assert.match(post, /x\.grantee = 0[\s\S]*x\.privilege_type = 'EXECUTE'/)
    assert.match(
      post,
      /PUBLIC has explicit EXECUTE on security_audit_log_append/,
    )
    // Contrôle réel : aucun appel has_function_privilege(..., 'EXECUTE') sur la fonction append.
    assert.doesNotMatch(
      post,
      /has_function_privilege\([^)]*security_audit_log_append/,
    )
    assert.doesNotMatch(post, /has_function_privilege\(\s*'PUBLIC'\s*,/)
    assert.doesNotMatch(post, /has_function_privilege\(\s*'public'\s*,/)

    assert.match(
      post,
      /x\.grantee = v_session_oid[\s\S]*x\.privilege_type = 'EXECUTE'/,
    )
    assert.match(
      post,
      /SESSION_USER lacks explicit EXECUTE on security_audit_log_append/,
    )
    assert.match(
      post,
      /x\.grantee = v_runtime_oid[\s\S]*x\.privilege_type = 'EXECUTE'/,
    )
    assert.match(
      post,
      /expiry_runtime lacks explicit EXECUTE on security_audit_log_append/,
    )
    assert.match(
      post,
      /x\.grantee = v_app_oid[\s\S]*x\.privilege_type = 'EXECUTE'/,
    )
    assert.match(
      post,
      /expiry_app has explicit EXECUTE on security_audit_log_append/,
    )
  })

  it('post append : grantees attendus SESSION_USER + runtime + owner ; refuse inattendus / GRANT OPTION tiers', () => {
    const post = raw.slice(raw.indexOf('DO $m015_post$'), raw.indexOf('$m015_post$;'))
    assert.match(
      post,
      /Grantees explicites attendus : SESSION_USER \+ expiry_runtime \+ expiry_audit_owner/,
    )
    assert.match(
      post,
      /unexpected explicit function ACL grantee\(s\) on security_audit_log_append/,
    )
    assert.match(
      post,
      /x\.grantee IS DISTINCT FROM v_session_oid[\s\S]*x\.grantee IS DISTINCT FROM v_runtime_oid[\s\S]*x\.grantee IS DISTINCT FROM v_audit_oid/,
    )
    assert.match(
      post,
      /x\.grantee = v_audit_oid[\s\S]*x\.privilege_type IS DISTINCT FROM 'EXECUTE'/,
    )
    assert.match(
      post,
      /expiry_audit_owner has non-EXECUTE explicit privilege\(s\) on security_audit_log_append/,
    )
    assert.match(
      post,
      /SESSION_USER EXECUTE on security_audit_log_append must not be WITH GRANT OPTION/,
    )
    assert.match(
      post,
      /expiry_runtime EXECUTE on security_audit_log_append must not be WITH GRANT OPTION/,
    )
    // Filet GRANT OPTION : tiers uniquement (propriétaire exclu — représentation ACL PG)
    assert.match(
      post,
      /x\.privilege_type = 'EXECUTE'[\s\S]*x\.is_grantable IS TRUE[\s\S]*x\.grantee IS DISTINCT FROM v_audit_oid/,
    )
    assert.match(
      post,
      /EXECUTE WITH GRANT OPTION present on security_audit_log_append/,
    )
    assert.match(post, /PUBLIC has explicit EXECUTE on security_audit_log_append/)
    assert.match(post, /expiry_app has explicit EXECUTE on security_audit_log_append/)
  })

  it('post append : proacl IS NULL n’est pas une preuve de conformité', () => {
    const post = raw.slice(raw.indexOf('DO $m015_post$'), raw.indexOf('$m015_post$;'))
    assert.match(post, /v_proacl IS NULL/)
    assert.match(
      post,
      /security_audit_log_append proacl IS NULL \(default ACL would grant PUBLIC EXECUTE; refusing\)/,
    )
    // Ne pas traiter NULL comme succès silencieux (pas de branche IF NULL THEN OK).
    assert.doesNotMatch(
      post,
      /IF v_proacl IS NULL THEN[\s\S]{0,80}RETURN/,
    )
  })
})
