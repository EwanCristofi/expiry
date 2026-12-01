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
  it('appelle security_audit_log_append avec les 6 paramètres ordonnés', async () => {
    /** @type {{ text: string, values: unknown[] }[]} */
    const captured = []
    setSecurityAuditSqlFactoryForTests(() => {
      function sql(strings, ...values) {
        const text = strings.join('?')
        captured.push({ text, values })
        assert.match(text, /SELECT\s+public\.security_audit_log_append\s*\(/)
        assert.doesNotMatch(text, /INSERT\s+INTO\s+security_audit_logs/i)
        assert.match(text, /::jsonb/)
        return Promise.resolve([{ security_audit_log_append: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' }])
      }
      return sql
    })
    await logSecurityAuditEvent({
      pharmacyId: PHARMACY_A,
      actorUserId: ACTOR,
      targetUserId: TARGET,
      action: 'pharmacy_suspended',
      result: 'success',
      metadata: { changed_fields: ['role'] },
    })
    assert.equal(captured.length, 1)
    const { values } = captured[0]
    assert.deepEqual(values, [
      PHARMACY_A,
      ACTOR,
      'pharmacy_suspended',
      TARGET,
      'success',
      JSON.stringify({ changed_fields: ['role'] }),
    ])
    const blob = JSON.stringify(captured)
    for (const value of Object.values(SENTINELS)) {
      assert.doesNotMatch(blob, new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    }
  })

  it('transmet result success par défaut et UUID nullables', async () => {
    /** @type {{ text: string, values: unknown[] }[]} */
    const captured = []
    setSecurityAuditSqlFactoryForTests(() => {
      function sql(strings, ...values) {
        const text = strings.join('?')
        captured.push({ text, values })
        assert.match(text, /security_audit_log_append/)
        assert.doesNotMatch(text, /INSERT\s+INTO\s+security_audit_logs/i)
        assert.match(text, /\?::jsonb/)
        return Promise.resolve([])
      }
      return sql
    })
    await logSecurityAuditEvent({
      pharmacyId: PHARMACY_A,
      actorUserId: ACTOR,
      action: 'pharmacy_suspended',
    })
    assert.equal(captured.length, 1)
    assert.deepEqual(captured[0].values, [
      PHARMACY_A,
      ACTOR,
      'pharmacy_suspended',
      null,
      'success',
      '{}',
    ])
  })

  it('propage une erreur SQL (fail-closed)', async () => {
    setSecurityAuditSqlFactoryForTests(() => {
      function sql() {
        const err = new Error('permission denied for table security_audit_logs')
        err.code = '42501'
        return Promise.reject(err)
      }
      return sql
    })
    await assert.rejects(
      () =>
        logSecurityAuditEvent({
          pharmacyId: PHARMACY_A,
          actorUserId: ACTOR,
          action: 'pharmacy_suspended',
          result: 'success',
        }),
      (err) => err?.code === '42501',
    )
  })
})

/**
 * Mock équipe M017 DEFINER : simule les effets d’audit SQL (sans CTE JS).
 * Ne prouve pas l’append PostgreSQL réel.
 * @param {Map<string, object>} users
 */
function createAuditingTeamSql(users) {
  /** @type {string[]} */
  const auditActions = []
  /** @type {{ text: string, values: unknown[] }[]} */
  const statements = []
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

  function allAdminCount(pharmacyId) {
    return [...users.values()].filter(
      (u) => u.pharmacy_id === pharmacyId && u.role === 'admin',
    ).length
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

  function sql(strings, ...values) {
    const text = strings.join(' ')
    return exclusive(() => {
      const normalized = text.replace(/\s+/g, ' ')
      statements.push({ text: normalized, values: [...values] })

      if (normalized.includes('team_member_find(')) {
        const pharmacyId = String(values[0])
        const targetId = String(values[1])
        const target = users.get(targetId)
        if (!target || target.pharmacy_id !== pharmacyId) return []
        return [{ ...target }]
      }

      if (normalized.includes('team_member_create(')) {
        const pharmacyId = String(values[0])
        const actor = String(values[1])
        const email = String(values[2])
        const nom = String(values[3])
        const role = String(values[4])
        const passwordHash = String(values[5])
        assert.equal(actor, ACTOR)
        assert.equal(pharmacyId, PHARMACY_A)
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
        auditActions.push('team_member_created')
        return [
          {
            id: row.id,
            email: row.email,
            nom: row.nom,
            role: row.role,
            is_active: row.is_active,
            created_at: row.created_at,
          },
        ]
      }

      if (normalized.includes('team_member_update(')) {
        const pharmacyId = String(values[0])
        const actor = String(values[1])
        const targetId = String(values[2])
        const hasNomUpdate = values[3] === true
        const nom = values[4]
        const hasRoleUpdate = values[5] === true
        const role = values[6]
        const hasActiveUpdate = values[7] === true
        const nextActive = values[8]
        const hasPasswordChange = values[9] === true
        const passwordHash = values[10]
        assert.equal(actor, ACTOR)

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
        if (hasNomUpdate) {
          target.nom = nom
          auditActions.push('team_member_updated')
        }
        if (hasRoleUpdate) {
          target.role = effectiveRole
          auditActions.push('team_member_role_changed')
        }
        if (hasPasswordChange) {
          target.password_hash = passwordHash
          auditActions.push('team_member_password_changed')
        }
        if (hasActiveUpdate && nextActive === true) {
          target.is_active = true
          auditActions.push('team_member_activated')
        }
        if (hasActiveUpdate && nextActive === false) {
          target.is_active = false
          auditActions.push('team_member_deactivated')
        }
        return [{ ...target }]
      }

      if (normalized.includes('team_member_set_active(')) {
        const pharmacyId = String(values[0])
        const actor = String(values[1])
        const targetId = String(values[2])
        const nextActive = values[3] === true
        assert.equal(actor, ACTOR)
        const target = users.get(targetId)
        if (!target || target.pharmacy_id !== pharmacyId) {
          throw pgError('expiry:not_found', 'P0404')
        }
        if (target.is_active === nextActive) {
          return [{ ...target }]
        }
        if (!nextActive) {
          if (
            target.role === 'admin' &&
            target.is_active === true &&
            activeAdminCount(pharmacyId) <= 1
          ) {
            throw pgError('expiry:last_admin_active', 'P0409')
          }
          target.is_active = false
          target.session_version += 1
          auditActions.push('team_member_deactivated')
          return [{ ...target }]
        }
        target.is_active = true
        auditActions.push('team_member_activated')
        return [{ ...target }]
      }

      if (normalized.includes('team_member_delete(')) {
        const pharmacyId = String(values[0])
        const actor = String(values[1])
        const targetId = String(values[2])
        assert.equal(actor, ACTOR)
        const target = users.get(targetId)
        if (!target || target.pharmacy_id !== pharmacyId) {
          throw pgError('expiry:not_found', 'P0404')
        }
        if (target.role === 'admin' && allAdminCount(pharmacyId) <= 1) {
          throw pgError('expiry:last_admin', 'P0409')
        }
        users.delete(targetId)
        auditActions.push('team_member_deleted')
        return [{ id: targetId }]
      }

      if (normalized.includes('team_member_list(')) {
        const pharmacyId = String(values[0])
        return [...users.values()]
          .filter((u) => u.pharmacy_id === pharmacyId)
          .map((u) => ({ ...u }))
      }

      throw new Error(`Mock SQL non géré : ${normalized.slice(0, 160)}`)
    })
  }

  return { sql, auditActions, statements }
}

describe('F09-01 — mutations équipe + audit', () => {
  it('création : team_member_create + actor/pharmacie serveur (audit DEFINER)', async () => {
    const users = new Map()
    const { sql, auditActions, statements } = createAuditingTeamSql(users)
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
    assert.equal('audit_id' in result.user, false)
    assert.equal('auditId' in result.user, false)
    assert.equal('session_version' in result.user, false)
    assert.equal('password_hash' in result.user, false)
    const createSql = statements.find((s) =>
      s.text.includes('team_member_create('),
    )
    assert.ok(createSql)
    assert.equal(createSql.values[0], PHARMACY_A)
    assert.equal(createSql.values[1], ACTOR)
    assert.doesNotMatch(createSql.text, /INSERT\s+INTO\s+users/i)
    assert.doesNotMatch(createSql.text, /security_audit_log_append/)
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

  it('échec DEFINER create → pas de membre créé (fail-closed)', async () => {
    const users = new Map()
    setTeamSqlFactoryForTests(() => {
      function sql(strings) {
        const text = strings.join(' ')
        if (text.includes('team_member_create(')) {
          const err = new Error(
            'function public.security_audit_log_append(...) does not exist',
          )
          err.code = '42883'
          return Promise.reject(err)
        }
        return Promise.resolve([])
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

  it('désactivation dernier admin → aucun audit succès', async () => {
    const users = new Map([
      [
        ACTOR,
        {
          id: ACTOR,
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
      [
        TARGET,
        {
          id: TARGET,
          email: 'admin@a.local',
          pharmacy_id: PHARMACY_A,
          role: 'admin',
          nom: 'OnlyAdmin',
          is_active: true,
          session_version: 0,
          password_hash: 'h',
          created_at: new Date(),
        },
      ],
    ])
    const { sql, auditActions, statements } = createAuditingTeamSql(users)
    setTeamSqlFactoryForTests(() => sql)
    await assert.rejects(
      () => setTeamMemberActive(PHARMACY_A, ACTOR, TARGET, false),
      /dernier administrateur actif/,
    )
    assert.equal(auditActions.includes('team_member_deactivated'), false)
    const deactivateSql = statements.find((s) =>
      s.text.includes('team_member_set_active('),
    )
    assert.ok(deactivateSql)
    assert.equal(deactivateSql.values[0], PHARMACY_A)
    assert.equal(deactivateSql.values[1], ACTOR)
    assert.equal(deactivateSql.values[2], TARGET)
    assert.equal(deactivateSql.values[3], false)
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

/**
 * @param {{ inactiveTarget?: boolean }} [opts]
 */
function seedPharmacyTeam(opts = {}) {
  return new Map([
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
        is_active: opts.inactiveTarget ? false : true,
        session_version: 0,
        password_hash: 'h',
        created_at: new Date(),
      },
    ],
  ])
}

describe('F09-B4 — team_member_update / set_active (audit DEFINER)', () => {
  it('nom uniquement → team_member_updated seul', async () => {
    const users = seedPharmacyTeam()
    const { sql, auditActions, statements } = createAuditingTeamSql(users)
    setTeamSqlFactoryForTests(() => sql)
    const member = await updateTeamMember(PHARMACY_A, ACTOR, TARGET, {
      nom: 'Renamed',
    })
    assert.equal(member.nom, 'Renamed')
    assert.equal('audit_id' in member, false)
    assert.equal('session_version' in member, false)
    assert.deepEqual(
      auditActions.filter((a) => a.startsWith('team_member_')),
      ['team_member_updated'],
    )
    const updateSql = statements.find((s) =>
      s.text.includes('team_member_update('),
    )
    assert.ok(updateSql)
    assert.equal(updateSql.values[0], PHARMACY_A)
    assert.equal(updateSql.values[1], ACTOR)
    assert.equal(updateSql.values[2], TARGET)
    assert.equal(updateSql.values[3], true)
    assert.equal(updateSql.values[5], false)
    assert.doesNotMatch(updateSql.text, /locked_admins/)
  })

  it('rôle uniquement → team_member_role_changed seul', async () => {
    const users = seedPharmacyTeam()
    const { sql, auditActions } = createAuditingTeamSql(users)
    setTeamSqlFactoryForTests(() => sql)
    await updateTeamMember(PHARMACY_A, ACTOR, TARGET, { role: 'admin' })
    assert.deepEqual(
      auditActions.filter((a) => a.startsWith('team_member_')),
      ['team_member_role_changed'],
    )
  })

  it('mot de passe uniquement → team_member_password_changed seul', async () => {
    const users = seedPharmacyTeam()
    const { sql, auditActions } = createAuditingTeamSql(users)
    setTeamSqlFactoryForTests(() => sql)
    await updateTeamMember(PHARMACY_A, ACTOR, TARGET, {
      password: 'password12',
    })
    assert.deepEqual(
      auditActions.filter((a) => a.startsWith('team_member_')),
      ['team_member_password_changed'],
    )
  })

  it('activation seule (is_active) → un seul team_member_activated', async () => {
    const users = seedPharmacyTeam({ inactiveTarget: true })
    const { sql, auditActions, statements } = createAuditingTeamSql(users)
    setTeamSqlFactoryForTests(() => sql)
    await updateTeamMember(PHARMACY_A, ACTOR, TARGET, { is_active: true })
    assert.deepEqual(
      auditActions.filter((a) => a.startsWith('team_member_')),
      ['team_member_activated'],
    )
    assert.equal(
      statements.some((s) => s.text.includes('team_member_update(')),
      false,
    )
    assert.ok(
      statements.some((s) => s.text.includes('team_member_set_active(')),
    )
  })

  it('désactivation seule (is_active) → un seul team_member_deactivated', async () => {
    const users = seedPharmacyTeam()
    const { sql, auditActions, statements } = createAuditingTeamSql(users)
    setTeamSqlFactoryForTests(() => sql)
    await updateTeamMember(PHARMACY_A, ACTOR, TARGET, { is_active: false })
    assert.deepEqual(
      auditActions.filter((a) => a.startsWith('team_member_')),
      ['team_member_deactivated'],
    )
    assert.equal(
      statements.some((s) => s.text.includes('team_member_update(')),
      false,
    )
  })

  it('plusieurs changements → événements exacts sans doublon', async () => {
    const users = seedPharmacyTeam({ inactiveTarget: true })
    const { sql, auditActions, statements } = createAuditingTeamSql(users)
    setTeamSqlFactoryForTests(() => sql)
    await updateTeamMember(PHARMACY_A, ACTOR, TARGET, {
      nom: 'Multi',
      role: 'admin',
      password: 'password12',
      is_active: true,
    })
    assert.deepEqual(
      auditActions.filter((a) => a.startsWith('team_member_')),
      [
        'team_member_updated',
        'team_member_role_changed',
        'team_member_password_changed',
        'team_member_activated',
      ],
    )
    const updateSql = statements.find((s) =>
      s.text.includes('team_member_update('),
    )
    assert.ok(updateSql)
    assert.equal(updateSql.values[3], true)
    assert.equal(updateSql.values[5], true)
    assert.equal(updateSql.values[7], true)
    assert.equal(updateSql.values[9], true)
  })

  it('aucune modification fournie → 400, pas d’audit', async () => {
    const users = seedPharmacyTeam()
    const { sql, auditActions } = createAuditingTeamSql(users)
    setTeamSqlFactoryForTests(() => sql)
    await assert.rejects(
      () => updateTeamMember(PHARMACY_A, ACTOR, TARGET, {}),
      /Aucune modification/,
    )
    assert.equal(auditActions.length, 0)
  })

  it('dernier admin via team_member_update → aucun audit succès', async () => {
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
    const { sql, auditActions, statements } = createAuditingTeamSql(users)
    setTeamSqlFactoryForTests(() => sql)
    await assert.rejects(
      () =>
        updateTeamMember(PHARMACY_A, ACTOR, ACTOR, {
          role: 'staff',
          nom: 'Demoted',
        }),
      /dernier administrateur/,
    )
    assert.equal(auditActions.includes('team_member_role_changed'), false)
    assert.equal(auditActions.includes('team_member_updated'), false)
    const updateSql = statements.find((s) =>
      s.text.includes('team_member_update('),
    )
    assert.ok(updateSql)
  })

  it('réponse métier sans fuite de champs internes', async () => {
    const users = seedPharmacyTeam()
    const { sql } = createAuditingTeamSql(users)
    setTeamSqlFactoryForTests(() => sql)
    const member = await updateTeamMember(PHARMACY_A, ACTOR, TARGET, {
      nom: 'KeepRow',
    })
    assert.equal(member.nom, 'KeepRow')
    assert.equal('audit_id' in member, false)
    assert.equal('session_version' in member, false)
    assert.equal('password_hash' in member, false)
  })
})

describe('F09-01 — suspension pharmacie + audit (via pharmacy_set_status M017)', () => {
  it('suspend / réactive : actor serveur passé à pharmacy_set_status', async () => {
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
    /** @type {{ text: string, values: unknown[] }[]} */
    const captured = []
    /** @type {string[]} */
    const statuses = []
    setAdminSqlFactoryForTests(() => {
      function sql(strings, ...values) {
        const text = strings.join(' ')
        const normalized = text.replace(/\s+/g, ' ')
        if (!normalized.includes('pharmacy_set_status(')) {
          throw new Error('unexpected sql')
        }
        assert.doesNotMatch(normalized, /security_audit_log_append/)
        assert.doesNotMatch(normalized, /UPDATE\s+pharmacies/i)
        assert.doesNotMatch(normalized, /UPDATE\s+users/i)
        assert.equal(values.length, 3)
        assert.equal(values[0], PHARMACY_A)
        assert.equal(values[1], ACTOR)
        const nextStatus = String(values[2])
        assert.ok(nextStatus === 'SUSPENDED' || nextStatus === 'ACTIVE')
        statuses.push(nextStatus)
        captured.push({ text: normalized, values: [...values] })

        const pharmacy = pharmacies.get(String(values[0]))
        if (!pharmacy) {
          const err = new Error('expiry:not_found')
          err.code = 'P0404'
          throw err
        }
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

    const suspended = await updatePharmacyStatus(PHARMACY_A, 'SUSPENDED', ACTOR)
    const reactivated = await updatePharmacyStatus(PHARMACY_A, 'ACTIVE', ACTOR)
    assert.deepEqual(statuses, ['SUSPENDED', 'ACTIVE'])
    assert.equal('audit_id' in suspended, false)
    assert.equal('audit_id' in reactivated, false)
    assert.equal('siret' in suspended, false)
    assert.equal(captured[0].values[1], ACTOR)
    assert.equal(captured[1].values[1], ACTOR)
    // Audit append est atomique dans le DEFINER M017 (hors JS).
  })

  it('pharmacie introuvable → P0404 / expiry:not_found (audit délégué au DEFINER)', async () => {
    /** @type {unknown[][]} */
    const bound = []
    setAdminSqlFactoryForTests(() => {
      function sql(strings, ...values) {
        const normalized = strings.join(' ').replace(/\s+/g, ' ')
        assert.match(normalized, /pharmacy_set_status\(/)
        assert.doesNotMatch(normalized, /security_audit_log_append/)
        bound.push(values)
        const err = new Error('expiry:not_found')
        err.code = 'P0404'
        throw err
      }
      return sql
    })
    await assert.rejects(
      () =>
        updatePharmacyStatus(
          '99999999-9999-4999-8999-999999999999',
          'SUSPENDED',
          ACTOR,
        ),
      (err) => {
        assert.equal(err.status, 404)
        assert.match(String(err.message), /introuvable/i)
        return true
      },
    )
    assert.equal(bound.length, 1)
    assert.deepEqual(bound[0], [
      '99999999-9999-4999-8999-999999999999',
      ACTOR,
      'SUSPENDED',
    ])
  })

  it('échec DEFINER (ex. append interne) → rejet fail-closed', async () => {
    setAdminSqlFactoryForTests(() => {
      function sql(strings) {
        const text = strings.join(' ')
        assert.match(text, /pharmacy_set_status\(/)
        const err = new Error(
          'permission denied for function security_audit_log_append',
        )
        err.code = '42501'
        return Promise.reject(err)
      }
      return sql
    })
    await assert.rejects(
      () => updatePharmacyStatus(PHARMACY_A, 'SUSPENDED', ACTOR),
      (err) => err?.status === 500 || err?.expose === false || err?.code === '42501',
    )
  })
})

describe('F09-B6 — consumeResetToken via password_reset_consume (M017)', () => {
  /**
   * @returns {Promise<string>}
   */
  async function consumeResetTokenSource() {
    const { readFileSync } = await import('node:fs')
    const { dirname, join } = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const src = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), 'auth.js'),
      'utf8',
    )
    const match = src.match(
      /async consumeResetToken\([\s\S]*?return Boolean\(rows\[0\]\?\.consumed\)/,
    )
    assert.ok(match, 'consumeResetToken introuvable')
    return match[0]
  }

  it('délègue audit + mutation à password_reset_consume (pas d’append JS)', async () => {
    const body = await consumeResetTokenSource()
    assert.match(body, /public\.password_reset_consume\(/)
    assert.doesNotMatch(body, /security_audit_log_append/)
    assert.doesNotMatch(body, /INSERT\s+INTO\s+security_audit_logs/i)
    assert.doesNotMatch(body, /UPDATE\s+users/i)
  })

  it('un seul appel SQL ; arguments user/hash/token/now', async () => {
    const body = await consumeResetTokenSource()
    assert.match(
      body,
      /password_reset_consume\(\s*\$\{userId\}::uuid,\s*\$\{passwordHash\},\s*\$\{tokenHash\},\s*\$\{nowIso\}::timestamptz\s*\)/,
    )
    assert.equal((body.match(/await sql`/g) || []).length, 1)
  })
})
