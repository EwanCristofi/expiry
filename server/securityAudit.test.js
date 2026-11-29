/**
 * F-09 — Journal d’audit Neon : validation, métadonnées, atomicité CTE.
 */
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import {
  createTeamMember,
  deleteTeamMember,
  setTeamMemberActive,
  setTeamSqlFactoryForTests,
  updateTeamMember,
} from './team.js'
import {
  updatePharmacyStatus,
  setAdminSqlFactoryForTests,
} from './admin.js'
import {
  SECURITY_AUDIT_ACTIONS,
  logSecurityAuditEvent,
  prepareSecurityAuditEvent,
  sanitizeSecurityAuditMetadata,
  setSecurityAuditSqlFactoryForTests,
} from './securityAudit.js'

const PHARMACY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PHARMACY_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ACTOR = '11111111-1111-4111-8111-111111111111'
const TARGET = '22222222-2222-4222-8222-222222222222'
const ADMIN_2 = '33333333-3333-4333-8333-333333333333'

const SENTINELS = {
  password: 'SuperSecretPassword!99',
  email: 'leak@example.com',
  token: 'reset-token-sentinel-xyz',
  jwt: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.sentinel.payload',
  apiKey: 're_test_sentinel_api_key_value',
}

afterEach(() => {
  setTeamSqlFactoryForTests(null)
  setAdminSqlFactoryForTests(null)
  setSecurityAuditSqlFactoryForTests(null)
})

describe('F09-01 — prepareSecurityAuditEvent / metadata', () => {
  it('accepte les actions autorisées et refuse les autres', () => {
    for (const action of SECURITY_AUDIT_ACTIONS) {
      const prepared = prepareSecurityAuditEvent({
        pharmacyId: PHARMACY_A,
        actorUserId: ACTOR,
        action,
        result: 'success',
      })
      assert.equal(prepared.action, action)
    }
    assert.throws(
      () =>
        prepareSecurityAuditEvent({
          action: 'drop_table',
          result: 'success',
        }),
      /Action d’audit non autorisée/,
    )
    assert.throws(
      () =>
        prepareSecurityAuditEvent({
          action: SENTINELS.password,
          result: 'success',
        }),
      /Action d’audit non autorisée/,
    )
  })

  it('refuse les métadonnées hors liste blanche / PII', () => {
    assert.throws(
      () => sanitizeSecurityAuditMetadata({ password: SENTINELS.password }),
      /non autorisées/,
    )
    assert.throws(
      () => sanitizeSecurityAuditMetadata({ email: SENTINELS.email }),
      /non autorisées/,
    )
    assert.throws(
      () => sanitizeSecurityAuditMetadata({ token: SENTINELS.token }),
      /non autorisées/,
    )
    assert.throws(
      () =>
        sanitizeSecurityAuditMetadata({
          changed_fields: ['password_hash'],
        }),
      /non autorisées/,
    )
    assert.deepEqual(
      sanitizeSecurityAuditMetadata({ changed_fields: ['role', 'is_active'] }),
      { changed_fields: ['role', 'is_active'] },
    )
  })

  it('refuse un pharmacy_id / actor falsifié (non-UUID)', () => {
    assert.throws(
      () =>
        prepareSecurityAuditEvent({
          pharmacyId: 'not-a-uuid',
          actorUserId: ACTOR,
          action: 'team_member_created',
        }),
      /pharmacy_id invalide/,
    )
    assert.throws(
      () =>
        prepareSecurityAuditEvent({
          pharmacyId: PHARMACY_A,
          actorUserId: SENTINELS.email,
          action: 'team_member_created',
        }),
      /actor_user_id invalide/,
    )
  })

  it('metadata sérialisée sans sentinelles', () => {
    const prepared = prepareSecurityAuditEvent({
      pharmacyId: PHARMACY_A,
      actorUserId: ACTOR,
      targetUserId: TARGET,
      action: 'team_member_role_changed',
      metadata: { changed_fields: ['role'] },
    })
    const json = prepared.metadataJson
    for (const value of Object.values(SENTINELS)) {
      assert.doesNotMatch(json, new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    }
  })
})

describe('F09-01 — logSecurityAuditEvent standalone', () => {
  it('insère via SQL paramétré sans secrets', async () => {
    /** @type {unknown[][]} */
    const captured = []
    setSecurityAuditSqlFactoryForTests(() => {
      function sql(strings, ...values) {
        captured.push(values)
        assert.match(strings.join(''), /INSERT INTO security_audit_logs/)
        return Promise.resolve([])
      }
      return sql
    })
    await logSecurityAuditEvent({
      pharmacyId: PHARMACY_A,
      actorUserId: ACTOR,
      action: 'pharmacy_suspended',
      result: 'success',
    })
    assert.equal(captured.length, 1)
    const blob = JSON.stringify(captured)
    for (const value of Object.values(SENTINELS)) {
      assert.doesNotMatch(blob, new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    }
  })
})

/**
 * Mock équipe avec capture des événements d’audit (texte SQL).
 * @param {Map<string, object>} users
 */
function createAuditingTeamSql(users) {
  /** @type {string[]} */
  const auditActions = []
  let chain = Promise.resolve()

  function exclusive(fn) {
    const run = chain.then(fn, fn)
    chain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  function activeAdminCount(pharmacyId) {
    return [...users.values()].filter(
      (u) =>
        u.pharmacy_id === pharmacyId &&
        u.role === 'admin' &&
        u.is_active === true,
    ).length
  }

  function captureAudits(text, values) {
    const actions = [
      'team_member_created',
      'team_member_updated',
      'team_member_role_changed',
      'team_member_password_changed',
      'team_member_activated',
      'team_member_deactivated',
      'team_member_deleted',
    ]
    for (const action of actions) {
      if (text.includes(`'${action}'`) || values.includes(action)) {
        if (!auditActions.includes(action) || text.includes('WHERE')) {
          // Compte chaque action présente dans le statement (valeurs bindées).
        }
      }
    }
    for (const v of values) {
      if (typeof v === 'string' && actions.includes(v)) {
        auditActions.push(v)
      }
    }
  }

  function sql(strings, ...values) {
    const text = strings.join(' ')
    return exclusive(() => {
      const normalized = text.replace(/\s+/g, ' ')
      captureAudits(normalized, values)

      if (normalized.includes('security_audit_logs') && normalized.includes('INSERT INTO users')) {
        const email = String(values[0])
        const passwordHash = String(values[1])
        const pharmacyId = String(values[2])
        const nom = String(values[3])
        const role = String(values[4])
        const id = '99999999-9999-4999-8999-999999999999'
        const row = {
          id,
          email,
          password_hash: passwordHash,
          pharmacy_id: pharmacyId,
          nom,
          role,
          is_active: true,
          session_version: 0,
          created_at: new Date('2024-01-01T00:00:00.000Z'),
        }
        users.set(id, row)
        return [{ ...row }]
      }

      if (
        normalized.includes('WITH locked_admins') &&
        normalized.includes('ELSE u.nom')
      ) {
        const pharmacyId = String(values[0])
        const hasNomUpdate = values[1] === true
        const nom = values[2]
        const hasRoleUpdate = values[3] === true
        const role = values[4]
        const hasPasswordChange = values[5] === true
        const passwordHash = values[6]
        const hasActiveUpdate = values[7] === true
        const nextActive = values[8]
        const targetId = String(values[12])
        const target = users.get(targetId)
        if (!target || target.pharmacy_id !== pharmacyId) return []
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
          return []
        }
        if (hasNomUpdate) target.nom = nom
        if (hasRoleUpdate) target.role = effectiveRole
        if (hasPasswordChange) target.password_hash = passwordHash
        if (hasActiveUpdate) target.is_active = nextActive === true
        return [{ ...target }]
      }

      if (normalized.includes('WITH locked_admins') && normalized.includes('FOR UPDATE')) {
        const pharmacyId = String(values[0])
        const targetId = String(values[1])
        const target = users.get(targetId)
        if (!target || target.pharmacy_id !== pharmacyId || !target.is_active) {
          return []
        }
        if (target.role === 'admin' && activeAdminCount(pharmacyId) <= 1) {
          return []
        }
        target.is_active = false
        target.session_version += 1
        return [{ ...target }]
      }

      if (
        normalized.includes('SET is_active = true') &&
        normalized.includes('is_active = false')
      ) {
        const targetId = String(values[0])
        const pharmacyId = String(values[1])
        const target = users.get(targetId)
        if (!target || target.pharmacy_id !== pharmacyId || target.is_active) {
          return []
        }
        target.is_active = true
        return [{ ...target }]
      }

      if (normalized.includes('COUNT(*)') && normalized.includes("role = 'admin'")) {
        const pharmacyId = String(values[0])
        const count = [...users.values()].filter(
          (u) => u.pharmacy_id === pharmacyId && u.role === 'admin',
        ).length
        return [{ count }]
      }

      if (normalized.includes('DELETE FROM users')) {
        const targetId = String(values[0])
        const pharmacyId = String(values[1])
        const target = users.get(targetId)
        if (target && target.pharmacy_id === pharmacyId) {
          users.delete(targetId)
          return [{ id: targetId }]
        }
        return []
      }

      if (normalized.includes('SELECT id, role') && normalized.includes('LIMIT 1')) {
        const targetId = String(values[0])
        const pharmacyId = String(values[1])
        const target = users.get(targetId)
        if (!target || target.pharmacy_id !== pharmacyId) return []
        return [{ id: target.id, role: target.role }]
      }

      if (
        normalized.includes('SELECT id, email, nom, role, is_active, session_version, created_at') ||
        normalized.includes('SELECT id, email, nom, role, is_active, created_at')
      ) {
        const targetId = String(values[0])
        const pharmacyId = String(values[1])
        const target = users.get(targetId)
        if (!target || target.pharmacy_id !== pharmacyId) return []
        return [{ ...target }]
      }

      throw new Error(`Mock SQL non géré : ${normalized.slice(0, 160)}`)
    })
  }

  return { sql, auditActions }
}

describe('F09-01 — mutations équipe + audit', () => {
  it('création : audit team_member_created avec actor/pharmacie serveur', async () => {
    const users = new Map()
    const { sql, auditActions } = createAuditingTeamSql(users)
    setTeamSqlFactoryForTests(() => sql)

    const result = await createTeamMember(PHARMACY_A, ACTOR, {
      email: 'new@a.local',
      nom: 'New',
      role: 'staff',
      password: 'password12',
    })
    assert.ok(result.user.id)
    assert.ok(auditActions.includes('team_member_created'))
    assert.equal(users.get(result.user.id)?.pharmacy_id, PHARMACY_A)
  })

  it('création refuse un actor client non-UUID (pas de confiance body)', async () => {
    setTeamSqlFactoryForTests(() => {
      throw new Error('SQL ne doit pas être appelé')
    })
    await assert.rejects(
      () =>
        createTeamMember(PHARMACY_A, 'forged-actor', {
          email: 'x@y.z',
          nom: 'X',
          role: 'staff',
          password: 'password12',
        }),
      /actor_user_id invalide/,
    )
  })

  it('échec audit (table absente) → pas de membre créé', async () => {
    const users = new Map()
    setTeamSqlFactoryForTests(() => {
      function sql(strings) {
        const text = strings.join(' ')
        if (text.includes('security_audit_logs')) {
          const err = new Error('relation "security_audit_logs" does not exist')
          err.code = '42P01'
          return Promise.reject(err)
        }
        // Ne doit jamais arriver sans CTE combinée.
        const id = '99999999-9999-4999-8999-999999999999'
        users.set(id, { id })
        return Promise.resolve([{ id }])
      }
      return sql
    })
    await assert.rejects(
      () =>
        createTeamMember(PHARMACY_A, ACTOR, {
          email: 'x@y.z',
          nom: 'X',
          role: 'staff',
          password: 'password12',
        }),
      (err) => err?.status === 500 || err?.expose === false,
    )
    assert.equal(users.size, 0)
  })

  it('changement de rôle / désactivation / suppression journalisés', async () => {
    const users = new Map([
      [
        ACTOR,
        {
          id: ACTOR,
          email: 'admin@a.local',
          pharmacy_id: PHARMACY_A,
          role: 'admin',
          nom: 'Admin',
          is_active: true,
          session_version: 0,
          password_hash: 'h',
          created_at: new Date(),
        },
      ],
      [
        ADMIN_2,
        {
          id: ADMIN_2,
          email: 'admin2@a.local',
          pharmacy_id: PHARMACY_A,
          role: 'admin',
          nom: 'Admin2',
          is_active: true,
          session_version: 0,
          password_hash: 'h',
          created_at: new Date(),
        },
      ],
      [
        TARGET,
        {
          id: TARGET,
          email: 'staff@a.local',
          pharmacy_id: PHARMACY_A,
          role: 'staff',
          nom: 'Staff',
          is_active: true,
          session_version: 0,
          password_hash: 'h',
          created_at: new Date(),
        },
      ],
    ])
    const { sql, auditActions } = createAuditingTeamSql(users)
    setTeamSqlFactoryForTests(() => sql)

    await updateTeamMember(PHARMACY_A, ACTOR, TARGET, { role: 'admin' })
    assert.ok(auditActions.includes('team_member_role_changed'))

    await setTeamMemberActive(PHARMACY_A, ACTOR, TARGET, false)
    assert.ok(auditActions.includes('team_member_deactivated'))

    await setTeamMemberActive(PHARMACY_A, ACTOR, TARGET, true)
    assert.ok(auditActions.includes('team_member_activated'))

    await deleteTeamMember(PHARMACY_A, ACTOR, TARGET)
    assert.ok(auditActions.includes('team_member_deleted'))
    assert.equal(users.has(TARGET), false)
  })

  it('isolation : membre d’une autre pharmacie introuvable (pas d’audit succès)', async () => {
    const users = new Map([
      [
        TARGET,
        {
          id: TARGET,
          email: 'staff@b.local',
          pharmacy_id: PHARMACY_B,
          role: 'staff',
          nom: 'Staff',
          is_active: true,
          session_version: 0,
          password_hash: 'h',
          created_at: new Date(),
        },
      ],
    ])
    const { sql, auditActions } = createAuditingTeamSql(users)
    setTeamSqlFactoryForTests(() => sql)
    await assert.rejects(
      () => updateTeamMember(PHARMACY_A, ACTOR, TARGET, { nom: 'Hack' }),
      /Utilisateur introuvable/,
    )
    assert.equal(auditActions.includes('team_member_updated'), false)
  })
})

describe('F09-01 — suspension pharmacie + audit', () => {
  it('suspend / réactive avec actor plateforme', async () => {
    const pharmacies = new Map([
      [
        PHARMACY_A,
        {
          id: PHARMACY_A,
          nom: 'Alpha',
          code_client: 'A',
          status: 'ACTIVE',
          created_at: new Date('2024-01-01'),
          trial_ends_at: null,
        },
      ],
    ])
    /** @type {string[]} */
    const actions = []
    setAdminSqlFactoryForTests(() => {
      function sql(strings, ...values) {
        const text = strings.join(' ')
        for (const v of values) {
          if (v === 'pharmacy_suspended' || v === 'pharmacy_reactivated') {
            actions.push(v)
          }
        }
        if (!text.includes('WITH locked AS')) {
          throw new Error('unexpected sql')
        }
        const pharmacyId = String(values[0])
        const nextStatus = String(values[1])
        const pharmacy = pharmacies.get(pharmacyId)
        if (!pharmacy) return []
        pharmacy.status = nextStatus
        return [
          {
            id: pharmacy.id,
            nom: pharmacy.nom,
            code_client: pharmacy.code_client,
            status: pharmacy.status,
            created_at: pharmacy.created_at,
            trial_ends_at: pharmacy.trial_ends_at,
          },
        ]
      }
      return sql
    })

    await updatePharmacyStatus(PHARMACY_A, 'SUSPENDED', ACTOR)
    await updatePharmacyStatus(PHARMACY_A, 'ACTIVE', ACTOR)
    assert.deepEqual(actions, ['pharmacy_suspended', 'pharmacy_reactivated'])
  })
})
