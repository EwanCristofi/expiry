/**
 * PARTIAL-01 — authenticateUser : validation email avant finder / SQL.
 */
import assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, describe, it } from 'node:test'
import bcrypt from 'bcryptjs'
import {
  EMAIL_MAX_LENGTH,
  authenticateUser,
  setLoginUserFinderForTests,
} from './auth.js'
import {
  comparePasswordWithBcrypt,
  setPasswordBcryptForTests,
} from './passwordLimit.js'

const USER_ID = '11111111-1111-4111-8111-111111111111'
const PHARMACY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PASSWORD = 'correct-password-ok'

const ORIGINAL_ENV = {
  JWT_SECRET: process.env.JWT_SECRET,
  ADMIN_EMAIL: process.env.ADMIN_EMAIL,
  ADMIN_USER_ID: process.env.ADMIN_USER_ID,
}

/** @type {string} */
let passwordHash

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
 *   password_hash: string,
 *   nom: string,
 *   role: string,
 *   pharmacy_id: string,
 *   session_version: number,
 *   is_active: unknown,
 *   pharmacy_status: string,
 * }>} [overrides]
 */
function loginRow(overrides = {}) {
  return {
    id: overrides.id ?? USER_ID,
    email: overrides.email ?? 'user@db.local',
    password_hash: overrides.password_hash ?? passwordHash,
    nom: overrides.nom ?? 'User',
    role: overrides.role ?? 'staff',
    pharmacy_id: overrides.pharmacy_id ?? PHARMACY_ID,
    session_version: overrides.session_version ?? 0,
    is_active: Object.prototype.hasOwnProperty.call(overrides, 'is_active')
      ? overrides.is_active
      : true,
    pharmacy_nom: 'Pharmacie Test',
    pharmacy_code_client: 'TEST',
    pharmacy_siret: '00000000000000',
    pharmacy_status: overrides.pharmacy_status ?? 'ACTIVE',
    pharmacy_trial_ends_at: null,
  }
}

/**
 * @returns {{ calls: number, lastEmail: string | null }}
 */
function mockFinder(rowFactory = () => loginRow()) {
  const state = { calls: 0, lastEmail: /** @type {string | null} */ (null) }
  setLoginUserFinderForTests(async (email) => {
    state.calls += 1
    state.lastEmail = email
    return rowFactory(email)
  })
  return state
}

before(async () => {
  process.env.JWT_SECRET = 'test-jwt-secret-16chars-min'
  passwordHash = await bcrypt.hash(PASSWORD, 4)
})

after(() => {
  restoreEnv()
  setLoginUserFinderForTests(null)
  setPasswordBcryptForTests(null)
})

beforeEach(() => {
  setLoginUserFinderForTests(null)
  setPasswordBcryptForTests(null)
  delete process.env.ADMIN_EMAIL
  delete process.env.ADMIN_USER_ID
})

afterEach(() => {
  setLoginUserFinderForTests(null)
  setPasswordBcryptForTests(null)
})

describe('PARTIAL-01 — authenticateUser email avant SQL', () => {
  const invalidCases = [
    ['undefined', undefined],
    ['null', null],
    ['nombre', 42],
    ['booléen', true],
    ['tableau adresse valide', ['ok@example.com']],
    ['objet', { toString: () => 'ok@example.com' }],
    ['chaîne vide', ''],
    ['espaces seuls', '   '],
    ['malformé', 'pasunemail'],
    ['sans TLD', 'user@localhost'],
    ['trop long', `${'a'.repeat(EMAIL_MAX_LENGTH)}@x.co`],
  ]

  for (const [label, email] of invalidCases) {
    it(`rejette ${label} → 401 Identifiants invalides, finder=0`, async () => {
      const state = mockFinder()
      await assert.rejects(
        () => authenticateUser(/** @type {any} */ (email), PASSWORD),
        (err) => {
          assert.equal(err.status, 401)
          assert.equal(err.message, 'Identifiants invalides')
          return true
        },
      )
      assert.equal(state.calls, 0)
      assert.equal(state.lastEmail, null)
    })
  }

  it('email valide avec espaces → trim avant finder', async () => {
    const state = mockFinder()
    const user = await authenticateUser('  user@db.local  ', PASSWORD)
    assert.equal(state.calls, 1)
    assert.equal(state.lastEmail, 'user@db.local')
    assert.equal(user.id, USER_ID)
  })

  it('email valide avec majuscules → lowercase avant finder', async () => {
    const state = mockFinder()
    const user = await authenticateUser('User@DB.Local', PASSWORD)
    assert.equal(state.calls, 1)
    assert.equal(state.lastEmail, 'user@db.local')
    assert.equal(user.email, 'user@db.local')
  })

  it('authentification nominale inchangée', async () => {
    const state = mockFinder(() =>
      loginRow({ email: 'pharma@example.com', is_active: true }),
    )
    const user = await authenticateUser('pharma@example.com', PASSWORD)
    assert.equal(state.calls, 1)
    assert.equal(user.email, 'pharma@example.com')
    assert.equal(user.session_version, 0)
    assert.equal(user.pharmacy_id, PHARMACY_ID)
  })

  it('mot de passe manquant (email valide) → message historique, finder=0', async () => {
    const state = mockFinder()
    await assert.rejects(
      () => authenticateUser('user@db.local', ''),
      (err) => {
        assert.equal(err.status, 401)
        assert.match(String(err.message), /Email et mot de passe obligatoires/)
        return true
      },
    )
    assert.equal(state.calls, 0)
  })

  it('mot de passe non-string → Identifiants invalides (après finder, sans bcrypt)', async () => {
    let compareCalls = 0
    setPasswordBcryptForTests({
      hash: async () => 'unused',
      compare: async () => {
        compareCalls += 1
        return true
      },
    })
    const state = mockFinder()
    await assert.rejects(
      () => authenticateUser('user@db.local', /** @type {any} */ (12345)),
      (err) => {
        assert.equal(err.status, 401)
        assert.equal(err.message, 'Identifiants invalides')
        return true
      },
    )
    assert.equal(state.calls, 1)
    assert.equal(compareCalls, 0)
    // Garde-fou unitaire : comparePasswordWithBcrypt refuse toujours les non-strings.
    assert.equal(await comparePasswordWithBcrypt(12345, passwordHash), false)
  })

  it('mot de passe > 72 octets → Identifiants invalides, finder appelé, sans bcrypt', async () => {
    let compareCalls = 0
    setPasswordBcryptForTests({
      hash: async () => 'unused',
      compare: async () => {
        compareCalls += 1
        return true
      },
    })
    const state = mockFinder()
    await assert.rejects(
      () => authenticateUser('user@db.local', 'a'.repeat(73)),
      (err) => {
        assert.equal(err.status, 401)
        assert.equal(err.message, 'Identifiants invalides')
        return true
      },
    )
    assert.equal(state.calls, 1)
    assert.equal(compareCalls, 0)
  })
})
