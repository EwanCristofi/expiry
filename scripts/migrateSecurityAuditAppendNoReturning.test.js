/**
 * Tests du runner migrateSecurityAuditAppendNoReturning (F09-M025) — sans connexion Neon.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import fs from 'node:fs'
import { CliSafeError, formatCliFailure } from './cliSafeError.js'
import {
  ALLOWED_STAGING_HOSTNAME,
  CONFIRM_VALUE,
  DEFAULT_SQL_FILE,
  assertAllowedStagingTarget,
  parseDatabaseTarget,
  requireDatabaseUrl,
  requireMigrationConfirm,
  runSecurityAuditAppendNoReturningMigration,
  splitSqlStatements,
} from './migrateSecurityAuditAppendNoReturning.js'

const STAGING_URL = `postgresql://u:p@${ALLOWED_STAGING_HOSTNAME}/neondb`

describe('migrateSecurityAuditAppendNoReturning — garde-fous runner', () => {
  it('exige DATABASE_URL', () => {
    assert.throws(() => requireDatabaseUrl({}), /DATABASE_URL manquante/)
  })

  it('exige CONFIRM=SECURITY_AUDIT_APPEND_NO_RETURNING', () => {
    assert.throws(() => requireMigrationConfirm({}), /Confirmation refusée/)
    assert.throws(
      () => requireMigrationConfirm({ CONFIRM: 'SECURITY_AUDIT_OWNER' }),
      /Confirmation refusée/,
    )
    assert.doesNotThrow(() =>
      requireMigrationConfirm({ CONFIRM: CONFIRM_VALUE }),
    )
    assert.equal(CONFIRM_VALUE, 'SECURITY_AUDIT_APPEND_NO_RETURNING')
  })

  it('parse la cible sans secrets', () => {
    const target = parseDatabaseTarget(
      `postgresql://u:secret@${ALLOWED_STAGING_HOSTNAME}/neondb`,
    )
    assert.equal(target.hostname, ALLOWED_STAGING_HOSTNAME)
    assert.doesNotMatch(JSON.stringify(target), /secret/)
  })

  it('hôte staging exact accepté', () => {
    assert.doesNotThrow(() =>
      assertAllowedStagingTarget({
        hostname: ALLOWED_STAGING_HOSTNAME,
        database: 'neondb',
      }),
    )
    assert.equal(
      ALLOWED_STAGING_HOSTNAME,
      'ep-winter-unit-b9z0h1g3-pooler.c-7.eu-central-1.aws.neon.tech',
    )
  })

  it('hôte Production refusé', () => {
    assert.throws(
      () =>
        assertAllowedStagingTarget({
          hostname: 'ep-prod-example-pooler.c-7.eu-central-1.aws.neon.tech',
          database: 'neondb',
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

  it('hôte proche mais différent refusé', () => {
    assert.throws(
      () =>
        assertAllowedStagingTarget({
          hostname:
            'ep-winter-unit-b9z0h1g3-pooler.c-7.eu-central-1.aws.neon.tech.evil',
          database: 'neondb',
        }),
      (err) => err instanceof CliSafeError && err.code === 'TARGET_NOT_ALLOWED',
    )
    assert.throws(
      () =>
        assertAllowedStagingTarget({
          hostname:
            'ep-winter-unit-b9z0h1g2-pooler.c-7.eu-central-1.aws.neon.tech',
          database: 'neondb',
        }),
      (err) => err instanceof CliSafeError && err.code === 'TARGET_NOT_ALLOWED',
    )
  })

  it('sous-domaine ajouté refusé', () => {
    assert.throws(
      () =>
        assertAllowedStagingTarget({
          hostname: `evil.${ALLOWED_STAGING_HOSTNAME}`,
          database: 'neondb',
        }),
      (err) => err instanceof CliSafeError && err.code === 'TARGET_NOT_ALLOWED',
    )
  })

  it('suffixe ajouté refusé', () => {
    assert.throws(
      () =>
        assertAllowedStagingTarget({
          hostname: `${ALLOWED_STAGING_HOSTNAME}.extra`,
          database: 'neondb',
        }),
      (err) => err instanceof CliSafeError && err.code === 'TARGET_NOT_ALLOWED',
    )
  })

  it('cible refusée : createClient jamais appelé, aucune requête SQL', async () => {
    let clientBuilt = false
    let queryCalled = false
    let transactionCalled = false
    await assert.rejects(
      () =>
        runSecurityAuditAppendNoReturningMigration({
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
        runSecurityAuditAppendNoReturningMigration({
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
    const result = await runSecurityAuditAppendNoReturningMigration({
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
        runSecurityAuditAppendNoReturningMigration({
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
          script: 'migrateSecurityAuditAppendNoReturning',
          err,
        })
        assert.doesNotMatch(out, /PASSWORD/)
        return true
      },
    )
  })
})

describe('migrateSecurityAuditAppendNoReturning — contrat SQL 025 (texte)', () => {
  const raw = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')
  const stmts = splitSqlStatements(raw)
  const fnSql =
    stmts.find((s) =>
      /CREATE\s+OR\s+REPLACE\s+FUNCTION\s+public\.security_audit_log_append/i.test(
        s,
      ),
    ) ?? ''

  it('pointe DEFAULT_SQL_FILE vers sql/025_security_audit_append_no_returning.sql', () => {
    assert.match(
      DEFAULT_SQL_FILE,
      /sql[/\\]025_security_audit_append_no_returning\.sql$/,
    )
    assert.equal(fs.existsSync(DEFAULT_SQL_FILE), true)
  })

  it('découpe le fichier 025 (dollar-quotes)', () => {
    assert.ok(stmts.length >= 5)
    assert.ok(stmts.some((s) => /\$m025_guard\$/i.test(s)))
    assert.ok(stmts.some((s) => /\$m025_post\$/i.test(s)))
    assert.ok(stmts.some((s) => /\$append\$/i.test(s)))
    assert.ok(fnSql.length > 0)
  })

  it('idempotente : CREATE OR REPLACE (rejeu OK)', () => {
    assert.match(
      raw,
      /CREATE OR REPLACE FUNCTION public\.security_audit_log_append/,
    )
    assert.match(raw, /Idempotente/)
    assert.doesNotMatch(
      raw,
      /CREATE FUNCTION public\.security_audit_log_append/,
    )
  })

  it('guards : PG16, session, audit_owner SET, table FORCE RLS, insert_owner seul, append', () => {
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
      /unexpected policy set \(expected insert_owner only \/ M022\)/,
    )
    assert.match(
      raw,
      /policy security_audit_logs_insert_owner missing or contract mismatch/,
    )
    assert.match(
      raw,
      /security_audit_log_append\(uuid,uuid,text,uuid,text,jsonb\) missing/,
    )
    assert.match(raw, /cannot GRANT CREATE on schema public/)
  })

  it('fonction : signature, DEFINER, search_path, VOLATILE, RETURNS uuid inchangés', () => {
    assert.match(
      fnSql,
      /CREATE OR REPLACE FUNCTION public\.security_audit_log_append\(\s*p_pharmacy_id uuid,\s*p_actor_user_id uuid,\s*p_action text,\s*p_target_user_id uuid,\s*p_result text,\s*p_metadata jsonb DEFAULT '\{\}'::jsonb\s*\)\s*RETURNS uuid\s*LANGUAGE plpgsql\s*SECURITY DEFINER\s*VOLATILE\s*SET search_path = pg_catalog/s,
    )
  })

  it('corps : UUID pré-généré, INSERT id explicite, aucun RETURNING', () => {
    assert.match(fnSql, /v_id := pg_catalog\.gen_random_uuid\(\)/)
    assert.match(
      fnSql,
      /INSERT INTO public\.security_audit_logs \(\s*id,\s*pharmacy_id,/s,
    )
    assert.match(fnSql, /VALUES \(\s*v_id,/s)
    assert.match(fnSql, /RETURN v_id/)
    assert.doesNotMatch(fnSql, /RETURNING/)
    assert.doesNotMatch(raw, /RETURNING\s+id/i)
  })

  it('validations inchangées (actions / résultats / metadata)', () => {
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
      assert.match(fnSql, new RegExp(`'${action}'`))
    }
    assert.match(fnSql, /'success'/)
    assert.match(fnSql, /'failure'/)
    assert.match(fnSql, /action not allowed/)
    assert.match(fnSql, /result not allowed/)
    assert.match(fnSql, /metadata must be a JSON object/)
  })

  it('CREATE temporaire sous audit_owner puis REVOKE ; pas de GRANT EXECUTE', () => {
    assert.match(raw, /GRANT CREATE ON SCHEMA public TO expiry_audit_owner/)
    assert.match(raw, /SET LOCAL ROLE expiry_audit_owner/)
    assert.match(raw, /REVOKE CREATE ON SCHEMA public FROM expiry_audit_owner/)
    assert.doesNotMatch(
      raw,
      /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+public\.security_audit_log_append/i,
    )
    assert.doesNotMatch(
      raw,
      /REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.security_audit_log_append/i,
    )
  })

  it('post : owner / DEFINER / search_path / ACL EXECUTE / pas de RETURNING / insert_owner seul', () => {
    assert.match(raw, /security_audit_log_append owner altered/)
    assert.match(raw, /security_audit_log_append is not SECURITY DEFINER/)
    assert.match(raw, /security_audit_log_append proconfig altered/)
    assert.match(raw, /expiry_runtime lacks EXECUTE on security_audit_log_append/)
    assert.match(raw, /SESSION_USER lacks EXECUTE on security_audit_log_append/)
    assert.match(
      raw,
      /expiry_identity_owner lacks EXECUTE on security_audit_log_append/,
    )
    assert.match(raw, /body still contains RETURNING/)
    assert.match(raw, /definition still contains RETURNING/)
    assert.match(raw, /missing pg_catalog\.gen_random_uuid/)
    assert.match(raw, /gen_random_uuid\(\) must be generated before INSERT/)
    assert.match(raw, /ARRAY\['security_audit_logs_insert_owner'\]/)
    assert.match(raw, /SELECT\/ALL policy present on security_audit_logs/)
    assert.match(
      raw,
      /expiry_audit_owner still has explicit CREATE on schema public/,
    )
  })

  it('aucune mutation hors périmètre (policies, tables, identity, GRANTs table)', () => {
    assert.doesNotMatch(raw, /CREATE\s+POLICY/i)
    assert.doesNotMatch(raw, /DROP\s+POLICY/i)
    assert.doesNotMatch(
      raw,
      /GRANT\s+(SELECT|INSERT|UPDATE|DELETE|ALL)[\s\S]{0,80}ON\s+TABLE\s+public\.(security_audit_logs|pharmacies)/i,
    )
    assert.doesNotMatch(
      raw,
      /REVOKE\s+(SELECT|INSERT|UPDATE|DELETE|ALL)[\s\S]{0,80}ON\s+TABLE\s+public\.(security_audit_logs|pharmacies)/i,
    )
    assert.doesNotMatch(
      raw,
      /ALTER\s+TABLE\s+public\.security_audit_logs\s+OWNER\s+TO/i,
    )
    assert.doesNotMatch(raw, /CREATE\s+FUNCTION\s+public\.team_member_/i)
    assert.doesNotMatch(raw, /ALTER\s+ROLE|CREATE\s+ROLE|DROP\s+ROLE/i)
    assert.doesNotMatch(raw, /neon_superuser/)
    assert.doesNotMatch(raw, /pg_write_all_data/)
  })
})
