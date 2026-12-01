/**
 * F08-05 — validation du format email (forgot-password).
 */
import assert from 'node:assert/strict'
import { after, afterEach, before, describe, it } from 'node:test'
import {
  AuthError,
  EMAIL_MAX_LENGTH,
  NEUTRAL_FORGOT_PASSWORD_MESSAGE,
  isValidEmailFormat,
  normalizeEmail,
  requestPasswordReset,
  setPasswordResetOverridesForTests,
} from './auth.js'

const ORIGINAL_APP_URL = process.env.APP_URL
const ORIGINAL_NODE_ENV = process.env.NODE_ENV

before(() => {
  process.env.NODE_ENV = 'development'
  process.env.APP_URL = 'http://localhost:5173'
})

after(() => {
  setPasswordResetOverridesForTests(null)
  if (ORIGINAL_APP_URL === undefined) delete process.env.APP_URL
  else process.env.APP_URL = ORIGINAL_APP_URL
  if (ORIGINAL_NODE_ENV === undefined) delete process.env.NODE_ENV
  else process.env.NODE_ENV = ORIGINAL_NODE_ENV
})

afterEach(() => {
  setPasswordResetOverridesForTests(null)
})

function createStore(seedEmails = []) {
  const users = new Map()
  for (const email of seedEmails) {
    const id = `id-${email}`
    users.set(id, {
      id,
      email: normalizeEmail(email),
      password_hash: 'hash',
      reset_token: null,
      reset_token_expires: null,
      session_version: 0,
    })
  }
  return {
    users,
    lookups: 0,
    async findUserByEmail(email) {
      this.lookups += 1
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
    async clearResetTokenHashIfMatch() {
      return false
    },
    async findUserByResetTokenHash() {
      return null
    },
    async consumeResetToken() {
      return false
    },
  }
}

describe('F08-05 — isValidEmailFormat', () => {
  it('adresse valide classique', () => {
    assert.equal(isValidEmailFormat('pharma@example.com'), true)
  })

  it('adresse avec sous-domaine', () => {
    assert.equal(isValidEmailFormat('user@mail.pharma.example.com'), true)
  })

  it('rejette majuscules non normalisées (attendu après normalize)', () => {
    // La validation s’applique après lowercase ; la forme brute upper n’est pas le contrat.
    assert.equal(isValidEmailFormat('User@Example.COM'), false)
    assert.equal(isValidEmailFormat(normalizeEmail('User@Example.COM')), true)
  })
})

describe('F08-05 — requestPasswordReset validation', () => {
  it('adresse valide classique → message neutre', async () => {
    const store = createStore(['pharma@example.com'])
    const result = await requestPasswordReset('pharma@example.com', {
      store,
      sendEmail: async () => {},
    })
    assert.deepEqual(result, { message: NEUTRAL_FORGOT_PASSWORD_MESSAGE })
    assert.equal(store.lookups, 1)
  })

  it('adresse avec sous-domaine → message neutre', async () => {
    const store = createStore(['a@mail.sub.example.org'])
    const result = await requestPasswordReset('a@mail.sub.example.org', {
      store,
      sendEmail: async () => {},
    })
    assert.deepEqual(result, { message: NEUTRAL_FORGOT_PASSWORD_MESSAGE })
  })

  it('adresse avec majuscules → normalisée, message neutre (F08-01)', async () => {
    const store = createStore(['pharma@example.com'])
    const result = await requestPasswordReset('  Pharma@Example.COM ', {
      store,
      sendEmail: async () => {},
    })
    assert.deepEqual(result, { message: NEUTRAL_FORGOT_PASSWORD_MESSAGE })
    assert.ok(store.users.values().next().value.reset_token)
  })

  it('absence d’adresse → 400', async () => {
    const store = createStore()
    await assert.rejects(
      () => requestPasswordReset(undefined, { store, sendEmail: async () => {} }),
      (err) => {
        assert.ok(err instanceof AuthError)
        assert.equal(err.status, 400)
        assert.match(err.message, /Email obligatoire|invalide/i)
        return true
      },
    )
    assert.equal(store.lookups, 0)
  })

  it('type non textuel → 400', async () => {
    const store = createStore()
    await assert.rejects(
      () =>
        requestPasswordReset(/** @type {any} */ ({ email: 'x@y.z' }), {
          store,
          sendEmail: async () => {},
        }),
      (err) => {
        assert.ok(err instanceof AuthError)
        assert.equal(err.status, 400)
        assert.match(err.message, /invalide/i)
        return true
      },
    )
    assert.equal(store.lookups, 0)
  })

  it('chaîne vide → 400', async () => {
    const store = createStore()
    await assert.rejects(
      () => requestPasswordReset('', { store, sendEmail: async () => {} }),
      (err) => {
        assert.equal(err.status, 400)
        return true
      },
    )
    assert.equal(store.lookups, 0)
  })

  it('espaces seuls → 400', async () => {
    const store = createStore()
    await assert.rejects(
      () => requestPasswordReset('   ', { store, sendEmail: async () => {} }),
      (err) => {
        assert.equal(err.status, 400)
        return true
      },
    )
    assert.equal(store.lookups, 0)
  })

  it('adresse sans @ → 400', async () => {
    const store = createStore()
    await assert.rejects(
      () =>
        requestPasswordReset('pasunemail', {
          store,
          sendEmail: async () => {},
        }),
      (err) => {
        assert.equal(err.status, 400)
        assert.match(err.message, /invalide/i)
        return true
      },
    )
    assert.equal(store.lookups, 0)
  })

  it('domaine absent → 400', async () => {
    const store = createStore()
    await assert.rejects(
      () =>
        requestPasswordReset('user@', { store, sendEmail: async () => {} }),
      (err) => {
        assert.equal(err.status, 400)
        assert.match(err.message, /invalide/i)
        return true
      },
    )
    assert.equal(store.lookups, 0)
  })

  it('espaces internes → 400', async () => {
    const store = createStore()
    await assert.rejects(
      () =>
        requestPasswordReset('user name@example.com', {
          store,
          sendEmail: async () => {},
        }),
      (err) => {
        assert.equal(err.status, 400)
        return true
      },
    )
    assert.equal(store.lookups, 0)
  })

  it('caractères de contrôle → 400', async () => {
    const store = createStore()
    await assert.rejects(
      () =>
        requestPasswordReset('user\u0000@example.com', {
          store,
          sendEmail: async () => {},
        }),
      (err) => {
        assert.equal(err.status, 400)
        return true
      },
    )
    assert.equal(store.lookups, 0)
  })

  it('longueur excessive → 400', async () => {
    const store = createStore()
    const local = 'a'.repeat(64)
    const domain = `${'b'.repeat(190)}.com`
    const tooLong = `${local}@${domain}`
    assert.ok(tooLong.length > EMAIL_MAX_LENGTH)
    await assert.rejects(
      () =>
        requestPasswordReset(tooLong, { store, sendEmail: async () => {} }),
      (err) => {
        assert.equal(err.status, 400)
        assert.match(err.message, /invalide/i)
        return true
      },
    )
    assert.equal(store.lookups, 0)
  })

  it('email inexistant mais format valide → neutre (F08-01, pas 400)', async () => {
    const store = createStore([])
    const result = await requestPasswordReset('ghost@example.com', {
      store,
      sendEmail: async () => {
        throw new Error('ne doit pas envoyer')
      },
    })
    assert.deepEqual(result, { message: NEUTRAL_FORGOT_PASSWORD_MESSAGE })
    assert.equal(store.lookups, 1)
  })
})
