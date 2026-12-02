/**
 * Réservation ADMIN_EMAIL — inscription et création d’équipe.
 */
import assert from 'node:assert/strict'
import { describe, it, beforeEach, after, afterEach } from 'node:test'
import {
  registerPharmacy,
  setAuthSqlFactoryForTests,
} from './auth.js'
import {
  createTeamMember,
  setTeamSqlFactoryForTests,
} from './team.js'
import {
  setPasswordBcryptForTests,
} from './passwordLimit.js'

const PHARMACY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ACTOR_ID = '11111111-1111-4111-8111-111111111111'
const VALID_SIRET = '73282932000074'

const ORIGINAL = {
  ADMIN_EMAIL: process.env.ADMIN_EMAIL,
  ADMIN_USER_ID: process.env.ADMIN_USER_ID,
}

function restoreEnv() {
  for (const [key, value] of Object.entries(ORIGINAL)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

beforeEach(() => {
  delete process.env.ADMIN_EMAIL
  delete process.env.ADMIN_USER_ID
  setAuthSqlFactoryForTests(null)
  setTeamSqlFactoryForTests(null)
  setPasswordBcryptForTests(null)
})

afterEach(() => {
  setAuthSqlFactoryForTests(null)
  setTeamSqlFactoryForTests(null)
  setPasswordBcryptForTests(null)
})

after(() => {
  restoreEnv()
})

describe('registerPharmacy — ADMIN_EMAIL réservé', () => {
  it('refuse ADMIN_EMAIL exact → 409, sans bcrypt ni SQL', async () => {
    process.env.ADMIN_EMAIL = 'admin@expiry.local'
    let sqlCalls = 0
    let hashCalls = 0
    setAuthSqlFactoryForTests(() => {
      function sql() {
        sqlCalls += 1
        return Promise.resolve([])
      }
      return sql
    })
    setPasswordBcryptForTests({
      hash: async () => {
        hashCalls += 1
        return 'hash'
      },
      compare: async () => false,
    })

    await assert.rejects(
      () =>
        registerPharmacy({
          nom: 'Pharmacie Test',
          email: 'admin@expiry.local',
          password: 'password-ok-8',
          siret: VALID_SIRET,
        }),
      (err) => {
        assert.equal(err.status, 409)
        assert.equal(err.message, 'Cet email est déjà utilisé')
        return true
      },
    )
    assert.equal(sqlCalls, 0)
    assert.equal(hashCalls, 0)
  })

  it('refuse casse / espaces → 409, sans SQL', async () => {
    process.env.ADMIN_EMAIL = 'Admin@Expiry.local'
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
          email: ' ADMIN@expiry.local ',
          password: 'password-ok-8',
          siret: VALID_SIRET,
        }),
      (err) => {
        assert.equal(err.status, 409)
        assert.equal(err.message, 'Cet email est déjà utilisé')
        return true
      },
    )
    assert.equal(sqlCalls, 0)
  })

  it('inscription ordinaire : garde-fou passé (SQL appelé)', async () => {
    process.env.ADMIN_EMAIL = 'admin@expiry.local'
    let sqlCalls = 0
    setAuthSqlFactoryForTests(() => {
      function sql(strings, ...values) {
        sqlCalls += 1
        const text = String.raw({ raw: strings }, ...values.map(() => '?'))
        if (text.includes('pharmacy_register(')) {
          return Promise.resolve([
            {
              id: ACTOR_ID,
              email: 'other@expiry.local',
              nom: 'Test',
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
      hash: async () => 'hash-ok',
      compare: async () => false,
    })

    const user = await registerPharmacy({
      nom: 'Pharmacie Test',
      email: 'other@expiry.local',
      password: 'password-ok-8',
      siret: VALID_SIRET,
    })
    assert.equal(user.email, 'other@expiry.local')
    assert.ok(sqlCalls >= 1)
  })

  it('sans ADMIN_EMAIL : pas de 409 réservé', async () => {
    let sqlCalls = 0
    setAuthSqlFactoryForTests(() => {
      function sql(strings, ...values) {
        sqlCalls += 1
        const text = String.raw({ raw: strings }, ...values.map(() => '?'))
        if (text.includes('pharmacy_register(')) {
          return Promise.resolve([
            {
              id: ACTOR_ID,
              email: 'anyone@expiry.local',
              nom: 'Test',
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
      hash: async () => 'hash-ok',
      compare: async () => false,
    })

    const user = await registerPharmacy({
      nom: 'Pharmacie Test',
      email: 'anyone@expiry.local',
      password: 'password-ok-8',
      siret: VALID_SIRET,
    })
    assert.equal(user.email, 'anyone@expiry.local')
    assert.ok(sqlCalls >= 1)
  })
})

describe('createTeamMember — ADMIN_EMAIL réservé', () => {
  it('refuse ADMIN_EMAIL → 409, sans bcrypt ni SQL', async () => {
    process.env.ADMIN_EMAIL = 'admin@expiry.local'
    let sqlCalls = 0
    let hashCalls = 0
    setTeamSqlFactoryForTests(() => {
      function sql() {
        sqlCalls += 1
        return Promise.resolve([])
      }
      return sql
    })
    setPasswordBcryptForTests({
      hash: async () => {
        hashCalls += 1
        return 'hash'
      },
      compare: async () => false,
    })

    await assert.rejects(
      () =>
        createTeamMember(PHARMACY_ID, ACTOR_ID, {
          email: 'admin@expiry.local',
          nom: 'Intrus',
          role: 'staff',
          password: 'password-ok-8',
        }),
      (err) => {
        assert.equal(err.status, 409)
        assert.equal(err.message, 'Cet email est déjà utilisé')
        return true
      },
    )
    assert.equal(sqlCalls, 0)
    assert.equal(hashCalls, 0)
  })

  it('refuse casse différente → 409, sans SQL', async () => {
    process.env.ADMIN_EMAIL = 'Admin@Expiry.local'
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
        createTeamMember(PHARMACY_ID, ACTOR_ID, {
          email: 'ADMIN@expiry.local',
          nom: 'Intrus',
          role: 'staff',
          password: 'password-ok-8',
        }),
      (err) => {
        assert.equal(err.status, 409)
        assert.equal(err.message, 'Cet email est déjà utilisé')
        return true
      },
    )
    assert.equal(sqlCalls, 0)
  })

  it('création ordinaire : garde-fou passé (SQL appelé)', async () => {
    process.env.ADMIN_EMAIL = 'admin@expiry.local'
    let sqlCalls = 0
    setTeamSqlFactoryForTests(() => {
      function sql(strings, ...values) {
        sqlCalls += 1
        const text = String.raw({ raw: strings }, ...values.map(() => '?'))
        if (text.includes('team_member_create(')) {
          return Promise.resolve([
            {
              id: '33333333-3333-4333-8333-333333333333',
              email: 'staff@expiry.local',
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
      hash: async () => 'hash-ok',
      compare: async () => false,
    })

    const result = await createTeamMember(PHARMACY_ID, ACTOR_ID, {
      email: 'staff@expiry.local',
      nom: 'Staff',
      role: 'staff',
      password: 'password-ok-8',
    })
    assert.equal(result.user.email, 'staff@expiry.local')
    assert.ok(sqlCalls >= 1)
  })
})
