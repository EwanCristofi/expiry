/**
 * Tests du runner migrateZoneUserAssignments (F-24 / M024) —
 * sans connexion Neon. Ne lit jamais une DATABASE_URL réelle.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import fs from 'node:fs'
import { CliSafeError, formatCliFailure } from './cliSafeError.js'
import {
  ALLOWED_PRODUCTION_DATABASE,
  ALLOWED_PRODUCTION_HOSTNAME,
  CONFIRM_VALUE,
  DEFAULT_SQL_FILE,
  assertAllowedProductionTarget,
  parseDatabaseTarget,
  requireDatabaseUrl,
  requireMigrationConfirm,
  runZoneUserAssignmentsMigration,
  splitSqlStatements,
} from './migrateZoneUserAssignments.js'

const STAGING_HOSTNAME =
  'ep-winter-unit-b9z0h1g3-pooler.c-7.eu-central-1.aws.neon.tech'
const PRODUCTION_URL = `postgresql://u:p@${ALLOWED_PRODUCTION_HOSTNAME}/${ALLOWED_PRODUCTION_DATABASE}`

describe('migrateZoneUserAssignments — garde-fous runner', () => {
  it('exige DATABASE_URL', () => {
    assert.throws(() => requireDatabaseUrl({}), /DATABASE_URL manquante/)
  })

  it('exige CONFIRM=ZONE_USER_ASSIGNMENTS', () => {
    assert.throws(() => requireMigrationConfirm({}), /Confirmation refusée/)
    assert.throws(
      () => requireMigrationConfirm({ CONFIRM: 'YES' }),
      /Confirmation refusée/,
    )
    assert.throws(
      () => requireMigrationConfirm({ CONFIRM: 'WRONG' }),
      /Confirmation refusée/,
    )
    assert.doesNotThrow(() =>
      requireMigrationConfirm({ CONFIRM: CONFIRM_VALUE }),
    )
    assert.equal(CONFIRM_VALUE, 'ZONE_USER_ASSIGNMENTS')
  })

  it('parse la cible sans secrets', () => {
    const target = parseDatabaseTarget(
      `postgresql://u:secret@${ALLOWED_PRODUCTION_HOSTNAME}/${ALLOWED_PRODUCTION_DATABASE}?sslmode=require`,
    )
    assert.equal(target.hostname, ALLOWED_PRODUCTION_HOSTNAME)
    assert.equal(target.database, ALLOWED_PRODUCTION_DATABASE)
    assert.doesNotMatch(JSON.stringify(target), /secret/)
  })

  it('refuse URL malformée', () => {
    assert.throws(
      () => parseDatabaseTarget('not-a-url'),
      (err) =>
        err instanceof CliSafeError && err.code === 'INVALID_DATABASE_URL',
    )
    assert.throws(
      () => parseDatabaseTarget('https://example.com/neondb'),
      (err) =>
        err instanceof CliSafeError && err.code === 'INVALID_DATABASE_URL',
    )
    assert.throws(
      () => parseDatabaseTarget('postgresql://u:p@/neondb'),
      (err) =>
        err instanceof CliSafeError && err.code === 'INVALID_DATABASE_URL',
    )
  })

  it('cible Production exacte acceptée (hôte + base)', () => {
    assert.doesNotThrow(() =>
      assertAllowedProductionTarget({
        hostname: ALLOWED_PRODUCTION_HOSTNAME,
        database: ALLOWED_PRODUCTION_DATABASE,
      }),
    )
    assert.equal(
      ALLOWED_PRODUCTION_HOSTNAME,
      'ep-crimson-unit-b9zox3wx-pooler.c-7.eu-central-1.aws.neon.tech',
    )
    assert.equal(ALLOWED_PRODUCTION_DATABASE, 'neondb')
  })

  it('hôte staging refusé', () => {
    assert.throws(
      () =>
        assertAllowedProductionTarget({
          hostname: STAGING_HOSTNAME,
          database: 'neondb',
        }),
      (err) => {
        assert.ok(err instanceof CliSafeError)
        assert.equal(err.code, 'TARGET_NOT_ALLOWED')
        assert.match(err.message, /n’est pas le Neon Production autorisé/)
        assert.match(err.message, new RegExp(`host=${STAGING_HOSTNAME}`))
        assert.match(err.message, /database=neondb/)
        assert.doesNotMatch(err.message, /postgresql:\/\//)
        return true
      },
    )
  })

  it('hôte proche mais différent refusé', () => {
    assert.throws(
      () =>
        assertAllowedProductionTarget({
          hostname:
            'ep-crimson-unit-b9zox3wx-pooler.c-7.eu-central-1.aws.neon.tech.evil',
          database: 'neondb',
        }),
      (err) => err instanceof CliSafeError && err.code === 'TARGET_NOT_ALLOWED',
    )
    assert.throws(
      () =>
        assertAllowedProductionTarget({
          hostname:
            'ep-crimson-unit-b9zox3wy-pooler.c-7.eu-central-1.aws.neon.tech',
          database: 'neondb',
        }),
      (err) => err instanceof CliSafeError && err.code === 'TARGET_NOT_ALLOWED',
    )
  })

  it('sous-domaine ajouté refusé', () => {
    assert.throws(
      () =>
        assertAllowedProductionTarget({
          hostname: `evil.${ALLOWED_PRODUCTION_HOSTNAME}`,
          database: 'neondb',
        }),
      (err) => err instanceof CliSafeError && err.code === 'TARGET_NOT_ALLOWED',
    )
  })

  it('suffixe ajouté refusé', () => {
    assert.throws(
      () =>
        assertAllowedProductionTarget({
          hostname: `${ALLOWED_PRODUCTION_HOSTNAME}.extra`,
          database: 'neondb',
        }),
      (err) => err instanceof CliSafeError && err.code === 'TARGET_NOT_ALLOWED',
    )
  })

  it('mauvaise base refusée (hôte Production exact)', () => {
    assert.throws(
      () =>
        assertAllowedProductionTarget({
          hostname: ALLOWED_PRODUCTION_HOSTNAME,
          database: 'otherdb',
        }),
      (err) => {
        assert.ok(err instanceof CliSafeError)
        assert.equal(err.code, 'TARGET_NOT_ALLOWED')
        assert.match(err.message, /database=otherdb/)
        assert.match(
          err.message,
          new RegExp(`host=${ALLOWED_PRODUCTION_HOSTNAME}`),
        )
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
        runZoneUserAssignmentsMigration({
          env: {
            DATABASE_URL: `postgresql://u:secret@${STAGING_HOSTNAME}/neondb`,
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
        assert.match(err.message, new RegExp(`host=${STAGING_HOSTNAME}`))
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

  it('mauvaise base : createClient jamais appelé, aucune requête SQL', async () => {
    let clientBuilt = false
    await assert.rejects(
      () =>
        runZoneUserAssignmentsMigration({
          env: {
            DATABASE_URL: `postgresql://u:secret@${ALLOWED_PRODUCTION_HOSTNAME}/wrongdb`,
            CONFIRM: CONFIRM_VALUE,
          },
          createClient: () => {
            clientBuilt = true
            return { query: () => {}, transaction: async () => {} }
          },
          log: () => {},
        }),
      (err) => {
        assert.ok(err instanceof CliSafeError)
        assert.equal(err.code, 'TARGET_NOT_ALLOWED')
        assert.match(err.message, /database=wrongdb/)
        assert.doesNotMatch(err.message, /secret/)
        return true
      },
    )
    assert.equal(clientBuilt, false)
  })

  it('refuse sans confirmation (client jamais créé)', async () => {
    let clientBuilt = false
    await assert.rejects(
      () =>
        runZoneUserAssignmentsMigration({
          env: {
            DATABASE_URL: PRODUCTION_URL,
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

  it('refuse confirmation incorrecte (client jamais créé)', async () => {
    let clientBuilt = false
    await assert.rejects(
      () =>
        runZoneUserAssignmentsMigration({
          env: {
            DATABASE_URL: PRODUCTION_URL,
            CONFIRM: 'YES',
          },
          createClient: () => {
            clientBuilt = true
            return { query: () => {}, transaction: async () => {} }
          },
          log: () => {},
        }),
      (err) => {
        assert.ok(err instanceof CliSafeError)
        assert.equal(err.code, 'CONFIRM_REQUIRED')
        return true
      },
    )
    assert.equal(clientBuilt, false)
  })

  it('exécute une seule transaction (client mock) sur Production exacte', async () => {
    /** @type {unknown[][]} */
    const transactions = []
    const logs = []
    const result = await runZoneUserAssignmentsMigration({
      env: {
        DATABASE_URL: PRODUCTION_URL,
        CONFIRM: CONFIRM_VALUE,
      },
      createClient: () => ({
        query: (s) => ({ __stmt: String(s) }),
        transaction: async (queries) => {
          transactions.push(queries)
        },
      }),
      readSqlFile: () => 'SELECT 1;\nSELECT 2;',
      log: (...args) => {
        logs.push(args.map(String).join(' '))
      },
    })
    assert.equal(result.ok, true)
    assert.equal(result.target.hostname, ALLOWED_PRODUCTION_HOSTNAME)
    assert.equal(result.target.database, ALLOWED_PRODUCTION_DATABASE)
    assert.equal(result.statementCount, 2)
    assert.equal(transactions.length, 1)
    assert.deepEqual(transactions[0], [
      { __stmt: 'SELECT 1;' },
      { __stmt: 'SELECT 2;' },
    ])
    assert.ok(logs.some((l) => /Confirmation/.test(l)))
    assert.ok(logs.some((l) => /Production/.test(l)))
  })

  it('échec transaction : CliSafeError sans fuite', async () => {
    const cause = new Error('fail postgresql://user:PASSWORD@host/db')
    cause.code = '42501'
    await assert.rejects(
      () =>
        runZoneUserAssignmentsMigration({
          env: {
            DATABASE_URL: PRODUCTION_URL,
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
          script: 'migrateZoneUserAssignments',
          err,
        })
        assert.doesNotMatch(out, /PASSWORD/)
        return true
      },
    )
  })
})

describe('migrateZoneUserAssignments — SQL M024', () => {
  it('pointe DEFAULT_SQL_FILE vers sql/024_zone_user_assignments.sql', () => {
    assert.match(DEFAULT_SQL_FILE, /sql[/\\]024_zone_user_assignments\.sql$/)
    assert.equal(fs.existsSync(DEFAULT_SQL_FILE), true)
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
    assert.match(
      raw,
      /GRANT SELECT, INSERT, DELETE ON zone_user_assignments TO expiry_app/i,
    )
    assert.match(raw, /zone_user_assignments_tenant_isolation/i)
    assert.doesNotMatch(raw, /DROP TABLE/i)
    assert.doesNotMatch(raw, /025_security_audit|security_audit_log_append/i)
  })
})
