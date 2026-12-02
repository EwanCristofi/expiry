/**
 * PARTIAL-03 — Validation stricte de zoneId sur
 * GET /api/scans/search et GET /api/expiry-checks.
 */
import assert from 'node:assert/strict'
import { describe, it, before, after, afterEach } from 'node:test'
import {
  setAuthUserFinderForTests,
  signToken,
} from './auth.js'
import {
  setProductLogicDbForTests,
} from './productLogic.js'
import { ZONE_ID_QUERY_INVALID_MESSAGE } from './parseOptionalZoneIdQuery.js'
import { setPharmacyTrialFinderForTests } from './trial.js'
import {
  createMemoryRateLimiters,
  resetRateLimitTestState,
  setRateLimitRuntimeForTests,
} from './rateLimit.js'
import { RATE_LIMIT_HMAC_SECRET_MIN_BYTES } from './rateLimitKeys.js'

const JWT_SECRET = 'zone-id-query-http-test-secret!!'
const PHARMACY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const USER_A = '11111111-1111-4111-8111-111111111111'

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
/** @type {typeof import('./app.js').setZoneIdQueryRouteFnsForTests | null} */
let setZoneIdQueryRouteFnsForTests = null

/** @type {{
 *   withPharmacyCalls: Array<{ pharmacyId: string, queries: Array<{ text: string, values: unknown[] }> }>,
 *   searchScansCalls: Array<{ pharmacyId: string, options: Record<string, unknown> }>,
 *   listExpiryChecksCalls: Array<{ pharmacyId: string, options: Record<string, unknown> }>,
 * }} */
let state

function installDbMock(options = {}) {
  const countTotal = options.countTotal ?? 0
  const pageRows = options.pageRows ?? []
  const searchRows = options.searchRows ?? []

  setProductLogicDbForTests({
    withPharmacy: async (pharmacyId, queries) => {
      const normalized = queries.map((q) => ({
        text: q?.text ?? String(q ?? ''),
        values: q?.values ?? [],
      }))
      state.withPharmacyCalls.push({ pharmacyId, queries: normalized })
      if (normalized.length === 2) {
        return [[{ total: countTotal }], pageRows]
      }
      return [searchRows]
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
    searchScans: async (pharmacyId, options) => {
      state.searchScansCalls.push({ pharmacyId, options: { ...options } })
      const { searchScans: real } = await import('./productLogic.js')
      return real(pharmacyId, options)
    },
    listExpiryChecks: async (pharmacyId, options) => {
      state.listExpiryChecksCalls.push({
        pharmacyId,
        options: { ...options },
      })
      const { listExpiryChecks: real } = await import('./productLogic.js')
      return real(pharmacyId, options)
    },
  })
}

async function authHeaders() {
  setAuthUserFinderForTests(async () => ({
    id: USER_A,
    email: 'a@test.local',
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
    email: 'a@test.local',
    session_version: 0,
  })
  return { Authorization: `Bearer ${token}` }
}

const INVALID_ZONE_IDS = ['abc', '1.5', '0', '-1', 'Infinity']
const NULL_ZONE_CASES = [
  { label: 'absent', query: null },
  { label: 'vide', query: '' },
  { label: 'all', query: 'all' },
]

describe('PARTIAL-03 — HTTP zoneId query', () => {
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
    const mod = await import(`./app.js?zoneIdQuery=${Date.now()}`)
    app = mod.default
    setZoneIdQueryRouteFnsForTests = mod.setZoneIdQueryRouteFnsForTests
  })

  after(() => {
    restoreEnv()
    setAuthUserFinderForTests(null)
    setPharmacyTrialFinderForTests(null)
    setProductLogicDbForTests(null)
    setZoneIdQueryRouteFnsForTests?.(null)
    setRateLimitRuntimeForTests(null)
    resetRateLimitTestState()
  })

  afterEach(() => {
    setAuthUserFinderForTests(null)
    setPharmacyTrialFinderForTests(null)
    setProductLogicDbForTests(null)
    setZoneIdQueryRouteFnsForTests?.(null)
  })

  for (const { label, query } of NULL_ZONE_CASES) {
    it(`GET /api/scans/search zoneId ${label} → null métier`, async () => {
      state = {
        withPharmacyCalls: [],
        searchScansCalls: [],
        listExpiryChecksCalls: [],
      }
      installDbMock({ searchRows: [] })
      installBusinessSpies()
      const headers = await authHeaders()
      const qs =
        query == null
          ? 'q=ab'
          : `q=ab&zoneId=${encodeURIComponent(query)}`
      const res = await app.request(
        `http://localhost/api/scans/search?${qs}`,
        { headers },
      )
      assert.equal(res.status, 200)
      assert.equal(state.searchScansCalls.length, 1)
      assert.equal(state.searchScansCalls[0].options.zoneId, null)
      assert.equal(state.listExpiryChecksCalls.length, 0)
    })

    it(`GET /api/expiry-checks zoneId ${label} → null métier`, async () => {
      state = {
        withPharmacyCalls: [],
        searchScansCalls: [],
        listExpiryChecksCalls: [],
      }
      installDbMock({ countTotal: 0, pageRows: [] })
      installBusinessSpies()
      const headers = await authHeaders()
      const qs =
        query == null
          ? 'year=2027&month=6&status=all'
          : `year=2027&month=6&status=all&zoneId=${encodeURIComponent(query)}`
      const res = await app.request(
        `http://localhost/api/expiry-checks?${qs}`,
        { headers },
      )
      assert.equal(res.status, 200)
      assert.equal(state.listExpiryChecksCalls.length, 1)
      assert.equal(state.listExpiryChecksCalls[0].options.zoneId, null)
      assert.equal(state.searchScansCalls.length, 0)
      assert.ok(state.withPharmacyCalls.length >= 1)
    })
  }

  it('GET /api/scans/search zoneId=12 → entier transmis', async () => {
    state = {
      withPharmacyCalls: [],
      searchScansCalls: [],
      listExpiryChecksCalls: [],
    }
    installDbMock({ searchRows: [] })
    installBusinessSpies()
    const headers = await authHeaders()
    const res = await app.request(
      'http://localhost/api/scans/search?q=ab&zoneId=12',
      { headers },
    )
    assert.equal(res.status, 200)
    assert.equal(state.searchScansCalls.length, 1)
    assert.equal(state.searchScansCalls[0].options.zoneId, 12)
    assert.ok(state.withPharmacyCalls.length >= 1)
    assert.ok(
      state.withPharmacyCalls[0].queries[0].values.includes(12),
    )
  })

  it('GET /api/expiry-checks zoneId=12 → entier transmis', async () => {
    state = {
      withPharmacyCalls: [],
      searchScansCalls: [],
      listExpiryChecksCalls: [],
    }
    installDbMock({ countTotal: 0, pageRows: [] })
    installBusinessSpies()
    const headers = await authHeaders()
    const res = await app.request(
      'http://localhost/api/expiry-checks?year=2027&month=6&status=all&zoneId=12',
      { headers },
    )
    assert.equal(res.status, 200)
    assert.equal(state.listExpiryChecksCalls.length, 1)
    assert.equal(state.listExpiryChecksCalls[0].options.zoneId, 12)
    assert.ok(state.withPharmacyCalls.length >= 1)
    assert.ok(
      state.withPharmacyCalls[0].queries.some((q) => q.values.includes(12)),
    )
  })

  for (const bad of INVALID_ZONE_IDS) {
    it(`GET /api/scans/search zoneId=${bad} → 400, pas de métier ni SQL`, async () => {
      state = {
        withPharmacyCalls: [],
        searchScansCalls: [],
        listExpiryChecksCalls: [],
      }
      installDbMock({ searchRows: [] })
      installBusinessSpies()
      const headers = await authHeaders()
      const res = await app.request(
        `http://localhost/api/scans/search?q=ab&zoneId=${encodeURIComponent(bad)}`,
        { headers },
      )
      assert.equal(res.status, 400)
      const body = await res.json()
      assert.equal(body.error, ZONE_ID_QUERY_INVALID_MESSAGE)
      assert.equal(state.searchScansCalls.length, 0)
      assert.equal(state.listExpiryChecksCalls.length, 0)
      assert.equal(state.withPharmacyCalls.length, 0)
    })

    it(`GET /api/expiry-checks zoneId=${bad} → 400, pas de métier ni SQL`, async () => {
      state = {
        withPharmacyCalls: [],
        searchScansCalls: [],
        listExpiryChecksCalls: [],
      }
      installDbMock({ countTotal: 0, pageRows: [] })
      installBusinessSpies()
      const headers = await authHeaders()
      const res = await app.request(
        `http://localhost/api/expiry-checks?year=2027&month=6&status=all&zoneId=${encodeURIComponent(bad)}`,
        { headers },
      )
      assert.equal(res.status, 400)
      const body = await res.json()
      assert.equal(body.error, ZONE_ID_QUERY_INVALID_MESSAGE)
      assert.equal(state.listExpiryChecksCalls.length, 0)
      assert.equal(state.searchScansCalls.length, 0)
      assert.equal(state.withPharmacyCalls.length, 0)
    })
  }
})
