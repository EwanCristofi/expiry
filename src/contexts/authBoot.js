/**
 * F09-04 — Boot auth côté navigateur (sans fuite console).
 */
import { clearLegacyAuthToken } from '../services/api.js'
import { fetchMe } from '../services/authService.js'

/**
 * Journalise un échec de boot sans Error / message / payload / stack.
 * Ne logue que si `err.status` est présent et ≠ 401 (comportement AuthContext).
 *
 * @param {unknown} err
 */
export function logAuthBootError(err) {
  const status =
    err && typeof err === 'object'
      ? /** @type {{ status?: unknown }} */ (err).status
      : undefined
  if (status && status !== 401) {
    console.error('[auth/boot]', {
      status: Number(status) || 'unknown',
    })
  }
}

/**
 * Initialise la session (cookie HttpOnly via fetchMe).
 * Injecter les deps uniquement pour les tests.
 *
 * @param {{
 *   fetchMeFn?: () => Promise<unknown>,
 *   clearLegacyFn?: () => void,
 * }} [deps]
 * @returns {Promise<{ user: unknown | null }>}
 */
export async function performAuthBoot(deps = {}) {
  const fetchMeFn = deps.fetchMeFn ?? fetchMe
  const clearLegacyFn = deps.clearLegacyFn ?? clearLegacyAuthToken
  clearLegacyFn()
  try {
    const profile = await fetchMeFn()
    return { user: profile }
  } catch (err) {
    logAuthBootError(err)
    return { user: null }
  }
}
