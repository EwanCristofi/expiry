/**
 * F-02 — Limites strictes de l'import groupé de zones (bulkCreateZones).
 */
import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'
import {
  BULK_ZONES_MAX_COUNT,
  ZONE_NAME_MAX_LENGTH,
  bulkCreateZones,
  setProductLogicDbForTests,
} from './productLogic.js'
import { HttpError } from './httpError.js'

const PHARMACY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PHARMACY_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

/** @type {{ withPharmacyCalls: Array<{ pharmacyId: string, queryText: string, values: unknown[] }>, insertCalls: number }} */
let dbState

/**
 * @param {{ insertedRows?: Array<{ id: number, nom_zone: string }> }} [options]
 */
function installDbMock(options = {}) {
  dbState = { withPharmacyCalls: [], insertCalls: 0 }

  setProductLogicDbForTests({
    withPharmacy: async (pharmacyId, queries) => {
      const query = queries[0]
      const queryText = query?.text ?? query?.query ?? String(query ?? '')
      const values = query?.values ?? []
      dbState.withPharmacyCalls.push({ pharmacyId, queryText, values })
      dbState.insertCalls += 1

      if (options.insertedRows) {
        return [options.insertedRows]
      }

      // Simule INSERT … RETURNING : une ligne par nom (hors pharmacyId en dernier).
      const names = values.slice(0, -1)
      const rows = names.map((nom, index) => ({
        id: index + 1,
        nom_zone: nom,
        is_verified: false,
      }))
      return [rows]
    },
    sql: Object.assign(() => {
      throw new Error('sql tagged-template unexpected in bulkZones tests')
    }, {
      query: (queryText, params) => ({
        text: queryText,
        values: params,
      }),
      transaction: () => {
        throw new Error('sql.transaction unexpected in bulkZones tests')
      },
    }),
  })
}

/**
 * @param {unknown} err
 * @param {RegExp | string} [messageMatch]
 */
function assertHttp400(err, messageMatch) {
  assert.ok(err instanceof HttpError, 'doit être une HttpError')
  assert.equal(err.status, 400)
  assert.equal(err.expose, true)
  if (messageMatch) {
    assert.match(String(err.message), messageMatch)
  }
}

beforeEach(() => {
  installDbMock()
})

afterEach(() => {
  setProductLogicDbForTests(null)
})

describe('F-02 — constantes', () => {
  it('limites = 200 zones / 100 caractères', () => {
    assert.equal(BULK_ZONES_MAX_COUNT, 200)
    assert.equal(ZONE_NAME_MAX_LENGTH, 100)
  })
})

describe('F-02 — bulkCreateZones validation', () => {
  it('importe 1 zone valide', async () => {
    const result = await bulkCreateZones(PHARMACY_A, [{ nom_zone: 'Frigo' }])
    assert.equal(result.inserted, 1)
    assert.equal(result.zones[0].nom_zone, 'Frigo')
    assert.equal(dbState.insertCalls, 1)
    assert.equal(dbState.withPharmacyCalls[0].pharmacyId, PHARMACY_A)
  })

  it('importe 200 zones valides', async () => {
    const items = Array.from({ length: 200 }, (_, i) => ({
      nom_zone: `Zone ${String(i + 1).padStart(3, '0')}`,
    }))
    const result = await bulkCreateZones(PHARMACY_A, items)
    assert.equal(result.inserted, 200)
    assert.equal(dbState.insertCalls, 1)
    const values = dbState.withPharmacyCalls[0].values
    assert.equal(values.length, 201) // 200 noms + pharmacyId
    assert.equal(values[200], PHARMACY_A)
  })

  it('rejette 201 zones sans insertion', async () => {
    const items = Array.from({ length: 201 }, (_, i) => ({
      nom_zone: `Zone ${i + 1}`,
    }))
    await assert.rejects(
      () => bulkCreateZones(PHARMACY_A, items),
      (err) => {
        assertHttp400(err, /200/)
        return true
      },
    )
    assert.equal(dbState.insertCalls, 0)
  })

  it('accepte un nom de 100 caractères', async () => {
    const nom = 'a'.repeat(100)
    const result = await bulkCreateZones(PHARMACY_A, [{ nom_zone: nom }])
    assert.equal(result.inserted, 1)
    assert.equal(result.zones[0].nom_zone, nom)
    assert.equal(dbState.insertCalls, 1)
  })

  it('rejette un nom de 101 caractères sans insertion', async () => {
    const nom = 'a'.repeat(101)
    await assert.rejects(
      () => bulkCreateZones(PHARMACY_A, [{ nom_zone: nom }]),
      (err) => {
        assertHttp400(err, /100/)
        return true
      },
    )
    assert.equal(dbState.insertCalls, 0)
  })

  it('rejette un nom vide sans insertion', async () => {
    await assert.rejects(
      () => bulkCreateZones(PHARMACY_A, [{ nom_zone: '' }]),
      (err) => {
        assertHttp400(err, /non vide/)
        return true
      },
    )
    assert.equal(dbState.insertCalls, 0)
  })

  it('rejette un nom composé uniquement d’espaces sans insertion', async () => {
    await assert.rejects(
      () => bulkCreateZones(PHARMACY_A, [{ nom_zone: '   \t  ' }]),
      (err) => {
        assertHttp400(err, /non vide/)
        return true
      },
    )
    assert.equal(dbState.insertCalls, 0)
  })

  it('rejette un nom de type objet sans insertion', async () => {
    await assert.rejects(
      () => bulkCreateZones(PHARMACY_A, [{ nom_zone: { nested: true } }]),
      (err) => {
        assertHttp400(err, /chaîne/)
        return true
      },
    )
    assert.equal(dbState.insertCalls, 0)
  })

  it('rejette un nom de type tableau sans insertion', async () => {
    await assert.rejects(
      () => bulkCreateZones(PHARMACY_A, [{ nom_zone: ['Frigo'] }]),
      (err) => {
        assertHttp400(err, /chaîne/)
        return true
      },
    )
    assert.equal(dbState.insertCalls, 0)
  })

  it('rejette un élément tableau (ligne entière) sans insertion', async () => {
    await assert.rejects(
      () => bulkCreateZones(PHARMACY_A, [['Frigo']]),
      (err) => {
        assertHttp400(err, /chaîne/)
        return true
      },
    )
    assert.equal(dbState.insertCalls, 0)
  })

  it('rejette un tableau absent', async () => {
    await assert.rejects(
      () => bulkCreateZones(PHARMACY_A, undefined),
      (err) => {
        assertHttp400(err, /tableau/)
        return true
      },
    )
    assert.equal(dbState.insertCalls, 0)
  })

  it('rejette un tableau invalide (objet)', async () => {
    await assert.rejects(
      () => bulkCreateZones(PHARMACY_A, /** @type {any} */ ({ zones: ['A'] })),
      (err) => {
        assertHttp400(err, /tableau/)
        return true
      },
    )
    assert.equal(dbState.insertCalls, 0)
  })

  it('rejette un tableau vide sans insertion', async () => {
    await assert.rejects(
      () => bulkCreateZones(PHARMACY_A, []),
      (err) => {
        assertHttp400(err, /tableau/)
        return true
      },
    )
    assert.equal(dbState.insertCalls, 0)
  })

  it('aucune insertion partielle si une ligne du lot est invalide', async () => {
    const items = [
      { nom_zone: 'Valide' },
      { nom_zone: 'b'.repeat(101) },
      { nom_zone: 'AussiValide' },
    ]
    await assert.rejects(
      () => bulkCreateZones(PHARMACY_A, items),
      (err) => {
        assertHttp400(err, /100/)
        return true
      },
    )
    assert.equal(dbState.insertCalls, 0)
    assert.equal(dbState.withPharmacyCalls.length, 0)
  })

  it('isole par pharmacyId (jamais depuis le body)', async () => {
    await bulkCreateZones(PHARMACY_A, [
      {
        nom_zone: 'Frigo',
        pharmacyId: PHARMACY_B,
        pharmacy_id: PHARMACY_B,
      },
    ])
    assert.equal(dbState.withPharmacyCalls.length, 1)
    const call = dbState.withPharmacyCalls[0]
    assert.equal(call.pharmacyId, PHARMACY_A)
    assert.equal(call.values.at(-1), PHARMACY_A)
    assert.ok(!call.values.includes(PHARMACY_B))
  })

  it('ignore les doublons métier (même nom, casse différente) sans erreur', async () => {
    const result = await bulkCreateZones(PHARMACY_A, [
      { nom_zone: 'Frigo' },
      { nom_zone: 'frigo' },
      { nomZone: 'FRIGO' },
    ])
    assert.equal(result.inserted, 1)
    assert.equal(dbState.withPharmacyCalls[0].values.length, 2) // 1 nom + pharmacyId
  })

  it('accepte une chaîne directe comme élément', async () => {
    const result = await bulkCreateZones(PHARMACY_A, ['Rayon A'])
    assert.equal(result.inserted, 1)
    assert.equal(result.zones[0].nom_zone, 'Rayon A')
  })

  it('requête SQL paramétrée (pas d’interpolation des noms)', async () => {
    const evil = "Robert'); DROP TABLE zones_stockage;--"
    await bulkCreateZones(PHARMACY_A, [{ nom_zone: evil }])
    const { queryText, values } = dbState.withPharmacyCalls[0]
    assert.ok(queryText.includes('$1'))
    assert.ok(!queryText.includes(evil))
    assert.equal(values[0], evil)
    assert.equal(values[1], PHARMACY_A)
  })

  it('rejette null / nombre comme nom_zone', async () => {
    for (const bad of [null, 42, true]) {
      dbState.insertCalls = 0
      await assert.rejects(
        () => bulkCreateZones(PHARMACY_A, [{ nom_zone: bad }]),
        (err) => {
          assertHttp400(err, /chaîne/)
          return true
        },
      )
      assert.equal(dbState.insertCalls, 0)
    }
  })
})
