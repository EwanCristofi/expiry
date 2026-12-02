/**
 * PARTIAL-06 — HTTP validation IDs path (zones / scans / admin pharmacy).
 */
import assert from 'node:assert/strict'
import { describe, it, before, after, afterEach } from 'node:test'
import {
  setAuthUserFinderForTests,
  signToken,
} from './auth.js'
import { setProductLogicDbForTests } from './productLogic.js'
import { setAdminSqlFactoryForTests } from './admin.js'
import { ZONE_ID_QUERY_INVALID_MESSAGE } from './parseOptionalZoneIdQuery.js'
import { setPharmacyTrialFinderForTests } from './trial.js'
import {
  createMemoryRateLimiters,
  resetRateLimitTestState,
  setRateLimitRuntimeForTests,
} from './rateLimit.js'
import { RATE_LIMIT_HMAC_SECRET_MIN_BYTES } from './rateLimitKeys.js'

const JWT_SECRET = 'path-ids-http-test-secret!!!!!!'
const PHARMACY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const USER_A = '11111111-1111-4111-8111-111111111111'
const SCAN_ID = '11111111-1111-4111-8111-111111111199'
const PLATFORM_EMAIL = 'platform-path-ids@expiry.local'

const ORIGINAL_ENV = {
  NODE_ENV: process.env.NODE_ENV,
  JWT_SECRET: process.env.JWT_SECRET,
  APP_URL: process.env.APP_URL,
  DATABASE_URL: process.env.DATABASE_URL,
  VERCEL_ENV: process.env.VERCEL_ENV,
  RATE_LIMIT_HMAC_SECRET: process.env.RATE_LIMIT_HMAC_SECRET,
  UPSTASH_REDIS_REST_URL: process.env.UPSTASH_REDIS_REST_URL,
  UPSTASH_REDIS_REST_TOKEN: process.env.UPSTASH_REDIS_REST_TOKEN,
  ADMIN_EMAIL: process.env.ADMIN_EMAIL,
  ADMIN_USER_ID: process.env.ADMIN_USER_ID,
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
/** @type {typeof import('./app.js').setZoneIdQueryRouteFnsForTests | null} */
let setZoneIdQueryRouteFnsForTests = null

/** @type {{
 *   withPharmacyCalls: unknown[],
 *   adminSqlCalls: number,
 *   renameZoneCalls: number,
 *   setZoneVerifiedCalls: number,
 *   deleteZoneCalls: number,
 *   setScanVerifiedCalls: number,
 *   deleteScanCalls: number,
 *   updatePharmacyStatusCalls: number,
 * }} */
let state

function resetState() {
  state = {
    withPharmacyCalls: [],
    adminSqlCalls: 0,
    renameZoneCalls: 0,
    setZoneVerifiedCalls: 0,
    deleteZoneCalls: 0,
    setScanVerifiedCalls: 0,
    deleteScanCalls: 0,
    updatePharmacyStatusCalls: 0,
  }
}

function installDbMock() {
  setProductLogicDbForTests({
    withPharmacy: async (pharmacyId, queries) => {
      const normalized = queries.map((q) => ({
        text: q?.text ?? String(q ?? ''),
        values: q?.values ?? [],
      }))
      state.withPharmacyCalls.push({ pharmacyId, queries: normalized })
      return [
        [
          {
            id: 12,
            nom_zone: 'Frigo',
            is_verified: true,
          },
        ],
      ]
    },
    sql: Object.assign(
      (strings, ...values) => ({
        text: joinSql(strings),
        values,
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

function installBusinessSpies() {
  assert.ok(setZoneIdQueryRouteFnsForTests)
  setZoneIdQueryRouteFnsForTests({
    renameZone: async (...args) => {
      state.renameZoneCalls += 1
      const { renameZone: real } = await import('./productLogic.js')
      return real(...args)
    },
    setZoneVerified: async (...args) => {
      state.setZoneVerifiedCalls += 1
      const { setZoneVerified: real } = await import('./productLogic.js')
      return real(...args)
    },
    deleteZone: async (...args) => {
      state.deleteZoneCalls += 1
      const { deleteZone: real } = await import('./productLogic.js')
      return real(...args)
    },
    setScanVerified: async (...args) => {
      state.setScanVerifiedCalls += 1
      const { setScanVerified: real } = await import('./productLogic.js')
      return real(...args)
    },
    deleteScan: async (...args) => {
      state.deleteScanCalls += 1
      const { deleteScan: real } = await import('./productLogic.js')
      return real(...args)
    },
    updatePharmacyStatus: async (...args) => {
      state.updatePharmacyStatusCalls += 1
      const { updatePharmacyStatus: real } = await import('./admin.js')
      return real(...args)
    },
  })
}

async function authHeaders(email = 'a@test.local') {
  setAuthUserFinderForTests(async () => ({
    id: USER_A,
    email,
    role: 'admin',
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
    id: USER_A,
    pharmacy_id: PHARMACY_A,
    role: 'admin',
    email,
    session_version: 0,
  })
  return { Authorization: `Bearer ${token}` }
}

/**
 * @param {string} path
 * @param {{ method?: string, body?: object, headers?: Record<string, string>, expectError?: string }} opts
 */
async function assertRejected(path, opts = {}) {
  resetState()
  installDbMock()
  installBusinessSpies()
  setAdminSqlFactoryForTests(() => {
    function sql() {
      state.adminSqlCalls += 1
      throw new Error('admin sql unexpected')
    }
    sql.query = async () => {
      state.adminSqlCalls += 1
      throw new Error('admin sql.query unexpected')
    }
    return sql
  })
  const headers = await authHeaders(
    opts.platform ? PLATFORM_EMAIL : 'a@test.local',
  )
  const res = await app.request(`http://localhost${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      ...headers,
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      ...opts.headers,
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  })
  assert.equal(res.status, 400)
  if (opts.expectError) {
    assert.equal((await res.json()).error, opts.expectError)
  }
  assert.equal(state.renameZoneCalls, 0)
  assert.equal(state.setZoneVerifiedCalls, 0)
  assert.equal(state.deleteZoneCalls, 0)
  assert.equal(state.setScanVerifiedCalls, 0)
  assert.equal(state.deleteScanCalls, 0)
  assert.equal(state.updatePharmacyStatusCalls, 0)
  assert.equal(state.withPharmacyCalls.length, 0)
  assert.equal(state.adminSqlCalls, 0)
}

const INVALID_ZONE_IDS = [
  '1.9',
  '-1',
  '0',
  'abc',
  '1e2',
  String(Number.MAX_SAFE_INTEGER + 1),
]

describe('PARTIAL-06 — HTTP path IDs', () => {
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
    process.env.ADMIN_EMAIL = PLATFORM_EMAIL
    delete process.env.ADMIN_USER_ID
    delete process.env.UPSTASH_REDIS_REST_URL
    delete process.env.UPSTASH_REDIS_REST_TOKEN
    resetRateLimitTestState()
    setRateLimitRuntimeForTests({
      limiters: createMemoryRateLimiters(),
    })
    const mod = await import(`./app.js?pathIds=${Date.now()}`)
    app = mod.default
    setZoneIdQueryRouteFnsForTests = mod.setZoneIdQueryRouteFnsForTests
  })

  after(() => {
    restoreEnv()
    setAuthUserFinderForTests(null)
    setPharmacyTrialFinderForTests(null)
    setProductLogicDbForTests(null)
    setAdminSqlFactoryForTests(null)
    setZoneIdQueryRouteFnsForTests?.(null)
    setRateLimitRuntimeForTests(null)
    resetRateLimitTestState()
  })

  afterEach(() => {
    setAuthUserFinderForTests(null)
    setPharmacyTrialFinderForTests(null)
    setProductLogicDbForTests(null)
    setAdminSqlFactoryForTests(null)
    setZoneIdQueryRouteFnsForTests?.(null)
  })

  describe('zones', () => {
    it('PATCH /api/zones/12 valide → métier', async () => {
      resetState()
      installDbMock()
      installBusinessSpies()
      const headers = await authHeaders()
      const res = await app.request('http://localhost/api/zones/12', {
        method: 'PATCH',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ nom_zone: 'Frigo' }),
      })
      assert.equal(res.status, 200)
      assert.equal(state.renameZoneCalls, 1)
      assert.ok(state.withPharmacyCalls.length >= 1)
    })

    it('PATCH verified / DELETE valides → métier', async () => {
      resetState()
      installDbMock()
      installBusinessSpies()
      const headers = await authHeaders()
      const verified = await app.request(
        'http://localhost/api/zones/12/verified',
        {
          method: 'PATCH',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ is_verified: true }),
        },
      )
      assert.equal(verified.status, 200)
      assert.equal(state.setZoneVerifiedCalls, 1)

      // deleteZone fait COUNT puis DELETE — mock renvoie une ligne pour COUNT.
      setProductLogicDbForTests({
        withPharmacy: async (pharmacyId, queries) => {
          state.withPharmacyCalls.push({ pharmacyId, queries })
          const text = String(queries[0]?.text ?? queries[0] ?? '')
          if (/COUNT/i.test(text)) return [[{ count: 0 }]]
          return [[{ id: 12 }]]
        },
        sql: Object.assign(
          (strings, ...values) => ({ text: joinSql(strings), values }),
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
      const del = await app.request('http://localhost/api/zones/12', {
        method: 'DELETE',
        headers,
      })
      assert.equal(del.status, 200)
      assert.equal(state.deleteZoneCalls, 1)
    })

    for (const bad of INVALID_ZONE_IDS) {
      it(`PATCH /api/zones/${bad} → 400`, async () => {
        await assertRejected(`/api/zones/${encodeURIComponent(bad)}`, {
          method: 'PATCH',
          body: { nom_zone: 'X' },
          expectError: ZONE_ID_QUERY_INVALID_MESSAGE,
        })
      })
      it(`PATCH /api/zones/${bad}/verified → 400`, async () => {
        await assertRejected(
          `/api/zones/${encodeURIComponent(bad)}/verified`,
          {
            method: 'PATCH',
            body: { is_verified: true },
            expectError: ZONE_ID_QUERY_INVALID_MESSAGE,
          },
        )
      })
      it(`DELETE /api/zones/${bad} → 400`, async () => {
        await assertRejected(`/api/zones/${encodeURIComponent(bad)}`, {
          method: 'DELETE',
          expectError: ZONE_ID_QUERY_INVALID_MESSAGE,
        })
      })
    }
  })

  describe('scans', () => {
    it('PATCH verified UUID valide → métier', async () => {
      resetState()
      installDbMock()
      installBusinessSpies()
      setProductLogicDbForTests({
        withPharmacy: async (pharmacyId, queries) => {
          state.withPharmacyCalls.push({ pharmacyId, queries })
          return [[{ id: SCAN_ID, is_verified: true }]]
        },
        sql: Object.assign(
          (strings, ...values) => ({ text: joinSql(strings), values }),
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
      const headers = await authHeaders()
      const res = await app.request(
        `http://localhost/api/scans/${SCAN_ID}/verified`,
        {
          method: 'PATCH',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ is_verified: true }),
        },
      )
      assert.equal(res.status, 200)
      assert.equal(state.setScanVerifiedCalls, 1)
      assert.ok(state.withPharmacyCalls.length >= 1)
    })

    it('DELETE UUID valide → métier', async () => {
      resetState()
      installBusinessSpies()
      setProductLogicDbForTests({
        withPharmacy: async (pharmacyId, queries) => {
          state.withPharmacyCalls.push({ pharmacyId, queries })
          const text = String(queries[0]?.text ?? '')
          if (/SELECT/i.test(text)) return [[{ id: SCAN_ID, quantite: 1 }]]
          return [[{ id: SCAN_ID }]]
        },
        sql: Object.assign(
          (strings, ...values) => ({ text: joinSql(strings), values }),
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
      const headers = await authHeaders()
      const res = await app.request(`http://localhost/api/scans/${SCAN_ID}`, {
        method: 'DELETE',
        headers,
      })
      assert.equal(res.status, 200)
      assert.equal(state.deleteScanCalls, 1)
    })

    for (const bad of [
      'not-a-uuid',
      '11111111-1111-4111-8111-11111111119',
      'zzzzzzzz-zzzz-4zzz-8zzz-zzzzzzzzzzzz',
      '1',
    ]) {
      it(`PATCH verified ${bad} → 400`, async () => {
        await assertRejected(`/api/scans/${encodeURIComponent(bad)}/verified`, {
          method: 'PATCH',
          body: { is_verified: true },
          expectError: 'scan_id invalide',
        })
      })
      it(`DELETE ${bad} → 400`, async () => {
        await assertRejected(`/api/scans/${encodeURIComponent(bad)}`, {
          method: 'DELETE',
          expectError: 'scan_id invalide',
        })
      })
    }
  })

  describe('admin pharmacy id', () => {
    it('UUID valide → updatePharmacyStatus appelé', async () => {
      resetState()
      installBusinessSpies()
      setAdminSqlFactoryForTests(() => {
        async function sql(strings, ...values) {
          state.adminSqlCalls += 1
          const text = String.raw({ raw: strings }, ...values.map(() => '?'))
          if (/pharmacy_set_status/i.test(text)) {
            return [
              {
                id: PHARMACY_A,
                nom: 'A',
                code_client: 'C',
                status: 'SUSPENDED',
                created_at: new Date('2024-01-01T00:00:00.000Z'),
                trial_ends_at: null,
              },
            ]
          }
          return []
        }
        sql.query = sql
        return sql
      })
      const headers = await authHeaders(PLATFORM_EMAIL)
      const res = await app.request(
        `http://localhost/api/admin/pharmacies/${PHARMACY_A}/status`,
        {
          method: 'PATCH',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'SUSPENDED' }),
        },
      )
      assert.equal(res.status, 200)
      assert.equal(state.updatePharmacyStatusCalls, 1)
      assert.ok(state.adminSqlCalls >= 1)
    })

    for (const bad of ['not-a-uuid', 'abc', '11111111-1111-4111-8111']) {
      it(`pharmacy id ${bad} → 400, pas de métier/SQL`, async () => {
        await assertRejected(
          `/api/admin/pharmacies/${encodeURIComponent(bad)}/status`,
          {
            method: 'PATCH',
            body: { status: 'SUSPENDED' },
            platform: true,
            expectError: 'pharmacy_id invalide',
          },
        )
      })
    }
  })
})
