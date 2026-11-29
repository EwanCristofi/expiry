/**
 * F-03 — Limite maximale des mots de passe avant bcrypt (72 octets UTF-8).
 *
 * bcrypt ne conserve que 72 octets ; au-delà, une troncature silencieuse
 * serait dangereuse. On refuse explicitement toute valeur trop longue ou
 * d’un type inattendu, sans jamais appeler hash/compare sur une entrée invalide.
 */
import bcrypt from 'bcryptjs'
import { publicHttpError } from './httpError.js'

/** Limite bcrypt historique — mesurée en octets UTF-8, pas en code units JS. */
export const MAX_PASSWORD_UTF8_BYTES = 72

export const PASSWORD_TYPE_INVALID_MESSAGE =
  'Le mot de passe doit être une chaîne de caractères'

export const PASSWORD_TOO_LONG_MESSAGE = `Le mot de passe ne peut pas dépasser ${MAX_PASSWORD_UTF8_BYTES} octets`

/** @type {typeof bcrypt.hash} */
let bcryptHashImpl = bcrypt.hash.bind(bcrypt)
/** @type {typeof bcrypt.compare} */
let bcryptCompareImpl = bcrypt.compare.bind(bcrypt)

/**
 * Injection bcrypt (tests uniquement). Passer `null` pour restaurer.
 * @param {null | { hash?: typeof bcrypt.hash, compare?: typeof bcrypt.compare }} overrides
 */
export function setPasswordBcryptForTests(overrides) {
  if (overrides == null) {
    bcryptHashImpl = bcrypt.hash.bind(bcrypt)
    bcryptCompareImpl = bcrypt.compare.bind(bcrypt)
    return
  }
  if (overrides.hash) bcryptHashImpl = overrides.hash
  if (overrides.compare) bcryptCompareImpl = overrides.compare
}

/**
 * @param {unknown} password
 * @returns {number}
 */
export function passwordUtf8ByteLength(password) {
  if (typeof password !== 'string') {
    throw new TypeError('passwordUtf8ByteLength: string attendue')
  }
  return Buffer.byteLength(password, 'utf8')
}

/**
 * @param {unknown} password
 * @returns {password is string}
 */
export function isPasswordEligibleForBcrypt(password) {
  return (
    typeof password === 'string' &&
    Buffer.byteLength(password, 'utf8') <= MAX_PASSWORD_UTF8_BYTES
  )
}

/**
 * Validation stricte avant bcrypt.hash (inscription, reset, équipe…).
 * Ne tronque jamais. N’accepte que des string.
 *
 * @param {unknown} password
 * @returns {string}
 */
export function assertPasswordUtf8ByteLimit(password) {
  if (typeof password !== 'string') {
    throw publicHttpError(PASSWORD_TYPE_INVALID_MESSAGE, 400)
  }
  if (Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_UTF8_BYTES) {
    throw publicHttpError(PASSWORD_TOO_LONG_MESSAGE, 400)
  }
  return password
}

/**
 * bcrypt.hash protégé — refuse type invalide / trop long avant tout calcul.
 *
 * @param {unknown} password
 * @param {number} rounds
 * @returns {Promise<string>}
 */
export async function hashPasswordWithBcrypt(password, rounds) {
  const safe = assertPasswordUtf8ByteLimit(password)
  return bcryptHashImpl(safe, rounds)
}

/**
 * bcrypt.compare protégé — entrée inéligible → false (sans appeler bcrypt),
 * pour conserver une réponse d’auth générique côté login.
 *
 * @param {unknown} password
 * @param {string} passwordHash
 * @returns {Promise<boolean>}
 */
export async function comparePasswordWithBcrypt(password, passwordHash) {
  if (!isPasswordEligibleForBcrypt(password)) {
    return false
  }
  return bcryptCompareImpl(password, passwordHash)
}
