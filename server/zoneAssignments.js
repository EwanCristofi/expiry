/**
 * Gestion admin des affectations zone ↔ utilisateurs.
 * Lectures/écritures uniquement ici et au login (computeAccessibleZoneIds).
 */

import { sql, withPharmacy } from './db.js'
import { HttpError, publicHttpError } from './httpError.js'
import { requireAuditUuid } from './securityAudit.js'

/** @type {typeof withPharmacy} */
let withPharmacyImpl = withPharmacy
/** @type {typeof sql} */
let sqlImpl = sql

/**
 * Injection DB (tests uniquement).
 * @param {{ withPharmacy?: typeof withPharmacy, sql?: typeof sql } | null} overrides
 */
export function setZoneAssignmentsDbForTests(overrides) {
  if (overrides == null) {
    withPharmacyImpl = withPharmacy
    sqlImpl = sql
    return
  }
  if (overrides.withPharmacy) withPharmacyImpl = overrides.withPharmacy
  if (overrides.sql) sqlImpl = overrides.sql
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/**
 * @param {unknown} raw
 * @returns {string[]}
 */
export function parseAssigneeUserIds(raw) {
  if (raw === undefined || raw === null) {
    throw publicHttpError('La liste user_ids est obligatoire', 400)
  }
  if (!Array.isArray(raw)) {
    throw publicHttpError('user_ids doit être un tableau', 400)
  }
  if (raw.length > 200) {
    throw publicHttpError('Trop d’utilisateurs dans la sélection', 400)
  }

  /** @type {string[]} */
  const ids = []
  const seen = new Set()
  for (const item of raw) {
    if (typeof item !== 'string' || !UUID_RE.test(item)) {
      throw publicHttpError('Identifiant utilisateur invalide', 400)
    }
    const id = item.toLowerCase()
    if (seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return ids
}

/**
 * Zones accessibles : sans affectation ∪ affectées à l’utilisateur.
 * À appeler uniquement à la connexion / inscription (withPharmacy).
 *
 * @param {string} pharmacyId
 * @param {string} userId
 * @returns {Promise<number[]>}
 */
export async function computeAccessibleZoneIds(pharmacyId, userId) {
  const pharmacy = requireAuditUuid(pharmacyId, 'pharmacy_id')
  const user = requireAuditUuid(userId, 'user_id')

  const [rows] = await withPharmacyImpl(pharmacy, [
    sqlImpl`
      SELECT z.id
      FROM zones_stockage z
      WHERE NOT EXISTS (
        SELECT 1
        FROM zone_user_assignments a
        WHERE a.zone_id = z.id
      )
      OR EXISTS (
        SELECT 1
        FROM zone_user_assignments a
        WHERE a.zone_id = z.id
          AND a.user_id = ${user}::uuid
      )
      ORDER BY z.id ASC
    `,
  ])

  return (rows ?? []).map((row) => Number(row.id)).filter((id) => id >= 1)
}

/**
 * @param {string} pharmacyId
 * @param {number} zoneId
 * @returns {Promise<string[]>}
 */
export async function listZoneAssignees(pharmacyId, zoneId) {
  const pharmacy = requireAuditUuid(pharmacyId, 'pharmacy_id')
  if (!Number.isSafeInteger(zoneId) || zoneId < 1) {
    throw publicHttpError('Identifiant de zone invalide', 400)
  }

  const [zones, rows] = await withPharmacyImpl(pharmacy, [
    sqlImpl`
      SELECT id FROM zones_stockage WHERE id = ${zoneId}
    `,
    sqlImpl`
      SELECT user_id
      FROM zone_user_assignments
      WHERE zone_id = ${zoneId}
      ORDER BY user_id ASC
    `,
  ])

  if (!zones?.[0]) {
    throw publicHttpError('Zone introuvable', 404)
  }

  return (rows ?? []).map((row) => String(row.user_id))
}

/**
 * Remplace intégralement les affectations d’une zone.
 * Tableau vide → zone partagée (aucune ligne).
 *
 * @param {string} pharmacyId
 * @param {number} zoneId
 * @param {unknown} rawUserIds
 * @returns {Promise<{ user_ids: string[] }>}
 */
export async function replaceZoneAssignees(pharmacyId, zoneId, rawUserIds) {
  const pharmacy = requireAuditUuid(pharmacyId, 'pharmacy_id')
  if (!Number.isSafeInteger(zoneId) || zoneId < 1) {
    throw publicHttpError('Identifiant de zone invalide', 400)
  }
  const userIds = parseAssigneeUserIds(rawUserIds)

  try {
    // Validation avant mutation (évite un DELETE si les user_ids sont invalides).
    const validateQueries = [
      sqlImpl`
        SELECT id FROM zones_stockage WHERE id = ${zoneId}
      `,
    ]
    if (userIds.length > 0) {
      validateQueries.push(sqlImpl`
        SELECT id
        FROM users
        WHERE pharmacy_id = ${pharmacy}::uuid
          AND id = ANY(${userIds}::uuid[])
      `)
    }
    const validated = await withPharmacyImpl(pharmacy, validateQueries)
    if (!validated[0]?.[0]) {
      throw publicHttpError('Zone introuvable', 404)
    }
    if (userIds.length > 0) {
      const foundUsers = validated[1] ?? []
      if (foundUsers.length !== userIds.length) {
        throw publicHttpError(
          'Un ou plusieurs utilisateurs sont introuvables dans cette pharmacie',
          400,
        )
      }
    }

    const mutateQueries = [
      sqlImpl`
        DELETE FROM zone_user_assignments
        WHERE zone_id = ${zoneId}
      `,
    ]
    if (userIds.length > 0) {
      mutateQueries.push(sqlImpl`
        INSERT INTO zone_user_assignments (pharmacy_id, zone_id, user_id)
        SELECT ${pharmacy}::uuid, ${zoneId}, u.id
        FROM users u
        WHERE u.pharmacy_id = ${pharmacy}::uuid
          AND u.id = ANY(${userIds}::uuid[])
      `)
    }
    mutateQueries.push(sqlImpl`
      SELECT user_id
      FROM zone_user_assignments
      WHERE zone_id = ${zoneId}
      ORDER BY user_id ASC
    `)

    const mutated = await withPharmacyImpl(pharmacy, mutateQueries)
    const finalRows = mutated[mutated.length - 1] ?? []
    return {
      user_ids: finalRows.map((row) => String(row.user_id)),
    }
  } catch (err) {
    if (err instanceof HttpError) throw err
    // FK composite / violation → utilisateur ou zone hors pharmacie.
    if (err?.code === '23503') {
      throw publicHttpError(
        'Un ou plusieurs utilisateurs sont introuvables dans cette pharmacie',
        400,
      )
    }
    throw err
  }
}
