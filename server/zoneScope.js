/**
 * Périmètre zones : claim JWT `zone_ids` + bypass admin (rôle DB uniquement).
 * Aucune lecture de la table d’affectations ici.
 */

import { publicHttpError } from './httpError.js'

/** Plafond d’IDs dans le claim (cookie ~4 Ko). */
export const ZONE_IDS_MAX_COUNT = 500

/** Taille max du JWT sérialisé avant Set-Cookie (marge sous 4096). */
export const JWT_MAX_BYTES = 3500

export const ZONE_IDS_CLAIM_INVALID_MESSAGE = 'Session invalide (zones)'

export const ZONE_ACCESS_DENIED_MESSAGE =
  'Accès non autorisé à cette zone de stockage'

/**
 * @typedef {{ isAdmin: boolean, zoneIds: number[] }} ZoneScope
 */

/**
 * Rôle admin issu de la session DB (jamais du claim JWT `role`).
 * @param {unknown} role
 * @returns {boolean}
 */
export function isPharmacyAdminRole(role) {
  return String(role ?? '').toLowerCase() === 'admin'
}

/**
 * Normalise un tableau d’IDs de zones pour signature JWT.
 * `undefined` → `[]` (émission toujours présente).
 * Valeur invalide → `null`.
 *
 * @param {unknown} raw
 * @returns {number[] | null}
 */
export function normalizeZoneIdsForSign(raw) {
  if (raw === undefined) return []
  return parseZoneIdsArray(raw)
}

/**
 * Parse strict du claim JWT `zone_ids`.
 * Absent / invalide → `null` (fail-closed).
 * `[]` est valide.
 *
 * @param {unknown} raw
 * @returns {number[] | null}
 */
export function parseJwtZoneIds(raw) {
  if (raw === undefined || raw === null) return null
  return parseZoneIdsArray(raw)
}

/**
 * @param {unknown} raw
 * @returns {number[] | null}
 */
function parseZoneIdsArray(raw) {
  if (!Array.isArray(raw)) return null
  if (raw.length > ZONE_IDS_MAX_COUNT) return null

  /** @type {number[]} */
  const out = []
  const seen = new Set()

  for (const item of raw) {
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 1) {
      return null
    }
    if (seen.has(item)) return null
    seen.add(item)
    out.push(item)
  }

  return out
}

/**
 * Construit le scope métier depuis la session auth.
 * `zoneIds` doivent provenir du JWT vérifié ; `isAdmin` du rôle DB.
 *
 * @param {{ role?: unknown, zoneIds?: unknown }} auth
 * @returns {ZoneScope}
 */
export function resolveZoneScope(auth) {
  const zoneIds = Array.isArray(auth?.zoneIds) ? auth.zoneIds : null
  if (zoneIds === null) {
    throw publicHttpError(ZONE_IDS_CLAIM_INVALID_MESSAGE, 401)
  }
  return {
    isAdmin: isPharmacyAdminRole(auth?.role),
    zoneIds,
  }
}

/**
 * @param {number} zoneId
 * @param {ZoneScope} scope
 * @returns {boolean}
 */
export function zoneIdInScope(zoneId, scope) {
  if (scope.isAdmin) return true
  return scope.zoneIds.includes(zoneId)
}

/**
 * Refuse si la zone n’est pas dans le périmètre staff.
 * @param {number} zoneId
 * @param {ZoneScope} scope
 */
export function assertZoneInScope(zoneId, scope) {
  if (!zoneIdInScope(zoneId, scope)) {
    throw publicHttpError(ZONE_ACCESS_DENIED_MESSAGE, 403)
  }
}

/**
 * Filtre optionnel `zoneId` query : hors périmètre → 403.
 * `null` (toutes zones) reste null pour admin ; pour staff, le SQL filtre via ANY.
 * @param {number | null} zoneId
 * @param {ZoneScope} scope
 * @returns {number | null}
 */
export function constrainOptionalZoneId(zoneId, scope) {
  if (zoneId == null) return null
  assertZoneInScope(zoneId, scope)
  return zoneId
}
