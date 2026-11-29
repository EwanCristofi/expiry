/**
 * Normalisation email partagée (auth + rate limiting).
 * Comportement historique : trim + lower-case, sans autre transformation.
 *
 * @param {unknown} email
 * @returns {string}
 */
export function normalizeEmail(email) {
  return String(email ?? '')
    .trim()
    .toLowerCase()
}

/** Longueur max pratique (RFC 5321). */
export const EMAIL_MAX_LENGTH = 254

/**
 * Validation de format raisonnable (après {@link normalizeEmail}).
 * Refuse les formes clairement invalides sans regex opaque.
 *
 * @param {unknown} email
 * @returns {boolean}
 */
export function isValidEmailFormat(email) {
  if (typeof email !== 'string') return false
  if (!email || email.length > EMAIL_MAX_LENGTH) return false
  // Espaces (y compris internes) et caractères de contrôle.
  if (/[\s\x00-\x1f\x7f]/.test(email)) return false

  const at = email.indexOf('@')
  if (at <= 0 || at !== email.lastIndexOf('@')) return false

  const local = email.slice(0, at)
  const domain = email.slice(at + 1)
  if (!local || !domain) return false
  if (local.length > 64 || domain.length > 253) return false
  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) {
    return false
  }
  // Domaine avec au moins un label et un TLD (ex. a@b.c).
  if (!domain.includes('.')) return false

  // Jeu de caractères local / domaine courant (pas de validation RFC complète).
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local)) return false
  if (!/^[a-z0-9.-]+$/.test(domain)) return false

  return true
}
