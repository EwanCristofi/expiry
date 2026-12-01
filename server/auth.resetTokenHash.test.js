/**
 * Tests finding #2 : tokens de reset stockés en SHA-256 uniquement.
 * Exécution : npm test
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { after, before, describe, it } from 'node:test'
import {
  AuthError,
  requestPasswordReset,
  resetPasswordWithToken,
  resolveAuthSession,
  setAuthUserFinderForTests,
  signToken,
} from './auth.js'
import { generateResetTokenPair, hashResetToken } from './resetToken.js'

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

function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex')
}

/**
 * Store mémoire simulant la colonne users.reset_token (empreinte uniquement).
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
    /**
     * Section critique synchrone (équivalent atomique PostgreSQL WHERE + RETURNING).
     * Un await préalable permet l’entrelacement concurrent avant le CAS.
     */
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

describe('hashResetToken / generateResetTokenPair', () => {
  it('produit un SHA-256 hex de 64 caractères', () => {
    const digest = hashResetToken('demo-token')
    assert.equal(digest, sha256Hex('demo-token'))
    assert.match(digest, /^[a-f0-9]{64}$/)
  })

  it('ne renvoie jamais le jeton clair comme empreinte', () => {
    const { token, tokenHash } = generateResetTokenPair()
    assert.equal(token.length, 64)
    assert.match(token, /^[a-f0-9]+$/)
    assert.notEqual(token, tokenHash)
    assert.equal(tokenHash, hashResetToken(token))
  })
})

describe('requestPasswordReset — stockage hash uniquement', () => {
  it('ne stocke jamais le token original en base ; stocke SHA-256', async () => {
    const store = createMemoryPasswordResetStore([
      { id: 'user-1', email: 'pharma@example.com' },
    ])
    /** @type {string | null} */
    let emailedToken = null

    await requestPasswordReset('pharma@example.com', {
      store,
      sendEmail: async ({ resetUrl }) => {
        const url = new URL(resetUrl)
        emailedToken = url.searchParams.get('token')
      },
    })

    assert.ok(emailedToken, 'le lien e-mail doit contenir le token clair')
    const row = store.users.get('user-1')
    assert.ok(row)
    assert.notEqual(row.reset_token, emailedToken)
    assert.equal(row.reset_token, hashResetToken(emailedToken))
    assert.equal(row.reset_token, sha256Hex(emailedToken))
    assert.ok(row.reset_token_expires)
  })

  it('ne journalise / n’expose pas l’empreinte dans la réponse API', async () => {
    const store = createMemoryPasswordResetStore([
      { id: 'user-1', email: 'pharma@example.com' },
    ])
    const result = await requestPasswordReset('pharma@example.com', {
      store,
      sendEmail: async () => {},
    })
    const serialized = JSON.stringify(result)
    assert.equal(result.message.includes('réinitialisation'), true)
    assert.equal(serialized.includes(store.users.get('user-1').reset_token), false)
  })
})

describe('resetPasswordWithToken — validation via empreinte', () => {
  it('accepte un token valide et réinitialise le mot de passe', async () => {
    const store = createMemoryPasswordResetStore([
      {
        id: 'user-1',
        email: 'pharma@example.com',
        password_hash: 'old',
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

    const result = await resetPasswordWithToken(plaintext, 'new-password-ok', {
      store,
    })
    assert.deepEqual(result, { ok: true })
    const row = store.users.get('user-1')
    assert.notEqual(row.password_hash, 'old')
    assert.equal(row.reset_token, null)
    assert.equal(row.reset_token_expires, null)
    assert.equal(row.session_version, 1)
  })

  it('8. réinitialisation → session_version incrémentée atomiquement avec le hash', async () => {
    const store = createMemoryPasswordResetStore([
      {
        id: 'user-1',
        email: 'pharma@example.com',
        password_hash: 'old',
        session_version: 4,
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
    assert.equal(store.users.get('user-1').session_version, 5)
  })

  it('9. ancien JWT refusé après réinitialisation (session_version mismatch)', async () => {
    const prevSecret = process.env.JWT_SECRET
    process.env.JWT_SECRET = 'test-jwt-secret-16chars-min'
    const userId = '11111111-1111-4111-8111-111111111111'
    const pharmacyId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    try {
      const store = createMemoryPasswordResetStore([
        {
          id: userId,
          email: 'pharma@example.com',
          password_hash: 'old',
          session_version: 0,
        },
      ])
      const oldToken = await signToken({
        id: userId,
        pharmacy_id: pharmacyId,
        role: 'admin',
        email: 'pharma@example.com',
        session_version: 0,
      })

      let plaintext = ''
      await requestPasswordReset('pharma@example.com', {
        store,
        sendEmail: async ({ resetUrl }) => {
          plaintext = new URL(resetUrl).searchParams.get('token') || ''
        },
      })
      await resetPasswordWithToken(plaintext, 'new-password-ok', { store })
      const row = store.users.get(userId)
      assert.equal(row.session_version, 1)

      setAuthUserFinderForTests(async () => ({
        id: userId,
        email: 'pharma@example.com',
        role: 'admin',
        pharmacy_id: pharmacyId,
        session_version: row.session_version,
        is_active: true,
      }))
      assert.equal(await resolveAuthSession(oldToken), null)

      const fresh = await signToken({
        id: userId,
        pharmacy_id: pharmacyId,
        role: 'admin',
        email: 'pharma@example.com',
        session_version: row.session_version,
      })
      assert.ok(await resolveAuthSession(fresh))
    } finally {
      setAuthUserFinderForTests(null)
      if (prevSecret === undefined) delete process.env.JWT_SECRET
      else process.env.JWT_SECRET = prevSecret
    }
  })

  it('contrat source : consumeResetToken délègue à password_reset_consume (M017)', async () => {
    const { readFileSync } = await import('node:fs')
    const { dirname, join } = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const src = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), 'auth.js'),
      'utf8',
    )
    const consume = src.match(
      /async consumeResetToken\([\s\S]*?return Boolean\(rows\[0\]\?\.consumed\)/,
    )
    assert.ok(consume, 'consumeResetToken introuvable')
    const body = consume[0]
    assert.match(body, /public\.password_reset_consume\(/)
    assert.match(
      body,
      /password_reset_consume\(\s*\$\{userId\}::uuid,\s*\$\{passwordHash\},\s*\$\{tokenHash\},\s*\$\{nowIso\}::timestamptz\s*\)/,
    )
    assert.doesNotMatch(body, /UPDATE\s+users/i)
    assert.doesNotMatch(body, /security_audit_log_append/)
    assert.doesNotMatch(body, /INSERT\s+INTO\s+security_audit_logs/i)
    assert.equal((body.match(/await sql`/g) || []).length, 1)
  })

  it('refuse un token incorrect', async () => {
    const store = createMemoryPasswordResetStore([
      { id: 'user-1', email: 'pharma@example.com' },
    ])
    await requestPasswordReset('pharma@example.com', {
      store,
      sendEmail: async () => {},
    })

    await assert.rejects(
      () => resetPasswordWithToken('deadbeef'.repeat(8), 'new-password-ok', { store }),
      (err) => {
        assert.ok(err instanceof AuthError)
        assert.equal(err.status, 400)
        assert.match(err.message, /invalide ou a expiré/)
        return true
      },
    )
    assert.ok(store.users.get('user-1').reset_token)
  })

  it('refuse un token expiré', async () => {
    const store = createMemoryPasswordResetStore([
      { id: 'user-1', email: 'pharma@example.com' },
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
  })

  it('refuse un token déjà utilisé (invalidé après succès)', async () => {
    const store = createMemoryPasswordResetStore([
      { id: 'user-1', email: 'pharma@example.com' },
    ])
    let plaintext = ''
    await requestPasswordReset('pharma@example.com', {
      store,
      sendEmail: async ({ resetUrl }) => {
        plaintext = new URL(resetUrl).searchParams.get('token') || ''
      },
    })

    await resetPasswordWithToken(plaintext, 'new-password-ok', { store })

    await assert.rejects(
      () => resetPasswordWithToken(plaintext, 'another-password', { store }),
      (err) => {
        assert.ok(err instanceof AuthError)
        assert.match(err.message, /invalide ou a expiré/)
        return true
      },
    )
    assert.equal(store.users.get('user-1').reset_token, null)
  })

  it('invalide le token après utilisation réussie', async () => {
    const store = createMemoryPasswordResetStore([
      { id: 'user-1', email: 'pharma@example.com' },
    ])
    let plaintext = ''
    await requestPasswordReset('pharma@example.com', {
      store,
      sendEmail: async ({ resetUrl }) => {
        plaintext = new URL(resetUrl).searchParams.get('token') || ''
      },
    })
    assert.ok(store.users.get('user-1').reset_token)

    await resetPasswordWithToken(plaintext, 'new-password-ok', { store })

    assert.equal(store.users.get('user-1').reset_token, null)
    assert.equal(store.users.get('user-1').reset_token_expires, null)
  })

  it('un ancien token stocké en clair (pré-migration) ne fonctionne plus', async () => {
    const legacyPlain = 'a'.repeat(64)
    const store = createMemoryPasswordResetStore([
      {
        id: 'user-1',
        email: 'pharma@example.com',
        reset_token: legacyPlain,
        reset_token_expires: new Date(Date.now() + 60_000).toISOString(),
      },
    ])

    await assert.rejects(
      () =>
        resetPasswordWithToken(legacyPlain, 'new-password-ok', { store }),
      (err) => {
        assert.ok(err instanceof AuthError)
        assert.match(err.message, /invalide ou a expiré/)
        return true
      },
    )
  })
})

describe('F09-B10-B3-C — auth.js branchement M017 (contrats source)', () => {
  it('fonctions DEFINER câblées ; pas de mutation/lecture directe users/pharmacies', async () => {
    const { readFileSync } = await import('node:fs')
    const { dirname, join } = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const src = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), 'auth.js'),
      'utf8',
    )
    assert.match(src, /public\.pharmacy_register\(/)
    assert.match(src, /public\.auth_find_user_by_email\(/)
    assert.match(src, /public\.auth_find_user_by_id\(/)
    assert.match(src, /public\.auth_get_user_profile\(/)
    assert.match(src, /public\.auth_find_email_id\(/)
    assert.match(src, /public\.password_reset_save_token\(/)
    assert.match(src, /Boolean\(rows\[0\]\?\.saved\)/)
    assert.match(src, /saved === false/)
    assert.match(src, /public\.password_reset_clear_token\(/)
    assert.match(src, /public\.password_reset_find_by_hash\(/)
    assert.match(src, /public\.password_reset_consume\(/)
    assert.doesNotMatch(src, /FROM\s+users\b/i)
    assert.doesNotMatch(src, /JOIN\s+pharmacies\b/i)
    assert.doesNotMatch(src, /FROM\s+pharmacies\b/i)
    assert.doesNotMatch(src, /INSERT\s+INTO\s+users\b/i)
    assert.doesNotMatch(src, /INSERT\s+INTO\s+pharmacies\b/i)
    assert.doesNotMatch(src, /UPDATE\s+users\b/i)
    assert.doesNotMatch(src, /UPDATE\s+pharmacies\b/i)
    assert.doesNotMatch(src, /security_audit_log_append/)
    // password_hash uniquement via auth_find_user_by_email + bcrypt interne.
    const loginFn = src.slice(
      src.indexOf('async function defaultFindLoginUserByEmail'),
      src.indexOf('export async function authenticateUser'),
    )
    assert.match(loginFn, /password_hash/)
    assert.doesNotMatch(
      src.slice(src.indexOf('export async function getUserProfile')),
      /password_hash/,
    )
  })
})
