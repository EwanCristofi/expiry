/**
 * PARTIAL-04 — HTTP bornage q / laboratoire / code.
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
  RESOLVE_CODE_CHECK_DIGIT_MESSAGE,
  RESOLVE_CODE_FORMAT_MESSAGE,
  SEARCH_LABORATOIRE_MAX_LENGTH,
  SEARCH_LABORATOIRE_TOO_LONG_MESSAGE,
  SEARCH_Q_MAX_LENGTH,
  SEARCH_Q_TOO_LONG_MESSAGE,
} from './parseSearchQueryBounds.js'
import { setPharmacyTrialFinderForTests } from './trial.js'
import {
  createMemoryRateLimiters,
  resetRateLimitTestState,
  setRateLimitRuntimeForTests,
} from './rateLimit.js'
import { RATE_LIMIT_HMAC_SECRET_MIN_BYTES } from './rateLimitKeys.js'

const JWT_SECRET = 'search-query-bounds-http-test!!'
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
 *   withPharmacyCalls: Array<{ pharmacyId: string, queries: unknown[] }>,
 *   searchScansCalls: Array<{ pharmacyId: string, options: Record<string, unknown> }>,
 *   resolveProductNameCalls: Array<{ code: unknown, pharmacyId: string }>,
 * }} */
let state

function resetState() {
  state = {
    withPharmacyCalls: [],
    searchScansCalls: [],
    resolveProductNameCalls: [],
  }
}

function installDbMock(options = {}) {
  const searchRows = options.searchRows ?? []
  const resolveRows = options.resolveRows ?? []

  setProductLogicDbForTests({
    withPharmacy: async (pharmacyId, queries) => {
      const normalized = queries.map((q) => ({
        text: q?.text ?? String(q ?? ''),
        values: q?.values ?? [],
      }))
      state.withPharmacyCalls.push({ pharmacyId, queries: normalized })
      return [resolveRows.length ? resolveRows : searchRows]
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
    resolveProductName: async (code, pharmacyId) => {
      state.resolveProductNameCalls.push({ code, pharmacyId })
      const { resolveProductName: real } = await import('./productLogic.js')
      return real(code, pharmacyId)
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

describe('PARTIAL-04 — HTTP search / resolve bounds', () => {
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
    const mod = await import(`./app.js?searchBounds=${Date.now()}`)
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

  describe('GET /api/scans/search — q', () => {
    it('absent → q="" métier, pas d’erreur', async () => {
      resetState()
      installDbMock()
      installBusinessSpies()
      const headers = await authHeaders()
      const res = await app.request(
        'http://localhost/api/scans/search?zoneId=1',
        { headers },
      )
      assert.equal(res.status, 200)
      assert.equal(state.searchScansCalls.length, 1)
      assert.equal(state.searchScansCalls[0].options.q, '')
      assert.ok(state.withPharmacyCalls.length >= 1)
    })

    it('vide → q=""', async () => {
      resetState()
      installDbMock()
      installBusinessSpies()
      const headers = await authHeaders()
      const res = await app.request(
        'http://localhost/api/scans/search?q=&zoneId=1',
        { headers },
      )
      assert.equal(res.status, 200)
      assert.equal(state.searchScansCalls[0].options.q, '')
    })

    it('1 caractère → transmis, comportement actuel', async () => {
      resetState()
      installDbMock()
      installBusinessSpies()
      const headers = await authHeaders()
      const res = await app.request(
        'http://localhost/api/scans/search?q=a&zoneId=1',
        { headers },
      )
      assert.equal(res.status, 200)
      assert.equal(state.searchScansCalls[0].options.q, 'a')
    })

    it('2 caractères → recherche normale', async () => {
      resetState()
      installDbMock({
        searchRows: [
          {
            id: '11111111-1111-4111-8111-000000000001',
            code_gtin: '3400930000007',
            nom_produit: 'AB',
            date_peremption: '2027-06-01',
            quantite: 1,
            zone_id: 1,
            nom_zone: 'Frigo',
            laboratoire: null,
          },
        ],
      })
      installBusinessSpies()
      const headers = await authHeaders()
      const res = await app.request(
        'http://localhost/api/scans/search?q=ab',
        { headers },
      )
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.equal(body.items.length, 1)
      assert.equal(state.searchScansCalls[0].options.q, 'ab')
      assert.ok(state.withPharmacyCalls.length >= 1)
    })

    it('255 caractères → OK', async () => {
      resetState()
      installDbMock()
      installBusinessSpies()
      const q = 'x'.repeat(SEARCH_Q_MAX_LENGTH)
      const headers = await authHeaders()
      const res = await app.request(
        `http://localhost/api/scans/search?q=${encodeURIComponent(q)}&zoneId=1`,
        { headers },
      )
      assert.equal(res.status, 200)
      assert.equal(state.searchScansCalls[0].options.q, q)
    })

    it('256 caractères → 400, pas de métier ni SQL', async () => {
      resetState()
      installDbMock()
      installBusinessSpies()
      const q = 'x'.repeat(SEARCH_Q_MAX_LENGTH + 1)
      const headers = await authHeaders()
      const res = await app.request(
        `http://localhost/api/scans/search?q=${encodeURIComponent(q)}&zoneId=1`,
        { headers },
      )
      assert.equal(res.status, 400)
      const body = await res.json()
      assert.equal(body.error, SEARCH_Q_TOO_LONG_MESSAGE)
      assert.equal(state.searchScansCalls.length, 0)
      assert.equal(state.withPharmacyCalls.length, 0)
    })

    it('dépassement avec espaces périphériques → 400', async () => {
      resetState()
      installDbMock()
      installBusinessSpies()
      const q = ` ${'x'.repeat(SEARCH_Q_MAX_LENGTH + 1)} `
      const headers = await authHeaders()
      const res = await app.request(
        `http://localhost/api/scans/search?q=${encodeURIComponent(q)}&zoneId=1`,
        { headers },
      )
      assert.equal(res.status, 400)
      assert.equal(state.searchScansCalls.length, 0)
      assert.equal(state.withPharmacyCalls.length, 0)
    })
  })

  describe('GET /api/scans/search — laboratoire', () => {
    it('absent → laboratoire=""', async () => {
      resetState()
      installDbMock()
      installBusinessSpies()
      const headers = await authHeaders()
      const res = await app.request(
        'http://localhost/api/scans/search?q=ab',
        { headers },
      )
      assert.equal(res.status, 200)
      assert.equal(state.searchScansCalls[0].options.laboratoire, '')
    })

    it('vide → laboratoire=""', async () => {
      resetState()
      installDbMock()
      installBusinessSpies()
      const headers = await authHeaders()
      const res = await app.request(
        'http://localhost/api/scans/search?q=ab&laboratoire=',
        { headers },
      )
      assert.equal(res.status, 200)
      assert.equal(state.searchScansCalls[0].options.laboratoire, '')
    })

    it('valeur normale → transmise trimée', async () => {
      resetState()
      installDbMock()
      installBusinessSpies()
      const headers = await authHeaders()
      const res = await app.request(
        `http://localhost/api/scans/search?laboratoire=${encodeURIComponent(' Pfizer ')}`,
        { headers },
      )
      assert.equal(res.status, 200)
      assert.equal(state.searchScansCalls[0].options.laboratoire, 'Pfizer')
      assert.ok(state.withPharmacyCalls.length >= 1)
    })

    it('100 caractères → OK', async () => {
      resetState()
      installDbMock()
      installBusinessSpies()
      const lab = 'L'.repeat(SEARCH_LABORATOIRE_MAX_LENGTH)
      const headers = await authHeaders()
      const res = await app.request(
        `http://localhost/api/scans/search?laboratoire=${encodeURIComponent(lab)}`,
        { headers },
      )
      assert.equal(res.status, 200)
      assert.equal(state.searchScansCalls[0].options.laboratoire, lab)
    })

    it('101 caractères → 400, pas de métier ni SQL', async () => {
      resetState()
      installDbMock()
      installBusinessSpies()
      const lab = 'L'.repeat(SEARCH_LABORATOIRE_MAX_LENGTH + 1)
      const headers = await authHeaders()
      const res = await app.request(
        `http://localhost/api/scans/search?laboratoire=${encodeURIComponent(lab)}`,
        { headers },
      )
      assert.equal(res.status, 400)
      const body = await res.json()
      assert.equal(body.error, SEARCH_LABORATOIRE_TOO_LONG_MESSAGE)
      assert.equal(state.searchScansCalls.length, 0)
      assert.equal(state.withPharmacyCalls.length, 0)
    })

    it('dépassement avec espaces périphériques → 400', async () => {
      resetState()
      installDbMock()
      installBusinessSpies()
      const lab = ` ${'L'.repeat(SEARCH_LABORATOIRE_MAX_LENGTH + 1)} `
      const headers = await authHeaders()
      const res = await app.request(
        `http://localhost/api/scans/search?laboratoire=${encodeURIComponent(lab)}`,
        { headers },
      )
      assert.equal(res.status, 400)
      assert.equal(state.searchScansCalls.length, 0)
      assert.equal(state.withPharmacyCalls.length, 0)
    })
  })

  describe('GET /api/products/resolve — code', () => {
    it('absent → product null, métier appelé avec null, 0 SQL', async () => {
      resetState()
      installDbMock()
      installBusinessSpies()
      const headers = await authHeaders()
      const res = await app.request(
        'http://localhost/api/products/resolve',
        { headers },
      )
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.equal(body.product, null)
      assert.equal(state.resolveProductNameCalls.length, 1)
      assert.equal(state.resolveProductNameCalls[0].code, null)
      assert.equal(state.withPharmacyCalls.length, 0)
    })

    it('vide → product null, 0 SQL', async () => {
      resetState()
      installDbMock()
      installBusinessSpies()
      const headers = await authHeaders()
      const res = await app.request(
        'http://localhost/api/products/resolve?code=',
        { headers },
      )
      assert.equal(res.status, 200)
      assert.equal((await res.json()).product, null)
      assert.equal(state.resolveProductNameCalls[0].code, null)
      assert.equal(state.withPharmacyCalls.length, 0)
    })

    for (const [label, code] of [
      ['GTIN-8', '96385074'],
      ['GTIN-12', '042100005264'],
      ['GTIN-13', '5901234123457'],
      ['GTIN-14', '09501101530003'],
    ]) {
      it(`${label} valide → transmis normalisé`, async () => {
        resetState()
        installDbMock({
          resolveRows: [{ nom_medicament: `NOM ${label}` }],
        })
        installBusinessSpies()
        const headers = await authHeaders()
        const res = await app.request(
          `http://localhost/api/products/resolve?code=${encodeURIComponent(code)}`,
          { headers },
        )
        assert.equal(res.status, 200)
        assert.equal(state.resolveProductNameCalls.length, 1)
        assert.equal(state.resolveProductNameCalls[0].code, code)
        assert.ok(state.withPharmacyCalls.length >= 1)
      })
    }

    it('espaces périphériques autour d’un GTIN valide → trim', async () => {
      resetState()
      installDbMock({
        resolveRows: [{ nom_medicament: 'TRIM OK' }],
      })
      installBusinessSpies()
      const headers = await authHeaders()
      const res = await app.request(
        `http://localhost/api/products/resolve?code=${encodeURIComponent('  3400930000007  ')}`,
        { headers },
      )
      assert.equal(res.status, 200)
      assert.equal(state.resolveProductNameCalls[0].code, '3400930000007')
      assert.ok(state.withPharmacyCalls.length >= 1)
    })

    it('mauvaise longueur → 400, pas de métier ni SQL', async () => {
      resetState()
      installDbMock()
      installBusinessSpies()
      const headers = await authHeaders()
      const res = await app.request(
        'http://localhost/api/products/resolve?code=1234567',
        { headers },
      )
      assert.equal(res.status, 400)
      assert.equal((await res.json()).error, RESOLVE_CODE_FORMAT_MESSAGE)
      assert.equal(state.resolveProductNameCalls.length, 0)
      assert.equal(state.withPharmacyCalls.length, 0)
    })

    it('caractères non numériques → 400', async () => {
      resetState()
      installDbMock()
      installBusinessSpies()
      const headers = await authHeaders()
      const res = await app.request(
        'http://localhost/api/products/resolve?code=340093000000A',
        { headers },
      )
      assert.equal(res.status, 400)
      assert.equal((await res.json()).error, RESOLVE_CODE_FORMAT_MESSAGE)
      assert.equal(state.resolveProductNameCalls.length, 0)
      assert.equal(state.withPharmacyCalls.length, 0)
    })

    it('clé Mod-10 incorrecte → 400', async () => {
      resetState()
      installDbMock()
      installBusinessSpies()
      const headers = await authHeaders()
      const res = await app.request(
        'http://localhost/api/products/resolve?code=3400930000000',
        { headers },
      )
      assert.equal(res.status, 400)
      assert.equal((await res.json()).error, RESOLVE_CODE_CHECK_DIGIT_MESSAGE)
      assert.equal(state.resolveProductNameCalls.length, 0)
      assert.equal(state.withPharmacyCalls.length, 0)
    })

    it('chaîne très longue → 400', async () => {
      resetState()
      installDbMock()
      installBusinessSpies()
      const headers = await authHeaders()
      const res = await app.request(
        `http://localhost/api/products/resolve?code=${'9'.repeat(100)}`,
        { headers },
      )
      assert.equal(res.status, 400)
      assert.equal((await res.json()).error, RESOLVE_CODE_FORMAT_MESSAGE)
      assert.equal(state.resolveProductNameCalls.length, 0)
      assert.equal(state.withPharmacyCalls.length, 0)
    })
  })
})
