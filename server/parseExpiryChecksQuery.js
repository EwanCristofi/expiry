import { publicHttpError } from './httpError.js'

/** PARTIAL-05 — plage année expiry-checks. */
export const EXPIRY_CHECKS_YEAR_MIN = 2000
export const EXPIRY_CHECKS_YEAR_MAX = 2100

export const EXPIRY_CHECKS_YEAR_MONTH_INVALID_MESSAGE = 'Mois / année invalides'

export const EXPIRY_CHECKS_STATUS_INVALID_MESSAGE = 'Statut de contrôle invalide'

/** Valeurs `status` autorisées (liste). */
export const EXPIRY_CHECKS_STATUSES = Object.freeze([
  'unverified',
  'verified',
  'all',
])

/**
 * Query `year` obligatoire : chiffres uniquement → entier ∈ [2000, 2100].
 * Pas de trim ; décimaux / hors plage / absent → 400.
 *
 * @param {unknown} raw
 * @returns {number}
 */
export function parseRequiredExpiryYearQuery(raw) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw publicHttpError(EXPIRY_CHECKS_YEAR_MONTH_INVALID_MESSAGE, 400)
  }
  const year = Number(raw)
  if (
    !Number.isInteger(year) ||
    year < EXPIRY_CHECKS_YEAR_MIN ||
    year > EXPIRY_CHECKS_YEAR_MAX
  ) {
    throw publicHttpError(EXPIRY_CHECKS_YEAR_MONTH_INVALID_MESSAGE, 400)
  }
  return year
}

/**
 * Query `month` obligatoire : chiffres uniquement → entier ∈ [1, 12].
 * Pas de trim ; décimaux / hors plage / absent → 400.
 *
 * @param {unknown} raw
 * @returns {number}
 */
export function parseRequiredExpiryMonthQuery(raw) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw publicHttpError(EXPIRY_CHECKS_YEAR_MONTH_INVALID_MESSAGE, 400)
  }
  const month = Number(raw)
  if (!Number.isInteger(month) || month < 1 || month > 12) {
    throw publicHttpError(EXPIRY_CHECKS_YEAR_MONTH_INVALID_MESSAGE, 400)
  }
  return month
}

/**
 * Query `status` : absent → `unverified` ;
 * `unverified` | `verified` | `all` → tel quel ;
 * toute autre valeur (y compris `''`) → 400 (jamais de fallback silencieux vers `all`).
 *
 * @param {unknown} raw
 * @returns {'unverified' | 'verified' | 'all'}
 */
export function parseOptionalExpiryStatusQuery(raw) {
  if (raw === undefined || raw === null) {
    return 'unverified'
  }
  if (typeof raw !== 'string') {
    throw publicHttpError(EXPIRY_CHECKS_STATUS_INVALID_MESSAGE, 400)
  }
  if (
    raw === 'unverified' ||
    raw === 'verified' ||
    raw === 'all'
  ) {
    return raw
  }
  throw publicHttpError(EXPIRY_CHECKS_STATUS_INVALID_MESSAGE, 400)
}
