/**
 * FAIL-02 — parseRequiredEmail + registerPharmacy / createTeamMember.
 */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import {
  EMAIL_MAX_LENGTH,
  parseRequiredEmail,
  registerPharmacy,
  setAuthSqlFactoryForTests,
} from './auth.js'
import {
  setPasswordBcryptForTests,
} from './passwordLimit.js'
import {
  createTeamMember,
  setTeamSqlFactoryForTests,
} from './team.js'

const VALID_SIRET = '73282932000074'
const PHARMACY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ACTOR_ID = '11111111-1111-4111-8111-111111111111'
const PASSWORD = 'password-ok-8'

const ORIGINAL_ENV = {
  ADMIN_EMAIL: process.env.ADMIN_EMAIL,
  ADMIN_USER_ID: process.env.ADMIN_USER_ID,
}

beforeEach(() => {
  process.env.ADMIN_EMAIL = 'platform-admin@expiry.local'
  delete process.env.ADMIN_USER_ID
  setAuthSqlFactoryForTests(null)
  setTeamSqlFactoryForTests(null)
  setPasswordBcryptForTests(null)
})

afterEach(() => {
  setAuthSqlFactoryForTests(null)
  setTeamSqlFactoryForTests(null)
  setPasswordBcryptForTests(null)
  if (ORIGINAL_ENV.ADMIN_EMAIL === undefined) {
    delete process.env.ADMIN_EMAIL
  } else {
    process.env.ADMIN_EMAIL = ORIGINAL_ENV.ADMIN_EMAIL
  }
  if (ORIGINAL_ENV.ADMIN_USER_ID === undefined) {
    delete process.env.ADMIN_USER_ID
  } else {
    process.env.ADMIN_USER_ID = ORIGINAL_ENV.ADMIN_USER_ID
  }
})

/**
 * @returns {{ sqlCalls: number, hashCalls: number, lastEmail: string | null }}
 */
function mockRegisterSql() {
  const state = { sqlCalls: 0, hashCalls: 0, lastEmail: /** @type {string | null} */ (null) }
  setAuthSqlFactoryForTests(() => {
    function sql(strings, ...values) {
      state.sqlCalls += 1
      const text = String.raw({ raw: strings }, ...values.map(() => '?'))
      if (text.includes('pharmacy_register(')) {
        state.lastEmail = String(values[1] ?? '')
        return Promise.resolve([
          {
            id: ACTOR_ID,
            email: state.lastEmail,
            nom: 'Admin',
            role: 'admin',
            pharmacy_id: PHARMACY_ID,
            session_version: 0,
            pharmacy_nom: 'Pharmacie Test',
            pharmacy_code_client: 'TEST',
            pharmacy_siret: VALID_SIRET,
            pharmacy_status: 'TRIAL',
            pharmacy_trial_ends_at: new Date().toISOString(),
          },
        ])
      }
      return Promise.resolve([])
    }
    return sql
  })
  setPasswordBcryptForTests({
    hash: async () => {
      state.hashCalls += 1
      return 'hash-ok'
    },
    compare: async () => false,
  })
  return state
}

/**
 * @returns {{ sqlCalls: number, hashCalls: number, lastEmail: string | null }}
 */
function mockTeamSql() {
  const state = { sqlCalls: 0, hashCalls: 0, lastEmail: /** @type {string | null} */ (null) }
  setTeamSqlFactoryForTests(() => {
    function sql(strings, ...values) {
      state.sqlCalls += 1
      const text = String.raw({ raw: strings }, ...values.map(() => '?'))
      if (text.includes('team_member_create(')) {
        state.lastEmail = String(values[2] ?? '')
        return Promise.resolve([
          {
            id: '33333333-3333-4333-8333-333333333333',
            email: state.lastEmail,
            nom: 'Staff',
            role: 'staff',
            is_active: true,
            created_at: new Date().toISOString(),
          },
        ])
      }
      return Promise.resolve([])
    }
    return sql
  })
  setPasswordBcryptForTests({
    hash: async () => {
      state.hashCalls += 1
      return 'hash-ok'
    },
    compare: async () => false,
  })
  return state
}

describe('FAIL-02 — parseRequiredEmail', () => {
  it('accepte et normalise majuscules / espaces périphériques', () => {
    assert.equal(
      parseRequiredEmail('  Pharma@Example.COM '),
      'pharma@example.com',
    )
  })

  it('refuse vide, malformé, trop long, non-string', () => {
    assert.throws(() => parseRequiredEmail(''), (err) => err.status === 400)
    assert.throws(() => parseRequiredEmail('   '), (err) => err.status === 400)
    assert.throws(
      () => parseRequiredEmail('pasunemail'),
      (err) => err.status === 400,
    )
    const tooLong = `${'a'.repeat(EMAIL_MAX_LENGTH)}@x.co`
    assert.ok(tooLong.length > EMAIL_MAX_LENGTH)
    assert.throws(
      () => parseRequiredEmail(tooLong),
      (err) => err.status === 400,
    )
    assert.throws(
      () => parseRequiredEmail(/** @type {any} */ (1)),
      (err) => err.status === 400,
    )
    assert.throws(
      () => parseRequiredEmail(/** @type {any} */ (['a@b.c'])),
      (err) => err.status === 400,
    )
    assert.throws(
      () => parseRequiredEmail(/** @type {any} */ ({ email: 'a@b.c' })),
      (err) => err.status === 400,
    )
    assert.throws(
      () => parseRequiredEmail(/** @type {any} */ (null)),
      (err) => err.status === 400,
    )
  })
})

describe('FAIL-02 — registerPharmacy email', () => {
  it('email valide avec majuscules / espaces → accepté et normalisé', async () => {
    const state = mockRegisterSql()
    const user = await registerPharmacy({
      nom: 'Pharmacie Test',
      email: '  New.User@Example.COM ',
      password: PASSWORD,
      siret: VALID_SIRET,
    })
    assert.equal(user.email, 'new.user@example.com')
    assert.equal(state.lastEmail, 'new.user@example.com')
    assert.ok(state.sqlCalls >= 1)
    assert.equal(state.hashCalls, 1)
  })

  it('email vide → 400, sans SQL ni bcrypt', async () => {
    const state = mockRegisterSql()
    await assert.rejects(
      () =>
        registerPharmacy({
          nom: 'Pharmacie Test',
          email: '',
          password: PASSWORD,
          siret: VALID_SIRET,
        }),
      (err) => {
        assert.equal(err.status, 400)
        return true
      },
    )
    assert.equal(state.sqlCalls, 0)
    assert.equal(state.hashCalls, 0)
  })

  it('email malformé → 400, sans SQL ni bcrypt', async () => {
    const state = mockRegisterSql()
    await assert.rejects(
      () =>
        registerPharmacy({
          nom: 'Pharmacie Test',
          email: 'user@localhost',
          password: PASSWORD,
          siret: VALID_SIRET,
        }),
      (err) => {
        assert.equal(err.status, 400)
        assert.match(String(err.message), /invalide/i)
        return true
      },
    )
    assert.equal(state.sqlCalls, 0)
    assert.equal(state.hashCalls, 0)
  })

  it('email > 254 caractères → 400, sans SQL ni bcrypt', async () => {
    const state = mockRegisterSql()
    const tooLong = `${'a'.repeat(EMAIL_MAX_LENGTH)}@x.co`
    await assert.rejects(
      () =>
        registerPharmacy({
          nom: 'Pharmacie Test',
          email: tooLong,
          password: PASSWORD,
          siret: VALID_SIRET,
        }),
      (err) => {
        assert.equal(err.status, 400)
        return true
      },
    )
    assert.equal(state.sqlCalls, 0)
    assert.equal(state.hashCalls, 0)
  })

  it('nombre → 400, sans SQL ni bcrypt', async () => {
    const state = mockRegisterSql()
    await assert.rejects(
      () =>
        registerPharmacy({
          nom: 'Pharmacie Test',
          email: /** @type {any} */ (42),
          password: PASSWORD,
          siret: VALID_SIRET,
        }),
      (err) => {
        assert.equal(err.status, 400)
        return true
      },
    )
    assert.equal(state.sqlCalls, 0)
    assert.equal(state.hashCalls, 0)
  })

  it('tableau → 400, sans SQL ni bcrypt', async () => {
    const state = mockRegisterSql()
    await assert.rejects(
      () =>
        registerPharmacy({
          nom: 'Pharmacie Test',
          email: /** @type {any} */ (['ok@example.com']),
          password: PASSWORD,
          siret: VALID_SIRET,
        }),
      (err) => {
        assert.equal(err.status, 400)
        return true
      },
    )
    assert.equal(state.sqlCalls, 0)
    assert.equal(state.hashCalls, 0)
  })

  it('objet → 400, sans SQL ni bcrypt', async () => {
    const state = mockRegisterSql()
    await assert.rejects(
      () =>
        registerPharmacy({
          nom: 'Pharmacie Test',
          email: /** @type {any} */ ({ toString: () => 'ok@example.com' }),
          password: PASSWORD,
          siret: VALID_SIRET,
        }),
      (err) => {
        assert.equal(err.status, 400)
        return true
      },
    )
    assert.equal(state.sqlCalls, 0)
    assert.equal(state.hashCalls, 0)
  })

  it('null → 400, sans SQL ni bcrypt', async () => {
    const state = mockRegisterSql()
    await assert.rejects(
      () =>
        registerPharmacy({
          nom: 'Pharmacie Test',
          email: /** @type {any} */ (null),
          password: PASSWORD,
          siret: VALID_SIRET,
        }),
      (err) => {
        assert.equal(err.status, 400)
        return true
      },
    )
    assert.equal(state.sqlCalls, 0)
    assert.equal(state.hashCalls, 0)
  })
})

describe('FAIL-02 — createTeamMember email', () => {
  it('email valide avec majuscules / espaces → accepté et normalisé', async () => {
    const state = mockTeamSql()
    const result = await createTeamMember(PHARMACY_ID, ACTOR_ID, {
      email: '  Staff.User@Example.ORG ',
      nom: 'Staff',
      role: 'staff',
      password: PASSWORD,
    })
    assert.equal(result.user.email, 'staff.user@example.org')
    assert.equal(state.lastEmail, 'staff.user@example.org')
    assert.ok(state.sqlCalls >= 1)
    assert.equal(state.hashCalls, 1)
  })

  it('email vide → 400, sans SQL ni bcrypt', async () => {
    const state = mockTeamSql()
    await assert.rejects(
      () =>
        createTeamMember(PHARMACY_ID, ACTOR_ID, {
          email: '',
          nom: 'Staff',
          role: 'staff',
          password: PASSWORD,
        }),
      (err) => {
        assert.equal(err.status, 400)
        return true
      },
    )
    assert.equal(state.sqlCalls, 0)
    assert.equal(state.hashCalls, 0)
  })

  it('email malformé → 400, sans SQL ni bcrypt', async () => {
    const state = mockTeamSql()
    await assert.rejects(
      () =>
        createTeamMember(PHARMACY_ID, ACTOR_ID, {
          email: 'not-an-email',
          nom: 'Staff',
          role: 'staff',
          password: PASSWORD,
        }),
      (err) => {
        assert.equal(err.status, 400)
        assert.match(String(err.message), /invalide/i)
        return true
      },
    )
    assert.equal(state.sqlCalls, 0)
    assert.equal(state.hashCalls, 0)
  })

  it('email > 254 caractères → 400, sans SQL ni bcrypt', async () => {
    const state = mockTeamSql()
    const tooLong = `${'b'.repeat(EMAIL_MAX_LENGTH)}@y.co`
    await assert.rejects(
      () =>
        createTeamMember(PHARMACY_ID, ACTOR_ID, {
          email: tooLong,
          nom: 'Staff',
          role: 'staff',
          password: PASSWORD,
        }),
      (err) => {
        assert.equal(err.status, 400)
        return true
      },
    )
    assert.equal(state.sqlCalls, 0)
    assert.equal(state.hashCalls, 0)
  })

  it('nombre → 400, sans SQL ni bcrypt', async () => {
    const state = mockTeamSql()
    await assert.rejects(
      () =>
        createTeamMember(PHARMACY_ID, ACTOR_ID, {
          email: /** @type {any} */ (7),
          nom: 'Staff',
          role: 'staff',
          password: PASSWORD,
        }),
      (err) => {
        assert.equal(err.status, 400)
        return true
      },
    )
    assert.equal(state.sqlCalls, 0)
    assert.equal(state.hashCalls, 0)
  })

  it('tableau → 400, sans SQL ni bcrypt', async () => {
    const state = mockTeamSql()
    await assert.rejects(
      () =>
        createTeamMember(PHARMACY_ID, ACTOR_ID, {
          email: /** @type {any} */ (['ok@example.com']),
          nom: 'Staff',
          role: 'staff',
          password: PASSWORD,
        }),
      (err) => {
        assert.equal(err.status, 400)
        return true
      },
    )
    assert.equal(state.sqlCalls, 0)
    assert.equal(state.hashCalls, 0)
  })

  it('objet → 400, sans SQL ni bcrypt', async () => {
    const state = mockTeamSql()
    await assert.rejects(
      () =>
        createTeamMember(PHARMACY_ID, ACTOR_ID, {
          email: /** @type {any} */ ({ email: 'ok@example.com' }),
          nom: 'Staff',
          role: 'staff',
          password: PASSWORD,
        }),
      (err) => {
        assert.equal(err.status, 400)
        return true
      },
    )
    assert.equal(state.sqlCalls, 0)
    assert.equal(state.hashCalls, 0)
  })

  it('null → 400, sans SQL ni bcrypt', async () => {
    const state = mockTeamSql()
    await assert.rejects(
      () =>
        createTeamMember(PHARMACY_ID, ACTOR_ID, {
          email: /** @type {any} */ (null),
          nom: 'Staff',
          role: 'staff',
          password: PASSWORD,
        }),
      (err) => {
        assert.equal(err.status, 400)
        return true
      },
    )
    assert.equal(state.sqlCalls, 0)
    assert.equal(state.hashCalls, 0)
  })
})
