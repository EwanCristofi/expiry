/**
 * F-04 — Validation stricte des booléens JSON reçus du client.
 *
 * N’accepte que `true` / `false` de type boolean. Aucune conversion
 * (`Boolean(...)`, truthiness, "true"/"false", 0/1, null, etc.).
 */
import { publicHttpError } from './httpError.js'

/**
 * @param {string} fieldName
 * @returns {string}
 */
export function strictBooleanInvalidMessage(fieldName) {
  return `${fieldName} doit être un booléen`
}

/**
 * @param {string} fieldName
 * @returns {string}
 */
export function strictBooleanRequiredMessage(fieldName) {
  return `${fieldName} est obligatoire`
}

/**
 * @param {unknown} value
 * @returns {value is boolean}
 */
export function isStrictBoolean(value) {
  return typeof value === 'boolean'
}

/**
 * Exige un booléen JSON strict. Pas de conversion implicite.
 *
 * @param {unknown} value
 * @param {string} fieldName
 * @param {(message: string, status?: number) => Error} [createError]
 * @returns {boolean}
 */
export function requireStrictBoolean(
  value,
  fieldName,
  createError = publicHttpError,
) {
  if (!isStrictBoolean(value)) {
    throw createError(strictBooleanInvalidMessage(fieldName), 400)
  }
  return value
}

/**
 * Lit un champ booléen optionnel depuis un body JSON.
 * - clé absente → `{ present: false }`
 * - clé présente + boolean → `{ present: true, value }`
 * - clé présente + non-boolean → erreur 400
 *
 * @param {unknown} body
 * @param {string | string[]} keys Première clé own-property gagne
 * @param {(message: string, status?: number) => Error} [createError]
 * @returns {{ present: false } | { present: true, value: boolean }}
 */
export function readOptionalStrictBoolean(
  body,
  keys,
  createError = publicHttpError,
) {
  const keyList = Array.isArray(keys) ? keys : [keys]
  if (body == null || typeof body !== 'object' || Array.isArray(body)) {
    return { present: false }
  }
  const obj = /** @type {Record<string, unknown>} */ (body)
  for (const key of keyList) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      return {
        present: true,
        value: requireStrictBoolean(obj[key], key, createError),
      }
    }
  }
  return { present: false }
}

/**
 * Champ booléen obligatoire : au moins une clé doit être présente.
 *
 * @param {unknown} body
 * @param {string | string[]} keys
 * @param {(message: string, status?: number) => Error} [createError]
 * @returns {boolean}
 */
export function readRequiredStrictBoolean(
  body,
  keys,
  createError = publicHttpError,
) {
  const keyList = Array.isArray(keys) ? keys : [keys]
  const result = readOptionalStrictBoolean(body, keyList, createError)
  if (!result.present) {
    throw createError(strictBooleanRequiredMessage(keyList[0]), 400)
  }
  return result.value
}
