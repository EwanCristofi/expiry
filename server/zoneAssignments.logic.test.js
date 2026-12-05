/**
 * Calcul du périmètre + remplacement d’affectations (DB mockée).
 */
import assert from 'node:assert/strict'
import { describe, it, afterEach } from 'node:test'
import {
  computeAccessibleZoneIds,
  listZoneAssignees,
  parseAssigneeUserIds,
  replaceZoneAssignees,
  setZoneAssignmentsDbForTests,
} from './zoneAssignments.js'
import { HttpError } from './httpError.js'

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

describe('parseAssigneeUserIds', () => {
  it('dédupe et valide des UUID', () => {
    assert.deepEqual(parseAssigneeUserIds([USER_A, USER_A, USER_B]), [
      USER_A,
      USER_B,
    ])
  })

  it('refuse types invalides', () => {
    assert.throws(() => parseAssigneeUserIds('x'), HttpError)
    assert.throws(() => parseAssigneeUserIds(['not-uuid']), HttpError)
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

describe('listZoneAssignees / replaceZoneAssignees', () => {
  it('liste les user_id d’une zone', async () => {
    setZoneAssignmentsDbForTests({
      withPharmacy: async () => [
        [{ id: 5 }],
        [{ user_id: USER_A }, { user_id: USER_B }],
      ],
      sql: Object.assign(
        (strings, ...values) => ({ text: joinSql(strings), values }),
        { query() {}, transaction() {} },
      ),
    })
    assert.deepEqual(await listZoneAssignees(PHARMACY, 5), [USER_A, USER_B])
  })

  it('remplace les affectations ; refuse user hors pharmacie avant mutation', async () => {
    let mutateCalled = false
    setZoneAssignmentsDbForTests({
      withPharmacy: async (_pharmacyId, queries) => {
        const text = String(queries[0]?.text ?? '')
        if (/DELETE FROM zone_user_assignments/i.test(text)) {
          mutateCalled = true
          return [[], []]
        }
        return [[{ id: 5 }], [{ id: USER_A }]]
      },
      sql: Object.assign(
        (strings, ...values) => ({ text: joinSql(strings), values }),
        { query() {}, transaction() {} },
      ),
    })
    await assert.rejects(
      () => replaceZoneAssignees(PHARMACY, 5, [USER_A, USER_OTHER]),
      (err) =>
        err instanceof HttpError &&
        err.status === 400 &&
        /pharmacie/i.test(err.message),
    )
    assert.equal(mutateCalled, false)
  })

  it('succès du remplacement des affectations', async () => {
    /** @type {string[]} */
    const texts = []
    setZoneAssignmentsDbForTests({
      withPharmacy: async (_pharmacyId, queries) => {
        for (const q of queries) texts.push(String(q?.text ?? q))
        const text = String(queries[0]?.text ?? '')
        if (/DELETE FROM zone_user_assignments/i.test(text)) {
          return [[], [{ user_id: USER_A }, { user_id: USER_B }]]
        }
        return [[{ id: 5 }], [{ id: USER_A }, { id: USER_B }]]
      },
      sql: Object.assign(
        (strings, ...values) => ({ text: joinSql(strings), values }),
        { query() {}, transaction() {} },
      ),
    })
    const result = await replaceZoneAssignees(PHARMACY, 5, [USER_A, USER_B])
    assert.deepEqual(result.user_ids, [USER_A, USER_B])
    assert.ok(texts.some((t) => /DELETE FROM zone_user_assignments/i.test(t)))
    assert.ok(texts.some((t) => /INSERT INTO zone_user_assignments/i.test(t)))
  })

  it('tableau vide → zone partagée (delete seul)', async () => {
    /** @type {string[]} */
    const texts = []
    setZoneAssignmentsDbForTests({
      withPharmacy: async (_pharmacyId, queries) => {
        for (const q of queries) texts.push(String(q?.text ?? q))
        if (/DELETE FROM zone_user_assignments/i.test(String(queries[0]?.text))) {
          return [[], []]
        }
        return [[{ id: 5 }]]
      },
      sql: Object.assign(
        (strings, ...values) => ({ text: joinSql(strings), values }),
        { query() {}, transaction() {} },
      ),
    })
    const result = await replaceZoneAssignees(PHARMACY, 5, [])
    assert.deepEqual(result.user_ids, [])
    assert.ok(texts.some((t) => /DELETE FROM zone_user_assignments/i.test(t)))
    assert.ok(!texts.some((t) => /INSERT INTO zone_user_assignments/i.test(t)))
  })
})
