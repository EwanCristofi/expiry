/**
 * Tests du runner migrateZoneUserAssignments (sans connexion Neon).
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import fs from 'node:fs'
import {
  CONFIRM_VALUE,
  DEFAULT_SQL_FILE,
  parseDatabaseTarget,
  requireDatabaseUrl,
  requireMigrationConfirm,
  runZoneUserAssignmentsMigration,
  splitSqlStatements,
} from './migrateZoneUserAssignments.js'

describe('migrateZoneUserAssignments — garde-fous', () => {
  it('exige DATABASE_URL', () => {
    assert.throws(() => requireDatabaseUrl({}), /DATABASE_URL manquante/)
  })

  it('exige CONFIRM=ZONE_USER_ASSIGNMENTS', () => {
    assert.throws(
      () => requireMigrationConfirm({ CONFIRM: 'YES' }),
      /Confirmation refusée/,
    )
    assert.doesNotThrow(() =>
      requireMigrationConfirm({ CONFIRM: CONFIRM_VALUE }),
    )
    assert.equal(CONFIRM_VALUE, 'ZONE_USER_ASSIGNMENTS')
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
        runZoneUserAssignmentsMigration({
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

  it('SQL 024 : table, RLS FORCE, FK composites, grants expiry_app', () => {
    const raw = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')
    const stmts = splitSqlStatements(raw)
    assert.ok(stmts.length >= 5)
    assert.match(raw, /CREATE TABLE IF NOT EXISTS zone_user_assignments/i)
    assert.match(raw, /PRIMARY KEY \(zone_id, user_id\)/i)
    assert.match(raw, /users_id_pharmacy_id_uidx/i)
    assert.match(raw, /zones_stockage_id_pharmacy_id_uidx/i)
    assert.match(
      raw,
      /FOREIGN KEY \(zone_id, pharmacy_id\)\s+REFERENCES zones_stockage/i,
    )
    assert.match(
      raw,
      /FOREIGN KEY \(user_id, pharmacy_id\)\s+REFERENCES users/i,
    )
    assert.match(raw, /ENABLE ROW LEVEL SECURITY/i)
    assert.match(raw, /FORCE ROW LEVEL SECURITY/i)
    assert.match(raw, /GRANT SELECT, INSERT, DELETE ON zone_user_assignments TO expiry_app/i)
    assert.match(raw, /zone_user_assignments_tenant_isolation/i)
    assert.doesNotMatch(raw, /DROP TABLE/i)
  })

  it('exécute avec CONFIRM (client mock)', async () => {
    /** @type {string[]} */
    const executed = []
    const logs = []
    const result = await runZoneUserAssignmentsMigration({
      env: {
        DATABASE_URL:
          'postgresql://u:secret@ep-x.eu-central-1.aws.neon.tech/neondb',
        CONFIRM: CONFIRM_VALUE,
      },
      createClient: () => ({
        query: (statement) => {
          executed.push(statement)
          return statement
        },
        transaction: async (queries) => {
          for (const q of queries) {
            void q
          }
        },
      }),
      log: (...args) => {
        logs.push(args.map(String).join(' '))
      },
      error: () => {},
    })
    assert.equal(result.ok, true)
    assert.ok(result.statementCount >= 5)
    assert.ok(logs.some((l) => /Confirmation/.test(l)))
  })
})
