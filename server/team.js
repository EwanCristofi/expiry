import { randomBytes } from 'node:crypto'
import { publicAuthError } from './auth.js'
import { createSql } from './db.js'
import { HttpError, internalHttpError, logServerError } from './httpError.js'
import { parseRequiredEmail } from './normalizeEmail.js'
import { NAME_MAX_LENGTH, parseRequiredName } from './parseRequiredName.js'
import {
  assertPasswordUtf8ByteLimit,
  hashPasswordWithBcrypt,
} from './passwordLimit.js'
import {
  isPlatformAdmin,
  isReservedPlatformAdminEmail,
} from './platformAdmin.js'
import { requireAuditUuid } from './securityAudit.js'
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
 * Extrait le token `expiry:*` d’une erreur PostgreSQL DEFINER.
 * @param {unknown} err
 * @returns {string | null}
 */
function expiryToken(err) {
  const message = String(
    /** @type {{ message?: unknown, detail?: unknown }} */ (err)?.message ??
      /** @type {{ detail?: unknown }} */ (err)?.detail ??
      '',
  )
  const match = message.match(/expiry:[a-z0-9_]+/i)
  return match ? match[0].toLowerCase() : null
}

/**
 * Traduit SQLSTATE / tokens M017 → HttpError métier.
 * Retourne `null` si l’erreur n’est pas reconnue (à remonter en 500).
 *
 * @param {unknown} err
 * @param {{ lastAdminActiveAs?: 'deactivate' | 'demote' }} [opts]
 * @returns {HttpError | null}
 */
function mapTeamDefinerError(err, opts = {}) {
  if (err instanceof HttpError) return err
  const code = String(/** @type {{ code?: unknown }} */ (err)?.code ?? '')
  const token = expiryToken(err)

  if (isUniqueViolation(err)) {
    return publicAuthError('Cet email est déjà utilisé', 409)
  }
  if (code === 'P0404' || token === 'expiry:not_found') {
    return publicAuthError('Utilisateur introuvable', 404)
  }
  if (token === 'expiry:last_admin') {
    return publicAuthError(
      'Impossible de supprimer le dernier administrateur',
      409,
    )
  }
  if (token === 'expiry:last_admin_active') {
    if (opts.lastAdminActiveAs === 'demote') {
      return publicAuthError(
        'Impossible de retirer le dernier administrateur',
        409,
      )
    }
    return publicAuthError(
      'Impossible de désactiver le dernier administrateur actif',
      409,
    )
  }
  if (token === 'expiry:conflict') {
    return publicAuthError('Mise à jour impossible', 409)
  }
  // P0409 sans token exploitable : message selon le contexte d’appel.
  if (code === 'P0409') {
    if (opts.lastAdminActiveAs === 'demote') {
      return publicAuthError(
        'Impossible de retirer le dernier administrateur',
        409,
      )
    }
    return publicAuthError(
      'Impossible de désactiver le dernier administrateur actif',
      409,
    )
  }
  if (code === '22023' || token === 'expiry:bad_param') {
    return publicAuthError('Paramètres invalides', 400)
  }
  return null
}

/**
 * Projection publique (team_member_public) — jamais password_hash / session_version.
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
    FROM public.team_member_find(
      ${pharmacyId}::uuid,
      ${targetUserId}::uuid
    )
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
    FROM public.team_member_list(${pharmacyId}::uuid)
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
  // FAIL-02 — type / format / longueur avant bcrypt et SQL.
  const email = parseRequiredEmail(input?.email)
  // PARTIAL-02 — nom membre : type / trim / non vide / max avant bcrypt et SQL.
  const nom = parseRequiredName(input?.nom, {
    throwError: (message) => {
      throw publicAuthError(message, 400)
    },
    typeMessage: 'Le nom doit être une chaîne de caractères',
    emptyMessage: 'Email et nom obligatoires',
    tooLongMessage: `Le nom ne peut pas dépasser ${NAME_MAX_LENGTH} caractères`,
  })
  const role = normalizeRole(input?.role)
  const rawPassword = input?.password

  if (isReservedPlatformAdminEmail(email)) {
    throw publicAuthError('Cet email est déjà utilisé', 409)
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

  try {
    const rows = await sql`
      SELECT id, email, nom, role, is_active, created_at
      FROM public.team_member_create(
        ${pharmacy}::uuid,
        ${actor}::uuid,
        ${email},
        ${nom},
        ${role},
        ${passwordHash}
      )
    `
    if (!rows[0]) {
      throw internalHttpError(
        new Error('team_member_create returned no row'),
      )
    }
    return {
      user: mapMember(rows[0]),
      temporaryPassword: input?.password ? null : password,
    }
  } catch (err) {
    if (err instanceof HttpError) throw err
    const mapped = mapTeamDefinerError(err)
    if (mapped) throw mapped
    throw internalHttpError(err)
  }
}

/**
 * Soft-disable / réactivation d’un membre (scoped pharmacie).
 * Atomicité + audit : `public.team_member_set_active` (M017).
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

  // Garde plateforme / existence avant mutation (hors DEFINER).
  const current = await findTeamMemberRow(pharmacy, target)
  if (!current) {
    throw publicAuthError('Utilisateur introuvable', 404)
  }

  if (
    nextActive === false &&
    isPlatformAdmin({
      userId: String(current.id),
      email: String(current.email || ''),
    })
  ) {
    throw publicAuthError('Compte plateforme protégé', 403)
  }

  // Idempotence déjà gérée en SQL ; court-circuit JS évite un round-trip inutile.
  if (coerceIsActive(current.is_active) === nextActive) {
    return mapMember(current)
  }

  const sql = getSql()
  try {
    const rows = await sql`
      SELECT id, email, nom, role, is_active, session_version, created_at
      FROM public.team_member_set_active(
        ${pharmacy}::uuid,
        ${actor}::uuid,
        ${target}::uuid,
        ${nextActive}::boolean
      )
    `
    if (!rows[0]) {
      throw publicAuthError('Utilisateur introuvable', 404)
    }
    return mapMember(rows[0])
  } catch (err) {
    const mapped = mapTeamDefinerError(err, { lastAdminActiveAs: 'deactivate' })
    if (mapped) {
      // Course : déjà désactivé entre-temps → conflit / last_admin → relecture.
      if (
        mapped.status === 409 &&
        nextActive === false &&
        (expiryToken(err) === 'expiry:conflict' ||
          expiryToken(err) === 'expiry:last_admin_active' ||
          String(/** @type {{ code?: unknown }} */ (err)?.code) === 'P0409')
      ) {
        const again = await findTeamMemberRow(pharmacy, target)
        if (!again) {
          throw publicAuthError('Utilisateur introuvable', 404)
        }
        if (!coerceIsActive(again.is_active)) {
          return mapMember(again)
        }
      }
      throw mapped
    }
    throw internalHttpError(err)
  }
}

/**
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
async function updateTeamMemberViaDefiner(
  pharmacyId,
  actorUserId,
  targetUserId,
  patch,
) {
  const sql = getSql()
  const rows = await sql`
    SELECT id, email, nom, role, is_active, session_version, created_at
    FROM public.team_member_update(
      ${pharmacyId}::uuid,
      ${actorUserId}::uuid,
      ${targetUserId}::uuid,
      ${patch.hasNomUpdate}::boolean,
      ${patch.nom},
      ${patch.hasRoleUpdate}::boolean,
      ${patch.role},
      ${patch.hasActiveUpdate}::boolean,
      ${patch.nextActive},
      ${patch.hasPasswordChange}::boolean,
      ${patch.passwordHash}
    )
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

  // is_active seul : chemin dédié set_active (idempotence + audit M017).
  if (!hasProfileUpdate && hasActiveUpdate) {
    return setTeamMemberActive(pharmacy, actor, target, input.is_active)
  }

  // PARTIAL-02 — si `nom` est fourni : valider avant toute lecture/écriture SQL.
  /** @type {string | null} */
  let nextNom = null
  if (hasNomUpdate) {
    nextNom = parseRequiredName(input.nom, {
      throwError: (message) => {
        throw publicAuthError(message, 400)
      },
      typeMessage: 'Le nom doit être une chaîne de caractères',
      emptyMessage: 'Le nom est obligatoire',
      tooLongMessage: `Le nom ne peut pas dépasser ${NAME_MAX_LENGTH} caractères`,
    })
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

  const lastAdminActiveAs =
    hasActiveUpdate && nextActive === false ? 'deactivate' : 'demote'

  try {
    const updated = await updateTeamMemberViaDefiner(pharmacy, actor, target, {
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
      throw publicAuthError('Mise à jour impossible', 409)
    }

    return mapMember(updated)
  } catch (err) {
    const mapped = mapTeamDefinerError(err, { lastAdminActiveAs })
    if (mapped) throw mapped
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

  // Même garde plateforme que set_active / update (cible, pas l’acteur).
  const current = await findTeamMemberRow(pharmacy, target)
  if (!current) {
    throw publicAuthError('Utilisateur introuvable', 404)
  }
  if (
    isPlatformAdmin({
      userId: String(current.id),
      email: String(current.email || ''),
    })
  ) {
    throw publicAuthError('Compte plateforme protégé', 403)
  }

  const sql = getSql()
  try {
    const deleted = await sql`
      SELECT public.team_member_delete(
        ${pharmacy}::uuid,
        ${actor}::uuid,
        ${target}::uuid
      ) AS id
    `
    if (!deleted[0]?.id) {
      throw publicAuthError('Utilisateur introuvable', 404)
    }
  } catch (err) {
    const mapped = mapTeamDefinerError(err)
    if (mapped) throw mapped
    if (err instanceof HttpError) throw err
    logServerError('team/deleteTeamMember', err)
    throw internalHttpError(err)
  }
}
