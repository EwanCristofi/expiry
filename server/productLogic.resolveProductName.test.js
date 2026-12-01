/**
 * F09 — resolveProductName sous withPharmacy (rôle expiry_app).
 */
import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'
import {
  resolveProductName,
  setProductLogicDbForTests,
} from './productLogic.js'

const PHARMACY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PHARMACY_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const CIP13 = '3400930000000'
const GTIN_PARA = '3760123456789'
const UNKNOWN = '9999999999999'

/**
 * @typedef {{
 *   withPharmacyCalls: Array<{ pharmacyId: string, text: string, values: unknown[] }>,
 *   medByCip: Map<string, string>,
 *   paraByGtin: Map<string, string>,
 * }} DbState
 */

/** @type {DbState} */
let dbState

function installDbMock() {
  dbState = {
    withPharmacyCalls: [],
    medByCip: new Map(),
    paraByGtin: new Map(),
  }

  setProductLogicDbForTests({
    withPharmacy: async (pharmacyId, queries) => {
      const query = queries[0]
      const text = String(query?.text ?? '')
      const values = query?.values ?? []
      dbState.withPharmacyCalls.push({
        pharmacyId,
        text,
        values: Array.from(values),
      })

      if (text.includes('medicaments_ref')) {
        const code = String(values[0] ?? '')
        const nom = dbState.medByCip.get(code)
        return [nom ? [{ nom_medicament: nom }] : []]
      }
      if (text.includes('parapharma_ref')) {
        const code = String(values[0] ?? '')
        const nom = dbState.paraByGtin.get(code)
        return [nom ? [{ nom_produit: nom }] : []]
      }
      throw new Error(`withPharmacy mock: requête inattendue: ${text}`)
    },
    sql: Object.assign(
      (strings, ...values) => ({
        text: Array.from(strings).join('?'),
        values,
        then(resolve, reject) {
          return Promise.reject(
            new Error('sql direct inattendu (withPharmacy attendu)'),
          ).then(resolve, reject)
        },
      }),
      {
        query() {
          throw new Error('sql.query unexpected')
        },
        transaction() {
          throw new Error('sql.transaction unexpected')
        },
      },
    ),
  })
}

describe('resolveProductName — withPharmacy / expiry_app', () => {
  beforeEach(() => {
    installDbMock()
  })

  afterEach(() => {
    setProductLogicDbForTests(null)
  })

  it('code vide → null sans withPharmacy', async () => {
    assert.equal(await resolveProductName('', PHARMACY_A), null)
    assert.equal(await resolveProductName(null, PHARMACY_A), null)
    assert.equal(dbState.withPharmacyCalls.length, 0)
  })

  it('médicament : SELECT medicaments_ref via withPharmacy + pharmacyId', async () => {
    dbState.medByCip.set(CIP13, 'DOLIPRANE 1000 MG')

    const resolved = await resolveProductName(CIP13, PHARMACY_A)

    assert.deepEqual(resolved, {
      nomProduit: 'DOLIPRANE 1000 MG',
      typeProduit: 'medicament',
    })
    assert.ok(dbState.withPharmacyCalls.length >= 1)
    assert.equal(dbState.withPharmacyCalls[0].pharmacyId, PHARMACY_A)
    assert.match(
      dbState.withPharmacyCalls[0].text,
      /medicaments_ref/i,
    )
    assert.ok(
      dbState.withPharmacyCalls.every((c) => c.pharmacyId === PHARMACY_A),
    )
    assert.ok(
      !dbState.withPharmacyCalls.some((c) =>
        /parapharma_ref/i.test(c.text),
      ),
      'ne doit pas interroger parapharma si médicament trouvé',
    )
  })

  it('parapharmacie : SELECT parapharma_ref via withPharmacy après échec médicament', async () => {
    dbState.paraByGtin.set(GTIN_PARA, 'CREME HYDRATANTE X')

    const resolved = await resolveProductName(GTIN_PARA, PHARMACY_B)

    assert.deepEqual(resolved, {
      nomProduit: 'CREME HYDRATANTE X',
      typeProduit: 'parapharma',
    })
    assert.ok(dbState.withPharmacyCalls.length >= 2)
    assert.ok(
      dbState.withPharmacyCalls.some((c) => /medicaments_ref/i.test(c.text)),
    )
    const paraCall = dbState.withPharmacyCalls.find((c) =>
      /parapharma_ref/i.test(c.text),
    )
    assert.ok(paraCall)
    assert.equal(paraCall.pharmacyId, PHARMACY_B)
    assert.ok(
      dbState.withPharmacyCalls.every((c) => c.pharmacyId === PHARMACY_B),
    )
  })

  it('code inconnu → null après les deux référentiels', async () => {
    const resolved = await resolveProductName(UNKNOWN, PHARMACY_A)

    assert.equal(resolved, null)
    assert.ok(dbState.withPharmacyCalls.length >= 2)
    assert.ok(
      dbState.withPharmacyCalls.some((c) => /medicaments_ref/i.test(c.text)),
    )
    assert.ok(
      dbState.withPharmacyCalls.some((c) => /parapharma_ref/i.test(c.text)),
    )
    assert.ok(
      dbState.withPharmacyCalls.every((c) => c.pharmacyId === PHARMACY_A),
    )
  })

  it('transmet exactement le pharmacyId fourni', async () => {
    dbState.medByCip.set(CIP13, 'MED A')
    await resolveProductName(CIP13, PHARMACY_A)
    assert.equal(dbState.withPharmacyCalls[0].pharmacyId, PHARMACY_A)

    dbState.withPharmacyCalls = []
    dbState.medByCip.clear()
    dbState.paraByGtin.set(GTIN_PARA, 'PARA B')
    await resolveProductName(GTIN_PARA, PHARMACY_B)
    assert.ok(dbState.withPharmacyCalls.length >= 1)
    assert.ok(
      dbState.withPharmacyCalls.every((c) => c.pharmacyId === PHARMACY_B),
    )
  })
})
