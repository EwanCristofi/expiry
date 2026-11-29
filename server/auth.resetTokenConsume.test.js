/**
 * F08-06 — consommation atomique du token de reset (anti double-spend concurrent).
 * Store mémoire : CAS synchrone après await (fidèle au WHERE+RETURNING PostgreSQL).
 * Pas de test contre Neon réel (évite dépendance / effets de bord prod).
 */
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import {
  AuthError,
  requestPasswordReset,
  resetPasswordWithToken,
} from './auth.js'
import { hashResetToken } from './resetToken.js'

const ORIGINAL_APP_URL = process.env.APP_URL
const ORIGINAL_NODE_ENV = process.env.NODE_ENV

before(() => {
  process.env.NODE_ENV = 'development'
  process.env.APP_URL = 'http://localhost:5173'
})

after(() => {
  if (ORIGINAL_APP_URL === undefined) delete process.env.APP_URL
  else process.env.APP_URL = ORIGINAL_APP_URL
  if (ORIGINAL_NODE_ENV === undefined) delete process.env.NODE_ENV
  else process.env.NODE_ENV = ORIGINAL_NODE_ENV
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
 * @param {{
 *   onConsumeEnter?: () => void | Promise<void>,
 * }} [hooks]
 */
function createAtomicMemoryStore(seedUsers = [], hooks = {}) {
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

  let consumeAttempts = 0
  let consumeSuccesses = 0

  return {
    users,
    get consumeAttempts() {
      return consumeAttempts
    },
    get consumeSuccesses() {
      return consumeSuccesses
    },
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
      if (!user) throw new Error('user missing')
      user.reset_token = tokenHash
      user.reset_token_expires = expiresAt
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
      consumeAttempts += 1
      if (hooks.onConsumeEnter) await hooks.onConsumeEnter()
      // Point d’entrelacement avant la section critique.
      await Promise.resolve()
      // CAS synchrone — aucune autre coroutine ne peut intercaler ici.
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
      consumeSuccesses += 1
      return true
    },
  }
}

describe('F08-06 — consumeResetToken atomique', () => {
  it('1. token valide → réinitialisation réussie', async () => {
    const store = createAtomicMemoryStore([
      {
        id: 'user-1',
        email: 'pharma@example.com',
        password_hash: 'old-hash',
        session_version: 3,
      },
    ])
    let plaintext = ''
    await requestPasswordReset('pharma@example.com', {
      store,
      sendEmail: async ({ resetUrl }) => {
        plaintext = new URL(resetUrl).searchParams.get('token') || ''
      },
    })

    const result = await resetPasswordWithToken(plaintext, 'new-password-ok', {
      store,
    })
    assert.deepEqual(result, { ok: true })
    const row = store.users.get('user-1')
    assert.notEqual(row.password_hash, 'old-hash')
    assert.equal(row.reset_token, null)
    assert.equal(row.session_version, 4)
  })

  it('2. token inexistant → refus, aucun effet de bord', async () => {
    const store = createAtomicMemoryStore([
      {
        id: 'user-1',
        email: 'pharma@example.com',
        password_hash: 'old-hash',
        session_version: 2,
        reset_token: hashResetToken('other-token'),
        reset_token_expires: new Date(Date.now() + 60_000).toISOString(),
      },
    ])

    await assert.rejects(
      () =>
        resetPasswordWithToken('deadbeef'.repeat(8), 'new-password-ok', {
          store,
        }),
      (err) => {
        assert.ok(err instanceof AuthError)
        assert.equal(err.status, 400)
        assert.match(err.message, /invalide ou a expiré/)
        return true
      },
    )
    const row = store.users.get('user-1')
    assert.equal(row.password_hash, 'old-hash')
    assert.equal(row.session_version, 2)
    assert.ok(row.reset_token)
    assert.equal(store.consumeAttempts, 0)
  })

  it('3. token expiré → refus, aucun effet de bord', async () => {
    const store = createAtomicMemoryStore([
      {
        id: 'user-1',
        email: 'pharma@example.com',
        password_hash: 'old-hash',
        session_version: 1,
      },
    ])
    const issuedAt = Date.UTC(2026, 0, 1, 12, 0, 0)
    let plaintext = ''
    await requestPasswordReset('pharma@example.com', {
      store,
      now: () => issuedAt,
      sendEmail: async ({ resetUrl }) => {
        plaintext = new URL(resetUrl).searchParams.get('token') || ''
      },
    })

    await assert.rejects(
      () =>
        resetPasswordWithToken(plaintext, 'new-password-ok', {
          store,
          now: () => issuedAt + 2 * 60 * 60 * 1000,
        }),
      (err) => {
        assert.ok(err instanceof AuthError)
        assert.match(err.message, /invalide ou a expiré/)
        return true
      },
    )
    const row = store.users.get('user-1')
    assert.equal(row.password_hash, 'old-hash')
    assert.equal(row.session_version, 1)
    assert.ok(row.reset_token)
    assert.equal(store.consumeAttempts, 0)
  })

  it('4. token déjà consommé → refus', async () => {
    const store = createAtomicMemoryStore([
      {
        id: 'user-1',
        email: 'pharma@example.com',
        password_hash: 'old-hash',
        session_version: 0,
      },
    ])
    let plaintext = ''
    await requestPasswordReset('pharma@example.com', {
      store,
      sendEmail: async ({ resetUrl }) => {
        plaintext = new URL(resetUrl).searchParams.get('token') || ''
      },
    })

    await resetPasswordWithToken(plaintext, 'new-password-ok', { store })
    const hashAfter = store.users.get('user-1').password_hash
    const versionAfter = store.users.get('user-1').session_version

    await assert.rejects(
      () => resetPasswordWithToken(plaintext, 'another-password', { store }),
      (err) => {
        assert.ok(err instanceof AuthError)
        assert.match(err.message, /invalide ou a expiré/)
        return true
      },
    )
    assert.equal(store.users.get('user-1').password_hash, hashAfter)
    assert.equal(store.users.get('user-1').session_version, versionAfter)
  })

  it('5–7. deux consommations concurrentes : une seule réussit, un seul hash, un seul incrément', async () => {
    let waiting = 0
    /** @type {(() => void) | null} */
    let release = null
    const barrier = new Promise((resolve) => {
      release = resolve
    })

    const store = createAtomicMemoryStore(
      [
        {
          id: 'user-1',
          email: 'pharma@example.com',
          password_hash: 'old-hash',
          session_version: 7,
        },
      ],
      {
        async onConsumeEnter() {
          waiting += 1
          if (waiting >= 2 && release) release()
          await barrier
        },
      },
    )

    let plaintext = ''
    await requestPasswordReset('pharma@example.com', {
      store,
      sendEmail: async ({ resetUrl }) => {
        plaintext = new URL(resetUrl).searchParams.get('token') || ''
      },
    })
    assert.ok(plaintext)

    const results = await Promise.allSettled([
      resetPasswordWithToken(plaintext, 'password-alpha1', { store }),
      resetPasswordWithToken(plaintext, 'password-bravo2', { store }),
    ])

    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected')
    assert.equal(fulfilled.length, 1, 'exactement une réinitialisation doit réussir')
    assert.equal(rejected.length, 1, 'exactement une réinitialisation doit échouer')
    assert.ok(rejected[0].status === 'rejected')
    assert.ok(rejected[0].reason instanceof AuthError)
    assert.match(rejected[0].reason.message, /invalide ou a expiré/)

    const row = store.users.get('user-1')
    assert.equal(store.consumeAttempts, 2)
    assert.equal(store.consumeSuccesses, 1)
    assert.equal(row.session_version, 8, 'un seul incrément session_version')
    assert.equal(row.reset_token, null)
    assert.notEqual(row.password_hash, 'old-hash')
    // Une seule des deux empreintes bcrypt a été écrite.
    assert.equal(typeof row.password_hash, 'string')
  })

  it('8. échec de consommation (CAS miss) → aucun effet de bord', async () => {
    const store = createAtomicMemoryStore([
      {
        id: 'user-1',
        email: 'pharma@example.com',
        password_hash: 'old-hash',
        session_version: 5,
        reset_token: hashResetToken('alive-token'),
        reset_token_expires: new Date(Date.now() + 60_000).toISOString(),
      },
    ])

    // Lookup OK, mais le store refuse la conso (simule course perdue).
    const original = store.consumeResetToken.bind(store)
    store.consumeResetToken = async (userId, passwordHash, tokenHash, nowMs) => {
      await original(userId, passwordHash, 'wrong-hash', nowMs)
      return false
    }

    await assert.rejects(
      () =>
        resetPasswordWithToken('alive-token', 'new-password-ok', { store }),
      (err) => {
        assert.ok(err instanceof AuthError)
        assert.match(err.message, /invalide ou a expiré/)
        return true
      },
    )

    const row = store.users.get('user-1')
    assert.equal(row.password_hash, 'old-hash')
    assert.equal(row.session_version, 5)
    assert.equal(row.reset_token, hashResetToken('alive-token'))
  })
})
