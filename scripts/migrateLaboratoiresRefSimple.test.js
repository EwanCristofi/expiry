/**
 * Tests du runner migrateLaboratoiresRefSimple (M029) — sans connexion Neon.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import fs from 'node:fs'
import { CliSafeError } from './cliSafeError.js'
import {
  ALLOWED_CLONE_DATABASE,
  ALLOWED_CLONE_HOSTNAME,
  CONFIRM_VALUE,
  DEFAULT_SQL_FILE,
  FORBIDDEN_PRODUCTION_HOSTNAME,
  REQUIRED_DATABASE_URL_ENV,
  assertAllowedCloneTarget,
  extractFunctionSql,
  parseDatabaseTarget,
  requireDatabaseUrlClone,
  requireMigrationConfirm,
  runLaboratoiresRefSimpleMigration,
  splitSqlStatements,
} from './migrateLaboratoiresRefSimple.js'

const CLONE_URL = `postgresql://u:secret@${ALLOWED_CLONE_HOSTNAME}/${ALLOWED_CLONE_DATABASE}`
const PRODUCTION_URL = `postgresql://u:secret@${FORBIDDEN_PRODUCTION_HOSTNAME}/${ALLOWED_CLONE_DATABASE}`

describe('migrateLaboratoiresRefSimple — garde-fous (CLONE test_labo)', () => {
  it('exige DATABASE_URL_CLONE', () => {
    assert.throws(
      () => requireDatabaseUrlClone({}),
      /DATABASE_URL_CLONE manquante/,
    )
    assert.equal(REQUIRED_DATABASE_URL_ENV, 'DATABASE_URL_CLONE')
  })

  it('refuse DATABASE_URL seule', async () => {
    let clientBuilt = false
    await assert.rejects(
      () =>
        runLaboratoiresRefSimpleMigration({
          env: { DATABASE_URL: PRODUCTION_URL, CONFIRM: CONFIRM_VALUE },
          createClient: () => {
            clientBuilt = true
            return { query: () => {}, transaction: async () => {} }
          },
          log: () => {},
        }),
      (err) =>
        err instanceof CliSafeError &&
        err.code === 'MISSING_DATABASE_URL_CLONE',
    )
    assert.equal(clientBuilt, false)
  })

  it('exige CONFIRM=LABORATOIRES_REF_SIMPLE', () => {
    assert.throws(() => requireMigrationConfirm({}), /Confirmation refusée/)
    assert.doesNotThrow(() =>
      requireMigrationConfirm({ CONFIRM: CONFIRM_VALUE }),
    )
    assert.equal(CONFIRM_VALUE, 'LABORATOIRES_REF_SIMPLE')
  })

  it('refuse Production', () => {
    assert.throws(
      () =>
        assertAllowedCloneTarget(
          parseDatabaseTarget(PRODUCTION_URL),
        ),
      /Production/,
    )
  })

  it('clone exact + confirmation → une transaction', async () => {
    /** @type {unknown[][]} */
    const transactions = []
    const result = await runLaboratoiresRefSimpleMigration({
      env: { DATABASE_URL_CLONE: CLONE_URL, CONFIRM: CONFIRM_VALUE },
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
    assert.equal(result.statementCount, 2)
    assert.equal(transactions.length, 1)
  })
})

describe('migrateLaboratoiresRefSimple — SQL M029', () => {
  const raw = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')

  it('fichier SQL présent et découpable', () => {
    const stmts = splitSqlStatements(raw)
    assert.ok(stmts.length > 5)
    assert.match(raw, /CREATE TABLE public\.laboratoires_ref/)
    assert.match(raw, /UNIQUE \(table_source, nom_laboratoire\)/)
    assert.match(raw, /DROP TABLE IF EXISTS public\.laboratoires_aliases/)
    assert.match(raw, /DROP TABLE IF EXISTS public\.laboratoires_medicaments/)
    assert.match(raw, /DROP TABLE IF EXISTS public\.laboratoires_parapharma/)
  })

  it('définit les 4 fonctions DEFINER', () => {
    for (const name of [
      'admin_laboratoires_generiques_list',
      'admin_laboratoire_generique_get',
      'admin_laboratoires_unclassified_list',
      'admin_laboratoire_set_generique',
    ]) {
      const fn = extractFunctionSql(raw, name)
      assert.ok(fn, name)
      assert.match(fn, /SECURITY DEFINER/)
      assert.match(fn, /search_path = pg_catalog/)
    }
  })

  it('GRANT SELECT expiry_app ; pas d’écriture runtime', () => {
    assert.match(raw, /GRANT SELECT ON TABLE public\.laboratoires_ref TO expiry_app/)
    assert.match(
      raw,
      /expiry_runtime must not have table privileges on laboratoires_ref/,
    )
  })

  it('table_source allowlist CHECK', () => {
    assert.match(
      raw,
      /table_source IN \('medicaments_ref', 'parapharma_ref'\)/,
    )
  })
})
