/**
 * Gestion admin des affectations zone ↔ utilisateurs.
 * Lectures/écritures uniquement ici et au login (computeAccessibleZoneIds).
 */

import { sql, withPharmacy } from './db.js'
import { HttpError, publicHttpError } from './httpError.js'
import { requireAuditUuid } from './securityAudit.js'
import { ZONE_IDS_MAX_COUNT } from './zoneScope.js'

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

/**
 * @param {unknown} raw
 * @returns {number[]}
 */
export function parseAssigneeZoneIds(raw) {
  if (raw === undefined || raw === null) {
    throw publicHttpError('La liste zone_ids est obligatoire', 400)
  }
  if (!Array.isArray(raw)) {
    throw publicHttpError('zone_ids doit être un tableau', 400)
  }
  if (raw.length > ZONE_IDS_MAX_COUNT) {
    throw publicHttpError('Trop de zones dans la sélection', 400)
  }

  /** @type {number[]} */
  const ids = []
  const seen = new Set()
  for (const item of raw) {
    const id =
      typeof item === 'number'
        ? item
        : typeof item === 'string' && /^\d+$/.test(item)
          ? Number(item)
          : NaN
    if (!Number.isSafeInteger(id) || id < 1) {
      throw publicHttpError('Identifiant de zone invalide', 400)
    }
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
 * @param {{ id?: unknown, nom_zone?: unknown, name?: unknown, assigned?: unknown, shared?: unknown }} row
 * @returns {{ id: number, name: string, assigned: boolean, shared: boolean }}
 */
function mapUserZoneRow(row) {
  const id = Number(row.id)
  return {
    id,
    name: String(row.nom_zone ?? row.name ?? ''),
    assigned: Boolean(row.assigned),
    shared: Boolean(row.shared),
  }
}

/**
 * Toutes les zones de la pharmacie, avec affectation explicite à l’employé
 * et état partagé (0 affectation = accessible à toute la pharmacie).
 *
 * @param {string} pharmacyId
 * @param {string} userId
 * @returns {Promise<{ zones: Array<{ id: number, name: string, assigned: boolean, shared: boolean }> }>}
 */
export async function listUserZoneAssignments(pharmacyId, userId) {
  const pharmacy = requireAuditUuid(pharmacyId, 'pharmacy_id')
  const user = requireAuditUuid(userId, 'user_id')

  const [users, rows] = await withPharmacyImpl(pharmacy, [
    sqlImpl`
      SELECT id
      FROM users
      WHERE pharmacy_id = ${pharmacy}::uuid
        AND id = ${user}::uuid
    `,
    sqlImpl`
      SELECT
        z.id,
        z.nom_zone,
        EXISTS (
          SELECT 1
          FROM zone_user_assignments a
          WHERE a.zone_id = z.id
            AND a.user_id = ${user}::uuid
        ) AS assigned,
        NOT EXISTS (
          SELECT 1
          FROM zone_user_assignments a
          WHERE a.zone_id = z.id
        ) AS shared
      FROM zones_stockage z
      ORDER BY z.nom_zone ASC, z.id ASC
    `,
  ])

  if (!users?.[0]) {
    throw publicHttpError('Utilisateur introuvable', 404)
  }

  return {
    zones: (rows ?? [])
      .map(mapUserZoneRow)
      .filter((zone) => Number.isSafeInteger(zone.id) && zone.id >= 1),
  }
}

/**
 * Remplace les affectations explicites d’un employé (toutes ses lignes).
 * Ne touche jamais les affectations des autres utilisateurs.
 * Tableau vide → suppression de toutes ses affectations explicites.
 *
 * @param {string} pharmacyId
 * @param {string} userId
 * @param {unknown} rawZoneIds
 * @returns {Promise<{ zones: Array<{ id: number, name: string, assigned: boolean, shared: boolean }> }>}
 */
export async function replaceUserZoneAssignments(
  pharmacyId,
  userId,
  rawZoneIds,
) {
  const pharmacy = requireAuditUuid(pharmacyId, 'pharmacy_id')
  const user = requireAuditUuid(userId, 'user_id')
  const zoneIds = parseAssigneeZoneIds(rawZoneIds)

  try {
    // Validation avant mutation (évite un DELETE si les zone_ids sont invalides).
    const validateQueries = [
      sqlImpl`
        SELECT id
        FROM users
        WHERE pharmacy_id = ${pharmacy}::uuid
          AND id = ${user}::uuid
      `,
    ]
    if (zoneIds.length > 0) {
      validateQueries.push(sqlImpl`
        SELECT id
        FROM zones_stockage
        WHERE id = ANY(${zoneIds}::int[])
      `)
    }
    const validated = await withPharmacyImpl(pharmacy, validateQueries)
    if (!validated[0]?.[0]) {
      throw publicHttpError('Utilisateur introuvable', 404)
    }
    if (zoneIds.length > 0) {
      const foundZones = validated[1] ?? []
      if (foundZones.length !== zoneIds.length) {
        throw publicHttpError(
          'Une ou plusieurs zones sont introuvables dans cette pharmacie',
          400,
        )
      }
    }

    const mutateQueries = [
      sqlImpl`
        DELETE FROM zone_user_assignments
        WHERE user_id = ${user}::uuid
      `,
    ]
    if (zoneIds.length > 0) {
      mutateQueries.push(sqlImpl`
        INSERT INTO zone_user_assignments (pharmacy_id, zone_id, user_id)
        SELECT ${pharmacy}::uuid, z.id, ${user}::uuid
        FROM zones_stockage z
        WHERE z.id = ANY(${zoneIds}::int[])
      `)
    }

    await withPharmacyImpl(pharmacy, mutateQueries)
    return listUserZoneAssignments(pharmacy, user)
  } catch (err) {
    if (err instanceof HttpError) throw err
    // FK composite / violation → utilisateur ou zone hors pharmacie.
    if (err?.code === '23503') {
      throw publicHttpError(
        'Une ou plusieurs zones sont introuvables dans cette pharmacie',
        400,
      )
    }
    throw err
  }
}
