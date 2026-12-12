/**
 * Tests import CSV Production M029 — sans Neon.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { CliSafeError } from './cliSafeError.js'
import {
  CONFIRM_VALUE,
  REQUIRED_DATABASE_URL_ENV,
  requireImportConfirm,
  runImportLaboratoiresRefCsvProduction,
} from './importLaboratoiresRefCsvProduction.js'
import {
  ALLOWED_PRODUCTION_DATABASE,
  ALLOWED_PRODUCTION_HOSTNAME,
  EXPECTED_SESSION_USER,
  FORBIDDEN_CLONE_HOSTNAME,
} from './migrateLaboratoiresDefinerProduction.js'

const PROD_URL = `postgresql://${EXPECTED_SESSION_USER}:secret@${ALLOWED_PRODUCTION_HOSTNAME}/${ALLOWED_PRODUCTION_DATABASE}`
const CLONE_URL = `postgresql://${EXPECTED_SESSION_USER}:secret@${FORBIDDEN_CLONE_HOSTNAME}/${ALLOWED_PRODUCTION_DATABASE}`

const CSV = Buffer.from(
  [
    'nom_generique;nom_laboratoire;table_source',
    'ABBVIE;ABBVIE;medicaments_ref',
    '3M;3 M SANTE;parapharma_ref',
  ].join('\n'),
  'utf8',
)

describe('importLaboratoiresRefCsvProduction', () => {
  it('dry-run sans CONFIRM ni écriture', async () => {
    let tx = 0
    const result = await runImportLaboratoiresRefCsvProduction({
      csvPath: 'x.csv',
      apply: false,
      env: { DATABASE_URL_PRODUCTION: PROD_URL },
      readFile: () => CSV,
      createClient: () => ({
        query: () => ({}),
        transaction: async () => {
          tx += 1
        },
      }),
      log: () => {},
    })
    assert.equal(result.apply, false)
    assert.equal(result.records.length, 2)
    assert.equal(tx, 0)
    assert.equal(REQUIRED_DATABASE_URL_ENV, 'DATABASE_URL_PRODUCTION')
  })

  it('apply exige CONFIRM Production', async () => {
    assert.throws(() => requireImportConfirm({}), /Confirmation refusée/)
    assert.equal(CONFIRM_VALUE, 'LABORATOIRES_REF_CSV_PRODUCTION')

    await assert.rejects(
      () =>
        runImportLaboratoiresRefCsvProduction({
          csvPath: 'x.csv',
          apply: true,
          env: { DATABASE_URL_PRODUCTION: PROD_URL },
          readFile: () => CSV,
          createClient: () => ({
            query: () => ({}),
            transaction: async () => {},
          }),
          log: () => {},
        }),
      (err) => err instanceof CliSafeError && err.code === 'CONFIRM_REQUIRED',
    )
  })

  it('refuse le clone', async () => {
    await assert.rejects(
      () =>
        runImportLaboratoiresRefCsvProduction({
          csvPath: 'x.csv',
          apply: false,
          env: { DATABASE_URL_PRODUCTION: CLONE_URL },
          readFile: () => CSV,
          log: () => {},
        }),
      /CLONE|Production/,
    )
  })

  it('apply + CONFIRM → une transaction upsert', async () => {
    /** @type {unknown[]} */
    let batch = []
    const result = await runImportLaboratoiresRefCsvProduction({
      csvPath: 'x.csv',
      apply: true,
      env: {
        DATABASE_URL_PRODUCTION: PROD_URL,
        CONFIRM: CONFIRM_VALUE,
      },
      readFile: () => CSV,
      createClient: () => ({
        query: (text, params) => ({ text, params }),
        transaction: async (queries) => {
          batch = queries
        },
      }),
      log: () => {},
    })
    assert.equal(result.upserted, 2)
    assert.equal(batch.length, 2)
  })
})
