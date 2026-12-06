/**
 * Compteur des scans non vérifiés déjà périmés.
 */
import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'
import {
  countOverdueUnverifiedScans,
  setProductLogicDbForTests,
} from './productLogic.js'

const PHARMACY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ADMIN_ZONE_SCOPE = Object.freeze({ isAdmin: true, zoneIds: [] })
const STAFF_ZONE_SCOPE = Object.freeze({ isAdmin: false, zoneIds: [3, 7] })

/** @type {{
 *   withPharmacyCalls: Array<{ pharmacyId: string, queries: Array<{ text: string, values: unknown[] }> }>,
 *   count: number,
 * }} */
let dbState

function joinSql(strings) {
  return Array.from(strings).join('?')
}

function installDbMock(count = 0) {
  dbState = {
    withPharmacyCalls: [],
    count,
  }

  setProductLogicDbForTests({
    withPharmacy: async (pharmacyId, queries) => {
      const normalized = queries.map((q) => ({
        text: q?.text ?? String(q ?? ''),
        values: q?.values ?? [],
      }))
      dbState.withPharmacyCalls.push({ pharmacyId, queries: normalized })
      return [[{ count: dbState.count }]]
    },
    sql: Object.assign(
      (strings, ...values) => ({
        text: joinSql(strings),
        values,
        then(resolve, reject) {
          return Promise.reject(
            new Error('sql direct inattendu (withPharmacy attendu)'),
          ).then(resolve, reject)
        },
      }),
      { raw: (v) => v },
    ),
  })
}

describe('countOverdueUnverifiedScans', () => {
  beforeEach(() => {
    installDbMock(0)
  })

  afterEach(() => {
    setProductLogicDbForTests(null)
  })

  it('retourne le count et filtre is_verified + date_peremption', async () => {
    installDbMock(4)
    const count = await countOverdueUnverifiedScans(
      PHARMACY_A,
      ADMIN_ZONE_SCOPE,
    )
    assert.equal(count, 4)
    assert.equal(dbState.withPharmacyCalls.length, 1)
    assert.equal(dbState.withPharmacyCalls[0].pharmacyId, PHARMACY_A)

    const sqlText = dbState.withPharmacyCalls[0].queries[0].text
    assert.match(sqlText, /is_verified\s*=\s*FALSE/i)
    assert.match(sqlText, /date_peremption\s*<=\s*CURRENT_DATE/i)
  })

  it('admin : bypass zones (isAdmin true)', async () => {
    await countOverdueUnverifiedScans(PHARMACY_A, ADMIN_ZONE_SCOPE)
    const values = dbState.withPharmacyCalls[0].queries[0].values
    assert.equal(values[0], true)
  })

  it('staff : restreint aux zone_ids du scope', async () => {
    await countOverdueUnverifiedScans(PHARMACY_A, STAFF_ZONE_SCOPE)
    const values = dbState.withPharmacyCalls[0].queries[0].values
    assert.equal(values[0], false)
    assert.deepEqual(values[1], [3, 7])
  })

  it('scope absent → fail-closed (aucune zone)', async () => {
    await countOverdueUnverifiedScans(PHARMACY_A, null)
    const values = dbState.withPharmacyCalls[0].queries[0].values
    assert.equal(values[0], false)
    assert.deepEqual(values[1], [])
  })

  it('count manquant → 0', async () => {
    setProductLogicDbForTests({
      withPharmacy: async () => [[{}]],
      sql: Object.assign(
        (strings, ...values) => ({ text: joinSql(strings), values }),
        { raw: (v) => v },
      ),
    })
    assert.equal(await countOverdueUnverifiedScans(PHARMACY_A, ADMIN_ZONE_SCOPE), 0)
  })
})
