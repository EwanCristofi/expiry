/**
 * Logout Option A — révocation globale via session_version (sans Neon).
 */
import assert from 'node:assert/strict'
import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import {
  AuthError,
  TOKEN_COOKIE,
  bumpAuthSessionVersion,
  resolveAuthSession,
  setAuthUserFinderForTests,
  setBumpAuthSessionVersionForTests,
  signToken,
} from './auth.js'

const USER_ID = '11111111-1111-4111-8111-111111111111'
const PHARMACY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OTHER_USER_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_PHARMACY_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const ORIGINAL_ENV = {
  JWT_SECRET: process.env.JWT_SECRET,
  NODE_ENV: process.env.NODE_ENV,
  APP_URL: process.env.APP_URL,
  CORS_ORIGINS: process.env.CORS_ORIGINS,
}

function restoreEnv() {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

/**
 * @param {Partial<{
 *   id: string,
 *   email: string,
 *   role: string,
 *   pharmacy_id: string,
 *   session_version: number,
 *   is_active: unknown,
 * }>} [overrides]
 */
function dbUser(overrides = {}) {
  return {
    id: overrides.id ?? USER_ID,
    email: overrides.email ?? 'user@db.local',
    role: overrides.role ?? 'admin',
    pharmacy_id: overrides.pharmacy_id ?? PHARMACY_ID,
    session_version: overrides.session_version ?? 0,
    is_active: Object.prototype.hasOwnProperty.call(overrides, 'is_active')
      ? overrides.is_active
      : true,
  }
}

/**
 * @param {string} setCookieHeader
 */
function cookieCleared(setCookieHeader) {
  return (
    new RegExp(`${TOKEN_COOKIE}=`).test(setCookieHeader) &&
    /Max-Age=0/i.test(setCookieHeader) &&
    /Path=\//i.test(setCookieHeader) &&
    /HttpOnly/i.test(setCookieHeader) &&
    /SameSite=Lax/i.test(setCookieHeader)
  )
}

describe('POST /api/auth/logout — révocation session_version', () => {
  /** @type {import('hono').Hono} */
  let app
  /** @type {number} */
  let sessionVersion
  /** @type {string[]} */
  let bumpCalls

  before(async () => {
    process.env.JWT_SECRET = 'test-jwt-secret-16chars-min'
    process.env.NODE_ENV = 'test'
    process.env.APP_URL = 'https://expiry.example.com'
    delete process.env.CORS_ORIGINS
    app = (await import(`./app.js?logoutRevoke=${Date.now()}`)).default
  })

  after(() => {
    restoreEnv()
    setAuthUserFinderForTests(null)
    setBumpAuthSessionVersionForTests(null)
  })

  beforeEach(() => {
    sessionVersion = 0
    bumpCalls = []
    setAuthUserFinderForTests(async (id) => {
      if (id !== USER_ID) return null
      return dbUser({ session_version: sessionVersion })
    })
    setBumpAuthSessionVersionForTests(async (userId) => {
      bumpCalls.push(userId)
      if (userId !== USER_ID) return false
      sessionVersion += 1
      return true
    })
  })

  afterEach(() => {
    setAuthUserFinderForTests(null)
    setBumpAuthSessionVersionForTests(null)
  })

  async function signAt(version) {
    return signToken({
      id: USER_ID,
      pharmacy_id: PHARMACY_ID,
      role: 'admin',
      email: 'user@db.local',
      session_version: version,
    })
  }

  it('logout authentifié : bump appelé une seule fois + cookie expiré', async () => {
    const token = await signAt(0)
    const res = await app.request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: {
        Origin: 'http://localhost:5173',
        Cookie: `${TOKEN_COOKIE}=${token}`,
      },
    })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true })
    assert.deepEqual(bumpCalls, [USER_ID])
    assert.equal(sessionVersion, 1)
    const setCookie = res.headers.getSetCookie?.() ?? []
    const joined = setCookie.join('\n') || res.headers.get('set-cookie') || ''
    assert.equal(cookieCleared(joined), true)
  })

  it('ancien JWT cookie refusé après logout', async () => {
    const token = await signAt(0)
    const logout = await app.request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: {
        Origin: 'http://localhost:5173',
        Cookie: `${TOKEN_COOKIE}=${token}`,
      },
    })
    assert.equal(logout.status, 200)
    assert.equal(await resolveAuthSession(token), null)
    const me = await app.request('http://localhost/api/auth/me', {
      headers: { Cookie: `${TOKEN_COOKIE}=${token}` },
    })
    assert.equal(me.status, 401)
  })

  it('second JWT du même utilisateur refusé après logout', async () => {
    const first = await signAt(0)
    const second = await signAt(0)
    const logout = await app.request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: {
        Origin: 'http://localhost:5173',
        Cookie: `${TOKEN_COOKIE}=${first}`,
      },
    })
    assert.equal(logout.status, 200)
    assert.equal(await resolveAuthSession(first), null)
    assert.equal(await resolveAuthSession(second), null)
  })

  it('Bearer valide pris en charge (sans cookie)', async () => {
    const token = await signAt(0)
    const res = await app.request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    })
    assert.equal(res.status, 200)
    assert.deepEqual(bumpCalls, [USER_ID])
    assert.equal(sessionVersion, 1)
    assert.equal(await resolveAuthSession(token), null)
  })

  it('cookie + Bearer valides (même user) : cookie retenu, un seul bump', async () => {
    const cookieToken = await signAt(0)
    const bearerToken = await signAt(0)
    const res = await app.request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: {
        Origin: 'http://localhost:5173',
        Cookie: `${TOKEN_COOKIE}=${cookieToken}`,
        Authorization: `Bearer ${bearerToken}`,
      },
    })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true })
    assert.deepEqual(bumpCalls, [USER_ID])
    assert.equal(sessionVersion, 1)
    assert.equal(await resolveAuthSession(cookieToken), null)
    assert.equal(await resolveAuthSession(bearerToken), null)
  })

  it('cookie invalide + Bearer valide : aucun bump (pas de bascule Bearer)', async () => {
    const bearerToken = await signAt(0)
    const res = await app.request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: {
        Origin: 'http://localhost:5173',
        Cookie: `${TOKEN_COOKIE}=not-a-valid-jwt`,
        Authorization: `Bearer ${bearerToken}`,
      },
    })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true })
    assert.deepEqual(bumpCalls, [])
    assert.equal(sessionVersion, 0)
    assert.ok(await resolveAuthSession(bearerToken))
    const setCookie = res.headers.getSetCookie?.() ?? []
    const joined = setCookie.join('\n') || res.headers.get('set-cookie') || ''
    assert.equal(cookieCleared(joined), true)
  })

  it('cookie valide + Bearer invalide : cookie retenu, un seul bump', async () => {
    const cookieToken = await signAt(0)
    const res = await app.request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: {
        Origin: 'http://localhost:5173',
        Cookie: `${TOKEN_COOKIE}=${cookieToken}`,
        Authorization: 'Bearer not-a-valid-jwt',
      },
    })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true })
    assert.deepEqual(bumpCalls, [USER_ID])
    assert.equal(sessionVersion, 1)
    assert.equal(await resolveAuthSession(cookieToken), null)
  })

  it('cookie + Bearer valides (users différents) : bump cookie-user seulement', async () => {
    let otherSessionVersion = 0
    setAuthUserFinderForTests(async (id) => {
      if (id === USER_ID) {
        return dbUser({ session_version: sessionVersion })
      }
      if (id === OTHER_USER_ID) {
        return dbUser({
          id: OTHER_USER_ID,
          email: 'other@db.local',
          pharmacy_id: OTHER_PHARMACY_ID,
          session_version: otherSessionVersion,
        })
      }
      return null
    })
    setBumpAuthSessionVersionForTests(async (userId) => {
      bumpCalls.push(userId)
      if (userId === USER_ID) {
        sessionVersion += 1
        return true
      }
      if (userId === OTHER_USER_ID) {
        otherSessionVersion += 1
        return true
      }
      return false
    })

    const cookieToken = await signAt(0)
    const bearerToken = await signToken({
      id: OTHER_USER_ID,
      pharmacy_id: OTHER_PHARMACY_ID,
      role: 'admin',
      email: 'other@db.local',
      session_version: 0,
    })

    const res = await app.request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: {
        Origin: 'http://localhost:5173',
        Cookie: `${TOKEN_COOKIE}=${cookieToken}`,
        Authorization: `Bearer ${bearerToken}`,
      },
    })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true })
    assert.deepEqual(bumpCalls, [USER_ID])
    assert.equal(sessionVersion, 1)
    assert.equal(otherSessionVersion, 0)
    assert.equal(await resolveAuthSession(cookieToken), null)
    assert.ok(await resolveAuthSession(bearerToken))
  })

  it('absence de session : succès actuel, aucun bump', async () => {
    const res = await app.request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: { Origin: 'https://evil.attacker.tld' },
    })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true })
    assert.deepEqual(bumpCalls, [])
    const setCookie = res.headers.getSetCookie?.() ?? []
    const joined = setCookie.join('\n') || res.headers.get('set-cookie') || ''
    assert.equal(cookieCleared(joined), true)
  })

  it('JWT invalide : succès sans bump + cookie expiré', async () => {
    const res = await app.request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: {
        Origin: 'http://localhost:5173',
        Cookie: `${TOKEN_COOKIE}=not-a-valid-jwt`,
      },
    })
    assert.equal(res.status, 200)
    assert.deepEqual(bumpCalls, [])
    const setCookie = res.headers.getSetCookie?.() ?? []
    const joined = setCookie.join('\n') || res.headers.get('set-cookie') || ''
    assert.equal(cookieCleared(joined), true)
  })

  it('erreur SQL pendant le bump : pas de succès, cookie non supprimé', async () => {
    setBumpAuthSessionVersionForTests(async () => {
      throw new Error('neon connection refused')
    })
    const token = await signAt(0)
    const res = await app.request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: {
        Origin: 'http://localhost:5173',
        Cookie: `${TOKEN_COOKIE}=${token}`,
      },
    })
    assert.equal(res.status, 500)
    const body = await res.json()
    assert.notEqual(body.ok, true)
    const setCookie = res.headers.getSetCookie?.() ?? []
    const joined = setCookie.join('\n') || res.headers.get('set-cookie') || ''
    assert.equal(/Max-Age=0/i.test(joined), false)
  })

  it('utilisateur absent au bump (0 ligne) : aucune fausse confirmation', async () => {
    setBumpAuthSessionVersionForTests(async () => false)
    const token = await signAt(0)
    const res = await app.request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: {
        Origin: 'http://localhost:5173',
        Cookie: `${TOKEN_COOKIE}=${token}`,
      },
    })
    assert.equal(res.status, 500)
    const body = await res.json()
    assert.notEqual(body.ok, true)
    const setCookie = res.headers.getSetCookie?.() ?? []
    const joined = setCookie.join('\n') || res.headers.get('set-cookie') || ''
    assert.equal(/Max-Age=0/i.test(joined), false)
  })

  it('CSRF : cookie + Origin étranger → 403 (inchangé)', async () => {
    const token = await signAt(0)
    const res = await app.request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: {
        Origin: 'https://evil.attacker.tld',
        Cookie: `${TOKEN_COOKIE}=${token}`,
      },
    })
    assert.equal(res.status, 403)
    assert.deepEqual(bumpCalls, [])
  })

  it('bumpAuthSessionVersion refuse userId vide', async () => {
    await assert.rejects(
      () => bumpAuthSessionVersion(''),
      (err) => err instanceof AuthError && err.status === 500,
    )
  })
})
