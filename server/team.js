import { randomBytes } from 'node:crypto'
import { publicAuthError } from './auth.js'
import { createSql } from './db.js'
import { HttpError, internalHttpError, logServerError } from './httpError.js'
import {
  assertPasswordUtf8ByteLimit,
  hashPasswordWithBcrypt,
} from './passwordLimit.js'
import { isPlatformAdmin } from './platformAdmin.js'
import {
  prepareSecurityAuditEvent,
  requireAuditUuid,
} from './securityAudit.js'
import { requireStrictBoolean } from './strictBoolean.js'

const BCRYPT_ROUNDS = 12

/** @type {null | (() => ReturnType<typeof createSql>)} */
let teamSqlFactoryForTests = null

/**
 * Injection du client SQL (tests uniquement). Passer `null` pour restaurer Neon.
 * @param {null | (() => ReturnType<typeof createSql>)} factory
 */
export function setTeamSqlFactoryForTests(factory) {
  teamSqlFactoryForTests = factory
}

function getSql() {
  return teamSqlFactoryForTests ? teamSqlFactoryForTests() : createSql()
}

/**
 * @param {unknown} role
 * @returns {'admin' | 'staff'}
 */
export function normalizeRole(role) {
  const value = String(role ?? '')
    .trim()
    .toLowerCase()
  if (value === 'admin' || value === 'administrator') return 'admin'
  if (value === 'staff' || value === 'member') return 'staff'
  throw publicAuthError("Rôle invalide (ADMIN ou STAFF)", 400)
}

/**
 * @param {unknown} err
 */
function isUniqueViolation(err) {
  return (
    err?.code === '23505' ||
    /duplicate key|unique constraint/i.test(String(err?.message || ''))
  )
}

/**
 * @param {unknown} raw
 * @returns {boolean}
 */
function coerceIsActive(raw) {
  return raw === true
}

/**
 * @param {Record<string, unknown>} row
 */
function mapMember(row) {
  return {
    id: String(row.id),
    email: row.email,
    nom: row.nom ?? null,
    role: String(row.role || 'staff').toUpperCase(),
    is_active: coerceIsActive(row.is_active),
    created_at: row.created_at
      ? new Date(row.created_at).toISOString()
      : null,
  }
}

/**
 * @param {string} pharmacyId
 * @param {string} targetUserId
 */
async function findTeamMemberRow(pharmacyId, targetUserId) {
  const sql = getSql()
  const rows = await sql`
    SELECT id, email, nom, role, is_active, session_version, created_at
    FROM users
    WHERE id = ${targetUserId}::uuid
      AND pharmacy_id = ${pharmacyId}::uuid
    LIMIT 1
  `
  return rows[0] ?? null
}

/**
 * @param {string} pharmacyId
 */
export async function listTeamMembers(pharmacyId) {
  const sql = getSql()
  const rows = await sql`
    SELECT id, email, nom, role, is_active, created_at
    FROM users
    WHERE pharmacy_id = ${pharmacyId}::uuid
    ORDER BY
      CASE WHEN role = 'admin' THEN 0 ELSE 1 END,
      created_at ASC
  `
  return rows.map(mapMember)
}

/**
 * @param {string} pharmacyId
 * @param {string} actorUserId
 * @param {{ email?: string, nom?: string, role?: string, password?: string }} input
 */
export async function createTeamMember(pharmacyId, actorUserId, input) {
  const pharmacy = requireAuditUuid(pharmacyId, 'pharmacy_id')
  const actor = requireAuditUuid(actorUserId, 'actor_user_id')
  const email = String(input?.email ?? '')
    .trim()
    .toLowerCase()
  const nom = String(input?.nom ?? '').trim()
  const role = normalizeRole(input?.role)
  const rawPassword = input?.password

  if (!email || !nom) {
    throw publicAuthError('Email et nom obligatoires', 400)
  }
  let password
  if (rawPassword == null || rawPassword === '') {
    password = randomBytes(9).toString('base64url')
  } else {
    password = assertPasswordUtf8ByteLimit(rawPassword)
  }
  if (password.length < 8) {
    throw publicAuthError('Le mot de passe doit contenir au moins 8 caractères', 400)
  }

  const sql = getSql()
  const passwordHash = await hashPasswordWithBcrypt(password, BCRYPT_ROUNDS)
  const audit = prepareSecurityAuditEvent({
    pharmacyId: pharmacy,
    actorUserId: actor,
    action: 'team_member_created',
    result: 'success',
    metadata: { role },
  })

  try {
    // Mutation + audit dans une seule instruction (atomique Neon HTTP).
    const rows = await sql`
      WITH created AS (
        INSERT INTO users (email, password_hash, pharmacy_id, nom, role)
        VALUES (
          ${email},
          ${passwordHash},
          ${pharmacy}::uuid,
          ${nom},
          ${role}
        )
        RETURNING id, email, nom, role, is_active, created_at
      ),
      audit AS (
        INSERT INTO security_audit_logs (
          pharmacy_id,
          actor_user_id,
          action,
          target_user_id,
          result,
          metadata
        )
        SELECT
          ${audit.pharmacyId}::uuid,
          ${audit.actorUserId}::uuid,
          ${audit.action},
          created.id,
          ${audit.result},
          ${audit.metadataJson}::jsonb
        FROM created
        RETURNING id
      )
      SELECT id, email, nom, role, is_active, created_at FROM created
    `
    return {
      user: mapMember(rows[0]),
      temporaryPassword: input?.password ? null : password,
    }
  } catch (err) {
    if (err instanceof HttpError) throw err
    if (isUniqueViolation(err)) {
      throw publicAuthError('Cet email est déjà utilisé', 409)
    }
    throw internalHttpError(err)
  }
}

/**
 * Désactivation atomique : verrouille tous les admins actifs de la pharmacie
 * (CTE FOR UPDATE), puis n’applique le soft-disable que s’il resterait ≥1 admin actif.
 * Deux désactivations concurrentes se sérialisent sur ces verrous ligne ; la seconde
 * voit COUNT=1 et n’affecte aucune ligne → 409.
 * Audit `team_member_deactivated` dans la même instruction (si ligne mise à jour).
 *
 * @param {string} pharmacyId
 * @param {string} actorUserId
 * @param {string} targetUserId
 */
async function deactivateTeamMemberAtomic(pharmacyId, actorUserId, targetUserId) {
  const sql = getSql()
  const audit = prepareSecurityAuditEvent({
    pharmacyId,
    actorUserId,
    action: 'team_member_deactivated',
    targetUserId,
    result: 'success',
    metadata: { changed_fields: ['is_active'] },
  })
  const rows = await sql`
    WITH locked_admins AS (
      SELECT id
      FROM users
      WHERE pharmacy_id = ${pharmacyId}::uuid
        AND role = 'admin'
        AND is_active = true
      FOR UPDATE
    ),
    updated AS (
      UPDATE users AS u
      SET
        is_active = false,
        session_version = session_version + 1
      WHERE u.id = ${targetUserId}::uuid
        AND u.pharmacy_id = ${pharmacyId}::uuid
        AND u.is_active = true
        AND (
          u.role <> 'admin'
          OR (SELECT COUNT(*)::int FROM locked_admins) > 1
        )
      RETURNING u.id, u.email, u.nom, u.role, u.is_active, u.session_version, u.created_at
    ),
    audit AS (
      INSERT INTO security_audit_logs (
        pharmacy_id, actor_user_id, action, target_user_id, result, metadata
      )
      SELECT
        ${audit.pharmacyId}::uuid,
        ${audit.actorUserId}::uuid,
        ${audit.action},
        updated.id,
        ${audit.result},
        ${audit.metadataJson}::jsonb
      FROM updated
      RETURNING id
    )
    SELECT id, email, nom, role, is_active, session_version, created_at FROM updated
  `
  return rows[0] ?? null
}

/**
 * @param {string} pharmacyId
 * @param {string} actorUserId
 * @param {string} targetUserId
 */
async function reactivateTeamMemberAtomic(pharmacyId, actorUserId, targetUserId) {
  const sql = getSql()
  const audit = prepareSecurityAuditEvent({
    pharmacyId,
    actorUserId,
    action: 'team_member_activated',
    targetUserId,
    result: 'success',
    metadata: { changed_fields: ['is_active'] },
  })
  const rows = await sql`
    WITH updated AS (
      UPDATE users
      SET is_active = true
      WHERE id = ${targetUserId}::uuid
        AND pharmacy_id = ${pharmacyId}::uuid
        AND is_active = false
      RETURNING id, email, nom, role, is_active, session_version, created_at
    ),
    audit AS (
      INSERT INTO security_audit_logs (
        pharmacy_id, actor_user_id, action, target_user_id, result, metadata
      )
      SELECT
        ${audit.pharmacyId}::uuid,
        ${audit.actorUserId}::uuid,
        ${audit.action},
        updated.id,
        ${audit.result},
        ${audit.metadataJson}::jsonb
      FROM updated
      RETURNING id
    )
    SELECT id, email, nom, role, is_active, session_version, created_at FROM updated
  `
  return rows[0] ?? null
}

/**
 * Soft-disable / réactivation d’un membre (scoped pharmacie).
 *
 * @param {string} pharmacyId
 * @param {string} actorUserId
 * @param {string} targetUserId
 * @param {boolean} nextActive
 */
export async function setTeamMemberActive(
  pharmacyId,
  actorUserId,
  targetUserId,
  nextActive,
) {
  const pharmacy = requireAuditUuid(pharmacyId, 'pharmacy_id')
  const actor = requireAuditUuid(actorUserId, 'actor_user_id')
  const target = requireAuditUuid(targetUserId, 'target_user_id')
  requireStrictBoolean(nextActive, 'is_active', publicAuthError)

  if (nextActive === false && String(actor) === String(target)) {
    throw publicAuthError('Vous ne pouvez pas désactiver votre propre compte', 400)
  }

  const current = await findTeamMemberRow(pharmacy, target)
  if (!current) {
    throw publicAuthError('Utilisateur introuvable', 404)
  }

  const currentlyActive = coerceIsActive(current.is_active)
  if (currentlyActive === nextActive) {
    return mapMember(current)
  }

  if (nextActive === false) {
    if (
      isPlatformAdmin({
        userId: String(current.id),
        email: String(current.email || ''),
      })
    ) {
      throw publicAuthError('Compte plateforme protégé', 403)
    }

    const updated = await deactivateTeamMemberAtomic(pharmacy, actor, target)
    if (!updated) {
      // Course possible : dernier admin actif, ou déjà désactivé entre-temps.
      const again = await findTeamMemberRow(pharmacy, target)
      if (!again) {
        throw publicAuthError('Utilisateur introuvable', 404)
      }
      if (!coerceIsActive(again.is_active)) {
        return mapMember(again)
      }
      throw publicAuthError(
        'Impossible de désactiver le dernier administrateur actif',
        409,
      )
    }
    return mapMember(updated)
  }

  const updated = await reactivateTeamMemberAtomic(pharmacy, actor, target)
  if (!updated) {
    const again = await findTeamMemberRow(pharmacy, target)
    if (!again) {
      throw publicAuthError('Utilisateur introuvable', 404)
    }
    return mapMember(again)
  }
  return mapMember(updated)
}

/**
 * Mise à jour atomique nom/rôle/password/is_active (une statement Neon HTTP).
 *
 * Seuls les champs explicitement fournis (`hasNomUpdate` / `hasRoleUpdate` /
 * `hasActiveUpdate` / `hasPasswordChange`) sont réécrits ; les autres conservent
 * `u.nom` / `u.role` / `u.is_active` / `u.password_hash` (pas de valeur issue
 * d’une lecture préalable — évite les lost updates concurrents).
 *
 * Transitions (dernier admin actif, bump session) calculées sur l’état courant
 * de la ligne sous `FOR UPDATE` des admins actifs.
 *
 * Événements d’audit conditionnels dans la même instruction (params audit en fin
 * de template pour préserver l’ordre des mocks de test existants).
 *
 * @param {string} pharmacyId
 * @param {string} actorUserId
 * @param {string} targetUserId
 * @param {{
 *   hasNomUpdate: boolean,
 *   nom: string | null,
 *   hasRoleUpdate: boolean,
 *   role: 'admin' | 'staff' | null,
 *   hasActiveUpdate: boolean,
 *   nextActive: boolean | null,
 *   hasPasswordChange: boolean,
 *   passwordHash: string | null,
 * }} patch
 */
async function updateTeamMemberAtomic(pharmacyId, actorUserId, targetUserId, patch) {
  const sql = getSql()
  const nom = patch.hasNomUpdate ? patch.nom : null
  const role = patch.hasRoleUpdate ? patch.role : null
  const nextActive = patch.hasActiveUpdate ? patch.nextActive : null
  const passwordHash = patch.hasPasswordChange ? patch.passwordHash : null

  const auditUpdated = prepareSecurityAuditEvent({
    pharmacyId,
    actorUserId,
    action: 'team_member_updated',
    targetUserId,
    result: 'success',
    metadata: { changed_fields: ['nom'] },
  })
  const auditRole = prepareSecurityAuditEvent({
    pharmacyId,
    actorUserId,
    action: 'team_member_role_changed',
    targetUserId,
    result: 'success',
    metadata: { changed_fields: ['role'] },
  })
  const auditPassword = prepareSecurityAuditEvent({
    pharmacyId,
    actorUserId,
    action: 'team_member_password_changed',
    targetUserId,
    result: 'success',
    metadata: { changed_fields: ['password'] },
  })
  const auditActivated = prepareSecurityAuditEvent({
    pharmacyId,
    actorUserId,
    action: 'team_member_activated',
    targetUserId,
    result: 'success',
    metadata: { changed_fields: ['is_active'] },
  })
  const auditDeactivated = prepareSecurityAuditEvent({
    pharmacyId,
    actorUserId,
    action: 'team_member_deactivated',
    targetUserId,
    result: 'success',
    metadata: { changed_fields: ['is_active'] },
  })

  const rows = await sql`
    WITH locked_admins AS (
      SELECT id
      FROM users
      WHERE pharmacy_id = ${pharmacyId}::uuid
        AND role = 'admin'
        AND is_active = true
      FOR UPDATE
    ),
    updated AS (
      UPDATE users AS u
      SET
        nom = CASE
          WHEN ${patch.hasNomUpdate}::boolean THEN ${nom}
          ELSE u.nom
        END,
        role = CASE
          WHEN ${patch.hasRoleUpdate}::boolean THEN ${role}
          ELSE u.role
        END,
        password_hash = CASE
          WHEN ${patch.hasPasswordChange}::boolean THEN ${passwordHash}
          ELSE u.password_hash
        END,
        is_active = CASE
          WHEN ${patch.hasActiveUpdate}::boolean THEN ${nextActive}
          ELSE u.is_active
        END,
        session_version = u.session_version
          + CASE WHEN ${patch.hasPasswordChange}::boolean THEN 1 ELSE 0 END
          + CASE
              WHEN ${patch.hasActiveUpdate}::boolean
                AND ${nextActive}::boolean = false
                AND u.is_active = true
              THEN 1
              ELSE 0
            END
      WHERE u.id = ${targetUserId}::uuid
        AND u.pharmacy_id = ${pharmacyId}::uuid
        AND (
          NOT (u.role = 'admin' AND u.is_active = true)
          OR (
            (
              CASE
                WHEN ${patch.hasRoleUpdate}::boolean THEN ${role}
                ELSE u.role
              END
            ) = 'admin'
            AND (
              CASE
                WHEN ${patch.hasActiveUpdate}::boolean THEN ${nextActive}
                ELSE u.is_active
              END
            ) = true
          )
          OR (SELECT COUNT(*)::int FROM locked_admins) > 1
        )
      RETURNING u.id, u.email, u.nom, u.role, u.is_active, u.session_version, u.created_at
    ),
    audit_updated AS (
      INSERT INTO security_audit_logs (
        pharmacy_id, actor_user_id, action, target_user_id, result, metadata
      )
      SELECT
        ${auditUpdated.pharmacyId}::uuid,
        ${auditUpdated.actorUserId}::uuid,
        ${auditUpdated.action},
        updated.id,
        ${auditUpdated.result},
        ${auditUpdated.metadataJson}::jsonb
      FROM updated
      WHERE ${patch.hasNomUpdate}::boolean
      RETURNING 1
    ),
    audit_role AS (
      INSERT INTO security_audit_logs (
        pharmacy_id, actor_user_id, action, target_user_id, result, metadata
      )
      SELECT
        ${auditRole.pharmacyId}::uuid,
        ${auditRole.actorUserId}::uuid,
        ${auditRole.action},
        updated.id,
        ${auditRole.result},
        ${auditRole.metadataJson}::jsonb
      FROM updated
      WHERE ${patch.hasRoleUpdate}::boolean
      RETURNING 1
    ),
    audit_password AS (
      INSERT INTO security_audit_logs (
        pharmacy_id, actor_user_id, action, target_user_id, result, metadata
      )
      SELECT
        ${auditPassword.pharmacyId}::uuid,
        ${auditPassword.actorUserId}::uuid,
        ${auditPassword.action},
        updated.id,
        ${auditPassword.result},
        ${auditPassword.metadataJson}::jsonb
      FROM updated
      WHERE ${patch.hasPasswordChange}::boolean
      RETURNING 1
    ),
    audit_activated AS (
      INSERT INTO security_audit_logs (
        pharmacy_id, actor_user_id, action, target_user_id, result, metadata
      )
      SELECT
        ${auditActivated.pharmacyId}::uuid,
        ${auditActivated.actorUserId}::uuid,
        ${auditActivated.action},
        updated.id,
        ${auditActivated.result},
        ${auditActivated.metadataJson}::jsonb
      FROM updated
      WHERE ${patch.hasActiveUpdate}::boolean AND ${nextActive}::boolean = true
      RETURNING 1
    ),
    audit_deactivated AS (
      INSERT INTO security_audit_logs (
        pharmacy_id, actor_user_id, action, target_user_id, result, metadata
      )
      SELECT
        ${auditDeactivated.pharmacyId}::uuid,
        ${auditDeactivated.actorUserId}::uuid,
        ${auditDeactivated.action},
        updated.id,
        ${auditDeactivated.result},
        ${auditDeactivated.metadataJson}::jsonb
      FROM updated
      WHERE ${patch.hasActiveUpdate}::boolean AND ${nextActive}::boolean = false
      RETURNING 1
    )
    SELECT id, email, nom, role, is_active, session_version, created_at FROM updated
  `
  return rows[0] ?? null
}

/**
 * @param {string} pharmacyId
 * @param {string} actorUserId
 * @param {string} targetUserId
 * @param {{ nom?: string, role?: string, password?: string, is_active?: boolean }} input
 */
export async function updateTeamMember(
  pharmacyId,
  actorUserId,
  targetUserId,
  input,
) {
  const pharmacy = requireAuditUuid(pharmacyId, 'pharmacy_id')
  const actor = requireAuditUuid(actorUserId, 'actor_user_id')
  const target = requireAuditUuid(targetUserId, 'target_user_id')
  const hasNomUpdate = input?.nom !== undefined
  const hasRoleUpdate = input?.role !== undefined
  const hasActiveUpdate = Object.prototype.hasOwnProperty.call(
    input ?? {},
    'is_active',
  )
  const rawPassword = input?.password
  const wantsPasswordChange =
    rawPassword != null && rawPassword !== ''
  /** @type {string} */
  let password = ''
  if (wantsPasswordChange) {
    password = assertPasswordUtf8ByteLimit(rawPassword)
  }
  const hasPasswordChange = Boolean(password)
  const hasProfileUpdate = hasNomUpdate || hasRoleUpdate || hasPasswordChange

  if (!hasProfileUpdate && !hasActiveUpdate) {
    throw publicAuthError('Aucune modification fournie', 400)
  }

  if (hasActiveUpdate) {
    requireStrictBoolean(input.is_active, 'is_active', publicAuthError)
  }

  // is_active seul : réutilise le chemin soft-disable / réactivation dédié.
  if (!hasProfileUpdate && hasActiveUpdate) {
    return setTeamMemberActive(pharmacy, actor, target, input.is_active)
  }

  const nextNom = hasNomUpdate ? String(input.nom).trim() : null
  if (hasNomUpdate && !nextNom) {
    throw publicAuthError('Le nom est obligatoire', 400)
  }

  /** @type {'admin' | 'staff' | null} */
  const nextRole = hasRoleUpdate ? normalizeRole(input.role) : null
  /** @type {boolean | null} */
  const nextActive = hasActiveUpdate ? input.is_active : null

  if (hasActiveUpdate && nextActive === false) {
    if (String(actor) === String(target)) {
      throw publicAuthError('Vous ne pouvez pas désactiver votre propre compte', 400)
    }
  }

  if (hasPasswordChange && password.length < 8) {
    throw publicAuthError(
      'Le mot de passe doit contenir au moins 8 caractères',
      400,
    )
  }

  // Lecture uniquement pour existence / garde plateforme — jamais pour réécrire
  // les champs non fournis (valeurs effectives résolues en SQL sur u.*).
  const current = await findTeamMemberRow(pharmacy, target)
  if (!current) {
    throw publicAuthError('Utilisateur introuvable', 404)
  }

  if (
    hasActiveUpdate &&
    nextActive === false &&
    isPlatformAdmin({
      userId: String(current.id),
      email: String(current.email || ''),
    })
  ) {
    throw publicAuthError('Compte plateforme protégé', 403)
  }

  const passwordHash = hasPasswordChange
    ? await hashPasswordWithBcrypt(password, BCRYPT_ROUNDS)
    : null

  try {
    const updated = await updateTeamMemberAtomic(pharmacy, actor, target, {
      hasNomUpdate,
      nom: nextNom,
      hasRoleUpdate,
      role: nextRole,
      hasActiveUpdate,
      nextActive,
      hasPasswordChange,
      passwordHash,
    })

    if (!updated) {
      const again = await findTeamMemberRow(pharmacy, target)
      if (!again) {
        throw publicAuthError('Utilisateur introuvable', 404)
      }
      const effectiveRole = hasRoleUpdate
        ? /** @type {'admin' | 'staff'} */ (nextRole)
        : String(again.role) === 'admin'
          ? 'admin'
          : 'staff'
      const effectiveActive = hasActiveUpdate
        ? /** @type {boolean} */ (nextActive)
        : coerceIsActive(again.is_active)
      const losesActiveAdmin =
        coerceIsActive(again.is_active) &&
        String(again.role) === 'admin' &&
        !(effectiveRole === 'admin' && effectiveActive === true)
      if (losesActiveAdmin) {
        throw publicAuthError(
          hasActiveUpdate && nextActive === false
            ? 'Impossible de désactiver le dernier administrateur actif'
            : 'Impossible de retirer le dernier administrateur',
          409,
        )
      }
      throw publicAuthError('Mise à jour impossible', 409)
    }

    return mapMember(updated)
  } catch (err) {
    if (err instanceof HttpError) throw err
    throw internalHttpError(err)
  }
}

/**
 * @param {string} pharmacyId
 * @param {string} actorUserId
 * @param {string} targetUserId
 */
export async function deleteTeamMember(pharmacyId, actorUserId, targetUserId) {
  const pharmacy = requireAuditUuid(pharmacyId, 'pharmacy_id')
  const actor = requireAuditUuid(actorUserId, 'actor_user_id')
  const target = requireAuditUuid(targetUserId, 'target_user_id')

  if (String(actor) === String(target)) {
    throw publicAuthError('Vous ne pouvez pas supprimer votre propre compte', 400)
  }

  try {
    const sql = getSql()
    const existing = await sql`
      SELECT id, role
      FROM users
      WHERE id = ${target}::uuid
        AND pharmacy_id = ${pharmacy}::uuid
      LIMIT 1
    `
    const current = existing[0]
    if (!current) {
      throw publicAuthError('Utilisateur introuvable', 404)
    }

    if (current.role === 'admin') {
      const [{ count }] = await sql`
        SELECT COUNT(*)::int AS count
        FROM users
        WHERE pharmacy_id = ${pharmacy}::uuid
          AND role = 'admin'
      `
      if (count <= 1) {
        throw publicAuthError(
          'Impossible de supprimer le dernier administrateur',
          409,
        )
      }
    }

    const audit = prepareSecurityAuditEvent({
      pharmacyId: pharmacy,
      actorUserId: actor,
      action: 'team_member_deleted',
      targetUserId: target,
      result: 'success',
    })

    // DELETE + audit atomiques ; pas de FK users sur target (rétention après delete).
    const deleted = await sql`
      WITH deleted AS (
        DELETE FROM users
        WHERE id = ${target}::uuid
          AND pharmacy_id = ${pharmacy}::uuid
        RETURNING id
      ),
      audit AS (
        INSERT INTO security_audit_logs (
          pharmacy_id, actor_user_id, action, target_user_id, result, metadata
        )
        SELECT
          ${audit.pharmacyId}::uuid,
          ${audit.actorUserId}::uuid,
          ${audit.action},
          deleted.id,
          ${audit.result},
          ${audit.metadataJson}::jsonb
        FROM deleted
        RETURNING id
      )
      SELECT id FROM deleted
    `
    if (!deleted[0]) {
      throw publicAuthError('Utilisateur introuvable', 404)
    }
  } catch (err) {
    if (err instanceof HttpError) throw err
    logServerError('team/deleteTeamMember', err)
    throw internalHttpError(err)
  }
}
