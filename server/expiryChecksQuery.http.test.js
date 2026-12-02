/**
 * PARTIAL-05 — HTTP year / month / status sur expiry-checks.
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
import {
  EXPIRY_CHECKS_STATUS_INVALID_MESSAGE,
  EXPIRY_CHECKS_YEAR_MONTH_INVALID_MESSAGE,
} from './parseExpiryChecksQuery.js'
import { setPharmacyTrialFinderForTests } from './trial.js'
import {
  createMemoryRateLimiters,
  resetRateLimitTestState,
  setRateLimitRuntimeForTests,
} from './rateLimit.js'
import { RATE_LIMIT_HMAC_SECRET_MIN_BYTES } from './rateLimitKeys.js'

const JWT_SECRET = 'expiry-checks-query-http-test!!'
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
 *   withPharmacyCalls: unknown[],
 *   listExpiryChecksCalls: Array<{ pharmacyId: string, options: Record<string, unknown> }>,
 *   listExpiryCheckZoneStatsCalls: Array<{ pharmacyId: string, options: Record<string, unknown> }>,
 * }} */
let state

function resetState() {
  state = {
    withPharmacyCalls: [],
    listExpiryChecksCalls: [],
    listExpiryCheckZoneStatsCalls: [],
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
      if (normalized.length === 2) {
        return [[{ total: 0 }], []]
      }
      return [[]]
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
    listExpiryChecks: async (pharmacyId, options) => {
      state.listExpiryChecksCalls.push({
        pharmacyId,
        options: { ...options },
      })
      const { listExpiryChecks: real } = await import('./productLogic.js')
      return real(pharmacyId, options)
    },
    listExpiryCheckZoneStats: async (pharmacyId, options) => {
      state.listExpiryCheckZoneStatsCalls.push({
        pharmacyId,
        options: { ...options },
      })
      const { listExpiryCheckZoneStats: real } = await import(
        './productLogic.js'
      )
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

/**
 * @param {string} path
 * @param {string} message
 */
async function assertRejected(path, message) {
  resetState()
  installDbMock()
  installBusinessSpies()
  const headers = await authHeaders()
  const res = await app.request(`http://localhost${path}`, { headers })
  assert.equal(res.status, 400)
  assert.equal((await res.json()).error, message)
  assert.equal(state.listExpiryChecksCalls.length, 0)
  assert.equal(state.listExpiryCheckZoneStatsCalls.length, 0)
  assert.equal(state.withPharmacyCalls.length, 0)
}

describe('PARTIAL-05 — HTTP expiry-checks year/month/status', () => {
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
    const mod = await import(`./app.js?expiryQuery=${Date.now()}`)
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

  describe('year / month — liste + summary', () => {
    for (const [year, month] of [
      ['2000', '1'],
      ['2100', '12'],
      ['2027', '6'],
    ]) {
      it(`GET /api/expiry-checks year=${year} month=${month} → OK`, async () => {
        resetState()
        installDbMock()
        installBusinessSpies()
        const headers = await authHeaders()
        const res = await app.request(
          `http://localhost/api/expiry-checks?year=${year}&month=${month}&status=all`,
          { headers },
        )
        assert.equal(res.status, 200)
        assert.equal(state.listExpiryChecksCalls.length, 1)
        assert.equal(state.listExpiryChecksCalls[0].options.year, Number(year))
        assert.equal(state.listExpiryChecksCalls[0].options.month, Number(month))
        assert.ok(state.withPharmacyCalls.length >= 1)
      })

      it(`GET /api/expiry-checks/summary year=${year} month=${month} → OK`, async () => {
        resetState()
        installDbMock()
        installBusinessSpies()
        const headers = await authHeaders()
        const res = await app.request(
          `http://localhost/api/expiry-checks/summary?year=${year}&month=${month}`,
          { headers },
        )
        assert.equal(res.status, 200)
        assert.equal(state.listExpiryCheckZoneStatsCalls.length, 1)
        assert.equal(
          state.listExpiryCheckZoneStatsCalls[0].options.year,
          Number(year),
        )
        assert.equal(
          state.listExpiryCheckZoneStatsCalls[0].options.month,
          Number(month),
        )
        assert.ok(state.withPharmacyCalls.length >= 1)
      })
    }

    for (const [label, qs] of [
      ['year=1999', 'year=1999&month=6'],
      ['year=2101', 'year=2101&month=6'],
      ['year=2025.9', 'year=2025.9&month=6'],
      ['year=-2025', 'year=-2025&month=6'],
      ['year vide', 'year=&month=6'],
      ['year absent', 'month=6'],
      ['year=abc', 'year=abc&month=6'],
      ['month=0', 'year=2027&month=0'],
      ['month=13', 'year=2027&month=13'],
      ['month=6.5', 'year=2027&month=6.5'],
      ['month vide', 'year=2027&month='],
      ['month absent', 'year=2027'],
    ]) {
      it(`GET /api/expiry-checks ${label} → 400`, async () => {
        await assertRejected(
          `/api/expiry-checks?${qs}`,
          EXPIRY_CHECKS_YEAR_MONTH_INVALID_MESSAGE,
        )
      })

      it(`GET /api/expiry-checks/summary ${label} → 400`, async () => {
        await assertRejected(
          `/api/expiry-checks/summary?${qs}`,
          EXPIRY_CHECKS_YEAR_MONTH_INVALID_MESSAGE,
        )
      })
    }
  })

  describe('status — liste', () => {
    it('absent → unverified transmis', async () => {
      resetState()
      installDbMock()
      installBusinessSpies()
      const headers = await authHeaders()
      const res = await app.request(
        'http://localhost/api/expiry-checks?year=2027&month=6',
        { headers },
      )
      assert.equal(res.status, 200)
      assert.equal(state.listExpiryChecksCalls[0].options.status, 'unverified')
    })

    for (const status of ['unverified', 'verified', 'all']) {
      it(`status=${status} → transmis`, async () => {
        resetState()
        installDbMock()
        installBusinessSpies()
        const headers = await authHeaders()
        const res = await app.request(
          `http://localhost/api/expiry-checks?year=2027&month=6&status=${status}`,
          { headers },
        )
        assert.equal(res.status, 200)
        assert.equal(state.listExpiryChecksCalls[0].options.status, status)
        assert.ok(state.withPharmacyCalls.length >= 1)
      })
    }

    for (const bad of ['foo', 'ALL', 'STATUS', '']) {
      it(`status=${JSON.stringify(bad)} → 400`, async () => {
        const qs =
          bad === ''
            ? 'year=2027&month=6&status='
            : `year=2027&month=6&status=${encodeURIComponent(bad)}`
        await assertRejected(
          `/api/expiry-checks?${qs}`,
          EXPIRY_CHECKS_STATUS_INVALID_MESSAGE,
        )
      })
    }
  })
})
