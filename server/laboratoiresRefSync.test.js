import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  buildUnclassifiedLaboratoireRows,
  buildUpsertUnclassifiedLaboratoireSql,
} from './laboratoiresRefSync.js'
import { parseLaboratoireTableSource } from './laboratoiresTableSource.js'

describe('laboratoiresRefSync', () => {
  it('allowlist table_source', () => {
    assert.equal(parseLaboratoireTableSource('medicaments_ref'), 'medicaments_ref')
    assert.throws(() => parseLaboratoireTableSource('scans'))
  })

  it('déduplique et refuse auto-classification', () => {
    const rows = buildUnclassifiedLaboratoireRows(
      ['  Pfizer  ', 'Pfizer', '', 'Sanofi'],
      'medicaments_ref',
    )
    assert.equal(rows.length, 2)
    assert.ok(rows.every((r) => r.table_source === 'medicaments_ref'))
  })

  it('SQL upsert paramétré', () => {
    const sql = buildUpsertUnclassifiedLaboratoireSql({
      nom_laboratoire: 'CODIFRA',
      table_source: 'parapharma_ref',
    })
    assert.match(sql.text, /nom_generique/)
    assert.match(sql.text, /NULL/)
    assert.deepEqual(sql.params, ['CODIFRA', 'parapharma_ref'])
    assert.doesNotMatch(sql.text, /FROM parapharma_ref/)
  })
})
