/**
 * PARTIAL-02 — longueur max des noms (pharmacie / membre).
 */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import {
  NAME_MAX_LENGTH,
  parseRequiredName,
  registerPharmacy,
  setAuthSqlFactoryForTests,
} from './auth.js'
import {
  setPasswordBcryptForTests,
} from './passwordLimit.js'
import {
  createTeamMember,
  setTeamSqlFactoryForTests,
  updateTeamMember,
} from './team.js'

const VALID_SIRET = '73282932000074'
const PHARMACY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ACTOR_ID = '11111111-1111-4111-8111-111111111111'
const TARGET_ID = '22222222-2222-4222-8222-222222222222'
const PASSWORD = 'password-ok-8'
const VALID_EMAIL = 'member@example.com'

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
  if (ORIGINAL_ENV.ADMIN_EMAIL === undefined) delete process.env.ADMIN_EMAIL
  else process.env.ADMIN_EMAIL = ORIGINAL_ENV.ADMIN_EMAIL
  if (ORIGINAL_ENV.ADMIN_USER_ID === undefined) delete process.env.ADMIN_USER_ID
  else process.env.ADMIN_USER_ID = ORIGINAL_ENV.ADMIN_USER_ID
})

/**
 * @returns {{
 *   sqlCalls: number,
 *   hashCalls: number,
 *   lastNom: string | null,
 *   findCalls: number,
 *   updateCalls: number,
 * }}
 */
function mockRegisterSql() {
  const state = {
    sqlCalls: 0,
    hashCalls: 0,
    lastNom: /** @type {string | null} */ (null),
    findCalls: 0,
    updateCalls: 0,
  }
  setAuthSqlFactoryForTests(() => {
    function sql(strings, ...values) {
      state.sqlCalls += 1
      const text = String.raw({ raw: strings }, ...values.map(() => '?'))
      if (text.includes('pharmacy_register(')) {
        state.lastNom = String(values[0] ?? '')
        return Promise.resolve([
          {
            id: ACTOR_ID,
            email: String(values[1] ?? ''),
            nom: null,
            role: 'admin',
            pharmacy_id: PHARMACY_ID,
            session_version: 0,
            pharmacy_nom: state.lastNom,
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
 * @returns {{
 *   sqlCalls: number,
 *   hashCalls: number,
 *   lastNom: string | null,
 *   findCalls: number,
 *   updateCalls: number,
 *   createCalls: number,
 *   lastHasNomUpdate: boolean | null,
 * }}
 */
function mockTeamSql() {
  const state = {
    sqlCalls: 0,
    hashCalls: 0,
    lastNom: /** @type {string | null} */ (null),
    findCalls: 0,
    updateCalls: 0,
    createCalls: 0,
    lastHasNomUpdate: /** @type {boolean | null} */ (null),
  }
  setTeamSqlFactoryForTests(() => {
    function sql(strings, ...values) {
      state.sqlCalls += 1
      const text = String.raw({ raw: strings }, ...values.map(() => '?'))
      if (text.includes('team_member_create(')) {
        state.createCalls += 1
        state.lastNom = String(values[3] ?? '')
        return Promise.resolve([
          {
            id: TARGET_ID,
            email: String(values[2] ?? ''),
            nom: state.lastNom,
            role: 'staff',
            is_active: true,
            created_at: new Date().toISOString(),
          },
        ])
      }
      if (text.includes('team_member_find(')) {
        state.findCalls += 1
        return Promise.resolve([
          {
            id: TARGET_ID,
            email: VALID_EMAIL,
            nom: 'Avant',
            role: 'staff',
            is_active: true,
            session_version: 0,
            created_at: new Date().toISOString(),
          },
        ])
      }
      if (text.includes('team_member_update(')) {
        state.updateCalls += 1
        // args: pharmacy, actor, target, hasNom, nom, ...
        state.lastHasNomUpdate = Boolean(values[3])
        state.lastNom = values[4] == null ? null : String(values[4])
        return Promise.resolve([
          {
            id: TARGET_ID,
            email: VALID_EMAIL,
            nom: state.lastHasNomUpdate ? state.lastNom : 'Avant',
            role: values[6] == null ? 'staff' : String(values[6]),
            is_active: true,
            session_version: 0,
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

const invalidNameCases = [
  ['undefined', undefined],
  ['vide', ''],
  ['espaces', '   '],
  ['101 caractères', 'a'.repeat(NAME_MAX_LENGTH + 1)],
  ['nombre', 42],
  ['booléen', true],
  ['tableau', ['Alice']],
  ['objet', { toString: () => 'Bob' }],
  ['null', null],
]

describe('PARTIAL-02 — parseRequiredName (helper)', () => {
  it('accepte et trim une chaîne valide', () => {
    assert.equal(parseRequiredName('  Alice  '), 'Alice')
  })

  it(`accepte exactement ${NAME_MAX_LENGTH} caractères`, () => {
    const nom = 'a'.repeat(NAME_MAX_LENGTH)
    assert.equal(parseRequiredName(nom), nom)
  })

  it('refuse non-string / vide / trop long sans coercition', () => {
    for (const [, value] of invalidNameCases) {
      assert.throws(
        () => parseRequiredName(/** @type {any} */ (value)),
        (err) => err.status === 400,
      )
    }
  })
})

describe('PARTIAL-02 — registerPharmacy nom', () => {
  it('nom valide → trim transmis au SQL, bcrypt appelé', async () => {
    const state = mockRegisterSql()
    const user = await registerPharmacy({
      nom: '  Pharmacie Centrale  ',
      email: 'admin@example.com',
      password: PASSWORD,
      siret: VALID_SIRET,
    })
    assert.equal(state.lastNom, 'Pharmacie Centrale')
    assert.equal(user.pharmacy.nom, 'Pharmacie Centrale')
    assert.equal(state.sqlCalls, 1)
    assert.equal(state.hashCalls, 1)
  })

  for (const [label, nom] of invalidNameCases) {
    it(`rejette ${label} → 400, sans bcrypt ni SQL`, async () => {
      const state = mockRegisterSql()
      await assert.rejects(
        () =>
          registerPharmacy({
            nom: /** @type {any} */ (nom),
            email: 'admin@example.com',
            password: PASSWORD,
            siret: VALID_SIRET,
          }),
        (err) => {
          assert.equal(err.status, 400)
          assert.match(String(err.message), /nom/i)
          return true
        },
      )
      assert.equal(state.sqlCalls, 0)
      assert.equal(state.hashCalls, 0)
    })
  }
})

describe('PARTIAL-02 — createTeamMember nom', () => {
  it('nom valide → trim transmis au SQL, bcrypt appelé', async () => {
    const state = mockTeamSql()
    const result = await createTeamMember(PHARMACY_ID, ACTOR_ID, {
      email: VALID_EMAIL,
      nom: '  Alice Dupont  ',
      role: 'staff',
      password: PASSWORD,
    })
    assert.equal(state.lastNom, 'Alice Dupont')
    assert.equal(result.user.nom, 'Alice Dupont')
    assert.equal(state.createCalls, 1)
    assert.equal(state.sqlCalls, 1)
    assert.equal(state.hashCalls, 1)
  })

  for (const [label, nom] of invalidNameCases) {
    it(`rejette ${label} → 400, sans bcrypt ni SQL`, async () => {
      const state = mockTeamSql()
      await assert.rejects(
        () =>
          createTeamMember(PHARMACY_ID, ACTOR_ID, {
            email: VALID_EMAIL,
            nom: /** @type {any} */ (nom),
            role: 'staff',
            password: PASSWORD,
          }),
        (err) => {
          assert.equal(err.status, 400)
          assert.match(String(err.message), /nom/i)
          return true
        },
      )
      assert.equal(state.sqlCalls, 0)
      assert.equal(state.hashCalls, 0)
      assert.equal(state.createCalls, 0)
    })
  }
})

describe('PARTIAL-02 — updateTeamMember nom', () => {
  it('nom absent → pas de changement de nom (profil rôle seul)', async () => {
    const state = mockTeamSql()
    const user = await updateTeamMember(PHARMACY_ID, ACTOR_ID, TARGET_ID, {
      role: 'admin',
    })
    assert.equal(state.findCalls, 1)
    assert.equal(state.updateCalls, 1)
    assert.equal(state.lastHasNomUpdate, false)
    assert.equal(state.lastNom, null)
    assert.equal(user.nom, 'Avant')
    assert.equal(state.hashCalls, 0)
  })

  it('nom valide → trim transmis, après find', async () => {
    const state = mockTeamSql()
    const user = await updateTeamMember(PHARMACY_ID, ACTOR_ID, TARGET_ID, {
      nom: '  Bob Martin  ',
    })
    assert.equal(state.findCalls, 1)
    assert.equal(state.updateCalls, 1)
    assert.equal(state.lastNom, 'Bob Martin')
    assert.equal(user.nom, 'Bob Martin')
    assert.equal(state.hashCalls, 0)
  })

  it('nom: null → 400 avant findTeamMemberRow / SQL', async () => {
    const state = mockTeamSql()
    await assert.rejects(
      () =>
        updateTeamMember(PHARMACY_ID, ACTOR_ID, TARGET_ID, {
          nom: /** @type {any} */ (null),
        }),
      (err) => {
        assert.equal(err.status, 400)
        assert.match(String(err.message), /nom/i)
        return true
      },
    )
    assert.equal(state.sqlCalls, 0)
    assert.equal(state.findCalls, 0)
    assert.equal(state.updateCalls, 0)
    assert.equal(state.hashCalls, 0)
  })

  for (const [label, nom] of invalidNameCases) {
    // `undefined` = propriété absente (comportement historique, test dédié).
    // `null` couvert explicitement ci-dessus.
    if (nom === null || nom === undefined) continue
    it(`rejette ${label} → 400, sans find ni SQL ni bcrypt`, async () => {
      const state = mockTeamSql()
      await assert.rejects(
        () =>
          updateTeamMember(PHARMACY_ID, ACTOR_ID, TARGET_ID, {
            nom: /** @type {any} */ (nom),
          }),
        (err) => {
          assert.equal(err.status, 400)
          assert.match(String(err.message), /nom/i)
          return true
        },
      )
      assert.equal(state.sqlCalls, 0)
      assert.equal(state.findCalls, 0)
      assert.equal(state.updateCalls, 0)
      assert.equal(state.hashCalls, 0)
    })
  }
})
