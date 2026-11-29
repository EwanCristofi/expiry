/**
 * F-09 — Logs de sécurité structurés (Vercel) : auth fail, authz, CSRF, 429.
 */
import assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, describe, it } from 'node:test'
import {
  setLoginUserFinderForTests,
  setAuthUserFinderForTests,
  signToken,
} from './auth.js'
import {
  createMemoryRateLimiters,
  resetRateLimitTestState,
  setAssertAuthRateLimitOverridesForTests,
  setRateLimitRuntimeForTests,
} from './rateLimit.js'
import { RATE_LIMIT_HMAC_SECRET_MIN_BYTES } from './rateLimitKeys.js'
import {
  SECURITY_LOG_EVENTS,
  logSecurityEvent,
  sanitizeSecurityLogPath,
} from './securityEventLog.js'
import { setPharmacyTrialFinderForTests } from './trial.js'

const JWT_SECRET = 'test-jwt-secret-16chars-min-f09'
const PHARMACY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ADMIN_ID = '11111111-1111-4111-8111-111111111111'
const STAFF_ID = '22222222-2222-4222-8222-222222222222'
const HMAC_SECRET = 'x'.repeat(RATE_LIMIT_HMAC_SECRET_MIN_BYTES)
const APP_URL = 'https://expiry.example.com'

const SENTINELS = {
  password: 'SuperSecretPassword!99',
  email: 'leak@example.com',
  token: 'reset-token-sentinel-xyz',
  cookie: 'expiry_token=secretcookievalue',
  authz: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.sentinel',
  sql: 'relation "users" does not exist detail Key (email)',
}

const ORIGINAL_ENV = {
  NODE_ENV: process.env.NODE_ENV,
  JWT_SECRET: process.env.JWT_SECRET,
  DATABASE_URL: process.env.DATABASE_URL,
  APP_URL: process.env.APP_URL,
  ADMIN_EMAIL: process.env.ADMIN_EMAIL,
  ADMIN_USER_ID: process.env.ADMIN_USER_ID,
}

/** @type {import('hono').Hono} */
let app
/** @type {unknown[][]} */
let capturedLogs
/** @type {typeof console.error} */
let originalError

function dumpLogs() {
  return JSON.stringify(capturedLogs)
}

function assertNoSentinels() {
  const text = dumpLogs()
  for (const [label, value] of Object.entries(SENTINELS)) {
    assert.doesNotMatch(
      text,
      new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
      `sentinel ${label} leaked`,
    )
  }
}

function securityEvents() {
  return capturedLogs
    .filter((a) => a[0] === '[security]')
    .map((a) => a[1])
}

before(async () => {
  process.env.NODE_ENV = 'test'
  process.env.JWT_SECRET = JWT_SECRET
  process.env.APP_URL = APP_URL
  process.env.DATABASE_URL =
    process.env.DATABASE_URL || 'postgres://test:test@127.0.0.1:5432/test'
  // Import après NODE_ENV=test pour enregistrer les routes __test_*.
  app = (await import(`./app.js?f09=${Date.now()}`)).default
})

after(() => {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

beforeEach(() => {
  capturedLogs = []
  originalError = console.error
  console.error = (...args) => {
    capturedLogs.push(args)
  }
  resetRateLimitTestState()
  const limiters = createMemoryRateLimiters()
  setAssertAuthRateLimitOverridesForTests({
    runtime: { hmacSecret: HMAC_SECRET, limiters },
    injectedIp: '203.0.113.50',
    env: {
      ...process.env,
      NODE_ENV: 'test',
      APP_URL,
      VERCEL_ENV: 'production',
      RATE_LIMIT_HMAC_SECRET: HMAC_SECRET,
      UPSTASH_REDIS_REST_URL: 'https://example.upstash.io',
      UPSTASH_REDIS_REST_TOKEN: 'test-token',
    },
  })
  setRateLimitRuntimeForTests({ hmacSecret: HMAC_SECRET, limiters })
})

afterEach(() => {
  console.error = originalError
  setLoginUserFinderForTests(null)
  setAuthUserFinderForTests(null)
  setPharmacyTrialFinderForTests(null)
  setAssertAuthRateLimitOverridesForTests(null)
  setRateLimitRuntimeForTests(null)
  resetRateLimitTestState()
})

describe('F09-02 — sanitize / logSecurityEvent', () => {
  it('strip query string (anti-token)', () => {
    assert.equal(
      sanitizeSecurityLogPath(
        '/api/auth/reset-password?token=' + SENTINELS.token,
      ),
      '/api/auth/reset-password',
    )
  })

  it('ignore événement inconnu / injection', () => {
    logSecurityEvent({
      event: 'auth_login_failed\nFAKE EVENT',
      method: 'POST',
      path: '/api/auth/login',
    })
    logSecurityEvent({
      event: SENTINELS.password,
      method: 'POST',
      path: '/api/auth/login',
    })
    assert.equal(capturedLogs.length, 0)
  })

  it('n’écrit jamais les sentinelles', () => {
    logSecurityEvent({
      event: SECURITY_LOG_EVENTS.AUTH_LOGIN_FAILED,
      method: 'POST',
      path: `/api/auth/login?email=${SENTINELS.email}&password=${SENTINELS.password}`,
      status: 401,
      userId: ADMIN_ID,
      ipHash: 'ab'.repeat(32),
    })
    assert.equal(capturedLogs.length, 1)
    assert.equal(capturedLogs[0][0], '[security]')
    const payload = capturedLogs[0][1]
    assert.equal(payload.event, 'auth_login_failed')
    assert.equal(payload.path, '/api/auth/login')
    assert.equal(payload.userId, ADMIN_ID)
    assertNoSentinels()
  })

  it('échec de journalisation ne throw pas', () => {
    console.error = () => {
      throw new Error('console down')
    }
    assert.doesNotThrow(() =>
      logSecurityEvent({
        event: SECURITY_LOG_EVENTS.CSRF_REJECTED,
        method: 'POST',
        path: '/api/zones',
        status: 403,
      }),
    )
  })

  it('F09-03 — UUID valide conservé comme requestId', () => {
    const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    logSecurityEvent({
      event: SECURITY_LOG_EVENTS.AUTH_LOGIN_FAILED,
      method: 'POST',
      path: '/api/auth/login',
      status: 401,
      requestId: id,
    })
    assert.equal(capturedLogs.length, 1)
    assert.equal(capturedLogs[0][1].requestId, id)
  })

  it('F09-03 — requestId malformé rejeté', () => {
    logSecurityEvent({
      event: SECURITY_LOG_EVENTS.CSRF_REJECTED,
      method: 'POST',
      path: '/api/zones',
      status: 403,
      requestId: 'attacker-chosen',
    })
    logSecurityEvent({
      event: SECURITY_LOG_EVENTS.CSRF_REJECTED,
      method: 'POST',
      path: '/api/zones',
      status: 403,
      requestId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee\ninject',
    })
    assert.equal(capturedLogs.length, 2)
    assert.equal('requestId' in capturedLogs[0][1], false)
    assert.equal('requestId' in capturedLogs[1][1], false)
  })
})

describe('F09-03 — requestId HTTP', () => {
  const UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

  it('chaque requête reçoit un UUID serveur distinct ; header client ignoré', async () => {
    setLoginUserFinderForTests(async () => null)
    const spoof = 'attacker-chosen-request-id'
    const res1 = await app.request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Request-Id': spoof,
        'x-forwarded-for': '203.0.113.50',
      },
      body: JSON.stringify({
        email: SENTINELS.email,
        password: SENTINELS.password,
      }),
    })
    const id1 = securityEvents().find((e) => e.event === 'auth_login_failed')
      ?.requestId
    capturedLogs.length = 0

    const res2 = await app.request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Request-Id': spoof,
        'x-forwarded-for': '203.0.113.50',
      },
      body: JSON.stringify({
        email: SENTINELS.email,
        password: SENTINELS.password,
      }),
    })
    const id2 = securityEvents().find((e) => e.event === 'auth_login_failed')
      ?.requestId

    assert.equal(res1.status, 401)
    assert.equal(res2.status, 401)
    assert.ok(typeof id1 === 'string' && UUID_RE.test(id1))
    assert.ok(typeof id2 === 'string' && UUID_RE.test(id2))
    assert.notEqual(id1, id2)
    assert.notEqual(id1, spoof)
    assert.notEqual(id2, spoof)
    assert.equal(res1.headers.get('X-Request-Id'), null)
    assert.equal(res2.headers.get('x-request-id'), null)
    const body1 = await res1.json()
    const body2 = await res2.json()
    assert.match(body1.error, /Identifiants invalides/)
    assert.match(body2.error, /Identifiants invalides/)
    assert.equal('requestId' in body1, false)
    assert.equal('requestId' in body2, false)
  })

  it('corrélation HTTP + sécurité sur la même requête', async () => {
    const spoof = 'attacker-chosen'
    const res = await app.request(
      'http://localhost/api/__test_request_id_correlation',
      {
        headers: { 'X-Request-Id': spoof },
      },
    )
    assert.equal(res.status, 500)
    const body = await res.json()
    assert.equal(body.error, 'Erreur serveur')
    assert.equal(res.headers.get('X-Request-Id'), null)
    assert.equal('requestId' in body, false)

    const security = securityEvents().find(
      (e) => e.event === 'csrf_rejected' && e.surface === 'test_correlation',
    )
    const httpLog = capturedLogs.find(
      (a) => a[0] === '[api/onError]' && a[1] && typeof a[1] === 'object',
    )
    assert.ok(security?.requestId)
    assert.ok(httpLog?.[1]?.requestId)
    assert.equal(security.requestId, httpLog[1].requestId)
    assert.ok(UUID_RE.test(security.requestId))
    assert.notEqual(security.requestId, spoof)
    assertNoSentinels()
  })

  it('CSRF / authz / rate-limit propagent requestId sans header réponse', async () => {
    const csrf = await app.request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: {
        Referer: 'https://evil.example/phish',
        Cookie: 'expiry_token=any',
        'X-Request-Id': 'spoof-csrf',
      },
    })
    assert.equal(csrf.status, 403)
    assert.equal(csrf.headers.get('X-Request-Id'), null)
    const csrfEvt = securityEvents().find((e) => e.event === 'csrf_rejected')
    assert.ok(csrfEvt?.requestId && UUID_RE.test(csrfEvt.requestId))
    assert.notEqual(csrfEvt.requestId, 'spoof-csrf')
  })
})

describe('F09-02 — routes HTTP', () => {
  it('login échoué → auth_login_failed sans email/password', async () => {
    setLoginUserFinderForTests(async () => null)
    const res = await app.request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-forwarded-for': '203.0.113.50',
      },
      body: JSON.stringify({
        email: SENTINELS.email,
        password: SENTINELS.password,
      }),
    })
    assert.equal(res.status, 401)
    const body = await res.json()
    assert.match(body.error, /Identifiants invalides/)
    assert.ok(securityEvents().some((e) => e.event === 'auth_login_failed'))
    assertNoSentinels()
  })

  it('refus admin → authz_denied', async () => {
    setAuthUserFinderForTests(async () => ({
      id: STAFF_ID,
      email: 'staff@test.local',
      role: 'staff',
      pharmacy_id: PHARMACY_ID,
      session_version: 0,
      is_active: true,
    }))
    setPharmacyTrialFinderForTests(async () => ({
      id: PHARMACY_ID,
      status: 'ACTIVE',
      trial_ends_at: null,
      trialExpired: false,
      suspended: false,
      accessBlocked: false,
    }))
    const token = await signToken({
      id: STAFF_ID,
      pharmacy_id: PHARMACY_ID,
      role: 'staff',
      email: 'staff@test.local',
      session_version: 0,
    })
    const res = await app.request('http://localhost/api/team/users', {
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: APP_URL,
      },
    })
    assert.equal(res.status, 403)
    assert.ok(
      securityEvents().some(
        (e) => e.event === 'authz_denied' && e.userId === STAFF_ID,
      ),
    )
    assertNoSentinels()
  })

  it('CSRF cookie + mauvaise origine → csrf_rejected', async () => {
    const res = await app.request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: {
        Referer: 'https://evil.example/phish',
        Cookie: 'expiry_token=any',
      },
    })
    assert.equal(res.status, 403)
    const body = await res.json()
    assert.match(body.error, /Origine non autorisée/)
    assert.ok(securityEvents().some((e) => e.event === 'csrf_rejected'))
    assertNoSentinels()
  })

  it('rate limit dépassé → rate_limit_exceeded + 429', async () => {
    const blocked = createMemoryRateLimiters()
    for (const id of Object.keys(blocked)) {
      blocked[id] = {
        async limit() {
          return {
            success: false,
            limit: 1,
            remaining: 0,
            reset: Date.now() + 60_000,
            pending: Promise.resolve(),
          }
        },
      }
    }
    setAssertAuthRateLimitOverridesForTests({
      runtime: { hmacSecret: HMAC_SECRET, limiters: blocked },
      injectedIp: '203.0.113.50',
      env: {
        ...process.env,
        VERCEL_ENV: 'production',
        RATE_LIMIT_HMAC_SECRET: HMAC_SECRET,
        UPSTASH_REDIS_REST_URL: 'https://example.upstash.io',
        UPSTASH_REDIS_REST_TOKEN: 'test-token',
      },
    })

    const res = await app.request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-forwarded-for': '203.0.113.50',
      },
      body: JSON.stringify({
        email: 'a@b.c',
        password: 'x',
      }),
    })
    assert.equal(res.status, 429)
    const body = await res.json()
    assert.equal(typeof body.error, 'string')
    assert.doesNotMatch(JSON.stringify(body), /stack|postgres|ECONN/i)
    assert.ok(securityEvents().some((e) => e.event === 'rate_limit_exceeded'))
    assertNoSentinels()
  })
})
