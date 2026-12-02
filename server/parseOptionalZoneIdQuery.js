import { publicHttpError } from './httpError.js'

/** Message public — PARTIAL-03 / PARTIAL-06. */
export const ZONE_ID_QUERY_INVALID_MESSAGE = 'Identifiant de zone invalide'

/**
 * Entier path strictement positif et sûr (chiffres ASCII uniquement).
 * Pas de trim ; décimaux / expo / hors plage → 400.
 *
 * @param {unknown} raw
 * @param {string} [message]
 * @returns {number}
 */
export function parseRequiredPositiveIntPath(
  raw,
  message = ZONE_ID_QUERY_INVALID_MESSAGE,
) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw publicHttpError(message, 400)
  }
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n < 1) {
    throw publicHttpError(message, 400)
  }
  return n
}

/**
 * Query `zoneId` optionnelle : absent / vide / `all` → null ;
 * chiffres uniquement (entier strictement positif) → nombre ;
 * toute autre valeur → HTTP 400 (jamais de fallback silencieux vers null).
 *
 * Pas de trim : les espaces sont rejetés.
 *
 * @param {unknown} raw
 * @returns {number | null}
 */
export function parseOptionalZoneIdQuery(raw) {
  if (raw === undefined || raw === null || raw === '' || raw === 'all') {
    return null
  }
  return parseRequiredPositiveIntPath(raw, ZONE_ID_QUERY_INVALID_MESSAGE)
}
