/**
 * Soft-disable équipe : is_active, session_version, isolation, concurrence.
 * Mocks M017 DEFINER — ne prouvent pas le comportement PostgreSQL réel.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, afterEach, beforeEach, describe, it } from 'node:test'
import { AuthError } from './auth.js'
import {
  deleteTeamMember,
  setTeamMemberActive,
  setTeamSqlFactoryForTests,
  updateTeamMember,
} from './team.js'

const PHARMACY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PHARMACY_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ADMIN_1 = '11111111-1111-4111-8111-111111111111'
const ADMIN_2 = '22222222-2222-4222-8222-222222222222'
const STAFF_1 = '33333333-3333-4333-8333-333333333333'
const OTHER_PHARMA_USER = '44444444-4444-4444-8444-444444444444'

const ORIGINAL_ENV = {
  ADMIN_EMAIL: process.env.ADMIN_EMAIL,
  ADMIN_USER_ID: process.env.ADMIN_USER_ID,
}

const teamSrc = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'team.js'),
  'utf8',
)

function restoreEnv() {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

/**
 * @param {{
 *   id: string,
 *   email: string,
 *   pharmacy_id: string,
 *   role?: string,
 *   nom?: string,
 *   is_active?: boolean,
 *   session_version?: number,
 *   password_hash?: string,
 * }} input
 */
function makeUser(input) {
  return {
    id: input.id,
    email: input.email,
    pharmacy_id: input.pharmacy_id,
    role: input.role ?? 'staff',
    nom: input.nom ?? 'Member',
    is_active: input.is_active ?? true,
    session_version: input.session_version ?? 0,
    password_hash: input.password_hash ?? 'hash',
    created_at: new Date('2024-01-01T00:00:00.000Z'),
  }
}

/**
 * @param {string} token
 * @param {string} code
 */
function pgError(token, code) {
  const err = new Error(token)
  err.code = code
  return err
}

/**
 * Mock Neon tagged-template pour appels `public.team_member_*` (M017).
 * @param {Map<string, ReturnType<typeof makeUser>>} users
 */
function createDefinerTeamSql(users) {
  let chain = Promise.resolve()

  /**
   * @param {() => unknown | Promise<unknown>} fn
   */
  function exclusive(fn) {
    const run = chain.then(fn, fn)
    chain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /**
   * @param {string} pharmacyId
   */
  function activeAdminCount(pharmacyId) {
    return [...users.values()].filter(
      (u) =>
        u.pharmacy_id === pharmacyId &&
        u.role === 'admin' &&
        u.is_active === true,
    ).length
  }

  /**
   * @param {string} pharmacyId
   */
  function allAdminCount(pharmacyId) {
    return [...users.values()].filter(
      (u) => u.pharmacy_id === pharmacyId && u.role === 'admin',
    ).length
  }

  /**
   * @param {ReturnType<typeof makeUser>} u
   */
  function publicRow(u) {
    return {
      id: u.id,
      email: u.email,
      nom: u.nom,
      role: u.role,
      is_active: u.is_active,
      created_at: u.created_at,
    }
  }

  /**
   * @param {ReturnType<typeof makeUser>} u
   */
  function internalRow(u) {
    return {
      ...publicRow(u),
      session_version: u.session_version,
    }
  }

  /**
   * @param {TemplateStringsArray} strings
   * @param {...unknown} values
   */
  function sql(strings, ...values) {
    const text = strings.join(' ')
    return exclusive(() => execute(text, values))
  }

  /**
   * @param {string} text
   * @param {unknown[]} values
   */
  function execute(text, values) {
    const normalized = text.replace(/\s+/g, ' ')

    if (normalized.includes('team_member_find(')) {
      const pharmacyId = String(values[0])
      const targetId = String(values[1])
      const target = users.get(targetId)
      if (!target || target.pharmacy_id !== pharmacyId) return []
      return [internalRow(target)]
    }

    if (normalized.includes('team_member_list(')) {
      const pharmacyId = String(values[0])
      return [...users.values()]
        .filter((u) => u.pharmacy_id === pharmacyId)
        .sort((a, b) => {
          const ra = a.role === 'admin' ? 0 : 1
          const rb = b.role === 'admin' ? 0 : 1
          if (ra !== rb) return ra - rb
          return String(a.created_at) < String(b.created_at) ? -1 : 1
        })
        .map(publicRow)
    }

    if (normalized.includes('team_member_set_active(')) {
      const pharmacyId = String(values[0])
      const targetId = String(values[2])
      const nextActive = values[3] === true
      const target = users.get(targetId)
      if (!target || target.pharmacy_id !== pharmacyId) {
        throw pgError('expiry:not_found', 'P0404')
      }
      if (target.is_active === nextActive) {
        return [internalRow(target)]
      }
      if (!nextActive) {
        if (
          target.role === 'admin' &&
          target.is_active === true &&
          activeAdminCount(pharmacyId) <= 1
        ) {
          throw pgError('expiry:last_admin_active', 'P0409')
        }
        if (!target.is_active) {
          throw pgError('expiry:conflict', 'P0409')
        }
        target.is_active = false
        target.session_version += 1
        return [internalRow(target)]
      }
      if (target.is_active) {
        throw pgError('expiry:conflict', 'P0409')
      }
      target.is_active = true
      return [internalRow(target)]
    }

    if (normalized.includes('team_member_update(')) {
      const pharmacyId = String(values[0])
      const targetId = String(values[2])
      const hasNomUpdate = values[3] === true
      const nom = values[4]
      const hasRoleUpdate = values[5] === true
      const role = values[6]
      const hasActiveUpdate = values[7] === true
      const nextActive = values[8]
      const hasPasswordChange = values[9] === true
      const passwordHash = values[10]

      const target = users.get(targetId)
      if (!target || target.pharmacy_id !== pharmacyId) {
        throw pgError('expiry:not_found', 'P0404')
      }

      const effectiveRole = hasRoleUpdate ? String(role) : target.role
      const effectiveActive = hasActiveUpdate
        ? nextActive === true
        : target.is_active === true
      const currentlyActiveAdmin =
        target.role === 'admin' && target.is_active === true
      if (
        currentlyActiveAdmin &&
        !(effectiveRole === 'admin' && effectiveActive === true) &&
        activeAdminCount(pharmacyId) <= 1
      ) {
        throw pgError('expiry:last_admin_active', 'P0409')
      }

      if (hasNomUpdate) target.nom = nom
      if (hasRoleUpdate) target.role = effectiveRole
      if (hasPasswordChange) target.password_hash = passwordHash
      const deactivating =
        hasActiveUpdate && nextActive === false && target.is_active === true
      if (hasActiveUpdate) target.is_active = nextActive === true
      target.session_version +=
        (hasPasswordChange ? 1 : 0) + (deactivating ? 1 : 0)
      return [internalRow(target)]
    }

    if (normalized.includes('team_member_delete(')) {
      const pharmacyId = String(values[0])
      const targetId = String(values[2])
      const target = users.get(targetId)
      if (!target || target.pharmacy_id !== pharmacyId) {
        throw pgError('expiry:not_found', 'P0404')
      }
      if (target.role === 'admin' && allAdminCount(pharmacyId) <= 1) {
        throw pgError('expiry:last_admin', 'P0409')
      }
      users.delete(targetId)
      return [{ id: targetId }]
    }

    if (normalized.includes('team_member_create(')) {
      const pharmacyId = String(values[0])
      const email = String(values[2])
      const nom = String(values[3])
      const role = String(values[4])
      const passwordHash = String(values[5])
      const id = '99999999-9999-4999-8999-999999999999'
      const row = makeUser({
        id,
        email,
        pharmacy_id: pharmacyId,
        role,
        nom,
        password_hash: passwordHash,
      })
      users.set(id, row)
      return [publicRow(row)]
    }

    throw new Error(`Mock SQL non géré : ${normalized.slice(0, 160)}`)
  }

  return sql
}

/** @type {Map<string, ReturnType<typeof makeUser>>} */
let users

beforeEach(() => {
  delete process.env.ADMIN_EMAIL
  delete process.env.ADMIN_USER_ID
  users = new Map()
  for (const row of [
    makeUser({
      id: ADMIN_1,
      email: 'admin1@a.local',
      pharmacy_id: PHARMACY_A,
      role: 'admin',
      nom: 'Admin One',
      session_version: 3,
    }),
    makeUser({
      id: ADMIN_2,
      email: 'admin2@a.local',
      pharmacy_id: PHARMACY_A,
      role: 'admin',
      nom: 'Admin Two',
      session_version: 1,
    }),
    makeUser({
      id: STAFF_1,
      email: 'staff@a.local',
      pharmacy_id: PHARMACY_A,
      role: 'staff',
      nom: 'Staff',
      session_version: 0,
    }),
    makeUser({
      id: OTHER_PHARMA_USER,
      email: 'admin@b.local',
      pharmacy_id: PHARMACY_B,
      role: 'admin',
      nom: 'Other',
    }),
  ]) {
    users.set(row.id, row)
  }
  setTeamSqlFactoryForTests(() => createDefinerTeamSql(users))
})

afterEach(() => {
  setTeamSqlFactoryForTests(null)
})

after(() => {
  restoreEnv()
  setTeamSqlFactoryForTests(null)
})

describe('team is_active — contrats source M017', () => {
  it('writers passent par team_member_* ; pas de locked_admins / SQL users direct', () => {
    assert.match(teamSrc, /public\.team_member_set_active\(/)
    assert.match(teamSrc, /public\.team_member_update\(/)
    assert.match(teamSrc, /public\.team_member_delete\(/)
    assert.match(teamSrc, /public\.team_member_find\(/)
    assert.match(teamSrc, /public\.team_member_list\(/)
    assert.match(teamSrc, /public\.team_member_create\(/)
    assert.doesNotMatch(teamSrc, /locked_admins/)
    assert.doesNotMatch(teamSrc, /INSERT\s+INTO\s+users/i)
    assert.doesNotMatch(teamSrc, /DELETE\s+FROM\s+users/i)
    assert.doesNotMatch(teamSrc, /UPDATE\s+users/i)
    assert.doesNotMatch(teamSrc, /security_audit_log_append/)
  })

  it('updateTeamMember délègue set_active si is_active seul ; flags patch vers team_member_update', () => {
    const updateFn = teamSrc.match(
      /export async function updateTeamMember[\s\S]*?^}/m,
    )
    assert.ok(updateFn)
    assert.match(updateFn[0], /if \(!hasProfileUpdate && hasActiveUpdate\)/)
    assert.match(updateFn[0], /setTeamMemberActive\(/)
    assert.match(updateFn[0], /updateTeamMemberViaDefiner\(/)
    assert.match(updateFn[0], /hasNomUpdate/)
    assert.match(updateFn[0], /hasRoleUpdate/)
    assert.match(updateFn[0], /hasActiveUpdate/)
    assert.match(updateFn[0], /hasPasswordChange/)
    assert.doesNotMatch(updateFn[0], /sessionBump/)
    assert.match(teamSrc, /public\.team_member_update\(/)
  })

  it('mapMember n’expose ni password_hash ni session_version', () => {
    const mapFn = teamSrc.match(/function mapMember[\s\S]*?^}/m)
    assert.ok(mapFn)
    assert.doesNotMatch(mapFn[0], /password_hash/)
    assert.doesNotMatch(mapFn[0], /session_version/)
    assert.match(mapFn[0], /is_active/)
  })

  it('traduction tokens expiry:* / SQLSTATE M017', () => {
    assert.match(teamSrc, /expiry:not_found/)
    assert.match(teamSrc, /expiry:last_admin_active/)
    assert.match(teamSrc, /expiry:last_admin/)
    assert.match(teamSrc, /expiry:conflict/)
    assert.match(teamSrc, /P0404/)
    assert.match(teamSrc, /P0409/)
  })
})

describe('setTeamMemberActive / updateTeamMember — comportement', () => {
  it('désactivation incrémente session_version', async () => {
    const before = users.get(STAFF_1).session_version
    const member = await setTeamMemberActive(
      PHARMACY_A,
      ADMIN_1,
      STAFF_1,
      false,
    )
    assert.equal(member.is_active, false)
    assert.equal(users.get(STAFF_1).session_version, before + 1)
    assert.equal('session_version' in member, false)
  })

  it('réactivation sans incrément session_version', async () => {
    await setTeamMemberActive(PHARMACY_A, ADMIN_1, STAFF_1, false)
    const version = users.get(STAFF_1).session_version
    const member = await setTeamMemberActive(
      PHARMACY_A,
      ADMIN_1,
      STAFF_1,
      true,
    )
    assert.equal(member.is_active, true)
    assert.equal(users.get(STAFF_1).session_version, version)
  })

  it('auto-désactivation refusée', async () => {
    await assert.rejects(
      () => setTeamMemberActive(PHARMACY_A, ADMIN_1, ADMIN_1, false),
      (err) => err instanceof AuthError && err.status === 400,
    )
  })

  it('dernier admin actif → 409', async () => {
    await setTeamMemberActive(PHARMACY_A, ADMIN_1, ADMIN_2, false)
    await assert.rejects(
      () => setTeamMemberActive(PHARMACY_A, STAFF_1, ADMIN_1, false),
      (err) =>
        err instanceof AuthError &&
        err.status === 409 &&
        /dernier administrateur actif/i.test(String(err.message)),
    )
  })

  it('idempotent : déjà inactif → pas de bump', async () => {
    await setTeamMemberActive(PHARMACY_A, ADMIN_1, STAFF_1, false)
    const before = users.get(STAFF_1).session_version
    const member = await setTeamMemberActive(
      PHARMACY_A,
      ADMIN_1,
      STAFF_1,
      false,
    )
    assert.equal(member.is_active, false)
    assert.equal(users.get(STAFF_1).session_version, before)
  })

  it('deux désactivations concurrentes d’admins : une seule réussit', async () => {
    const results = await Promise.allSettled([
      setTeamMemberActive(PHARMACY_A, ADMIN_1, ADMIN_2, false),
      setTeamMemberActive(PHARMACY_A, ADMIN_2, ADMIN_1, false),
    ])
    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected')
    assert.equal(fulfilled.length, 1)
    assert.equal(rejected.length, 1)
    const activeAdmins = [...users.values()].filter(
      (u) =>
        u.pharmacy_id === PHARMACY_A &&
        u.role === 'admin' &&
        u.is_active === true,
    )
    assert.equal(activeAdmins.length, 1)
  })

  it('compte plateforme protégé → 403', async () => {
    process.env.ADMIN_USER_ID = ADMIN_2
    await assert.rejects(
      () => setTeamMemberActive(PHARMACY_A, ADMIN_1, ADMIN_2, false),
      (err) => err instanceof AuthError && err.status === 403,
    )
  })

  it('isolation pharmacie → 404', async () => {
    await assert.rejects(
      () =>
        setTeamMemberActive(PHARMACY_A, ADMIN_1, OTHER_PHARMA_USER, false),
      (err) => err instanceof AuthError && err.status === 404,
    )
  })

  it('combinaison nom + rôle + is_active via updateTeamMember', async () => {
    const member = await updateTeamMember(PHARMACY_A, ADMIN_1, STAFF_1, {
      nom: 'Renamed',
      role: 'admin',
      is_active: true,
    })
    assert.equal(member.nom, 'Renamed')
    assert.equal(member.role, 'ADMIN')
    assert.equal(member.is_active, true)
  })

  it('mot de passe bump session_version', async () => {
    const before = users.get(STAFF_1).session_version
    const member = await updateTeamMember(PHARMACY_A, ADMIN_1, STAFF_1, {
      password: 'password12',
    })
    assert.ok(member.id)
    assert.equal(users.get(STAFF_1).session_version, before + 1)
  })

  it('dernier admin : désactivation via update → 409', async () => {
    await setTeamMemberActive(PHARMACY_A, ADMIN_1, ADMIN_2, false)
    await assert.rejects(
      () =>
        updateTeamMember(PHARMACY_A, STAFF_1, ADMIN_1, {
          is_active: false,
        }),
      (err) =>
        err instanceof AuthError &&
        err.status === 409 &&
        /désactiver le dernier administrateur actif/i.test(String(err.message)),
    )
  })

  it('dernier admin : demote rôle → 409 retirer', async () => {
    await setTeamMemberActive(PHARMACY_A, ADMIN_1, ADMIN_2, false)
    await assert.rejects(
      () =>
        updateTeamMember(PHARMACY_A, STAFF_1, ADMIN_1, {
          role: 'staff',
        }),
      (err) =>
        err instanceof AuthError &&
        err.status === 409 &&
        /retirer le dernier administrateur/i.test(String(err.message)),
    )
  })

  it('deux demote concurrents d’admins', async () => {
    const results = await Promise.allSettled([
      updateTeamMember(PHARMACY_A, ADMIN_1, ADMIN_2, { role: 'staff' }),
      updateTeamMember(PHARMACY_A, ADMIN_2, ADMIN_1, { role: 'staff' }),
    ])
    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected')
    assert.equal(fulfilled.length, 1)
    assert.equal(rejected.length, 1)
  })

  it('updateTeamMember : impossibilité de se désactiver soi-même', async () => {
    await assert.rejects(
      () =>
        updateTeamMember(PHARMACY_A, ADMIN_1, ADMIN_1, {
          is_active: false,
        }),
      (err) => err instanceof AuthError && err.status === 400,
    )
  })

  it('updateTeamMember : impossibilité de désactiver un admin plateforme', async () => {
    process.env.ADMIN_USER_ID = ADMIN_2
    await assert.rejects(
      () =>
        updateTeamMember(PHARMACY_A, ADMIN_1, ADMIN_2, {
          is_active: false,
        }),
      (err) => err instanceof AuthError && err.status === 403,
    )
  })

  it('deleteTeamMember physique', async () => {
    await deleteTeamMember(PHARMACY_A, ADMIN_1, STAFF_1)
    assert.equal(users.has(STAFF_1), false)
  })

  it('deleteTeamMember : impossibilité de supprimer un admin plateforme', async () => {
    process.env.ADMIN_USER_ID = ADMIN_2
    await assert.rejects(
      () => deleteTeamMember(PHARMACY_A, ADMIN_1, ADMIN_2),
      (err) =>
        err instanceof AuthError &&
        err.status === 403 &&
        /Compte plateforme protégé/i.test(String(err.message)),
    )
    assert.equal(users.has(ADMIN_2), true)
  })

  it('updateTeamMember sans is_active : profil seul (régression)', async () => {
    const member = await updateTeamMember(PHARMACY_A, ADMIN_1, STAFF_1, {
      nom: 'Only Name',
    })
    assert.equal(member.nom, 'Only Name')
    assert.equal(member.is_active, true)
  })

  it('réactivation via updateTeamMember sans bump session_version', async () => {
    await setTeamMemberActive(PHARMACY_A, ADMIN_1, STAFF_1, false)
    const before = users.get(STAFF_1).session_version
    const member = await updateTeamMember(PHARMACY_A, ADMIN_1, STAFF_1, {
      is_active: true,
    })
    assert.equal(member.is_active, true)
    assert.equal(users.get(STAFF_1).session_version, before)
  })

  it('update nom seul : pas de bump session_version', async () => {
    const before = users.get(STAFF_1).session_version
    await updateTeamMember(PHARMACY_A, ADMIN_1, STAFF_1, { nom: 'No Bump' })
    assert.equal(users.get(STAFF_1).session_version, before)
  })

  it('désactivation effective via updateTeamMember incrémente session_version', async () => {
    const before = users.get(STAFF_1).session_version
    const member = await updateTeamMember(PHARMACY_A, ADMIN_1, STAFF_1, {
      is_active: false,
    })
    assert.equal(member.is_active, false)
    assert.equal(users.get(STAFF_1).session_version, before + 1)
  })

  it('is_active true déjà actif : pas de bump', async () => {
    await setTeamMemberActive(PHARMACY_A, ADMIN_1, STAFF_1, false)
    await setTeamMemberActive(PHARMACY_A, ADMIN_1, STAFF_1, true)
    const before = users.get(STAFF_1).session_version
    const member = await updateTeamMember(PHARMACY_A, ADMIN_1, STAFF_1, {
      is_active: true,
      nom: 'Still Active',
    })
    assert.equal(member.is_active, true)
    assert.equal(users.get(STAFF_1).session_version, before)
  })

  it('updates concurrents nom/rôle', async () => {
    await Promise.all([
      updateTeamMember(PHARMACY_A, ADMIN_1, STAFF_1, { nom: 'Concurrent Name' }),
      updateTeamMember(PHARMACY_A, ADMIN_1, STAFF_1, { role: 'admin' }),
    ])
    const row = users.get(STAFF_1)
    assert.equal(row.role, 'admin')
    assert.equal(row.nom, 'Concurrent Name')
  })

  it('deux désactivations concurrentes d’admins via updateTeamMember', async () => {
    const results = await Promise.allSettled([
      updateTeamMember(PHARMACY_A, ADMIN_1, ADMIN_2, {
        is_active: false,
      }),
      updateTeamMember(PHARMACY_A, ADMIN_2, ADMIN_1, {
        is_active: false,
      }),
    ])
    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected')
    assert.equal(fulfilled.length, 1)
    assert.equal(rejected.length, 1)
  })

  it('updateTeamMember isolation pharmacie → 404', async () => {
    await assert.rejects(
      () =>
        updateTeamMember(PHARMACY_A, ADMIN_1, OTHER_PHARMA_USER, {
          nom: 'Nope',
        }),
      (err) => err instanceof AuthError && err.status === 404,
    )
  })
})
