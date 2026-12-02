import {
  GTIN_PATTERN,
  hasValidGtinCheckDigit,
} from './gtinCheckDigit.js'
import { publicHttpError } from './httpError.js'

/** PARTIAL-04 — borne `q` (alignée nom produit). */
export const SEARCH_Q_MAX_LENGTH = 255

/** PARTIAL-04 — borne `laboratoire` (alignée noms zone / libellés). */
export const SEARCH_LABORATOIRE_MAX_LENGTH = 100

export const SEARCH_Q_TYPE_MESSAGE =
  'La recherche doit être une chaîne de caractères'

export const SEARCH_Q_TOO_LONG_MESSAGE =
  `La recherche ne peut pas dépasser ${SEARCH_Q_MAX_LENGTH} caractères`

export const SEARCH_LABORATOIRE_TYPE_MESSAGE =
  'Le laboratoire doit être une chaîne de caractères'

export const SEARCH_LABORATOIRE_TOO_LONG_MESSAGE =
  `Le laboratoire ne peut pas dépasser ${SEARCH_LABORATOIRE_MAX_LENGTH} caractères`

export const RESOLVE_CODE_TYPE_MESSAGE =
  'Le code GTIN doit être une chaîne de caractères'

export const RESOLVE_CODE_FORMAT_MESSAGE =
  'Code GTIN invalide (attendu 8, 12, 13 ou 14 chiffres)'

/** Aligné sur `SCAN_GTIN_CHECK_DIGIT_INVALID_MESSAGE` (saveScan). */
export const RESOLVE_CODE_CHECK_DIGIT_MESSAGE =
  'Code GTIN invalide (chiffre de contrôle incorrect)'

/**
 * Query `q` optionnelle : absent / vide → `''` ;
 * trim puis plafond {@link SEARCH_Q_MAX_LENGTH} ; trop long → 400.
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function parseOptionalSearchQuery(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return ''
  }
  if (typeof raw !== 'string') {
    throw publicHttpError(SEARCH_Q_TYPE_MESSAGE, 400)
  }
  const q = raw.trim()
  if (q.length > SEARCH_Q_MAX_LENGTH) {
    throw publicHttpError(SEARCH_Q_TOO_LONG_MESSAGE, 400)
  }
  return q
}

/**
 * Query `laboratoire` optionnelle : absent / vide → `''` ;
 * trim puis plafond {@link SEARCH_LABORATOIRE_MAX_LENGTH} ; trop long → 400.
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function parseOptionalLaboratoireQuery(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return ''
  }
  if (typeof raw !== 'string') {
    throw publicHttpError(SEARCH_LABORATOIRE_TYPE_MESSAGE, 400)
  }
  const laboratoire = raw.trim()
  if (laboratoire.length > SEARCH_LABORATOIRE_MAX_LENGTH) {
    throw publicHttpError(SEARCH_LABORATOIRE_TOO_LONG_MESSAGE, 400)
  }
  return laboratoire
}

/**
 * Query `code` pour `/api/products/resolve` :
 * absent / vide après trim → `null` (pas de SQL) ;
 * sinon GTIN 8/12/13/14 + clé Mod-10 ({@link hasValidGtinCheckDigit}) ;
 * jamais de coercition `String()` sur non-string.
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
export function parseOptionalResolveCodeQuery(raw) {
  if (raw === undefined || raw === null) {
    return null
  }
  if (typeof raw !== 'string') {
    throw publicHttpError(RESOLVE_CODE_TYPE_MESSAGE, 400)
  }
  const normalized = raw.trim()
  if (!normalized) {
    return null
  }
  if (!GTIN_PATTERN.test(normalized)) {
    throw publicHttpError(RESOLVE_CODE_FORMAT_MESSAGE, 400)
  }
  if (!hasValidGtinCheckDigit(normalized)) {
    throw publicHttpError(RESOLVE_CODE_CHECK_DIGIT_MESSAGE, 400)
  }
  return normalized
}
