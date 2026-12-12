/**
 * Tests du runner migrateLaboratoiresOwnerProduction (M027) — sans connexion Neon.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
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
  runLaboratoiresOwnerProductionMigration,
  splitSqlStatements,
} from './migrateLaboratoiresOwnerProduction.js'

const PROD_URL = `postgresql://${EXPECTED_SESSION_USER}:secret@${ALLOWED_PRODUCTION_HOSTNAME}/${ALLOWED_PRODUCTION_DATABASE}`
const CLONE_URL = `postgresql://${EXPECTED_SESSION_USER}:secret@${FORBIDDEN_CLONE_HOSTNAME}/${ALLOWED_PRODUCTION_DATABASE}`

const OK_IDENTITY = {
  session_user: EXPECTED_SESSION_USER,
  current_user: EXPECTED_SESSION_USER,
  database: ALLOWED_PRODUCTION_DATABASE,
}

/**
 * Mock Neon HTTP non-interactive : un seul `transaction(queries)` = un lot.
 * Simule l’exécution séquentielle PG : garde DO en tête → RAISE si identité KO
 * → sinon applique le reste du lot. Les effets M027 ne sont enregistrés que
 * si la garde passe (rollback simulé sinon).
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
  let appliedM027 = null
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
        // Simule abort PG : aucun effet M027 (rollback du lot).
        appliedM027 = null
        throw new Error(
          `SESSION_IDENTITY_MISMATCH: expected ${EXPECTED_SESSION_USER}/${EXPECTED_SESSION_USER}/${ALLOWED_PRODUCTION_DATABASE}, got ${identity.session_user}/${identity.current_user}/${identity.database}`,
        )
      }

      const m027 = stmts.slice(1)
      appliedM027 = m027
      if (opts.migrateError) throw opts.migrateError
      return []
    },
    getTxCount: () => txCount,
    getAppliedM027: () => appliedM027,
    getLastBatch: () => lastBatch,
  }
}

describe('migrateLaboratoiresOwnerProduction — config', () => {
  it('exige DATABASE_URL_PRODUCTION exclusivement', () => {
    assert.equal(REQUIRED_DATABASE_URL_ENV, 'DATABASE_URL_PRODUCTION')
    assert.throws(
      () => requireDatabaseUrlProduction({}),
      (err) =>
        err instanceof CliSafeError &&
        err.code === 'MISSING_DATABASE_URL_PRODUCTION',
    )
  })

  it('refuse fallback DATABASE_URL / DATABASE_URL_CLONE (aucune connexion)', async () => {
    let clientBuilt = false
    await assert.rejects(
      () =>
        runLaboratoiresOwnerProductionMigration({
          env: {
            DATABASE_URL: PROD_URL,
            DATABASE_URL_CLONE: CLONE_URL,
            CONFIRM: CONFIRM_VALUE,
          },
          createClient: () => {
            clientBuilt = true
            return { query: () => {}, transaction: async () => {} }
          },
          log: () => {},
        }),
      (err) =>
        err instanceof CliSafeError &&
        err.code === 'MISSING_DATABASE_URL_PRODUCTION',
    )
    assert.equal(clientBuilt, false)
  })

  it('exige CONFIRM=LABORATOIRES_OWNER_PRODUCTION', () => {
    assert.equal(CONFIRM_VALUE, 'LABORATOIRES_OWNER_PRODUCTION')
    assert.throws(
      () => requireMigrationConfirm({}),
      (err) => err instanceof CliSafeError && err.code === 'CONFIRM_REQUIRED',
    )
    assert.throws(
      () => requireMigrationConfirm({ CONFIRM: 'LABORATOIRES_OWNER' }),
      (err) => err instanceof CliSafeError && err.code === 'CONFIRM_REQUIRED',
    )
    assert.doesNotThrow(() =>
      requireMigrationConfirm({ CONFIRM: CONFIRM_VALUE }),
    )
  })
})

describe('migrateLaboratoiresOwnerProduction — cible', () => {
  it('accepte Production exacte (host + database + user)', () => {
    const target = parseDatabaseTarget(PROD_URL)
    assert.equal(target.hostname, ALLOWED_PRODUCTION_HOSTNAME)
    assert.equal(target.database, ALLOWED_PRODUCTION_DATABASE)
    assert.equal(target.username, EXPECTED_SESSION_USER)
    assert.doesNotMatch(JSON.stringify(target), /secret/)
    assert.doesNotThrow(() => assertAllowedProductionTarget(target))
  })

  it('refuse hostname clone explicitement', () => {
    assert.throws(
      () =>
        assertAllowedProductionTarget({
          hostname: FORBIDDEN_CLONE_HOSTNAME,
          database: ALLOWED_PRODUCTION_DATABASE,
          username: EXPECTED_SESSION_USER,
        }),
      (err) =>
        err instanceof CliSafeError &&
        err.code === 'TARGET_NOT_ALLOWED' &&
        /CLONE interdit/.test(err.message),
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

describe('migrateLaboratoiresOwnerProduction — garde SQL IDENTITY_GUARD_SQL', () => {
  it('contient DO + RAISE EXCEPTION + les trois contrôles exacts', () => {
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

  it('buildGuardedMigrationQueries : garde en tête puis M027, refuse lot sans garde', () => {
    const sql = { query: (s) => ({ __stmt: String(s) }) }
    const batch = buildGuardedMigrationQueries(sql, ['SELECT 1;', 'SELECT 2;'])
    assert.equal(batch.length, 3)
    assert.ok(isIdentityGuardQuery(batch[0]))
    assert.match(String(/** @type {any} */ (batch[1]).__stmt), /SELECT 1/)
    assert.match(String(/** @type {any} */ (batch[2]).__stmt), /SELECT 2/)
    assert.throws(
      () => buildGuardedMigrationQueries(sql, []),
      (err) => err instanceof CliSafeError && err.code === 'EMPTY_SQL',
    )
  })
})

describe('migrateLaboratoiresOwnerProduction — transaction HTTP unique', () => {
  it('identité correcte : une seule tx, garde puis M027 dans le même lot', async () => {
    /** @type {unknown[]|null} */
    let capturedBatch = null
    let txCount = 0
    const client = mockClient({
      onTransaction: (queries, n) => {
        txCount = n
        capturedBatch = queries
      },
    })
    const logs = []
    const result = await runLaboratoiresOwnerProductionMigration({
      env: { DATABASE_URL_PRODUCTION: PROD_URL, CONFIRM: CONFIRM_VALUE },
      createClient: () => client,
      readSqlFile: () => 'SELECT 1;\nSELECT 2;',
      log: (...args) => {
        logs.push(args.map(String).join(' '))
      },
    })
    assert.equal(result.ok, true)
    assert.equal(result.statementCount, 2)
    assert.equal(txCount, 1, 'exactement une transaction HTTP')
    assert.ok(Array.isArray(capturedBatch))
    assert.equal(capturedBatch.length, 3)
    assert.ok(isIdentityGuardQuery(capturedBatch[0]))
    assert.match(
      String(/** @type {any} */ (capturedBatch[1]).__stmt),
      /SELECT 1/,
    )
    assert.match(
      String(/** @type {any} */ (capturedBatch[2]).__stmt),
      /SELECT 2/,
    )
    assert.deepEqual(client.getAppliedM027(), ['SELECT 1;', 'SELECT 2;'])
    assert.ok(logs.some((l) => /Garde d’identité SQL/.test(l)))
    assert.ok(!logs.some((l) => /secret|PASSWORD|postgresql:\/\//i.test(l)))
  })

  it('ordre strict : index 0 = garde, M027 ensuite (même appel transaction)', async () => {
    /** @type {string[]} */
    let batchTexts = []
    await runLaboratoiresOwnerProductionMigration({
      env: { DATABASE_URL_PRODUCTION: PROD_URL, CONFIRM: CONFIRM_VALUE },
      createClient: () =>
        mockClient({
          onTransaction: (queries) => {
            batchTexts = queries.map((q) =>
              String(/** @type {any} */ (q).__stmt ?? q),
            )
          },
        }),
      readSqlFile: () => 'CREATE ROLE expiry_laboratoires_owner;',
      log: () => {},
    })
    assert.equal(batchTexts.length, 2)
    assert.ok(isIdentityGuardQuery({ __stmt: batchTexts[0] }))
    assert.match(batchTexts[1], /CREATE ROLE expiry_laboratoires_owner/i)
    assert.doesNotMatch(batchTexts[1], /RAISE\s+EXCEPTION/i)
    // La garde précède M027 dans le tableau passé à transaction() — un seul lot.
    assert.ok(
      batchTexts[0].indexOf('RAISE') >= 0 &&
        batchTexts.indexOf(batchTexts[1]) === 1,
    )
  })

  it('session_user incorrect : transaction rejetée, M027 non appliqué, sans secret', async () => {
    const client = mockClient({
      identity: {
        session_user: 'wrong_role',
        current_user: EXPECTED_SESSION_USER,
        database: ALLOWED_PRODUCTION_DATABASE,
      },
    })
    await assert.rejects(
      () =>
        runLaboratoiresOwnerProductionMigration({
          env: { DATABASE_URL_PRODUCTION: PROD_URL, CONFIRM: CONFIRM_VALUE },
          createClient: () => client,
          readSqlFile: () => 'CREATE ROLE should_not_apply;',
          log: () => {},
        }),
      (err) =>
        err instanceof CliSafeError &&
        err.code === 'SESSION_IDENTITY_MISMATCH' &&
        /transaction annulée/i.test(err.message) &&
        !/secret|PASSWORD|postgresql:\/\//i.test(err.message),
    )
    assert.equal(client.getTxCount(), 1)
    assert.equal(client.getAppliedM027(), null)
    const batch = client.getLastBatch()
    assert.ok(batch && batch.length >= 2)
    assert.ok(isIdentityGuardQuery({ __stmt: batch[0] }))
    assert.match(batch[1], /CREATE ROLE should_not_apply/i)
  })

  it('current_user incorrect : transaction rejetée', async () => {
    const client = mockClient({
      identity: {
        session_user: EXPECTED_SESSION_USER,
        current_user: 'somebody',
        database: ALLOWED_PRODUCTION_DATABASE,
      },
    })
    await assert.rejects(
      () =>
        runLaboratoiresOwnerProductionMigration({
          env: { DATABASE_URL_PRODUCTION: PROD_URL, CONFIRM: CONFIRM_VALUE },
          createClient: () => client,
          readSqlFile: () => 'SELECT 1;',
          log: () => {},
        }),
      (err) =>
        err instanceof CliSafeError &&
        err.code === 'SESSION_IDENTITY_MISMATCH' &&
        !/secret/i.test(err.message),
    )
    assert.equal(client.getTxCount(), 1)
    assert.equal(client.getAppliedM027(), null)
  })

  it('database incorrecte : transaction rejetée', async () => {
    const client = mockClient({
      identity: {
        session_user: EXPECTED_SESSION_USER,
        current_user: EXPECTED_SESSION_USER,
        database: 'otherdb',
      },
    })
    await assert.rejects(
      () =>
        runLaboratoiresOwnerProductionMigration({
          env: { DATABASE_URL_PRODUCTION: PROD_URL, CONFIRM: CONFIRM_VALUE },
          createClient: () => client,
          readSqlFile: () => 'SELECT 1;',
          log: () => {},
        }),
      (err) =>
        err instanceof CliSafeError &&
        err.code === 'SESSION_IDENTITY_MISMATCH' &&
        !/secret/i.test(err.message),
    )
    assert.equal(client.getTxCount(), 1)
    assert.equal(client.getAppliedM027(), null)
  })

  it('échec M027 après garde OK : rollback signalé, une seule tx, sans secret', async () => {
    const cause = new Error(`boom ${PROD_URL}`)
    const client = mockClient({ migrateError: cause })
    await assert.rejects(
      () =>
        runLaboratoiresOwnerProductionMigration({
          env: { DATABASE_URL_PRODUCTION: PROD_URL, CONFIRM: CONFIRM_VALUE },
          createClient: () => client,
          readSqlFile: () => 'SELECT 1;',
          log: () => {},
        }),
      (err) =>
        err instanceof CliSafeError &&
        err.code === 'MIGRATION_TRANSACTION_FAILED' &&
        /transaction annulée/i.test(err.message) &&
        !/secret|PASSWORD|postgresql:\/\//i.test(err.message),
    )
    assert.equal(client.getTxCount(), 1)
  })
})

describe('migrateLaboratoiresOwnerProduction — ordre des gardes (pas de DB)', () => {
  it('cible Production correcte + confirm → migration OK (sans secret)', async () => {
    const logs = []
    const result = await runLaboratoiresOwnerProductionMigration({
      env: { DATABASE_URL_PRODUCTION: PROD_URL, CONFIRM: CONFIRM_VALUE },
      createClient: () => mockClient(),
      readSqlFile: () => 'SELECT 1;\nSELECT 2;',
      log: (...args) => {
        logs.push(args.map(String).join(' '))
      },
    })
    assert.equal(result.ok, true)
    assert.equal(result.statementCount, 2)
    assert.equal(result.target.hostname, ALLOWED_PRODUCTION_HOSTNAME)
    assert.equal(result.target.username, EXPECTED_SESSION_USER)
    assert.ok(logs.some((l) => /Production/.test(l)))
    assert.ok(!logs.some((l) => /secret|PASSWORD|postgresql:\/\//i.test(l)))
  })

  it('refuse clone URL (aucune connexion)', async () => {
    let clientBuilt = false
    let transactions = 0
    await assert.rejects(
      () =>
        runLaboratoiresOwnerProductionMigration({
          env: { DATABASE_URL_PRODUCTION: CLONE_URL, CONFIRM: CONFIRM_VALUE },
          createClient: () => {
            clientBuilt = true
            return {
              query: () => {},
              transaction: async () => {
                transactions += 1
              },
            }
          },
          log: () => {},
        }),
      (err) =>
        err instanceof CliSafeError &&
        err.code === 'TARGET_NOT_ALLOWED' &&
        /CLONE interdit/.test(err.message),
    )
    assert.equal(clientBuilt, false)
    assert.equal(transactions, 0)
  })

  it('refuse mauvais utilisateur (aucune connexion)', async () => {
    let clientBuilt = false
    const badUserUrl = `postgresql://expiry_runtime:secret@${ALLOWED_PRODUCTION_HOSTNAME}/${ALLOWED_PRODUCTION_DATABASE}`
    await assert.rejects(
      () =>
        runLaboratoiresOwnerProductionMigration({
          env: {
            DATABASE_URL_PRODUCTION: badUserUrl,
            CONFIRM: CONFIRM_VALUE,
          },
          createClient: () => {
            clientBuilt = true
            return { query: () => {}, transaction: async () => {} }
          },
          log: () => {},
        }),
      (err) =>
        err instanceof CliSafeError && err.code === 'ROLE_NOT_ALLOWED',
    )
    assert.equal(clientBuilt, false)
  })

  it('refuse mauvaise base (aucune connexion)', async () => {
    let clientBuilt = false
    const badDbUrl = `postgresql://${EXPECTED_SESSION_USER}:secret@${ALLOWED_PRODUCTION_HOSTNAME}/otherdb`
    await assert.rejects(
      () =>
        runLaboratoiresOwnerProductionMigration({
          env: {
            DATABASE_URL_PRODUCTION: badDbUrl,
            CONFIRM: CONFIRM_VALUE,
          },
          createClient: () => {
            clientBuilt = true
            return { query: () => {}, transaction: async () => {} }
          },
          log: () => {},
        }),
      (err) =>
        err instanceof CliSafeError && err.code === 'TARGET_NOT_ALLOWED',
    )
    assert.equal(clientBuilt, false)
  })

  it('variable absente → aucune connexion', async () => {
    let clientBuilt = false
    await assert.rejects(
      () =>
        runLaboratoiresOwnerProductionMigration({
          env: { CONFIRM: CONFIRM_VALUE },
          createClient: () => {
            clientBuilt = true
            return { query: () => {}, transaction: async () => {} }
          },
          log: () => {},
        }),
      (err) =>
        err instanceof CliSafeError &&
        err.code === 'MISSING_DATABASE_URL_PRODUCTION',
    )
    assert.equal(clientBuilt, false)
  })

  it('confirmation absente → aucune connexion (cible pourtant valide)', async () => {
    let clientBuilt = false
    let sqlRead = false
    await assert.rejects(
      () =>
        runLaboratoiresOwnerProductionMigration({
          env: { DATABASE_URL_PRODUCTION: PROD_URL },
          createClient: () => {
            clientBuilt = true
            return { query: () => {}, transaction: async () => {} }
          },
          readSqlFile: () => {
            sqlRead = true
            return 'SELECT 1;'
          },
          log: () => {},
        }),
      (err) =>
        err instanceof CliSafeError && err.code === 'CONFIRM_REQUIRED',
    )
    assert.equal(clientBuilt, false)
    assert.equal(sqlRead, false)
  })

  it('confirmation incorrecte (valeur clone) → aucune connexion', async () => {
    let clientBuilt = false
    await assert.rejects(
      () =>
        runLaboratoiresOwnerProductionMigration({
          env: {
            DATABASE_URL_PRODUCTION: PROD_URL,
            CONFIRM: 'LABORATOIRES_OWNER',
          },
          createClient: () => {
            clientBuilt = true
            return { query: () => {}, transaction: async () => {} }
          },
          log: () => {},
        }),
      (err) =>
        err instanceof CliSafeError && err.code === 'CONFIRM_REQUIRED',
    )
    assert.equal(clientBuilt, false)
  })

  it('cible invalide avant confirm : confirm absente n’est pas atteinte si clone', async () => {
    let clientBuilt = false
    await assert.rejects(
      () =>
        runLaboratoiresOwnerProductionMigration({
          env: { DATABASE_URL_PRODUCTION: CLONE_URL },
          createClient: () => {
            clientBuilt = true
            return { query: () => {}, transaction: async () => {} }
          },
          log: () => {},
        }),
      (err) =>
        err instanceof CliSafeError && err.code === 'TARGET_NOT_ALLOWED',
    )
    assert.equal(clientBuilt, false)
  })
})

describe('migrateLaboratoiresOwnerProduction — SQL M027 uniquement (pas M028)', () => {
  it('DEFAULT_SQL_FILE est le chemin absolu sql/027_laboratoires_owner.sql du dépôt', () => {
    const expected = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      'sql',
      '027_laboratoires_owner.sql',
    )
    assert.equal(path.resolve(DEFAULT_SQL_FILE), expected)
    assert.doesNotMatch(DEFAULT_SQL_FILE, /028/)
  })

  it('accepte le chemin exact DEFAULT_SQL_FILE (aucune connexion si SQL mock)', async () => {
    let seenSqlFile = null
    const result = await runLaboratoiresOwnerProductionMigration({
      env: { DATABASE_URL_PRODUCTION: PROD_URL, CONFIRM: CONFIRM_VALUE },
      sqlFile: DEFAULT_SQL_FILE,
      createClient: () => mockClient(),
      readSqlFile: (p) => {
        seenSqlFile = path.resolve(p)
        return 'SELECT 1;'
      },
      log: () => {},
    })
    assert.equal(result.ok, true)
    assert.equal(seenSqlFile, path.resolve(DEFAULT_SQL_FILE))
  })

  it('refuse un autre fichier du dépôt (028), aucune connexion', async () => {
    let clientBuilt = false
    const other = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      'sql',
      '028_laboratoires_definer.sql',
    )
    await assert.rejects(
      () =>
        runLaboratoiresOwnerProductionMigration({
          env: { DATABASE_URL_PRODUCTION: PROD_URL, CONFIRM: CONFIRM_VALUE },
          sqlFile: other,
          createClient: () => {
            clientBuilt = true
            return { query: () => {}, transaction: async () => {} }
          },
          readSqlFile: () => 'SELECT 1;',
          log: () => {},
        }),
      (err) =>
        err instanceof CliSafeError &&
        err.code === 'SQL_FILE_NOT_ALLOWED' &&
        /027_laboratoires_owner\.sql/.test(err.message),
    )
    assert.equal(clientBuilt, false)
  })

  it('refuse même basename hors dépôt (égalité stricte), aucune connexion', async () => {
    let clientBuilt = false
    const spoof = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      'tmp-spoof',
      '027_laboratoires_owner.sql',
    )
    assert.notEqual(path.resolve(spoof), path.resolve(DEFAULT_SQL_FILE))
    await assert.rejects(
      () =>
        runLaboratoiresOwnerProductionMigration({
          env: { DATABASE_URL_PRODUCTION: PROD_URL, CONFIRM: CONFIRM_VALUE },
          sqlFile: spoof,
          createClient: () => {
            clientBuilt = true
            return { query: () => {}, transaction: async () => {} }
          },
          readSqlFile: () => 'SELECT 1;',
          log: () => {},
        }),
      (err) =>
        err instanceof CliSafeError &&
        err.code === 'SQL_FILE_NOT_ALLOWED' &&
        err.message.includes(path.resolve(spoof)) &&
        !/secret/i.test(err.message),
    )
    assert.equal(clientBuilt, false)
  })

  it('lot transactionnel : aucune instruction M028', async () => {
    /** @type {string[]} */
    let batchTexts = []
    await runLaboratoiresOwnerProductionMigration({
      env: { DATABASE_URL_PRODUCTION: PROD_URL, CONFIRM: CONFIRM_VALUE },
      createClient: () =>
        mockClient({
          onTransaction: (queries) => {
            batchTexts = queries.map((q) =>
              String(/** @type {any} */ (q).__stmt ?? q),
            )
          },
        }),
      readSqlFile: () =>
        'GRANT USAGE ON SCHEMA public TO expiry_laboratoires_owner;',
      log: () => {},
    })
    assert.ok(batchTexts.every((s) => !/028_laboratoires_definer/i.test(s)))
    assert.ok(batchTexts.every((s) => !/SECURITY\s+DEFINER/i.test(s)))
    assert.ok(isIdentityGuardQuery({ __stmt: batchTexts[0] }))
  })

  it('splitSqlStatements découpe sans erreur un mini script', () => {
    const stmts = splitSqlStatements('SELECT 1;\nSELECT 2;')
    assert.equal(stmts.length, 2)
  })
})
