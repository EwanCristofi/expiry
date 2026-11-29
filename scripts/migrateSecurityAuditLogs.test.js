/**
 * Tests du runner migrateSecurityAuditLogs (sans connexion Neon).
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
  runSecurityAuditLogsMigration,
  splitSqlStatements,
} from './migrateSecurityAuditLogs.js'

describe('migrateSecurityAuditLogs — garde-fous', () => {
  it('exige DATABASE_URL', () => {
    assert.throws(() => requireDatabaseUrl({}), /DATABASE_URL manquante/)
  })

  it('exige CONFIRM=SECURITY_AUDIT_LOGS', () => {
    assert.throws(
      () => requireMigrationConfirm({ CONFIRM: 'YES' }),
      /Confirmation refusée/,
    )
    assert.doesNotThrow(() =>
      requireMigrationConfirm({ CONFIRM: CONFIRM_VALUE }),
    )
    assert.equal(CONFIRM_VALUE, 'SECURITY_AUDIT_LOGS')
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

  it('refuse sans confirmation (aucune requête)', async () => {
    let queried = false
    await assert.rejects(
      () =>
        runSecurityAuditLogsMigration({
          env: {
            DATABASE_URL:
              'postgresql://u:p@ep-x.eu-central-1.aws.neon.tech/neondb',
          },
          createClient: () => ({
            query: () => {
              queried = true
            },
            transaction: async () => {
              queried = true
            },
          }),
          log: () => {},
          error: () => {},
        }),
      /Confirmation refusée/,
    )
    assert.equal(queried, false)
  })

  it('SQL 013 : table append-only, révocation expiry_app, pas de policy permissive', () => {
    const raw = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')
    const stmts = splitSqlStatements(raw)
    assert.ok(stmts.length >= 3)
    assert.match(raw, /CREATE TABLE IF NOT EXISTS security_audit_logs/)
    assert.match(raw, /append-only/i)
    assert.match(raw, /deny_security_audit_logs_mutation/)
    assert.match(raw, /REVOKE ALL ON TABLE security_audit_logs FROM expiry_app/)
    assert.match(raw, /ENABLE ROW LEVEL SECURITY/)
    assert.match(raw, /FORCE ROW LEVEL SECURITY/)
    assert.doesNotMatch(raw, /CREATE POLICY[\s\S]*expiry_app[\s\S]*USING\s*\(true\)/i)
    assert.match(raw, /team_member_created/)
    assert.match(raw, /password_reset_completed/)
    assert.match(raw, /pharmacy_suspended/)
  })

  it('échec transaction : CliSafeError sans fuite sentinelle ni double log', async () => {
    const errLogs = []
    const cause = new Error(
      "INSERT INTO users VALUES ('secret@example.com') Key (email)=(secret@example.com) postgresql://user:PASSWORD@host/db DATABASE_URL=secret Bearer tok_live_xxx",
    )
    cause.name = 'NeonDbError'
    cause.code = '42P01'
    cause.detail = 'Key (email)=(secret@example.com) already exists'
    cause.hint = 'HINT leaked'
    cause.stack =
      'Error: x\n    at /Users/francois/Developer/Perso/expiry/scripts/migrateSecurityAuditLogs.js:1:1'

    await assert.rejects(
      () =>
        runSecurityAuditLogsMigration({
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
          readSqlFile: () => 'CREATE TABLE t (id int);',
          log: () => {},
          error: (...args) => errLogs.push(args.map(String).join(' ')),
        }),
      (err) => {
        assert.ok(err instanceof CliSafeError)
        assert.equal(err.code, 'MIGRATION_TRANSACTION_FAILED')
        assert.equal(err.step, 'transaction')
        const out = formatCliFailure({
          script: 'migrateSecurityAuditLogs',
          err,
        })
        assert.match(out, /pgCode=42P01/)
        assert.match(out, /type=NeonDbError/)
        assert.match(out, /step=transaction/)
        assert.doesNotMatch(out, /PASSWORD/)
        assert.doesNotMatch(out, /secret@example\.com/)
        assert.doesNotMatch(out, /tok_live_xxx/)
        assert.doesNotMatch(out, /INSERT INTO/)
        assert.doesNotMatch(out, /DATABASE_URL=secret/)
        return true
      },
    )
    // run* ne journalise plus : un seul log attendu côté main/logCliFailure
    assert.equal(errLogs.length, 0)
  })
})
