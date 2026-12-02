/**
 * PARTIAL-07 — HTTP POST /api/scans : zoneId + typeProduit.
 */
import assert from 'node:assert/strict'
import { describe, it, before, after, afterEach } from 'node:test'
import {
  setAuthUserFinderForTests,
  signToken,
} from './auth.js'
import {
  SCAN_TYPE_PRODUIT_INVALID_MESSAGE,
  SCAN_ZONE_ID_INVALID_MESSAGE,
  setProductLogicDbForTests,
} from './productLogic.js'
import { setPharmacyTrialFinderForTests } from './trial.js'
import {
  createMemoryRateLimiters,
  resetRateLimitTestState,
  setRateLimitRuntimeForTests,
} from './rateLimit.js'
import { RATE_LIMIT_HMAC_SECRET_MIN_BYTES } from './rateLimitKeys.js'

const JWT_SECRET = 'scan-body-http-test-secret!!!!!'
const PHARMACY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const USER_A = '11111111-1111-4111-8111-111111111111'
const DATE = '2027-06-01'
const GTIN = '3400930000007'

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

/** @type {{ withPharmacy: number, sql: number, lastZoneId: unknown }} */
let state

function resetState() {
  state = { withPharmacy: 0, sql: 0, lastZoneId: undefined }
}

function installDbMock(options = {}) {
  setProductLogicDbForTests({
    withPharmacy: async (_pharmacyId, queries) => {
      state.withPharmacy += 1
      if (options.emptyInsert) return [[]]
      const values = queries[0]?.values ?? []
      state.lastZoneId = values[3]
      return [
        [
          {
            id: '11111111-1111-4111-8111-111111111111',
            nom_produit: values[1] ?? 'Produit',
            date_peremption: DATE,
            quantite: 1,
          },
        ],
      ]
    },
    sql: Object.assign(
      (strings, ...values) => ({
        text: joinSql(strings),
        values,
        then(resolve, reject) {
          state.sql += 1
          if (String(joinSql(strings)).includes('try_create_parapharma_ref')) {
            return Promise.resolve([
              { status: 'created', created: true },
            ]).then(resolve, reject)
          }
          return Promise.resolve([]).then(resolve, reject)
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
 * @param {Record<string, unknown>} body
 * @param {{ expectError?: string | RegExp }} [opts]
 */
async function assertRejected(body, opts = {}) {
  resetState()
  installDbMock()
  const headers = await authHeaders()
  const res = await app.request('http://localhost/api/scans', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  assert.equal(res.status, 400)
  const json = await res.json()
  if (opts.expectError instanceof RegExp) {
    assert.match(json.error, opts.expectError)
  } else if (typeof opts.expectError === 'string') {
    assert.equal(json.error, opts.expectError)
  }
  assert.equal(state.withPharmacy, 0, 'zéro withPharmacy')
  assert.equal(state.sql, 0, 'zéro SQL')
}

describe('PARTIAL-07 — HTTP POST /api/scans body', () => {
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
    const mod = await import(`./app.js?scanBody=${Date.now()}`)
    app = mod.default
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

  it('valide : zoneId number + typeProduit medicament', async () => {
    resetState()
    installDbMock()
    const headers = await authHeaders()
    const res = await app.request('http://localhost/api/scans', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        gtin: GTIN,
        datePeremption: DATE,
        zoneId: 12,
        typeProduit: 'medicament',
      }),
    })
    assert.equal(res.status, 201)
    assert.equal(state.withPharmacy, 1)
    assert.equal(state.lastZoneId, 12)
  })

  it('alias type_produit + zone_id', async () => {
    resetState()
    installDbMock()
    const headers = await authHeaders()
    const res = await app.request('http://localhost/api/scans', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        gtin: GTIN,
        nomProduit: 'Alias',
        datePeremption: DATE,
        zone_id: 7,
        type_produit: 'parapharma',
        nomManuel: true,
      }),
    })
    assert.equal(res.status, 201)
    assert.equal(state.withPharmacy, 1)
    assert.equal(state.lastZoneId, 7)
    assert.equal(state.sql, 1)
  })

  it('défaut typeProduit inconnu si les deux clés absentes (manuel → ref)', async () => {
    resetState()
    installDbMock()
    const headers = await authHeaders()
    const res = await app.request('http://localhost/api/scans', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        gtin: GTIN,
        nomProduit: 'Sans type',
        datePeremption: DATE,
        zoneId: 3,
        nomManuel: true,
      }),
    })
    assert.equal(res.status, 201)
    assert.equal(state.withPharmacy, 1)
    assert.equal(state.sql, 1)
  })

  it('zone inexistante → 400 après SQL EXISTS (withPharmacy appelé)', async () => {
    resetState()
    installDbMock({ emptyInsert: true })
    const headers = await authHeaders()
    const res = await app.request('http://localhost/api/scans', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        gtin: GTIN,
        datePeremption: DATE,
        zoneId: 999,
        typeProduit: 'medicament',
      }),
    })
    assert.equal(res.status, 400)
    assert.match((await res.json()).error, /Zone introuvable/)
    assert.equal(state.withPharmacy, 1)
  })

  for (const bad of [0, -1, 1.5, '12', '', true, null]) {
    it(`zoneId ${JSON.stringify(bad)} → 400, zéro SQL`, async () => {
      await assertRejected(
        {
          gtin: GTIN,
          datePeremption: DATE,
          zoneId: bad,
          typeProduit: 'medicament',
        },
        {
          expectError:
            bad === null || bad === undefined
              ? /Sélectionnez une zone/
              : SCAN_ZONE_ID_INVALID_MESSAGE,
        },
      )
    })
  }

  it('zoneId absent → 400, zéro SQL', async () => {
    await assertRejected(
      {
        gtin: GTIN,
        datePeremption: DATE,
        typeProduit: 'medicament',
      },
      { expectError: /Sélectionnez une zone/ },
    )
  })

  for (const bad of [null, '', '   ', 'foo', 1, true, ['parapharma']]) {
    it(`typeProduit ${JSON.stringify(bad)} → 400, zéro SQL`, async () => {
      await assertRejected(
        {
          gtin: GTIN,
          datePeremption: DATE,
          zoneId: 1,
          typeProduit: bad,
        },
        { expectError: SCAN_TYPE_PRODUIT_INVALID_MESSAGE },
      )
    })
  }

  it('typeProduit null explicite ne tombe pas sur type_produit', async () => {
    await assertRejected(
      {
        gtin: GTIN,
        datePeremption: DATE,
        zoneId: 1,
        typeProduit: null,
        type_produit: 'parapharma',
      },
      { expectError: SCAN_TYPE_PRODUIT_INVALID_MESSAGE },
    )
  })
})
