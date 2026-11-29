/**
 * F-03 — Limite 72 octets UTF-8 avant bcrypt.hash / bcrypt.compare.
 */
import assert from 'node:assert/strict'
import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import bcrypt from 'bcryptjs'
import {
  AuthError,
  authenticateUser,
  registerPharmacy,
  resetPasswordWithToken,
  setAuthSqlFactoryForTests,
  setLoginUserFinderForTests,
} from './auth.js'
import { HttpError } from './httpError.js'
import {
  MAX_PASSWORD_UTF8_BYTES,
  PASSWORD_TOO_LONG_MESSAGE,
  PASSWORD_TYPE_INVALID_MESSAGE,
  assertPasswordUtf8ByteLimit,
  comparePasswordWithBcrypt,
  hashPasswordWithBcrypt,
  isPasswordEligibleForBcrypt,
  passwordUtf8ByteLength,
  setPasswordBcryptForTests,
} from './passwordLimit.js'
import {
  createTeamMember,
  setTeamSqlFactoryForTests,
  updateTeamMember,
} from './team.js'

const USER_ID = '11111111-1111-4111-8111-111111111111'
const PHARMACY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ADMIN_ID = '22222222-2222-4222-8222-222222222222'
const STAFF_ID = '33333333-3333-4333-8333-333333333333'
const PASSWORD = 'correct-password-ok'

const ORIGINAL_JWT = process.env.JWT_SECRET

/** @type {string} */
let passwordHash

/** @type {{ hash: unknown[], compare: unknown[] }} */
let bcryptCalls

function installBcryptSpy() {
  bcryptCalls = { hash: [], compare: [] }
  setPasswordBcryptForTests({
    hash: async (password, rounds) => {
      bcryptCalls.hash.push({ password, rounds })
      return bcrypt.hash(password, rounds)
    },
    compare: async (password, hash) => {
      bcryptCalls.compare.push({ password, hash })
      return bcrypt.compare(password, hash)
    },
  })
}

before(async () => {
  process.env.JWT_SECRET = 'test-jwt-secret-16chars-min'
  passwordHash = await bcrypt.hash(PASSWORD, 4)
})

after(() => {
  if (ORIGINAL_JWT === undefined) delete process.env.JWT_SECRET
  else process.env.JWT_SECRET = ORIGINAL_JWT
  setLoginUserFinderForTests(null)
  setAuthSqlFactoryForTests(null)
  setTeamSqlFactoryForTests(null)
  setPasswordBcryptForTests(null)
})

beforeEach(() => {
  installBcryptSpy()
  setLoginUserFinderForTests(null)
  setAuthSqlFactoryForTests(null)
  setTeamSqlFactoryForTests(null)
})

afterEach(() => {
  setPasswordBcryptForTests(null)
  setLoginUserFinderForTests(null)
  setAuthSqlFactoryForTests(null)
  setTeamSqlFactoryForTests(null)
})

describe('F-03 — constantes / mesure UTF-8', () => {
  it('MAX_PASSWORD_UTF8_BYTES = 72', () => {
    assert.equal(MAX_PASSWORD_UTF8_BYTES, 72)
  })

  it('passwordUtf8ByteLength mesure des octets, pas length JS', () => {
    assert.equal(passwordUtf8ByteLength('a'.repeat(72)), 72)
    assert.equal('é'.length, 1)
    assert.equal(passwordUtf8ByteLength('é'), 2)
  })
})

describe('F-03 — validation', () => {
  it('mot de passe de 71 octets accepté', () => {
    const pwd = 'a'.repeat(71)
    assert.equal(passwordUtf8ByteLength(pwd), 71)
    assert.equal(assertPasswordUtf8ByteLimit(pwd), pwd)
    assert.equal(isPasswordEligibleForBcrypt(pwd), true)
  })

  it('mot de passe de 72 octets accepté', () => {
    const pwd = 'a'.repeat(72)
    assert.equal(passwordUtf8ByteLength(pwd), 72)
    assert.equal(assertPasswordUtf8ByteLimit(pwd), pwd)
    assert.equal(isPasswordEligibleForBcrypt(pwd), true)
  })

  it('mot de passe de 73 octets rejeté', () => {
    const pwd = 'a'.repeat(73)
    assert.equal(passwordUtf8ByteLength(pwd), 73)
    assert.equal(isPasswordEligibleForBcrypt(pwd), false)
    assert.throws(
      () => assertPasswordUtf8ByteLimit(pwd),
      (err) => {
        assert.ok(err instanceof HttpError)
        assert.equal(err.status, 400)
        assert.equal(err.message, PASSWORD_TOO_LONG_MESSAGE)
        return true
      },
    )
  })

  it('Unicode : peu de caractères mais > 72 octets UTF-8 rejeté', () => {
    // « é » = 2 octets → 37 caractères = 74 octets (> 72), length JS = 37
    const pwd = 'é'.repeat(37)
    assert.ok(pwd.length < 72)
    assert.equal(passwordUtf8ByteLength(pwd), 74)
    assert.equal(isPasswordEligibleForBcrypt(pwd), false)
    assert.throws(() => assertPasswordUtf8ByteLimit(pwd), (err) => {
      assert.equal(err.status, 400)
      assert.equal(err.message, PASSWORD_TOO_LONG_MESSAGE)
      return true
    })
  })

  it('Unicode exact 72 octets accepté (36 × é)', () => {
    const pwd = 'é'.repeat(36)
    assert.equal(passwordUtf8ByteLength(pwd), 72)
    assert.equal(assertPasswordUtf8ByteLimit(pwd), pwd)
  })

  it('chaîne vide : éligible bcrypt (règle « obligatoire » laissée aux callers)', () => {
    assert.equal(isPasswordEligibleForBcrypt(''), true)
    assert.equal(assertPasswordUtf8ByteLimit(''), '')
  })

  it('null, undefined, nombre, objet et tableau rejetés', () => {
    for (const bad of [null, undefined, 42, { x: 1 }, ['pwd'], true]) {
      assert.equal(isPasswordEligibleForBcrypt(bad), false)
      assert.throws(
        () => assertPasswordUtf8ByteLimit(bad),
        (err) => {
          assert.equal(err.status, 400)
          assert.equal(err.message, PASSWORD_TYPE_INVALID_MESSAGE)
          return true
        },
      )
    }
  })
})

describe('F-03 — opérations bcrypt protégées', () => {
  it('hashPasswordWithBcrypt n’appelle pas bcrypt.hash si invalide', async () => {
    await assert.rejects(
      () => hashPasswordWithBcrypt('a'.repeat(73), 4),
      (err) => err.status === 400,
    )
    assert.equal(bcryptCalls.hash.length, 0)

    await assert.rejects(
      () => hashPasswordWithBcrypt({ nested: true }, 4),
      (err) => err.status === 400,
    )
    assert.equal(bcryptCalls.hash.length, 0)
  })

  it('comparePasswordWithBcrypt n’appelle pas bcrypt.compare si invalide', async () => {
    const okLong = await comparePasswordWithBcrypt('a'.repeat(73), passwordHash)
    assert.equal(okLong, false)
    assert.equal(bcryptCalls.compare.length, 0)

    const okObj = await comparePasswordWithBcrypt({ p: 1 }, passwordHash)
    assert.equal(okObj, false)
    assert.equal(bcryptCalls.compare.length, 0)
  })

  it('hash + compare valides fonctionnent', async () => {
    const pwd = 'a'.repeat(72)
    const hash = await hashPasswordWithBcrypt(pwd, 4)
    assert.equal(bcryptCalls.hash.length, 1)
    assert.equal(bcryptCalls.hash[0].password, pwd)

    const match = await comparePasswordWithBcrypt(pwd, hash)
    assert.equal(match, true)
    assert.equal(bcryptCalls.compare.length, 1)

    const mismatch = await comparePasswordWithBcrypt('a'.repeat(71), hash)
    assert.equal(mismatch, false)
  })
})

describe('F-03 — connexion (authenticateUser)', () => {
  it('mot de passe valide → succès', async () => {
    setLoginUserFinderForTests(async () => ({
      id: USER_ID,
      email: 'user@db.local',
      password_hash: passwordHash,
      nom: 'User',
      role: 'staff',
      pharmacy_id: PHARMACY_ID,
      session_version: 0,
      is_active: true,
      pharmacy_nom: 'P',
      pharmacy_code_client: 'P',
      pharmacy_siret: null,
      pharmacy_status: 'ACTIVE',
      pharmacy_trial_ends_at: null,
    }))
    const user = await authenticateUser('user@db.local', PASSWORD)
    assert.equal(user.id, USER_ID)
    assert.equal(bcryptCalls.compare.length, 1)
  })

  it('mot de passe > 72 octets → Identifiants invalides générique, sans bcrypt', async () => {
    setLoginUserFinderForTests(async () => ({
      id: USER_ID,
      email: 'user@db.local',
      password_hash: passwordHash,
      nom: 'User',
      role: 'staff',
      pharmacy_id: PHARMACY_ID,
      session_version: 0,
      is_active: true,
      pharmacy_nom: 'P',
      pharmacy_code_client: 'P',
      pharmacy_siret: null,
      pharmacy_status: 'ACTIVE',
      pharmacy_trial_ends_at: null,
    }))
    await assert.rejects(
      () => authenticateUser('user@db.local', 'a'.repeat(73)),
      (err) => {
        assert.ok(err instanceof AuthError)
        assert.equal(err.status, 401)
        assert.match(err.message, /Identifiants invalides/)
        assert.doesNotMatch(err.message, /octets|72|chaîne/i)
        return true
      },
    )
    assert.equal(bcryptCalls.compare.length, 0)
  })

  it('type non-string → Identifiants invalides, sans bcrypt', async () => {
    setLoginUserFinderForTests(async () => ({
      id: USER_ID,
      email: 'user@db.local',
      password_hash: passwordHash,
      nom: 'User',
      role: 'staff',
      pharmacy_id: PHARMACY_ID,
      session_version: 0,
      is_active: true,
      pharmacy_nom: 'P',
      pharmacy_code_client: 'P',
      pharmacy_siret: null,
      pharmacy_status: 'ACTIVE',
      pharmacy_trial_ends_at: null,
    }))
    await assert.rejects(
      () => authenticateUser('user@db.local', /** @type {any} */ (12345)),
      (err) => {
        assert.match(err.message, /Identifiants invalides/)
        return true
      },
    )
    assert.equal(bcryptCalls.compare.length, 0)
  })
})

describe('F-03 — inscription (registerPharmacy)', () => {
  it('mot de passe trop long → 400 explicite, sans bcrypt ni SQL', async () => {
    let sqlCalls = 0
    setAuthSqlFactoryForTests(() => {
      function sql() {
        sqlCalls += 1
        return Promise.resolve([])
      }
      return sql
    })
    await assert.rejects(
      () =>
        registerPharmacy({
          nom: 'Pharmacie Test',
          email: 'new@pharma.local',
          password: 'a'.repeat(73),
          siret: '73282932000074',
        }),
      (err) => {
        assert.equal(err.status, 400)
        assert.equal(err.message, PASSWORD_TOO_LONG_MESSAGE)
        return true
      },
    )
    assert.equal(bcryptCalls.hash.length, 0)
    assert.equal(sqlCalls, 0)
  })

  it('mot de passe non-string → 400 type', async () => {
    await assert.rejects(
      () =>
        registerPharmacy({
          nom: 'Pharmacie Test',
          email: 'new@pharma.local',
          password: /** @type {any} */ ({ pwd: true }),
          siret: '73282932000074',
        }),
      (err) => {
        assert.equal(err.status, 400)
        assert.equal(err.message, PASSWORD_TYPE_INVALID_MESSAGE)
        return true
      },
    )
    assert.equal(bcryptCalls.hash.length, 0)
  })
})

describe('F-03 — réinitialisation (resetPasswordWithToken)', () => {
  it('mot de passe trop long → 400, sans bcrypt ni store', async () => {
    let storeCalls = 0
    await assert.rejects(
      () =>
        resetPasswordWithToken('tokentoken', 'a'.repeat(73), {
          store: {
            async findUserByEmail() {
              storeCalls += 1
              return null
            },
            async saveResetTokenHash() {
              storeCalls += 1
            },
            async clearResetTokenHashIfMatch() {
              storeCalls += 1
              return false
            },
            async findUserByResetTokenHash() {
              storeCalls += 1
              return null
            },
            async consumeResetToken() {
              storeCalls += 1
              return false
            },
          },
        }),
      (err) => {
        assert.equal(err.status, 400)
        assert.equal(err.message, PASSWORD_TOO_LONG_MESSAGE)
        return true
      },
    )
    assert.equal(bcryptCalls.hash.length, 0)
    assert.equal(storeCalls, 0)
  })

  it('mot de passe 72 octets valide atteint le store (hash appelé)', async () => {
    const pwd = 'a'.repeat(72)
    let consumed = null
    await resetPasswordWithToken('valid-reset-token', pwd, {
      now: () => 1_000_000,
      store: {
        async findUserByEmail() {
          return null
        },
        async saveResetTokenHash() {},
        async clearResetTokenHashIfMatch() {
          return false
        },
        async findUserByResetTokenHash() {
          return {
            id: USER_ID,
            reset_token_expires: new Date(2_000_000).toISOString(),
          }
        },
        async consumeResetToken(userId, hash, tokenHash, nowMs) {
          consumed = { userId, hash, tokenHash, nowMs }
          return true
        },
      },
    })
    assert.ok(consumed)
    assert.equal(bcryptCalls.hash.length, 1)
    assert.equal(bcryptCalls.hash[0].password, pwd)
  })
})

describe('F-03 — équipe (create / update password)', () => {
  it('createTeamMember : mot de passe trop long → 400, sans bcrypt', async () => {
    let sqlCalls = 0
    setTeamSqlFactoryForTests(() => {
      function sql() {
        sqlCalls += 1
        return Promise.resolve([])
      }
      return sql
    })
    await assert.rejects(
      () =>
        createTeamMember(PHARMACY_ID, STAFF_ID, {
          email: 'staff@pharma.local',
          nom: 'Staff',
          role: 'staff',
          password: 'b'.repeat(73),
        }),
      (err) => {
        assert.equal(err.status, 400)
        assert.equal(err.message, PASSWORD_TOO_LONG_MESSAGE)
        return true
      },
    )
    assert.equal(bcryptCalls.hash.length, 0)
    assert.equal(sqlCalls, 0)
  })

  it('updateTeamMember : mot de passe trop long → 400, sans bcrypt', async () => {
    let sqlCalls = 0
    setTeamSqlFactoryForTests(() => {
      function sql() {
        sqlCalls += 1
        return Promise.resolve([
          {
            id: STAFF_ID,
            email: 'staff@pharma.local',
            nom: 'Staff',
            role: 'staff',
            is_active: true,
            pharmacy_id: PHARMACY_ID,
            session_version: 0,
            password_hash: 'x',
            created_at: new Date(),
          },
        ])
      }
      return sql
    })
    await assert.rejects(
      () =>
        updateTeamMember(PHARMACY_ID, ADMIN_ID, STAFF_ID, {
          password: 'c'.repeat(73),
        }),
      (err) => {
        assert.equal(err.status, 400)
        assert.equal(err.message, PASSWORD_TOO_LONG_MESSAGE)
        return true
      },
    )
    assert.equal(bcryptCalls.hash.length, 0)
    // findTeamMemberRow peut être appelé après la validation password —
    // la validation doit survenir AVANT hash ; idéalement aussi avant lecture.
    // assertPassword est avant findTeamMemberRow dans le code actuel.
    assert.equal(sqlCalls, 0)
  })

  it('updateTeamMember : mot de passe objet → 400 type', async () => {
    await assert.rejects(
      () =>
        updateTeamMember(PHARMACY_ID, ADMIN_ID, STAFF_ID, {
          password: /** @type {any} */ (['secret']),
        }),
      (err) => {
        assert.equal(err.status, 400)
        assert.equal(err.message, PASSWORD_TYPE_INVALID_MESSAGE)
        return true
      },
    )
    assert.equal(bcryptCalls.hash.length, 0)
  })
})

describe('F-03 — inventaire source (aucun bcrypt direct hors wrapper)', () => {
  it('auth.js et team.js n’appellent plus bcrypt.hash/compare directement', async () => {
    const { readFileSync } = await import('node:fs')
    const { dirname, join } = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const dir = dirname(fileURLToPath(import.meta.url))
    const authSrc = readFileSync(join(dir, 'auth.js'), 'utf8')
    const teamSrc = readFileSync(join(dir, 'team.js'), 'utf8')
    assert.doesNotMatch(authSrc, /bcrypt\.(hash|compare)\s*\(/)
    assert.doesNotMatch(teamSrc, /bcrypt\.(hash|compare)\s*\(/)
    assert.match(authSrc, /hashPasswordWithBcrypt|comparePasswordWithBcrypt/)
    assert.match(teamSrc, /hashPasswordWithBcrypt/)
    assert.match(
      readFileSync(join(dir, 'passwordLimit.js'), 'utf8'),
      /bcryptHashImpl|bcryptCompareImpl/,
    )
  })
})
