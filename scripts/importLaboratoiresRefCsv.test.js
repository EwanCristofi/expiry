import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { CliSafeError } from './cliSafeError.js'
import {
  ALLOWED_CLONE_HOSTNAME,
  ALLOWED_CLONE_DATABASE,
  CONFIRM_VALUE,
  FORBIDDEN_PRODUCTION_HOSTNAME,
  buildUpsertLaboratoireRefSql,
  parseCsvRows,
  parseLaboratoiresRefCsv,
  runImportLaboratoiresRefCsv,
} from './importLaboratoiresRefCsv.js'

const CLONE_URL = `postgresql://u:secret@${ALLOWED_CLONE_HOSTNAME}/${ALLOWED_CLONE_DATABASE}`

describe('importLaboratoiresRefCsv — parse', () => {
  it('parse CSV avec générique nullable et table_source allowlist', () => {
    const rows = parseCsvRows(
      [
        'nom_generique;nom_laboratoire;table_source',
        'Pfizer;PFIZER FRANCE;medicaments_ref',
        ';CODIFRA;parapharma_ref',
        'Bad;X;other_table',
      ].join('\n'),
    )
    const { records, rejected } = parseLaboratoiresRefCsv(rows)
    assert.equal(records.length, 2)
    assert.equal(records[0].nom_generique, 'Pfizer')
    assert.equal(records[0].table_source, 'medicaments_ref')
    assert.equal(records[1].nom_generique, null)
    assert.equal(records[1].table_source, 'parapharma_ref')
    assert.equal(rejected.length, 1)
    assert.equal(rejected[0].reason, 'invalid_table_source')
  })

  it('upsert SQL paramétré sans interpolation d’identifiant', () => {
    const built = buildUpsertLaboratoireRefSql({
      nom_generique: 'Pfizer',
      nom_laboratoire: 'PFIZER FRANCE',
      table_source: 'medicaments_ref',
    })
    assert.match(built.text, /INSERT INTO public\.laboratoires_ref/)
    assert.doesNotMatch(built.text, /medicaments_ref\.|FROM medicaments/)
    assert.deepEqual(built.params, [
      'PFIZER FRANCE',
      'medicaments_ref',
      'Pfizer',
    ])
  })
})

describe('importLaboratoiresRefCsv — runner', () => {
  it('dry-run sans écriture', async () => {
    let tx = 0
    const result = await runImportLaboratoiresRefCsv({
      csvPath: 'x.csv',
      apply: false,
      env: { DATABASE_URL_CLONE: CLONE_URL },
      readFile: () =>
        Buffer.from(
          'nom_generique,nom_laboratoire,table_source\nPfizer,PFIZER,medicaments_ref\n',
          'utf8',
        ),
      createClient: () => ({
        query: () => ({}),
        transaction: async () => {
          tx += 1
        },
      }),
      log: () => {},
    })
    assert.equal(result.apply, false)
    assert.equal(result.records.length, 1)
    assert.equal(tx, 0)
  })

  it('apply exige CONFIRM et refuse Production', async () => {
    await assert.rejects(
      () =>
        runImportLaboratoiresRefCsv({
          csvPath: 'x.csv',
          apply: true,
          env: {
            DATABASE_URL_CLONE: `postgresql://u:x@${FORBIDDEN_PRODUCTION_HOSTNAME}/neondb`,
            CONFIRM: CONFIRM_VALUE,
          },
          readFile: () =>
            Buffer.from(
              'nom_generique,nom_laboratoire,table_source\nA,B,medicaments_ref\n',
            ),
          log: () => {},
        }),
      (err) => err instanceof CliSafeError && err.code === 'TARGET_NOT_ALLOWED',
    )
  })
})
