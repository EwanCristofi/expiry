/**
 * Tests snapshot M026 Production — sans Neon.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  aliasesToGeneriquePairs,
  buildConditionalQueries,
  buildSnapshotQueries,
  runExportLaboratoiresM026SnapshotProduction,
} from './exportLaboratoiresM026SnapshotProduction.js'
import {
  ALLOWED_PRODUCTION_DATABASE,
  ALLOWED_PRODUCTION_HOSTNAME,
  EXPECTED_SESSION_USER,
} from './migrateLaboratoiresDefinerProduction.js'

const PROD_URL = `postgresql://${EXPECTED_SESSION_USER}:secret@${ALLOWED_PRODUCTION_HOSTNAME}/${ALLOWED_PRODUCTION_DATABASE}`

describe('exportLaboratoiresM026SnapshotProduction', () => {
  it('aliasesToGeneriquePairs déduit les mappings manuels', () => {
    const pairs = aliasesToGeneriquePairs([
      { alias: '3 M SANTE', nom_canonique: '3M' },
      { alias: 'ABBVIE HUMIRA', nom_canonique: 'ABBVIE' },
      { alias: '', nom_canonique: 'X' },
    ])
    assert.deepEqual(pairs, [
      { nom_generique: '3M', nom_laboratoire: '3 M SANTE' },
      { nom_generique: 'ABBVIE', nom_laboratoire: 'ABBVIE HUMIRA' },
    ])
  })

  it('buildSnapshotQueries est non vide', () => {
    const sql = (strings, ...values) => ({
      text: String.raw({ raw: strings }, ...values),
      values,
    })
    const queries = buildSnapshotQueries(sql)
    assert.ok(queries.length >= 5)
  })

  it('buildConditionalQueries suit les tables présentes', () => {
    const sql = (strings) => ({ text: strings[0] })
    const none = buildConditionalQueries(sql, new Set())
    assert.equal(none.length, 0)
    const all = buildConditionalQueries(
      sql,
      new Set([
        'laboratoires_ref',
        'laboratoires_aliases',
        'laboratoires_medicaments',
        'laboratoires_parapharma',
      ]),
    )
    assert.equal(all.length, 6)
  })

  it('snapshot refuse hors Production et exige read-only', async () => {
    await assert.rejects(
      () =>
        runExportLaboratoiresM026SnapshotProduction({
          env: {},
          writeReportPath: null,
          log: () => {},
        }),
      /DATABASE_URL_PRODUCTION/,
    )

    const sql = Object.assign(
      (strings, ...values) => ({
        text: String.raw({ raw: strings }, ...values),
        values,
      }),
      {
        transaction: async () => [
          [
            {
              database: ALLOWED_PRODUCTION_DATABASE,
              session_user: EXPECTED_SESSION_USER,
              current_user: EXPECTED_SESSION_USER,
              transaction_read_only: 'off',
            },
          ],
        ],
      },
    )

    await assert.rejects(
      () =>
        runExportLaboratoiresM026SnapshotProduction({
          env: { DATABASE_URL_PRODUCTION: PROD_URL },
          writeReportPath: null,
          createClient: () => sql,
          log: () => {},
        }),
      /transaction_read_only/,
    )
  })
})
