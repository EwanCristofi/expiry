/**
 * Recherche laboratoires M029 — filtre via nom_generique → nom_laboratoire.
 */
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import {
  listLaboratoires,
  searchScans,
  setProductLogicDbForTests,
} from './productLogic.js'

afterEach(() => {
  setProductLogicDbForTests(null)
})

function joinSql(strings) {
  return Array.from(strings).join('?')
}

function installCapture(returnRows = [[]]) {
  /** @type {{ text: string, values: unknown[] }[]} */
  const captured = []
  setProductLogicDbForTests({
    withPharmacy: async (_pharmacyId, queries) => {
      for (const q of queries) {
        captured.push({
          text: String(q?.text ?? q),
          values: q?.values ?? [],
        })
      }
      return returnRows
    },
    sql: Object.assign(
      (strings, ...values) => ({ text: joinSql(strings), values }),
      { query() {}, transaction() {} },
    ),
  })
  return captured
}

describe('productLogic — recherche laboratoires M029', () => {
  it('listLaboratoires sélectionne DISTINCT nom_generique non null', async () => {
    const captured = installCapture()
    await listLaboratoires('pharmacy')
    assert.match(captured[0].text, /FROM laboratoires_ref/i)
    assert.match(captured[0].text, /nom_generique IS NOT NULL/i)
    assert.match(captured[0].text, /DISTINCT/i)
    assert.doesNotMatch(captured[0].text, /FROM scans/i)
    assert.doesNotMatch(captured[0].text, /medicaments_ref/i)
    assert.doesNotMatch(captured[0].text, /parapharma_ref/i)
  })

  it('listLaboratoires ignore les lignes sans nom_generique côté mapping', async () => {
    installCapture([
      [
        { laboratoire: 'ABBVIE' },
        { laboratoire: '  ' },
        { laboratoire: null },
        { laboratoire: '3M' },
      ],
    ])
    const labs = await listLaboratoires('pharmacy')
    assert.deepEqual(labs, ['ABBVIE', '3M'])
  })

  it('searchScans filtre via IN (SELECT nom_laboratoire … nom_generique)', async () => {
    const captured = installCapture()
    await searchScans('pharmacy', {
      laboratoire: 'ABBVIE',
      limit: 10,
    })
    assert.match(captured[0].text, /laboratoires_ref/i)
    assert.match(captured[0].text, /nom_laboratoire/i)
    assert.match(captured[0].text, /nom_generique =/i)
    assert.ok(captured[0].values.includes('ABBVIE'))
    assert.doesNotMatch(captured[0].text, /table_source/i)
    assert.doesNotMatch(captured[0].text, /nom_canonique/i)
    assert.doesNotMatch(captured[0].text, /laboratoires_aliases/i)
  })

  it('searchScans accepte un générique ordinaire (Pfizer) sans altérer le filtre zone', async () => {
    const captured = installCapture()
    await searchScans('pharmacy', {
      q: 'doliprane',
      zoneId: 3,
      laboratoire: 'Pfizer',
      limit: 20,
      zoneScope: { isAdmin: true, zoneIds: [] },
    })
    const sql = captured[0].text
    assert.match(sql, /nom_generique =/i)
    assert.match(sql, /s\.zone_id =/i)
    assert.ok(captured[0].values.includes('Pfizer'))
    assert.ok(captured[0].values.includes('%doliprane%'))
  })

  it('searchScans 3M utilise le même mécanisme d’expansion nom_generique', async () => {
    const captured = installCapture()
    await searchScans('pharmacy', {
      laboratoire: '3M',
    })
    assert.ok(captured[0].values.includes('3M'))
    assert.match(
      captured[0].text,
      /IN\s*\(\s*SELECT\s+lr\.nom_laboratoire/i,
    )
  })
})
