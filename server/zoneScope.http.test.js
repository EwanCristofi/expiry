/**
 * HTTP : staff hors périmètre, admin CRUD zones, affectations admin-only,
 * clic réversible is_verified inchangé.
 */
import assert from 'node:assert/strict'
import { describe, it, before, after, afterEach } from 'node:test'
import {
  setAuthUserFinderForTests,
  signToken,
} from './auth.js'
import { setProductLogicDbForTests } from './productLogic.js'
import { setPharmacyTrialFinderForTests } from './trial.js'
import { setZoneAssignmentsDbForTests } from './zoneAssignments.js'
import {
  createMemoryRateLimiters,
  resetRateLimitTestState,
  setRateLimitRuntimeForTests,
} from './rateLimit.js'
import { RATE_LIMIT_HMAC_SECRET_MIN_BYTES } from './rateLimitKeys.js'

const JWT_SECRET = 'zone-scope-http-test-secret!!'
const PHARMACY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const USER_STAFF = '11111111-1111-4111-8111-111111111111'
const USER_ADMIN = '22222222-2222-4222-8222-222222222222'
const SCAN_ID = '44444444-4444-4444-8444-444444444444'

const ORIGINAL_ENV = {
  NODE_ENV: process.env.NODE_ENV,
  JWT_SECRET: process.env.JWT_SECRET,
  APP_URL: process.env.APP_URL,
  DATABASE_URL: process.env.DATABASE_URL,
  VERCEL_ENV: process.env.VERCEL_ENV,
  RATE_LIMIT_HMAC_SECRET: process.env.RATE_LIMIT_HMAC_SECRET,
  UPSTASH_REDIS_REST_URL: process.env.UPSTASH_REDIS_REST_URL,
  UPSTASH_REDIS_REST_TOKEN: process.env.UPSTASH_REDIS_REST_TOKEN,
}

function restoreEnv() {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

function joinSql(strings) {
  return Array.from(strings).join('?')
}

/** @type {import('hono').Hono | null} */
let app = null

async function authAs(role, zoneIds) {
  const id = role === 'admin' ? USER_ADMIN : USER_STAFF
  setAuthUserFinderForTests(async () => ({
    id,
    email: `${role}@test.local`,
    role,
    pharmacy_id: PHARMACY_A,
    session_version: 0,
    is_active: true,
  }))
  setPharmacyTrialFinderForTests(async () => ({
    id: PHARMACY_A,
    status: 'ACTIVE',
    trial_ends_at: null,
    trialExpired: false,
    suspended: false,
    accessBlocked: false,
  }))
  const token = await signToken({
    id,
    pharmacy_id: PHARMACY_A,
    role,
    email: `${role}@test.local`,
    session_version: 0,
    zone_ids: zoneIds,
  })
  return {
    Authorization: `Bearer ${token}`,
    Origin: 'http://localhost:5173',
  }
}

describe('zone scope HTTP', () => {
  before(async () => {
    process.env.NODE_ENV = 'test'
    process.env.JWT_SECRET = JWT_SECRET
    process.env.APP_URL = 'http://localhost:5173'
    process.env.DATABASE_URL =
      process.env.DATABASE_URL ||
      'postgresql://expiry:expiry@127.0.0.1:5432/expiry'
    process.env.VERCEL_ENV = 'test'
    process.env.RATE_LIMIT_HMAC_SECRET = 'h'.repeat(
      RATE_LIMIT_HMAC_SECRET_MIN_BYTES,
    )
    delete process.env.UPSTASH_REDIS_REST_URL
    delete process.env.UPSTASH_REDIS_REST_TOKEN
    resetRateLimitTestState()
    setRateLimitRuntimeForTests({
      limiters: createMemoryRateLimiters(),
    })
    const mod = await import(`./app.js?zoneScopeHttp=${Date.now()}`)
    app = mod.default
  })

  after(() => {
    restoreEnv()
    setAuthUserFinderForTests(null)
    setPharmacyTrialFinderForTests(null)
    setProductLogicDbForTests(null)
    setZoneAssignmentsDbForTests(null)
    setRateLimitRuntimeForTests(null)
    resetRateLimitTestState()
  })

  afterEach(() => {
    setAuthUserFinderForTests(null)
    setPharmacyTrialFinderForTests(null)
    setProductLogicDbForTests(null)
    setZoneAssignmentsDbForTests(null)
  })

  it('staff : GET /api/zones hors périmètre filtré côté SQL', async () => {
    /** @type {unknown[][]} */
    let lastValues = []
    setProductLogicDbForTests({
      withPharmacy: async (_pharmacyId, queries) => {
        lastValues = queries.map((q) => q?.values ?? [])
        return [[]]
      },
      sql: Object.assign(
        (strings, ...values) => ({ text: joinSql(strings), values }),
        { query() {}, transaction() {} },
      ),
    })
    const headers = await authAs('staff', [2, 5])
    const res = await app.request('http://localhost/api/zones', { headers })
    assert.equal(res.status, 200)
    assert.ok(lastValues.some((vals) => vals.some((v) => Array.isArray(v))))
  })

  it('staff : POST /api/zones → 403 admin', async () => {
    const headers = await authAs('staff', [1])
    const res = await app.request('http://localhost/api/zones', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ nom_zone: 'Frigo' }),
    })
    assert.equal(res.status, 403)
  })

  it('staff : scan zone non autorisée → 403', async () => {
    setProductLogicDbForTests({
      withPharmacy: async () => {
        throw new Error('SQL ne doit pas être appelé')
      },
      sql: Object.assign((strings, ...values) => ({ text: joinSql(strings), values }), {
        query() {},
        transaction() {},
      }),
    })
    const headers = await authAs('staff', [2])
    const res = await app.request('http://localhost/api/scans', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        gtin: '3400930000007',
        nomProduit: 'Test',
        datePeremption: '2026-12-01',
        zoneId: 9,
      }),
    })
    assert.equal(res.status, 403)
  })

  it('staff : PATCH verified hors zone → 404 (filtre SQL)', async () => {
    setProductLogicDbForTests({
      withPharmacy: async () => [[]],
      sql: Object.assign(
        (strings, ...values) => ({ text: joinSql(strings), values }),
        { query() {}, transaction() {} },
      ),
    })
    const headers = await authAs('staff', [2])
    const res = await app.request(
      `http://localhost/api/scans/${SCAN_ID}/verified`,
      {
        method: 'PATCH',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_verified: true }),
      },
    )
    assert.equal(res.status, 404)
  })

  it('staff : DELETE /api/scans/:id hors périmètre → 404 (filtre SQL)', async () => {
    /** @type {string[]} */
    const texts = []
    setProductLogicDbForTests({
      withPharmacy: async (_pharmacyId, queries) => {
        for (const q of queries) texts.push(String(q?.text ?? q))
        return [[]]
      },
      sql: Object.assign(
        (strings, ...values) => ({ text: joinSql(strings), values }),
        { query() {}, transaction() {} },
      ),
    })
    const headers = await authAs('staff', [2])
    const res = await app.request(`http://localhost/api/scans/${SCAN_ID}`, {
      method: 'DELETE',
      headers,
    })
    assert.equal(res.status, 404)
    assert.ok(texts.every((t) => /zone_id = ANY/i.test(t)))
  })

  it('rétrogradation admin→staff : zone_ids JWT utilisés, pas de bypass admin', async () => {
    /** @type {unknown[]} */
    let values = []
    setProductLogicDbForTests({
      withPharmacy: async (_pharmacyId, queries) => {
        values = queries[0]?.values ?? []
        return [[]]
      },
      sql: Object.assign(
        (strings, ...vals) => ({ text: joinSql(strings), values: vals }),
        { query() {}, transaction() {} },
      ),
    })
    // JWT encore signé « admin », mais la DB dit staff → isAdmin false.
    setAuthUserFinderForTests(async () => ({
      id: USER_ADMIN,
      email: 'demoted@test.local',
      role: 'staff',
      pharmacy_id: PHARMACY_A,
      session_version: 0,
      is_active: true,
    }))
    setPharmacyTrialFinderForTests(async () => ({
      id: PHARMACY_A,
      status: 'ACTIVE',
      trial_ends_at: null,
      trialExpired: false,
      suspended: false,
      accessBlocked: false,
    }))
    const token = await signToken({
      id: USER_ADMIN,
      pharmacy_id: PHARMACY_A,
      role: 'admin',
      email: 'demoted@test.local',
      session_version: 0,
      zone_ids: [2, 5],
    })
    const headers = {
      Authorization: `Bearer ${token}`,
      Origin: 'http://localhost:5173',
    }
    // listZones conserve le filtre zones (listLaboratoires lit laboratoires_ref).
    const res = await app.request('http://localhost/api/zones', {
      headers,
    })
    assert.equal(res.status, 200)
    assert.equal(values[0], false)
    assert.ok(values.some((v) => Array.isArray(v) && v.includes(2) && v.includes(5)))
  })

  it('clic réversible : is_verified true puis false acceptés dans le périmètre', async () => {
    /** @type {boolean[]} */
    const written = []
    setProductLogicDbForTests({
      withPharmacy: async (_pharmacyId, queries) => {
        const values = queries[0]?.values ?? []
        // UPDATE scans SET is_verified = $1 …
        written.push(Boolean(values[0]))
        return [[{ id: SCAN_ID, is_verified: values[0] }]]
      },
      sql: Object.assign(
        (strings, ...values) => ({ text: joinSql(strings), values }),
        { query() {}, transaction() {} },
      ),
    })
    const headers = await authAs('staff', [2])
    const res1 = await app.request(
      `http://localhost/api/scans/${SCAN_ID}/verified`,
      {
        method: 'PATCH',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_verified: true }),
      },
    )
    assert.equal(res1.status, 200)
    assert.equal((await res1.json()).is_verified, true)

    const res2 = await app.request(
      `http://localhost/api/scans/${SCAN_ID}/verified`,
      {
        method: 'PATCH',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_verified: false }),
      },
    )
    assert.equal(res2.status, 200)
    assert.equal((await res2.json()).is_verified, false)
    assert.deepEqual(written, [true, false])
  })

  it('staff : routes team user zones → 403', async () => {
    const headers = await authAs('staff', [1])
    const getRes = await app.request(
      `http://localhost/api/team/users/${USER_STAFF}/zones`,
      { headers },
    )
    assert.equal(getRes.status, 403)
    const putRes = await app.request(
      `http://localhost/api/team/users/${USER_STAFF}/zones`,
      {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ zone_ids: [1] }),
      },
    )
    assert.equal(putRes.status, 403)
  })

  it('admin : GET team user zones', async () => {
    setZoneAssignmentsDbForTests({
      withPharmacy: async () => [
        [{ id: USER_STAFF }],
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
    const headers = await authAs('admin', [1, 2, 3])
    const res = await app.request(
      `http://localhost/api/team/users/${USER_STAFF}/zones`,
      { headers },
    )
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.deepEqual(body.zones, [
      { id: 1, name: 'Frigo', assigned: true, shared: false },
      { id: 2, name: 'Réserve', assigned: false, shared: true },
    ])
  })

  it('admin : PUT team user zones refuse zone hors pharmacie', async () => {
    setZoneAssignmentsDbForTests({
      withPharmacy: async (_pharmacyId, queries) => {
        const text = String(queries[0]?.text ?? '')
        if (/DELETE FROM zone_user_assignments/i.test(text)) {
          throw new Error('mutation inattendue')
        }
        return [[{ id: USER_STAFF }], [{ id: 1 }]]
      },
      sql: Object.assign(
        (strings, ...values) => ({ text: joinSql(strings), values }),
        { query() {}, transaction() {} },
      ),
    })
    const headers = await authAs('admin', [1, 2, 3])
    const res = await app.request(
      `http://localhost/api/team/users/${USER_STAFF}/zones`,
      {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ zone_ids: [1, 99] }),
      },
    )
    assert.equal(res.status, 400)
  })

  it('admin : PUT team user zones succès (remplacement employé)', async () => {
    /** @type {string[]} */
    const texts = []
    let phase = 0
    setZoneAssignmentsDbForTests({
      withPharmacy: async (_pharmacyId, queries) => {
        phase += 1
        for (const q of queries) texts.push(String(q?.text ?? q))
        if (phase === 1) {
          return [[{ id: USER_STAFF }], [{ id: 1 }]]
        }
        if (phase === 2) {
          return [[], []]
        }
        return [
          [{ id: USER_STAFF }],
          [{ id: 1, nom_zone: 'Frigo', assigned: true, shared: false }],
        ]
      },
      sql: Object.assign(
        (strings, ...values) => ({ text: joinSql(strings), values }),
        { query() {}, transaction() {} },
      ),
    })
    const headers = await authAs('admin', [1, 2, 3])
    const res = await app.request(
      `http://localhost/api/team/users/${USER_STAFF}/zones`,
      {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ zone_ids: [1] }),
      },
    )
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.deepEqual(body.zones, [
      { id: 1, name: 'Frigo', assigned: true, shared: false },
    ])
    assert.ok(texts.some((t) => /DELETE FROM zone_user_assignments/i.test(t)))
    assert.ok(texts.some((t) => /WHERE user_id/i.test(t)))
    assert.ok(texts.some((t) => /INSERT INTO zone_user_assignments/i.test(t)))
  })

  it('admin : PUT team user zones [] → delete sans insert', async () => {
    /** @type {string[]} */
    const texts = []
    let phase = 0
    setZoneAssignmentsDbForTests({
      withPharmacy: async (_pharmacyId, queries) => {
        phase += 1
        for (const q of queries) texts.push(String(q?.text ?? q))
        if (phase === 1) {
          return [[{ id: USER_STAFF }]]
        }
        if (phase === 2) {
          return [[]]
        }
        return [
          [{ id: USER_STAFF }],
          [{ id: 1, nom_zone: 'Partagée', assigned: false, shared: true }],
        ]
      },
      sql: Object.assign(
        (strings, ...values) => ({ text: joinSql(strings), values }),
        { query() {}, transaction() {} },
      ),
    })
    const headers = await authAs('admin', [1])
    const res = await app.request(
      `http://localhost/api/team/users/${USER_STAFF}/zones`,
      {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ zone_ids: [] }),
      },
    )
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.deepEqual(body.zones, [
      { id: 1, name: 'Partagée', assigned: false, shared: true },
    ])
    assert.ok(texts.some((t) => /DELETE FROM zone_user_assignments/i.test(t)))
    assert.ok(!texts.some((t) => /INSERT INTO zone_user_assignments/i.test(t)))
  })

  it('admin : GET /api/laboratoires lit nom_generique (M029)', async () => {
    /** @type {string[]} */
    const texts = []
    setProductLogicDbForTests({
      withPharmacy: async (_pharmacyId, queries) => {
        for (const q of queries) texts.push(String(q?.text ?? q))
        return [[]]
      },
      sql: Object.assign(
        (strings, ...vals) => ({ text: joinSql(strings), values: vals }),
        { query() {}, transaction() {} },
      ),
    })
    const headers = await authAs('admin', [])
    const res = await app.request('http://localhost/api/laboratoires', {
      headers,
    })
    assert.equal(res.status, 200)
    assert.ok(texts.some((t) => /laboratoires_ref/i.test(t)))
    assert.ok(texts.some((t) => /nom_generique/i.test(t)))
  })
})
