/**
 * F-07 — Routes HTTP expiry-checks (pagination + summary + isolation).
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
import { setPharmacyTrialFinderForTests } from './trial.js'
import {
  createMemoryRateLimiters,
  resetRateLimitTestState,
  setRateLimitRuntimeForTests,
} from './rateLimit.js'
import { RATE_LIMIT_HMAC_SECRET_MIN_BYTES } from './rateLimitKeys.js'

const JWT_SECRET = 'expiry-checks-http-test-secret!!'
const PHARMACY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PHARMACY_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const USER_A = '11111111-1111-4111-8111-111111111111'
const USER_B = '22222222-2222-4222-8222-222222222222'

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

/** @type {{
 *   withPharmacyCalls: Array<{ pharmacyId: string, queries: Array<{ text: string, values: unknown[] }> }>,
 * }} */
let dbState

function installListMock(options = {}) {
  const countTotal = options.countTotal ?? 0
  const pageRows = options.pageRows ?? []
  const statsRows = options.statsRows ?? []
  dbState = { withPharmacyCalls: [] }

  setProductLogicDbForTests({
    withPharmacy: async (pharmacyId, queries) => {
      const normalized = queries.map((q) => ({
        text: q?.text ?? String(q ?? ''),
        values: q?.values ?? [],
      }))
      dbState.withPharmacyCalls.push({ pharmacyId, queries: normalized })
      if (normalized.length === 1 && /GROUP BY/i.test(normalized[0].text)) {
        return [statsRows]
      }
      if (normalized.length === 2) {
        return [[{ total: countTotal }], pageRows]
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

/**
 * @param {{ userId: string, pharmacyId: string, email: string }} identity
 */
async function authHeaders(identity) {
  setAuthUserFinderForTests(async () => ({
    id: identity.userId,
    email: identity.email,
    role: 'admin',
    pharmacy_id: identity.pharmacyId,
    session_version: 0,
    is_active: true,
  }))
  setPharmacyTrialFinderForTests(async () => ({
    id: identity.pharmacyId,
    status: 'ACTIVE',
    trial_ends_at: null,
    trialExpired: false,
    suspended: false,
    accessBlocked: false,
  }))
  const token = await signToken({
    id: identity.userId,
    pharmacy_id: identity.pharmacyId,
    role: 'admin',
    email: identity.email,
    session_version: 0,
  })
  return { Authorization: `Bearer ${token}` }
}

describe('F-07 — HTTP /api/expiry-checks', () => {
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
    app = (await import(`./app.js?expiryPag=${Date.now()}`)).default
  })

  after(() => {
    restoreEnv()
    setAuthUserFinderForTests(null)
    setPharmacyTrialFinderForTests(null)
    setProductLogicDbForTests(null)
    setRateLimitRuntimeForTests(null)
    resetRateLimitTestState()
  })

  afterEach(() => {
    setAuthUserFinderForTests(null)
    setPharmacyTrialFinderForTests(null)
    setProductLogicDbForTests(null)
  })

  it('GET liste paginée par défaut', async () => {
    installListMock({
      countTotal: 2,
      pageRows: [
        {
          id: '11111111-1111-4111-8111-000000000001',
          code_gtin: '3400930000001',
          nom_produit: 'A',
          date_peremption: '2027-06-01',
          date_scan: null,
          quantite: 1,
          is_verified: false,
          zone_id: 1,
          nom_zone: 'Frigo',
        },
      ],
    })
    const headers = await authHeaders({
      userId: USER_A,
      pharmacyId: PHARMACY_A,
      email: 'a@test.local',
    })
    const res = await app.request(
      'http://localhost/api/expiry-checks?year=2027&month=6&status=all',
      { headers },
    )
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.limit, 100)
    assert.equal(body.offset, 0)
    assert.equal(body.total, 2)
    assert.equal(body.items.length, 1)
    assert.equal(dbState.withPharmacyCalls[0].pharmacyId, PHARMACY_A)
    assert.match(dbState.withPharmacyCalls[0].queries[1].text, /LIMIT/i)
  })

  it('GET offset > 10000 → 400 explicite', async () => {
    installListMock({ countTotal: 0, pageRows: [] })
    const headers = await authHeaders({
      userId: USER_A,
      pharmacyId: PHARMACY_A,
      email: 'a@test.local',
    })
    const res = await app.request(
      'http://localhost/api/expiry-checks?year=2027&month=6&status=all&offset=10001',
      { headers },
    )
    assert.equal(res.status, 400)
    const body = await res.json()
    assert.match(String(body.error), /10[\s]?000|décalage|pagination/i)
    assert.equal(dbState.withPharmacyCalls.length, 0)
  })

  it('GET plafonne limit=999 à 200', async () => {
    installListMock({ countTotal: 0, pageRows: [] })
    const headers = await authHeaders({
      userId: USER_A,
      pharmacyId: PHARMACY_A,
      email: 'a@test.local',
    })
    const res = await app.request(
      'http://localhost/api/expiry-checks?year=2027&month=6&status=all&limit=999&offset=0',
      { headers },
    )
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.limit, 200)
    const values = dbState.withPharmacyCalls[0].queries[1].values
    assert.equal(values.at(-2), 200)
  })

  it('GET summary agrégats zones', async () => {
    installListMock({
      statsRows: [
        { zone_id: 1, nom_zone: 'Frigo', total: 3, pending: 2 },
      ],
    })
    const headers = await authHeaders({
      userId: USER_A,
      pharmacyId: PHARMACY_A,
      email: 'a@test.local',
    })
    const res = await app.request(
      'http://localhost/api/expiry-checks/summary?year=2027&month=6',
      { headers },
    )
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.total, 3)
    assert.equal(body.pending, 2)
    assert.equal(body.zones[0].nom_zone, 'Frigo')
    assert.equal(dbState.withPharmacyCalls[0].pharmacyId, PHARMACY_A)
  })

  it('isolation : pharmacie B ne voit pas le contexte A', async () => {
    installListMock({ countTotal: 0, pageRows: [] })
    const headers = await authHeaders({
      userId: USER_B,
      pharmacyId: PHARMACY_B,
      email: 'b@test.local',
    })
    const res = await app.request(
      `http://localhost/api/expiry-checks?year=2027&month=6&status=all&pharmacyId=${PHARMACY_A}&limit=200`,
      { headers },
    )
    assert.equal(res.status, 200)
    assert.equal(dbState.withPharmacyCalls[0].pharmacyId, PHARMACY_B)
    for (const q of dbState.withPharmacyCalls[0].queries) {
      assert.ok(!q.values.includes(PHARMACY_A))
    }
  })

  it('PATCH verified conserve le fonctionnement', async () => {
    const scanId = '11111111-1111-4111-8111-000000000099'
    dbState = { withPharmacyCalls: [] }
    setProductLogicDbForTests({
      withPharmacy: async (pharmacyId, queries) => {
        const normalized = queries.map((q) => ({
          text: q?.text ?? String(q ?? ''),
          values: q?.values ?? [],
        }))
        dbState.withPharmacyCalls.push({ pharmacyId, queries: normalized })
        return [[{ id: scanId, is_verified: true }]]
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
    const headers = await authHeaders({
      userId: USER_A,
      pharmacyId: PHARMACY_A,
      email: 'a@test.local',
    })
    const res = await app.request(
      `http://localhost/api/scans/${scanId}/verified`,
      {
        method: 'PATCH',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_verified: true }),
      },
    )
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.id, scanId)
    assert.equal(body.is_verified, true)
    assert.equal(dbState.withPharmacyCalls[0].pharmacyId, PHARMACY_A)
  })
})
