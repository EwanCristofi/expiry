/**
 * F-08 P1 — forgot-password / Resend : anti-énumération, invalidation
 * conditionnelle du token, égalisation crypto locale, rate limiting.
 * Aucun appel réseau Resend réel : mocks uniquement.
 */
import assert from 'node:assert/strict'
import { after, afterEach, before, describe, it } from 'node:test'
import {
  AuthError,
  NEUTRAL_FORGOT_PASSWORD_MESSAGE,
  requestPasswordReset,
  setPasswordResetOverridesForTests,
} from './auth.js'
import { hashResetToken } from './resetToken.js'
import { RATE_LIMIT_HMAC_SECRET_MIN_BYTES } from './rateLimitKeys.js'
import {
  createMemoryRateLimiters,
  resetRateLimitTestState,
  setAssertAuthRateLimitOverridesForTests,
  setRateLimitRuntimeForTests,
} from './rateLimit.js'
import { RATE_LIMIT_PUBLIC_MESSAGE } from './rateLimit.policies.js'
import app from './app.js'

const ORIGINAL_APP_URL = process.env.APP_URL
const ORIGINAL_NODE_ENV = process.env.NODE_ENV
const ORIGINAL_RESEND = process.env.RESEND_API_KEY
const ORIGINAL_EMAIL_FROM = process.env.EMAIL_FROM

before(() => {
  process.env.NODE_ENV = 'development'
  process.env.APP_URL = 'http://localhost:5173'
})

after(() => {
  setPasswordResetOverridesForTests(null)
  resetRateLimitTestState()
  if (ORIGINAL_APP_URL === undefined) delete process.env.APP_URL
  else process.env.APP_URL = ORIGINAL_APP_URL
  if (ORIGINAL_NODE_ENV === undefined) delete process.env.NODE_ENV
  else process.env.NODE_ENV = ORIGINAL_NODE_ENV
  if (ORIGINAL_RESEND === undefined) delete process.env.RESEND_API_KEY
  else process.env.RESEND_API_KEY = ORIGINAL_RESEND
  if (ORIGINAL_EMAIL_FROM === undefined) delete process.env.EMAIL_FROM
  else process.env.EMAIL_FROM = ORIGINAL_EMAIL_FROM
})

afterEach(() => {
  setPasswordResetOverridesForTests(null)
  resetRateLimitTestState()
})

/**
 * @param {Array<{
 *   id: string,
 *   email: string,
 *   password_hash?: string,
 *   reset_token?: string | null,
 *   reset_token_expires?: string | null,
 *   session_version?: number,
 * }>} seedUsers
 */
function createMemoryPasswordResetStore(seedUsers = []) {
  /** @type {Map<string, {
   *   id: string,
   *   email: string,
   *   password_hash: string | null,
   *   reset_token: string | null,
   *   reset_token_expires: string | null,
   *   session_version: number,
   * }>} */
  const users = new Map()

  for (const user of seedUsers) {
    users.set(String(user.id), {
      id: String(user.id),
      email: String(user.email).toLowerCase(),
      password_hash: user.password_hash ?? 'existing-hash',
      reset_token: user.reset_token ?? null,
      reset_token_expires: user.reset_token_expires ?? null,
      session_version:
        typeof user.session_version === 'number' ? user.session_version : 0,
    })
  }

  return {
    users,
    async findUserByEmail(email) {
      const normalized = String(email).toLowerCase()
      for (const user of users.values()) {
        if (user.email === normalized) {
          return { id: user.id, email: user.email }
        }
      }
      return null
    },
    async saveResetTokenHash(userId, tokenHash, expiresAt) {
      const user = users.get(String(userId))
      if (!user) return false
      user.reset_token = tokenHash
      user.reset_token_expires = expiresAt
      return true
    },
    async clearResetTokenHashIfMatch(userId, tokenHash) {
      const user = users.get(String(userId))
      if (!user) return false
      if (user.reset_token !== tokenHash) return false
      user.reset_token = null
      user.reset_token_expires = null
      return true
    },
    async findUserByResetTokenHash(tokenHash) {
      for (const user of users.values()) {
        if (user.reset_token === tokenHash) {
          return {
            id: user.id,
            reset_token_expires: user.reset_token_expires,
          }
        }
      }
      return null
    },
    async consumeResetToken(userId, passwordHash, tokenHash, nowMs) {
      await Promise.resolve()
      const user = users.get(String(userId))
      if (!user) return false
      if (user.reset_token !== tokenHash) return false
      const expiresAt = user.reset_token_expires
        ? new Date(user.reset_token_expires).getTime()
        : 0
      if (!expiresAt || expiresAt <= nowMs) return false
      user.password_hash = passwordHash
      user.reset_token = null
      user.reset_token_expires = null
      user.session_version = (user.session_version ?? 0) + 1
      return true
    },
  }
}

const NEUTRAL_BODY = { message: NEUTRAL_FORGOT_PASSWORD_MESSAGE }

describe('F-08 — énumération (réponse publique identique)', () => {
  it('1. adresse inexistante → message neutre', async () => {
    const store = createMemoryPasswordResetStore([])
    let sendCalls = 0
    const result = await requestPasswordReset('ghost@example.com', {
      store,
      sendEmail: async () => {
        sendCalls += 1
      },
    })
    assert.deepEqual(result, NEUTRAL_BODY)
    assert.equal(sendCalls, 0)
  })

  it('1b. saveResetTokenHash → false : neutre, sans e-mail', async () => {
    const store = createMemoryPasswordResetStore([
      { id: 'user-1', email: 'pharma@example.com' },
    ])
    store.saveResetTokenHash = async () => false
    let sendCalls = 0
    const result = await requestPasswordReset('pharma@example.com', {
      store,
      sendEmail: async () => {
        sendCalls += 1
      },
    })
    assert.deepEqual(result, NEUTRAL_BODY)
    assert.equal(sendCalls, 0)
    assert.equal(store.users.get('user-1').reset_token, null)
  })

  it('2. adresse existante, Resend OK → même message', async () => {
    const store = createMemoryPasswordResetStore([
      { id: 'user-1', email: 'pharma@example.com', session_version: 2 },
    ])
    const result = await requestPasswordReset('pharma@example.com', {
      store,
      sendEmail: async () => {},
    })
    assert.deepEqual(result, NEUTRAL_BODY)
  })

  it('3. adresse existante, Resend échoue → même message (pas de throw)', async () => {
    const store = createMemoryPasswordResetStore([
      { id: 'user-1', email: 'pharma@example.com' },
    ])
    const result = await requestPasswordReset('pharma@example.com', {
      store,
      sendEmail: async () => {
        throw new AuthError('Envoi d’e-mail impossible', 500, {
          code: 'RESEND_SEND',
        })
      },
    })
    assert.deepEqual(result, NEUTRAL_BODY)
  })

  it('4. clé Resend absente → même message pour compte existant', async () => {
    const store = createMemoryPasswordResetStore([
      { id: 'user-1', email: 'pharma@example.com' },
    ])
    const prev = process.env.RESEND_API_KEY
    delete process.env.RESEND_API_KEY
    try {
      // sendEmail réel (défaut) : détecte l’absence de clé sans appeler l’API Resend.
      const result = await requestPasswordReset('pharma@example.com', {
        store,
      })
      assert.deepEqual(result, NEUTRAL_BODY)
      assert.equal(store.users.get('user-1').reset_token, null)
      assert.equal(store.users.get('user-1').reset_token_expires, null)
    } finally {
      if (prev === undefined) delete process.env.RESEND_API_KEY
      else process.env.RESEND_API_KEY = prev
    }
  })

  it('5–6. corps JSON identiques + aucun détail Resend', async () => {
    const storeOk = createMemoryPasswordResetStore([
      { id: 'user-1', email: 'pharma@example.com' },
    ])
    const storeFail = createMemoryPasswordResetStore([
      { id: 'user-1', email: 'pharma@example.com' },
    ])
    const missing = await requestPasswordReset('nobody@example.com', {
      store: createMemoryPasswordResetStore([]),
      sendEmail: async () => {},
    })
    const ok = await requestPasswordReset('pharma@example.com', {
      store: storeOk,
      sendEmail: async () => {},
    })
    const fail = await requestPasswordReset('pharma@example.com', {
      store: storeFail,
      sendEmail: async () => {
        throw new AuthError('Envoi d’e-mail impossible', 500, {
          code: 'RESEND_SEND',
        })
      },
    })
    assert.deepEqual(missing, ok)
    assert.deepEqual(ok, fail)
    const serialized = JSON.stringify([missing, ok, fail])
    assert.doesNotMatch(
      serialized,
      /RESEND|Resend|statusCode|api[_-]?key|Envoi d’e-mail/i,
    )
  })
})

describe('F-08 — persistance et invalidation conditionnelle', () => {
  it('7. échec Resend → token correspondant invalidé', async () => {
    const store = createMemoryPasswordResetStore([
      { id: 'user-1', email: 'pharma@example.com', session_version: 3 },
    ])
    await requestPasswordReset('pharma@example.com', {
      store,
      sendEmail: async () => {
        throw new AuthError('Envoi d’e-mail impossible', 500, {
          code: 'RESEND_SEND',
        })
      },
    })
    const row = store.users.get('user-1')
    assert.equal(row.reset_token, null)
    assert.equal(row.reset_token_expires, null)
  })

  it('8. succès Resend → token reste valide (hash uniquement)', async () => {
    const store = createMemoryPasswordResetStore([
      { id: 'user-1', email: 'pharma@example.com' },
    ])
    /** @type {string | null} */
    let plaintext = null
    await requestPasswordReset('pharma@example.com', {
      store,
      sendEmail: async ({ resetUrl }) => {
        plaintext = new URL(resetUrl).searchParams.get('token')
      },
    })
    assert.ok(plaintext)
    const row = store.users.get('user-1')
    assert.equal(row.reset_token, hashResetToken(plaintext))
    assert.notEqual(row.reset_token, plaintext)
    assert.ok(row.reset_token_expires)
  })

  it('9. échec concurrent → le token plus récent n’est pas supprimé', async () => {
    const store = createMemoryPasswordResetStore([
      { id: 'user-1', email: 'pharma@example.com' },
    ])
    /** @type {(() => void) | null} */
    let releaseFirstSend = null
    const firstSendGate = new Promise((resolve) => {
      releaseFirstSend = resolve
    })
    /** @type {(() => void) | null} */
    let signalFirstAtSend = null
    const firstAtSend = new Promise((resolve) => {
      signalFirstAtSend = resolve
    })

    const first = requestPasswordReset('pharma@example.com', {
      store,
      generateTokenPair: () => ({
        token: 'a'.repeat(64),
        tokenHash: hashResetToken('a'.repeat(64)),
      }),
      sendEmail: async () => {
        // saveResetTokenHash a déjà eu lieu avant sendEmail.
        signalFirstAtSend?.()
        await firstSendGate
        throw new AuthError('Envoi d’e-mail impossible', 500, {
          code: 'RESEND_SEND',
        })
      },
    })

    await firstAtSend
    assert.equal(
      store.users.get('user-1').reset_token,
      hashResetToken('a'.repeat(64)),
    )

    await requestPasswordReset('pharma@example.com', {
      store,
      generateTokenPair: () => ({
        token: 'b'.repeat(64),
        tokenHash: hashResetToken('b'.repeat(64)),
      }),
      sendEmail: async () => {},
    })
    assert.equal(
      store.users.get('user-1').reset_token,
      hashResetToken('b'.repeat(64)),
    )

    releaseFirstSend?.()
    const firstResult = await first
    assert.deepEqual(firstResult, NEUTRAL_BODY)

    // Le clear conditionnel du 1er ne doit pas effacer le hash « b ».
    assert.equal(
      store.users.get('user-1').reset_token,
      hashResetToken('b'.repeat(64)),
    )
  })

  it('10. aucun token clair stocké ; réponse sans empreinte', async () => {
    const store = createMemoryPasswordResetStore([
      { id: 'user-1', email: 'pharma@example.com' },
    ])
    /** @type {string | null} */
    let plaintext = null
    const result = await requestPasswordReset('pharma@example.com', {
      store,
      sendEmail: async ({ resetUrl }) => {
        plaintext = new URL(resetUrl).searchParams.get('token')
      },
    })
    assert.ok(plaintext)
    assert.equal(store.users.get('user-1').reset_token, hashResetToken(plaintext))
    assert.equal(JSON.stringify(result).includes(plaintext), false)
    assert.equal(
      JSON.stringify(result).includes(store.users.get('user-1').reset_token),
      false,
    )
  })

  it('11. demande seule → session_version inchangé', async () => {
    const store = createMemoryPasswordResetStore([
      { id: 'user-1', email: 'pharma@example.com', session_version: 7 },
    ])
    await requestPasswordReset('pharma@example.com', {
      store,
      sendEmail: async () => {},
    })
    assert.equal(store.users.get('user-1').session_version, 7)

    await requestPasswordReset('pharma@example.com', {
      store,
      sendEmail: async () => {
        throw new AuthError('Envoi d’e-mail impossible', 500, {
          code: 'RESEND_SEND',
        })
      },
    })
    assert.equal(store.users.get('user-1').session_version, 7)
  })
})

describe('F-08 — timing mitigation (instrumentation)', () => {
  it('14. compte inexistant appelle generateTokenPair (égalisation crypto)', async () => {
    let pairCalls = 0
    await requestPasswordReset('missing@example.com', {
      store: createMemoryPasswordResetStore([]),
      sendEmail: async () => {
        throw new Error('ne doit pas être appelé')
      },
      generateTokenPair: () => {
        pairCalls += 1
        return {
          token: 'c'.repeat(64),
          tokenHash: hashResetToken('c'.repeat(64)),
        }
      },
    })
    assert.equal(pairCalls, 1)
  })

  it('14b. compte existant appelle generateTokenPair une fois', async () => {
    let pairCalls = 0
    await requestPasswordReset('pharma@example.com', {
      store: createMemoryPasswordResetStore([
        { id: 'user-1', email: 'pharma@example.com' },
      ]),
      sendEmail: async () => {},
      generateTokenPair: () => {
        pairCalls += 1
        return {
          token: 'd'.repeat(64),
          tokenHash: hashResetToken('d'.repeat(64)),
        }
      },
    })
    assert.equal(pairCalls, 1)
  })
})

describe('F-08 — HTTP + rate limiting (mocks)', () => {
  const IP = '203.0.113.88'

  /**
   * @param {ReturnType<typeof createMemoryPasswordResetStore>} store
   * @param {(payload: { to: string, from: string, resetUrl: string }) => Promise<void>} sendEmail
   */
  function installForgotMocks(store, sendEmail) {
    setPasswordResetOverridesForTests({ store, sendEmail })
    const hmac = 'f'.repeat(RATE_LIMIT_HMAC_SECRET_MIN_BYTES)
    const runtime = {
      deployEnv: /** @type {const} */ ('production'),
      hmacSecret: hmac,
      limiters: createMemoryRateLimiters(),
    }
    setRateLimitRuntimeForTests(() => runtime)
    setAssertAuthRateLimitOverridesForTests({
      injectedIp: IP,
      runtime,
      env: { NODE_ENV: 'production', VERCEL_ENV: 'production' },
    })
  }

  it('HTTP : inexistant / succès / échec Resend → 200 + même JSON', async () => {
    const store = createMemoryPasswordResetStore([
      { id: 'user-1', email: 'pharma@example.com' },
    ])
    /** @type {'ok' | 'fail'} */
    let mode = 'ok'
    installForgotMocks(store, async () => {
      if (mode === 'fail') {
        throw new AuthError('Envoi d’e-mail impossible', 500, {
          code: 'RESEND_SEND',
        })
      }
    })

    const missing = await app.request(
      'http://localhost/api/auth/forgot-password',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'ghost@example.com' }),
      },
    )
    assert.equal(missing.status, 200)
    const missingBody = await missing.json()

    const ok = await app.request('http://localhost/api/auth/forgot-password', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'pharma@example.com' }),
    })
    assert.equal(ok.status, 200)
    const okBody = await ok.json()

    mode = 'fail'
    const fail = await app.request(
      'http://localhost/api/auth/forgot-password',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'pharma@example.com' }),
      },
    )
    assert.equal(fail.status, 200)
    const failBody = await fail.json()

    assert.deepEqual(missingBody, NEUTRAL_BODY)
    assert.deepEqual(okBody, missingBody)
    assert.deepEqual(failBody, missingBody)
    assert.doesNotMatch(
      JSON.stringify([missingBody, okBody, failBody]),
      /RESEND|Envoi d’e-mail|statusCode/i,
    )
  })

  it('12–13. rate limit email reste actif même si Resend échoue', async () => {
    const email = 'rl-fail@example.com'
    const store = createMemoryPasswordResetStore([
      { id: 'user-rl', email },
    ])
    installForgotMocks(store, async () => {
      throw new AuthError('Envoi d’e-mail impossible', 500, {
        code: 'RESEND_SEND',
      })
    })

    for (let i = 0; i < 3; i += 1) {
      const res = await app.request(
        'http://localhost/api/auth/forgot-password',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email }),
        },
      )
      assert.equal(res.status, 200)
      assert.deepEqual(await res.json(), NEUTRAL_BODY)
    }

    const blocked = await app.request(
      'http://localhost/api/auth/forgot-password',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email }),
      },
    )
    assert.equal(blocked.status, 429)
    const payload = await blocked.json()
    assert.equal(payload.error, RATE_LIMIT_PUBLIC_MESSAGE)
  })
})

describe('F-08 — erreurs DB toujours techniques', () => {
  it('indisponibilité DB avant détermination du compte → 500 (pas de 200 neutre)', async () => {
    await assert.rejects(
      () =>
        requestPasswordReset('anyone@example.com', {
          store: {
            async findUserByEmail() {
              throw new Error('neon connection refused')
            },
            async saveResetTokenHash() {},
            async clearResetTokenHashIfMatch() {
              return false
            },
            async findUserByResetTokenHash() {
              return null
            },
            async consumeResetToken() {
              return false
            },
          },
          sendEmail: async () => {},
        }),
      (err) => {
        assert.equal(err.expose, false)
        assert.equal(err.status, 500)
        return true
      },
    )
  })
})
