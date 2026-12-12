/**
 * Tests du runner migrateLaboratoiresRefSimpleProduction (M029) — sans Neon.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import fs from 'node:fs'
import { CliSafeError } from './cliSafeError.js'
import {
  ALLOWED_PRODUCTION_DATABASE,
  ALLOWED_PRODUCTION_HOSTNAME,
  CONFIRM_VALUE,
  DEFAULT_SQL_FILE,
  EXPECTED_SESSION_USER,
  FORBIDDEN_CLONE_HOSTNAME,
  REQUIRED_DATABASE_URL_ENV,
  assertAllowedProductionTarget,
  parseDatabaseTarget,
  requireDatabaseUrlProduction,
  requireMigrationConfirm,
  runLaboratoiresRefSimpleProductionMigration,
  splitSqlStatements,
} from './migrateLaboratoiresRefSimpleProduction.js'

const PROD_URL = `postgresql://${EXPECTED_SESSION_USER}:secret@${ALLOWED_PRODUCTION_HOSTNAME}/${ALLOWED_PRODUCTION_DATABASE}`
const CLONE_URL = `postgresql://${EXPECTED_SESSION_USER}:secret@${FORBIDDEN_CLONE_HOSTNAME}/${ALLOWED_PRODUCTION_DATABASE}`

const OK_IDENTITY = {
  session_user: EXPECTED_SESSION_USER,
  current_user: EXPECTED_SESSION_USER,
  database: ALLOWED_PRODUCTION_DATABASE,
}

function mockClient(opts = {}) {
  const identity = opts.identity === undefined ? OK_IDENTITY : opts.identity
  /** @type {string[]|null} */
  let lastBatch = null
  return {
    query: (s) => ({ __stmt: String(s) }),
    transaction: async (queries) => {
      const stmts = queries.map((q) =>
        String(/** @type {any} */ (q).__stmt ?? q),
      )
      lastBatch = stmts
      const guard = stmts[0] ?? ''
      if (
        !/\$expiry_identity_guard\$/i.test(guard) ||
        !/RAISE\s+EXCEPTION/i.test(guard)
      ) {
        throw new Error('identity guard missing')
      }
      if (
        identity.session_user !== EXPECTED_SESSION_USER ||
        identity.current_user !== EXPECTED_SESSION_USER ||
        identity.database !== ALLOWED_PRODUCTION_DATABASE
      ) {
        throw new Error('SESSION_IDENTITY_MISMATCH')
      }
      if (opts.migrateError) throw opts.migrateError
      return []
    },
    getLastBatch: () => lastBatch,
  }
}

describe('migrateLaboratoiresRefSimpleProduction — garde-fous', () => {
  it('exige DATABASE_URL_PRODUCTION', () => {
    assert.throws(
      () => requireDatabaseUrlProduction({}),
      /DATABASE_URL_PRODUCTION manquante/,
    )
    assert.equal(REQUIRED_DATABASE_URL_ENV, 'DATABASE_URL_PRODUCTION')
  })

  it('refuse DATABASE_URL seule', async () => {
    let clientBuilt = false
    await assert.rejects(
      () =>
        runLaboratoiresRefSimpleProductionMigration({
          env: { DATABASE_URL: PROD_URL, CONFIRM: CONFIRM_VALUE },
          createClient: () => {
            clientBuilt = true
            return mockClient()
          },
          log: () => {},
        }),
      (err) =>
        err instanceof CliSafeError &&
        err.code === 'MISSING_DATABASE_URL_PRODUCTION',
    )
    assert.equal(clientBuilt, false)
  })

  it('exige CONFIRM Production', () => {
    assert.throws(() => requireMigrationConfirm({}), /Confirmation refusée/)
    assert.equal(CONFIRM_VALUE, 'LABORATOIRES_REF_SIMPLE_PRODUCTION')
  })

  it('refuse le clone', () => {
    assert.throws(
      () => assertAllowedProductionTarget(parseDatabaseTarget(CLONE_URL)),
      /CLONE|Production/,
    )
  })

  it('Production exacte + confirmation → une transaction gardée', async () => {
    const client = mockClient()
    const result = await runLaboratoiresRefSimpleProductionMigration({
      env: { DATABASE_URL_PRODUCTION: PROD_URL, CONFIRM: CONFIRM_VALUE },
      createClient: () => client,
      readSqlFile: () => 'SELECT 1;\nSELECT 2;',
      log: () => {},
    })
    assert.equal(result.ok, true)
    assert.equal(result.statementCount, 2)
    const batch = client.getLastBatch()
    assert.ok(batch && batch.length === 3)
    assert.match(batch[0], /\$expiry_identity_guard\$/)
  })

  it('refuse un autre fichier SQL', async () => {
    await assert.rejects(
      () =>
        runLaboratoiresRefSimpleProductionMigration({
          env: { DATABASE_URL_PRODUCTION: PROD_URL, CONFIRM: CONFIRM_VALUE },
          sqlFile: '/tmp/other.sql',
          createClient: () => mockClient(),
          log: () => {},
        }),
      (err) =>
        err instanceof CliSafeError && err.code === 'SQL_FILE_NOT_ALLOWED',
    )
  })
})

describe('migrateLaboratoiresRefSimpleProduction — SQL M029', () => {
  const raw = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')

  it('SQL M029 découpable et destructif sur liaisons M026', () => {
    const stmts = splitSqlStatements(raw)
    assert.ok(stmts.length > 5)
    assert.match(raw, /DROP TABLE IF EXISTS public\.laboratoires_aliases/)
    assert.match(raw, /DROP TABLE IF EXISTS public\.laboratoires_medicaments/)
    assert.match(raw, /DROP TABLE IF EXISTS public\.laboratoires_parapharma/)
    assert.doesNotMatch(raw, /DROP\s+TABLE[\s\S]*CASCADE/i)
  })
})
