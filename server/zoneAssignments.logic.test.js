/**
 * Calcul du périmètre + remplacement d’affectations employé-centriques (DB mockée).
 */
import assert from 'node:assert/strict'
import { describe, it, afterEach } from 'node:test'
import {
  computeAccessibleZoneIds,
  listUserZoneAssignments,
  parseAssigneeZoneIds,
  replaceUserZoneAssignments,
  setZoneAssignmentsDbForTests,
} from './zoneAssignments.js'
import { HttpError } from './httpError.js'
import { ZONE_IDS_MAX_COUNT } from './zoneScope.js'

const PHARMACY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const USER_A = '11111111-1111-4111-8111-111111111111'
const USER_B = '22222222-2222-4222-8222-222222222222'
const USER_OTHER = '33333333-3333-4333-8333-333333333333'

afterEach(() => {
  setZoneAssignmentsDbForTests(null)
})

function joinSql(strings) {
  return Array.from(strings).join('?')
}

describe('parseAssigneeZoneIds', () => {
  it('dédupe et valide des entiers positifs', () => {
    assert.deepEqual(parseAssigneeZoneIds([1, 1, 3, '2']), [1, 3, 2])
  })

  it('refuse types invalides', () => {
    assert.throws(() => parseAssigneeZoneIds('x'), HttpError)
    assert.throws(() => parseAssigneeZoneIds([0]), HttpError)
    assert.throws(() => parseAssigneeZoneIds([-1]), HttpError)
    assert.throws(() => parseAssigneeZoneIds(['1.5']), HttpError)
  })

  it('refuse un tableau trop long', () => {
    const huge = Array.from({ length: ZONE_IDS_MAX_COUNT + 1 }, (_, i) => i + 1)
    assert.throws(() => parseAssigneeZoneIds(huge), HttpError)
  })
})

describe('computeAccessibleZoneIds', () => {
  it('zones partagées + affectées ; ignore les autres', async () => {
    setZoneAssignmentsDbForTests({
      withPharmacy: async (_pharmacyId, queries) => {
        assert.equal(queries.length, 1)
        return [[{ id: 1 }, { id: 3 }]]
      },
      sql: Object.assign(
        (strings, ...values) => ({ text: joinSql(strings), values }),
        { query() {}, transaction() {} },
      ),
    })
    const ids = await computeAccessibleZoneIds(PHARMACY, USER_A)
    assert.deepEqual(ids, [1, 3])
  })

  it('aucune zone → []', async () => {
    setZoneAssignmentsDbForTests({
      withPharmacy: async () => [[]],
      sql: Object.assign(
        (strings, ...values) => ({ text: joinSql(strings), values }),
        { query() {}, transaction() {} },
      ),
    })
    assert.deepEqual(await computeAccessibleZoneIds(PHARMACY, USER_A), [])
  })
})

describe('listUserZoneAssignments', () => {
  it('retourne assigned / shared pour chaque zone', async () => {
    setZoneAssignmentsDbForTests({
      withPharmacy: async () => [
        [{ id: USER_A }],
        [
          { id: 1, nom_zone: 'Frigo', assigned: true, shared: false },
          { id: 2, nom_zone: 'Réserve', assigned: false, shared: true },
        ],
      ],
      sql: Object.assign(
        (strings, ...values) => ({ text: joinSql(strings), values }),
        { query() {}, transaction() {} },
      ),
    })
    const result = await listUserZoneAssignments(PHARMACY, USER_A)
    assert.deepEqual(result.zones, [
      { id: 1, name: 'Frigo', assigned: true, shared: false },
      { id: 2, name: 'Réserve', assigned: false, shared: true },
    ])
  })

  it('404 si utilisateur introuvable', async () => {
    setZoneAssignmentsDbForTests({
      withPharmacy: async () => [[], []],
      sql: Object.assign(
        (strings, ...values) => ({ text: joinSql(strings), values }),
        { query() {}, transaction() {} },
      ),
    })
    await assert.rejects(
      () => listUserZoneAssignments(PHARMACY, USER_OTHER),
      (err) => err instanceof HttpError && err.status === 404,
    )
  })
})

describe('replaceUserZoneAssignments', () => {
  it('refuse zone hors pharmacie avant mutation', async () => {
    let mutateCalled = false
    setZoneAssignmentsDbForTests({
      withPharmacy: async (_pharmacyId, queries) => {
        const text = String(queries[0]?.text ?? '')
        if (/DELETE FROM zone_user_assignments/i.test(text)) {
          mutateCalled = true
          return [[]]
        }
        return [[{ id: USER_A }], [{ id: 1 }]]
      },
      sql: Object.assign(
        (strings, ...values) => ({ text: joinSql(strings), values }),
        { query() {}, transaction() {} },
      ),
    })
    await assert.rejects(
      () => replaceUserZoneAssignments(PHARMACY, USER_A, [1, 99]),
      (err) =>
        err instanceof HttpError &&
        err.status === 400 &&
        /zones/i.test(err.message),
    )
    assert.equal(mutateCalled, false)
  })

  it('refuse utilisateur hors pharmacie avant mutation', async () => {
    let mutateCalled = false
    setZoneAssignmentsDbForTests({
      withPharmacy: async (_pharmacyId, queries) => {
        const text = String(queries[0]?.text ?? '')
        if (/DELETE FROM zone_user_assignments/i.test(text)) {
          mutateCalled = true
          return [[]]
        }
        return [[]]
      },
      sql: Object.assign(
        (strings, ...values) => ({ text: joinSql(strings), values }),
        { query() {}, transaction() {} },
      ),
    })
    await assert.rejects(
      () => replaceUserZoneAssignments(PHARMACY, USER_OTHER, [1]),
      (err) => err instanceof HttpError && err.status === 404,
    )
    assert.equal(mutateCalled, false)
  })

  it('DELETE filtré sur user_id uniquement ; n’utilise pas zone_id', async () => {
    /** @type {Array<{ text: string, values: unknown[] }>} */
    const mutateQueries = []
    let phase = 0
    setZoneAssignmentsDbForTests({
      withPharmacy: async (_pharmacyId, queries) => {
        phase += 1
        if (phase === 1) {
          return [[{ id: USER_A }], [{ id: 1 }, { id: 2 }]]
        }
        if (phase === 2) {
          for (const q of queries) {
            mutateQueries.push({
              text: String(q?.text ?? q),
              values: Array.isArray(q?.values) ? q.values : [],
            })
          }
          return [[], []]
        }
        return [
          [{ id: USER_A }],
          [
            { id: 1, nom_zone: 'A', assigned: true, shared: false },
            { id: 2, nom_zone: 'B', assigned: true, shared: false },
          ],
        ]
      },
      sql: Object.assign(
        (strings, ...values) => ({ text: joinSql(strings), values }),
        { query() {}, transaction() {} },
      ),
    })
    const result = await replaceUserZoneAssignments(PHARMACY, USER_A, [1, 2])
    assert.equal(result.zones.filter((z) => z.assigned).length, 2)

    const del = mutateQueries.find((q) =>
      /DELETE FROM zone_user_assignments/i.test(q.text),
    )
    assert.ok(del)
    assert.match(del.text, /WHERE user_id/i)
    assert.ok(!/WHERE zone_id/i.test(del.text))
    assert.ok(del.values.some((v) => String(v) === USER_A))
    assert.ok(
      mutateQueries.some((q) =>
        /INSERT INTO zone_user_assignments/i.test(q.text),
      ),
    )
  })

  it('tableau vide → DELETE seul (affectations de cet utilisateur uniquement)', async () => {
    /** @type {string[]} */
    const texts = []
    let phase = 0
    setZoneAssignmentsDbForTests({
      withPharmacy: async (_pharmacyId, queries) => {
        phase += 1
        for (const q of queries) texts.push(String(q?.text ?? q))
        if (phase === 1) {
          return [[{ id: USER_A }]]
        }
        if (phase === 2) {
          return [[]]
        }
        return [
          [{ id: USER_A }],
          [{ id: 1, nom_zone: 'Partagée', assigned: false, shared: true }],
        ]
      },
      sql: Object.assign(
        (strings, ...values) => ({ text: joinSql(strings), values }),
        { query() {}, transaction() {} },
      ),
    })
    const result = await replaceUserZoneAssignments(PHARMACY, USER_A, [])
    assert.equal(result.zones[0]?.shared, true)
    assert.equal(result.zones[0]?.assigned, false)
    assert.ok(texts.some((t) => /DELETE FROM zone_user_assignments/i.test(t)))
    assert.ok(!texts.some((t) => /INSERT INTO zone_user_assignments/i.test(t)))
  })

  it('zone partagée non cochée reste partagée (assigned false, shared true)', async () => {
    let phase = 0
    setZoneAssignmentsDbForTests({
      withPharmacy: async (_pharmacyId, queries) => {
        phase += 1
        if (phase === 1) {
          return [[{ id: USER_A }], [{ id: 5 }]]
        }
        if (phase === 2) {
          return [[], []]
        }
        return [
          [{ id: USER_A }],
          [
            { id: 5, nom_zone: 'Réservée', assigned: true, shared: false },
            { id: 7, nom_zone: 'Partagée', assigned: false, shared: true },
          ],
        ]
      },
      sql: Object.assign(
        (strings, ...values) => ({ text: joinSql(strings), values }),
        { query() {}, transaction() {} },
      ),
    })
    const result = await replaceUserZoneAssignments(PHARMACY, USER_A, [5])
    const shared = result.zones.find((z) => z.id === 7)
    assert.deepEqual(shared, {
      id: 7,
      name: 'Partagée',
      assigned: false,
      shared: true,
    })
  })

  it('cocher une zone partagée la restreint (assigned true, shared false)', async () => {
    let phase = 0
    setZoneAssignmentsDbForTests({
      withPharmacy: async () => {
        phase += 1
        if (phase === 1) {
          return [[{ id: USER_A }], [{ id: 3 }]]
        }
        if (phase === 2) {
          return [[], []]
        }
        return [
          [{ id: USER_A }],
          [{ id: 3, nom_zone: 'Ex-partagée', assigned: true, shared: false }],
        ]
      },
      sql: Object.assign(
        (strings, ...values) => ({ text: joinSql(strings), values }),
        { query() {}, transaction() {} },
      ),
    })
    const result = await replaceUserZoneAssignments(PHARMACY, USER_A, [3])
    assert.deepEqual(result.zones[0], {
      id: 3,
      name: 'Ex-partagée',
      assigned: true,
      shared: false,
    })
  })

  it('ne mentionne jamais USER_B dans le DELETE/INSERT (autres employés intacts)', async () => {
    /** @type {unknown[]} */
    const allValues = []
    let phase = 0
    setZoneAssignmentsDbForTests({
      withPharmacy: async (_pharmacyId, queries) => {
        phase += 1
        for (const q of queries) {
          if (Array.isArray(q?.values)) allValues.push(...q.values)
        }
        if (phase === 1) {
          return [[{ id: USER_A }], [{ id: 1 }]]
        }
        if (phase === 2) {
          return [[], []]
        }
        return [
          [{ id: USER_A }],
          [{ id: 1, nom_zone: 'Z', assigned: true, shared: false }],
        ]
      },
      sql: Object.assign(
        (strings, ...values) => ({ text: joinSql(strings), values }),
        { query() {}, transaction() {} },
      ),
    })
    await replaceUserZoneAssignments(PHARMACY, USER_A, [1])
    assert.ok(!allValues.some((v) => String(v) === USER_B))
  })
})
