/**
 * Tests du runner migrateAdminParapharmaImportProduction (M030) — sans Neon.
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
  IDENTITY_GUARD_SQL,
  REQUIRED_DATABASE_URL_ENV,
  assertAllowedProductionTarget,
  buildGuardedMigrationQueries,
  isIdentityGuardQuery,
  parseDatabaseTarget,
  requireDatabaseUrlProduction,
  requireMigrationConfirm,
  runAdminParapharmaImportProductionMigration,
  splitSqlStatements,
} from './migrateAdminParapharmaImportProduction.js'

const PROD_URL = `postgresql://${EXPECTED_SESSION_USER}:secret@${ALLOWED_PRODUCTION_HOSTNAME}/${ALLOWED_PRODUCTION_DATABASE}`
const CLONE_URL = `postgresql://${EXPECTED_SESSION_USER}:secret@${FORBIDDEN_CLONE_HOSTNAME}/${ALLOWED_PRODUCTION_DATABASE}`

const OK_IDENTITY = {
  session_user: EXPECTED_SESSION_USER,
  current_user: EXPECTED_SESSION_USER,
  database: ALLOWED_PRODUCTION_DATABASE,
}

/**
 * Mock Neon HTTP : un seul `transaction(queries)` = un lot atomique.
 * @param {{
 *   identity?: { session_user: string, current_user: string, database: string },
 *   onTransaction?: (queries: unknown[], txCount: number) => void,
 *   migrateError?: Error,
 * }} [opts]
 */
function mockClient(opts = {}) {
  const identity = opts.identity === undefined ? OK_IDENTITY : opts.identity
  let txCount = 0
  /** @type {string[]|null} */
  let appliedM030 = null
  /** @type {string[]|null} */
  let lastBatch = null

  return {
    query: (s) => ({ __stmt: String(s) }),
    transaction: async (queries) => {
      txCount += 1
      opts.onTransaction?.(queries, txCount)

      if (!Array.isArray(queries) || queries.length === 0) {
        throw new Error('empty transaction batch')
      }

      const stmts = queries.map((q) =>
        String(/** @type {any} */ (q).__stmt ?? q),
      )
      lastBatch = stmts

      const guard = stmts[0] ?? ''
      if (
        !/\$expiry_identity_guard\$/i.test(guard) ||
        !/RAISE\s+EXCEPTION/i.test(guard)
      ) {
        throw new Error('identity guard missing from transactional batch')
      }

      const sessionOk = identity.session_user === EXPECTED_SESSION_USER
      const currentOk = identity.current_user === EXPECTED_SESSION_USER
      const dbOk = identity.database === ALLOWED_PRODUCTION_DATABASE

      if (!sessionOk || !currentOk || !dbOk) {
        appliedM030 = null
        throw new Error(
          `SESSION_IDENTITY_MISMATCH: expected ${EXPECTED_SESSION_USER}/${EXPECTED_SESSION_USER}/${ALLOWED_PRODUCTION_DATABASE}, got ${identity.session_user}/${identity.current_user}/${identity.database}`,
        )
      }

      const m030 = stmts.slice(1)
      appliedM030 = m030
      if (opts.migrateError) throw opts.migrateError
      return []
    },
    getTxCount: () => txCount,
    getAppliedM030: () => appliedM030,
    getLastBatch: () => lastBatch,
  }
}

describe('migrateAdminParapharmaImportProduction — config', () => {
  it('exige DATABASE_URL_PRODUCTION exclusivement', () => {
    assert.equal(REQUIRED_DATABASE_URL_ENV, 'DATABASE_URL_PRODUCTION')
    assert.throws(
      () => requireDatabaseUrlProduction({}),
      (err) =>
        err instanceof CliSafeError &&
        err.code === 'MISSING_DATABASE_URL_PRODUCTION',
    )
  })

  it('refuse fallback DATABASE_URL (aucune connexion)', async () => {
    let clientBuilt = false
    await assert.rejects(
      () =>
        runAdminParapharmaImportProductionMigration({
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

  it('exige CONFIRM=ADMIN_PARAPHARMA_IMPORT_PRODUCTION', () => {
    assert.equal(CONFIRM_VALUE, 'ADMIN_PARAPHARMA_IMPORT_PRODUCTION')
    assert.throws(
      () => requireMigrationConfirm({}),
      (err) => err instanceof CliSafeError && err.code === 'CONFIRM_REQUIRED',
    )
    assert.throws(
      () =>
        requireMigrationConfirm({ CONFIRM: 'ADMIN_PARAPHARMA_IMPORT' }),
      (err) => err instanceof CliSafeError && err.code === 'CONFIRM_REQUIRED',
    )
    assert.doesNotThrow(() =>
      requireMigrationConfirm({ CONFIRM: CONFIRM_VALUE }),
    )
  })
})

describe('migrateAdminParapharmaImportProduction — cible', () => {
  it('accepte Production exacte (host + database + user)', () => {
    const target = parseDatabaseTarget(PROD_URL)
    assert.equal(target.hostname, ALLOWED_PRODUCTION_HOSTNAME)
    assert.equal(target.database, ALLOWED_PRODUCTION_DATABASE)
    assert.equal(target.username, EXPECTED_SESSION_USER)
    assert.equal(
      ALLOWED_PRODUCTION_HOSTNAME,
      'ep-crimson-unit-b9zox3wx-pooler.c-7.eu-central-1.aws.neon.tech',
    )
    assert.doesNotThrow(() => assertAllowedProductionTarget(target))
  })

  it('refuse hostname clone explicitement', () => {
    assert.throws(
      () => assertAllowedProductionTarget(parseDatabaseTarget(CLONE_URL)),
      (err) =>
        err instanceof CliSafeError &&
        err.code === 'TARGET_NOT_ALLOWED' &&
        /CLONE interdit/.test(err.message),
    )
  })

  it('refuse mauvais host', () => {
    assert.throws(
      () =>
        assertAllowedProductionTarget({
          hostname: 'ep-other-host.eu-central-1.aws.neon.tech',
          database: ALLOWED_PRODUCTION_DATABASE,
          username: EXPECTED_SESSION_USER,
        }),
      (err) =>
        err instanceof CliSafeError && err.code === 'TARGET_NOT_ALLOWED',
    )
  })

  it('refuse mauvaise base', () => {
    assert.throws(
      () =>
        assertAllowedProductionTarget({
          hostname: ALLOWED_PRODUCTION_HOSTNAME,
          database: 'otherdb',
          username: EXPECTED_SESSION_USER,
        }),
      (err) =>
        err instanceof CliSafeError && err.code === 'TARGET_NOT_ALLOWED',
    )
  })

  it('refuse mauvais utilisateur URL', () => {
    assert.throws(
      () =>
        assertAllowedProductionTarget({
          hostname: ALLOWED_PRODUCTION_HOSTNAME,
          database: ALLOWED_PRODUCTION_DATABASE,
          username: 'expiry_runtime',
        }),
      (err) =>
        err instanceof CliSafeError && err.code === 'ROLE_NOT_ALLOWED',
    )
  })
})

describe('migrateAdminParapharmaImportProduction — garde SQL', () => {
  it('IDENTITY_GUARD_SQL contient DO + RAISE + trois contrôles exacts', () => {
    assert.match(IDENTITY_GUARD_SQL, /DO\s+\$expiry_identity_guard\$/i)
    assert.match(IDENTITY_GUARD_SQL, /RAISE\s+EXCEPTION/i)
    assert.match(
      IDENTITY_GUARD_SQL,
      new RegExp(
        `session_user::text\\s+IS DISTINCT FROM\\s+'${EXPECTED_SESSION_USER}'`,
      ),
    )
    assert.match(
      IDENTITY_GUARD_SQL,
      new RegExp(
        `current_user::text\\s+IS DISTINCT FROM\\s+'${EXPECTED_SESSION_USER}'`,
      ),
    )
    assert.match(
      IDENTITY_GUARD_SQL,
      new RegExp(
        `current_database\\(\\)::text\\s+IS DISTINCT FROM\\s+'${ALLOWED_PRODUCTION_DATABASE}'`,
      ),
    )
    assert.ok(isIdentityGuardQuery({ __stmt: IDENTITY_GUARD_SQL }))
  })

  it('buildGuardedMigrationQueries : garde en tête puis M030', () => {
    const sql = { query: (s) => ({ __stmt: String(s) }) }
    const batch = buildGuardedMigrationQueries(sql, ['SELECT 1;', 'SELECT 2;'])
    assert.equal(batch.length, 3)
    assert.ok(isIdentityGuardQuery(batch[0]))
    assert.match(String(/** @type {any} */ (batch[1]).__stmt), /SELECT 1/)
    assert.match(String(/** @type {any} */ (batch[2]).__stmt), /SELECT 2/)
  })
})

describe('migrateAdminParapharmaImportProduction — transaction', () => {
  it('Production exacte + confirmation → une transaction gardée', async () => {
    /** @type {unknown[]|null} */
    let capturedBatch = null
    let txCount = 0
    const client = mockClient({
      onTransaction: (queries, n) => {
        txCount = n
        capturedBatch = queries
      },
    })
    const result = await runAdminParapharmaImportProductionMigration({
      env: { DATABASE_URL_PRODUCTION: PROD_URL, CONFIRM: CONFIRM_VALUE },
      createClient: () => client,
      readSqlFile: () => 'SELECT 1;\nSELECT 2;',
      log: () => {},
    })
    assert.equal(result.ok, true)
    assert.equal(result.statementCount, 2)
    assert.equal(txCount, 1)
    assert.ok(Array.isArray(capturedBatch))
    assert.equal(capturedBatch.length, 3)
    assert.ok(isIdentityGuardQuery(capturedBatch[0]))
    assert.deepEqual(client.getAppliedM030(), ['SELECT 1;', 'SELECT 2;'])
  })

  it('refuse un autre fichier SQL', async () => {
    await assert.rejects(
      () =>
        runAdminParapharmaImportProductionMigration({
          env: { DATABASE_URL_PRODUCTION: PROD_URL, CONFIRM: CONFIRM_VALUE },
          sqlFile: '/tmp/other.sql',
          createClient: () => mockClient(),
          log: () => {},
        }),
      (err) =>
        err instanceof CliSafeError && err.code === 'SQL_FILE_NOT_ALLOWED',
    )
  })

  it('session_user incorrect : transaction rejetée, M030 non appliqué', async () => {
    const client = mockClient({
      identity: {
        session_user: 'wrong_role',
        current_user: EXPECTED_SESSION_USER,
        database: ALLOWED_PRODUCTION_DATABASE,
      },
    })
    await assert.rejects(
      () =>
        runAdminParapharmaImportProductionMigration({
          env: { DATABASE_URL_PRODUCTION: PROD_URL, CONFIRM: CONFIRM_VALUE },
          createClient: () => client,
          readSqlFile: () => 'SELECT should_not_apply();',
          log: () => {},
        }),
      (err) =>
        err instanceof CliSafeError &&
        err.code === 'SESSION_IDENTITY_MISMATCH' &&
        /transaction annulée/i.test(err.message) &&
        !/secret|PASSWORD|postgresql:\/\//i.test(err.message),
    )
    assert.equal(client.getTxCount(), 1)
    assert.equal(client.getAppliedM030(), null)
  })

  it('échec SQL après garde OK : rollback signalé, une seule tx, sans secret', async () => {
    const cause = new Error(`boom ${PROD_URL}`)
    const client = mockClient({ migrateError: cause })
    await assert.rejects(
      () =>
        runAdminParapharmaImportProductionMigration({
          env: { DATABASE_URL_PRODUCTION: PROD_URL, CONFIRM: CONFIRM_VALUE },
          createClient: () => client,
          readSqlFile: () => 'SELECT 1;',
          log: () => {},
        }),
      (err) =>
        err instanceof CliSafeError &&
        err.code === 'MIGRATION_TRANSACTION_FAILED' &&
        /transaction annulée/i.test(err.message) &&
        !/secret|PASSWORD/i.test(err.message),
    )
    assert.equal(client.getTxCount(), 1)
  })
})

describe('migrateAdminParapharmaImportProduction — SQL M030', () => {
  const raw = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')

  it('SQL M030 découpable, DEFINER, non-rejeu, pas de CASCADE destructif', () => {
    const stmts = splitSqlStatements(raw)
    assert.ok(stmts.length > 5)
    assert.match(raw, /admin_parapharma_import_apply\(jsonb\)/)
    assert.match(raw, /admin_laboratoires_ensure_parapharma_names\(text\[\]\)/)
    assert.match(raw, /SECURITY DEFINER/)
    assert.match(raw, /SET search_path = pg_catalog/)
    assert.match(raw, /already present; refusing re-run/)
    assert.match(raw, /extension volontaire de M029/i)
    assert.doesNotMatch(raw, /DROP\s+TABLE[\s\S]*CASCADE/i)
  })

  it('post-checks : owners, EXECUTE, CREATE révoqué, pas d’écriture runtime/app', () => {
    assert.match(raw, /expiry_parapharma_owner/)
    assert.match(raw, /expiry_laboratoires_owner/)
    assert.match(raw, /search_path=pg_catalog/)
    assert.match(raw, /PUBLIC EXECUTE/)
    assert.match(raw, /expiry_app must not have EXECUTE/)
    assert.match(raw, /must not retain CREATE on public/)
    assert.match(raw, /unexpected direct write privilege/)
    assert.match(raw, /role expiry_app missing/)
  })

  it('ACL apply : CREATE → REVOKE PUBLIC → GRANT runtime → RESET ROLE (pas après)', () => {
    const setPara = raw.indexOf('SET LOCAL ROLE expiry_parapharma_owner')
    const createApply = raw.indexOf(
      'CREATE FUNCTION public.admin_parapharma_import_apply',
    )
    const revokeApply = raw.indexOf(
      'REVOKE ALL ON FUNCTION public.admin_parapharma_import_apply(jsonb) FROM PUBLIC',
    )
    const grantApply = raw.indexOf(
      'GRANT EXECUTE ON FUNCTION public.admin_parapharma_import_apply(jsonb) TO expiry_runtime',
    )
    const resetAfterApply = raw.indexOf('RESET ROLE;', createApply)
    assert.ok(setPara >= 0 && createApply > setPara)
    assert.ok(revokeApply > createApply)
    assert.ok(grantApply > revokeApply)
    assert.ok(resetAfterApply > grantApply)

    const setLabo = raw.indexOf('SET LOCAL ROLE expiry_laboratoires_owner')
    assert.ok(setLabo > resetAfterApply)
    assert.ok(
      revokeApply < resetAfterApply,
      'REVOKE PUBLIC apply doit précéder RESET ROLE',
    )
    assert.ok(
      grantApply < resetAfterApply,
      'GRANT EXECUTE apply doit précéder RESET ROLE',
    )
  })

  it('ACL ensure : CREATE → REVOKE PUBLIC → GRANT runtime → RESET ROLE (pas après)', () => {
    const setLabo = raw.indexOf('SET LOCAL ROLE expiry_laboratoires_owner')
    const createEnsure = raw.indexOf(
      'CREATE FUNCTION public.admin_laboratoires_ensure_parapharma_names',
    )
    const revokeEnsure = raw.indexOf(
      'REVOKE ALL ON FUNCTION public.admin_laboratoires_ensure_parapharma_names(text[]) FROM PUBLIC',
    )
    const grantEnsure = raw.indexOf(
      'GRANT EXECUTE ON FUNCTION public.admin_laboratoires_ensure_parapharma_names(text[]) TO expiry_runtime',
    )
    const resetAfterEnsure = raw.indexOf('RESET ROLE;', createEnsure)
    assert.ok(setLabo >= 0 && createEnsure > setLabo)
    assert.ok(revokeEnsure > createEnsure)
    assert.ok(grantEnsure > revokeEnsure)
    assert.ok(resetAfterEnsure > grantEnsure)
  })

  it('aucun REVOKE/GRANT ACL fonction après le dernier RESET ROLE', () => {
    const lastReset = raw.lastIndexOf('RESET ROLE;')
    assert.ok(lastReset > 0)
    const afterReset = raw.slice(lastReset)
    assert.doesNotMatch(
      afterReset,
      /REVOKE\s+ALL\s+ON\s+FUNCTION/i,
    )
    assert.doesNotMatch(
      afterReset,
      /GRANT\s+EXECUTE\s+ON\s+FUNCTION/i,
    )
    assert.match(
      afterReset,
      /REVOKE\s+CREATE\s+ON\s+SCHEMA\s+public\s+FROM\s+expiry_parapharma_owner/i,
    )
    assert.match(
      afterReset,
      /REVOKE\s+CREATE\s+ON\s+SCHEMA\s+public\s+FROM\s+expiry_laboratoires_owner/i,
    )
    const revokeCreatePara = afterReset.indexOf(
      'REVOKE CREATE ON SCHEMA public FROM expiry_parapharma_owner',
    )
    const postIdx = afterReset.indexOf('$m030_post$')
    assert.ok(revokeCreatePara >= 0)
    assert.ok(postIdx > revokeCreatePara, 'post-checks après REVOKE CREATE')
  })
})
