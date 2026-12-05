/**
 * Tests du runner migrateSecurityAuditLogsClosure (F09-M022) — sans connexion Neon.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import fs from 'node:fs'
import { CliSafeError, formatCliFailure } from './cliSafeError.js'
import {
  ALLOWED_STAGING_DATABASE,
  ALLOWED_STAGING_HOSTNAME,
  CONFIRM_VALUE,
  DEFAULT_SQL_FILE,
  assertAllowedStagingTarget,
  parseDatabaseTarget,
  requireDatabaseUrl,
  requireMigrationConfirm,
  runSecurityAuditLogsClosureMigration,
  splitSqlStatements,
} from './migrateSecurityAuditLogsClosure.js'

const STAGING_URL = `postgresql://u:p@${ALLOWED_STAGING_HOSTNAME}/${ALLOWED_STAGING_DATABASE}`

describe('migrateSecurityAuditLogsClosure — garde-fous runner', () => {
  it('exige DATABASE_URL', () => {
    assert.throws(() => requireDatabaseUrl({}), /DATABASE_URL manquante/)
  })

  it('exige CONFIRM=SECURITY_AUDIT_LOGS_CLOSURE', () => {
    assert.throws(() => requireMigrationConfirm({}), /Confirmation refusée/)
    assert.throws(
      () => requireMigrationConfirm({ CONFIRM: 'SECURITY_AUDIT_OWNER' }),
      /Confirmation refusée/,
    )
    assert.doesNotThrow(() =>
      requireMigrationConfirm({ CONFIRM: CONFIRM_VALUE }),
    )
    assert.equal(CONFIRM_VALUE, 'SECURITY_AUDIT_LOGS_CLOSURE')
  })

  it('parse la cible sans secrets', () => {
    const target = parseDatabaseTarget(
      `postgresql://u:secret@${ALLOWED_STAGING_HOSTNAME}/${ALLOWED_STAGING_DATABASE}`,
    )
    assert.equal(target.hostname, ALLOWED_STAGING_HOSTNAME)
    assert.equal(target.database, ALLOWED_STAGING_DATABASE)
    assert.doesNotMatch(JSON.stringify(target), /secret/)
  })

  it('hôte staging exact + base neondb acceptés', () => {
    assert.doesNotThrow(() =>
      assertAllowedStagingTarget({
        hostname: ALLOWED_STAGING_HOSTNAME,
        database: ALLOWED_STAGING_DATABASE,
      }),
    )
    assert.equal(
      ALLOWED_STAGING_HOSTNAME,
      'ep-winter-unit-b9z0h1g3-pooler.c-7.eu-central-1.aws.neon.tech',
    )
    assert.equal(ALLOWED_STAGING_DATABASE, 'neondb')
  })

  it('hôte Production refusé', () => {
    assert.throws(
      () =>
        assertAllowedStagingTarget({
          hostname: 'ep-prod-example-pooler.c-7.eu-central-1.aws.neon.tech',
          database: ALLOWED_STAGING_DATABASE,
        }),
      (err) => {
        assert.ok(err instanceof CliSafeError)
        assert.equal(err.code, 'TARGET_NOT_ALLOWED')
        assert.match(err.message, /n’est pas le Neon staging autorisé/)
        assert.match(err.message, /host=ep-prod-example-pooler/)
        assert.match(err.message, /database=neondb/)
        assert.doesNotMatch(err.message, /postgresql:\/\//)
        return true
      },
    )
  })

  it('hôte similaire ou suffixe frauduleux refusé', () => {
    assert.throws(
      () =>
        assertAllowedStagingTarget({
          hostname: `${ALLOWED_STAGING_HOSTNAME}.evil`,
          database: ALLOWED_STAGING_DATABASE,
        }),
      (err) => err instanceof CliSafeError && err.code === 'TARGET_NOT_ALLOWED',
    )
    assert.throws(
      () =>
        assertAllowedStagingTarget({
          hostname: `evil.${ALLOWED_STAGING_HOSTNAME}`,
          database: ALLOWED_STAGING_DATABASE,
        }),
      (err) => err instanceof CliSafeError && err.code === 'TARGET_NOT_ALLOWED',
    )
    assert.throws(
      () =>
        assertAllowedStagingTarget({
          hostname:
            'ep-winter-unit-b9z0h1g2-pooler.c-7.eu-central-1.aws.neon.tech',
          database: ALLOWED_STAGING_DATABASE,
        }),
      (err) => err instanceof CliSafeError && err.code === 'TARGET_NOT_ALLOWED',
    )
  })

  it('mauvaise base refusée', () => {
    assert.throws(
      () =>
        assertAllowedStagingTarget({
          hostname: ALLOWED_STAGING_HOSTNAME,
          database: 'production',
        }),
      (err) => {
        assert.ok(err instanceof CliSafeError)
        assert.equal(err.code, 'TARGET_NOT_ALLOWED')
        assert.match(err.message, /database=production/)
        assert.match(err.message, /attendu.*database=neondb/)
        return true
      },
    )
  })

  it('cible refusée : createClient jamais appelé, aucune requête SQL', async () => {
    let clientBuilt = false
    let queryCalled = false
    let transactionCalled = false
    await assert.rejects(
      () =>
        runSecurityAuditLogsClosureMigration({
          env: {
            DATABASE_URL:
              'postgresql://u:secret@ep-prod.example.neon.tech/neondb',
            CONFIRM: CONFIRM_VALUE,
          },
          createClient: () => {
            clientBuilt = true
            return {
              query: () => {
                queryCalled = true
              },
              transaction: async () => {
                transactionCalled = true
              },
            }
          },
          log: () => {},
        }),
      (err) => {
        assert.ok(err instanceof CliSafeError)
        assert.equal(err.code, 'TARGET_NOT_ALLOWED')
        assert.match(err.message, /host=ep-prod\.example\.neon\.tech/)
        assert.match(err.message, /database=neondb/)
        assert.doesNotMatch(err.message, /secret/)
        assert.doesNotMatch(err.message, /postgresql:\/\//)
        return true
      },
    )
    assert.equal(clientBuilt, false)
    assert.equal(queryCalled, false)
    assert.equal(transactionCalled, false)
  })

  it('refuse sans confirmation', async () => {
    let clientBuilt = false
    await assert.rejects(
      () =>
        runSecurityAuditLogsClosureMigration({
          env: {
            DATABASE_URL: STAGING_URL,
          },
          createClient: () => {
            clientBuilt = true
            return { query: () => {}, transaction: async () => {} }
          },
          log: () => {},
        }),
      /Confirmation refusée/,
    )
    assert.equal(clientBuilt, false)
  })

  it('exécute une seule transaction (client mock) sur staging exact', async () => {
    /** @type {unknown[][]} */
    const transactions = []
    const result = await runSecurityAuditLogsClosureMigration({
      env: {
        DATABASE_URL: STAGING_URL,
        CONFIRM: CONFIRM_VALUE,
      },
      createClient: () => ({
        query: (s) => ({ __stmt: String(s) }),
        transaction: async (queries) => {
          transactions.push(queries)
        },
      }),
      readSqlFile: () => 'SELECT 1;\nSELECT 2;',
      log: () => {},
    })
    assert.equal(result.ok, true)
    assert.equal(result.target.hostname, ALLOWED_STAGING_HOSTNAME)
    assert.equal(result.target.database, ALLOWED_STAGING_DATABASE)
    assert.equal(result.statementCount, 2)
    assert.equal(transactions.length, 1)
    assert.deepEqual(transactions[0], [
      { __stmt: 'SELECT 1' },
      { __stmt: 'SELECT 2' },
    ])
  })

  it('échec transaction : CliSafeError sans fuite', async () => {
    const cause = new Error('fail postgresql://user:PASSWORD@host/db')
    cause.code = '42501'
    await assert.rejects(
      () =>
        runSecurityAuditLogsClosureMigration({
          env: {
            DATABASE_URL: STAGING_URL,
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
        }),
      (err) => {
        assert.ok(err instanceof CliSafeError)
        const out = formatCliFailure({
          script: 'migrateSecurityAuditLogsClosure',
          err,
        })
        assert.doesNotMatch(out, /PASSWORD/)
        return true
      },
    )
  })
})

describe('migrateSecurityAuditLogsClosure — contrat SQL 022 (texte)', () => {
  const raw = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')

  it('pointe DEFAULT_SQL_FILE vers sql/022_security_audit_logs_closure.sql', () => {
    assert.match(
      DEFAULT_SQL_FILE,
      /sql[/\\]022_security_audit_logs_closure\.sql$/,
    )
    assert.equal(fs.existsSync(DEFAULT_SQL_FILE), true)
  })

  it('découpe le fichier 022 (dollar-quotes)', () => {
    const stmts = splitSqlStatements(raw)
    assert.ok(stmts.length >= 4)
    assert.ok(stmts.some((s) => /\$m022_guard\$/i.test(s)))
    assert.ok(stmts.some((s) => /\$m022_revoke\$/i.test(s)))
    assert.ok(stmts.some((s) => /\$m022_post\$/i.test(s)))
    assert.ok(
      stmts.some((s) =>
        /DROP POLICY IF EXISTS security_audit_logs_insert_migrator_tmp/i.test(
          s,
        ),
      ),
    )
  })

  it('guards : PG16, session, audit_owner SET, table FORCE RLS, insert_owner, append', () => {
    assert.match(raw, /requires PostgreSQL 16\+/)
    assert.match(raw, /current_user \(%\) <> session_user/)
    assert.match(raw, /expiry_audit_owner missing/)
    assert.match(raw, /lacks operational SET on expiry_audit_owner/)
    assert.match(raw, /expiry_runtime missing/)
    assert.match(raw, /table public\.security_audit_logs missing/)
    assert.match(raw, /table owner is %, expected expiry_audit_owner/)
    assert.match(raw, /must have RLS ENABLE \+ FORCE/)
    assert.match(
      raw,
      /policy security_audit_logs_insert_owner missing or contract mismatch/,
    )
    assert.match(raw, /security_audit_log_append\(uuid,uuid,text,uuid,text,jsonb\) missing/)
  })

  it('guards phase 0 : migrator_tmp — lecture polcmd + contrat M015 si présente', () => {
    assert.match(
      raw,
      /SELECT pol\.polcmd,\s*pol\.polroles,\s*pg_catalog\.pg_get_expr\(pol\.polwithcheck,\s*pol\.polrelid\)[\s\S]*?pol\.polname = 'security_audit_logs_insert_migrator_tmp'/,
    )
    assert.match(
      raw,
      /pol\.polname = 'security_audit_logs_insert_migrator_tmp'[\s\S]*?IF FOUND THEN[\s\S]*?v_polcmd IS DISTINCT FROM 'a'::"char"/,
    )
    assert.match(
      raw,
      /pol\.polname = 'security_audit_logs_insert_migrator_tmp'[\s\S]*?IF FOUND THEN[\s\S]*?v_polroles IS DISTINCT FROM ARRAY\[v_session_oid\]::oid\[\]/,
    )
    assert.match(
      raw,
      /pol\.polname = 'security_audit_logs_insert_migrator_tmp'[\s\S]*?IF FOUND THEN[\s\S]*?v_with_check IS DISTINCT FROM 'true'/,
    )
    assert.match(
      raw,
      /policy security_audit_logs_insert_migrator_tmp contract mismatch/,
    )
  })

  it('DROP uniquement migrator_tmp ; conserve insert_owner', () => {
    assert.match(
      raw,
      /DROP POLICY IF EXISTS security_audit_logs_insert_migrator_tmp\s+ON public\.security_audit_logs/,
    )
    assert.doesNotMatch(
      raw,
      /DROP\s+POLICY(?:\s+IF\s+EXISTS)?\s+security_audit_logs_insert_owner\b/i,
    )
    assert.match(raw, /SET LOCAL ROLE expiry_audit_owner/)
    assert.match(raw, /RESET ROLE/)
  })

  it('REVOKE INSERT ciblé : grantee SESSION_USER + grantor expiry_audit_owner', () => {
    assert.match(raw, /x\.grantee = v_session_oid/)
    assert.match(raw, /x\.grantor = v_audit_oid/)
    assert.match(raw, /x\.privilege_type = 'INSERT'/)
    assert.match(
      raw,
      /REVOKE INSERT ON TABLE public\.security_audit_logs FROM %I/,
    )
    assert.doesNotMatch(
      raw,
      /REVOKE\s+(ALL|SELECT|UPDATE|DELETE|TRUNCATE)/i,
    )
    assert.doesNotMatch(
      raw,
      /REVOKE INSERT[\s\S]*FROM expiry_runtime/,
    )
    assert.doesNotMatch(
      raw,
      /REVOKE INSERT[\s\S]*FROM expiry_audit_owner/,
    )
  })

  it('post : absence policy tmp ; insert_owner présent ; INSERT ciblé absent', () => {
    assert.match(
      raw,
      /unexpected policy set: %/,
    )
    assert.match(
      raw,
      /ARRAY\['security_audit_logs_insert_owner'\]/,
    )
    assert.match(raw, /insert_owner contract mismatch/)
    assert.match(
      raw,
      /SESSION_USER still has explicit INSERT on security_audit_logs granted by expiry_audit_owner/,
    )
    // Ne pas exiger l'absence de toute ACL SESSION_USER
    assert.doesNotMatch(
      raw,
      /SESSION_USER still has explicit privilege\(s\) on security_audit_logs/,
    )
    assert.doesNotMatch(raw, /has_table_privilege\([^)]*INSERT/)
  })

  it('post : append DEFINER intact + triggers append-only inchangés', () => {
    assert.match(raw, /security_audit_log_append owner altered/)
    assert.match(raw, /security_audit_log_append is not SECURITY DEFINER/)
    assert.match(raw, /security_audit_log_append proconfig altered/)
    assert.match(raw, /expiry_runtime lacks EXECUTE on security_audit_log_append/)
    assert.match(raw, /SESSION_USER lacks EXECUTE on security_audit_log_append/)
    assert.match(
      raw,
      /security_audit_logs_no_delete,security_audit_logs_no_update/,
    )
    assert.match(raw, /unexpected trigger set on security_audit_logs/)
  })

  it('aucune mutation hors périmètre (append, OWNER, triggers, runtime grants)', () => {
    assert.doesNotMatch(
      raw,
      /CREATE\s+(OR\s+REPLACE\s+)?FUNCTION\s+public\.security_audit_log_append/i,
    )
    assert.doesNotMatch(
      raw,
      /ALTER\s+TABLE\s+public\.security_audit_logs\s+OWNER\s+TO/i,
    )
    assert.doesNotMatch(raw, /DROP\s+TRIGGER/i)
    assert.doesNotMatch(raw, /CREATE\s+TRIGGER/i)
    assert.doesNotMatch(
      raw,
      /GRANT\s+(SELECT|INSERT|UPDATE|DELETE|ALL)[\s\S]{0,80}ON\s+TABLE\s+public\.security_audit_logs/i,
    )
    assert.doesNotMatch(
      raw,
      /ALTER\s+ROLE|CREATE\s+ROLE|DROP\s+ROLE/i,
    )
    assert.doesNotMatch(raw, /GRANT\s+.+\s+TO\s+expiry_runtime/i)
    assert.doesNotMatch(raw, /neon_superuser/)
    assert.doesNotMatch(raw, /pg_write_all_data/)
  })

  it('idempotente : DROP IF EXISTS + REVOKE conditionnel', () => {
    assert.match(raw, /DROP POLICY IF EXISTS security_audit_logs_insert_migrator_tmp/)
    assert.match(raw, /v_has_targeted_insert/)
    assert.match(raw, /IF v_has_targeted_insert THEN/)
  })
})
