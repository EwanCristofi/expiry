/**
 * F-09 — Événements de sécurité structurés (logs Vercel / console).
 *
 * Cible : échecs auth, refus d’autorisation, CSRF, rate-limit.
 * Jamais d’écriture Neon ici (anti-saturation par trafic malveillant).
 * Un échec de journalisation ne doit jamais faire échouer la requête.
 */

/** @typedef {(
 *   'auth_login_failed' |
 *   'authz_denied' |
 *   'csrf_rejected' |
 *   'rate_limit_exceeded'
 * )} SecurityLogEventCode */

export const SECURITY_LOG_EVENTS = Object.freeze({
  AUTH_LOGIN_FAILED: /** @type {const} */ ('auth_login_failed'),
  AUTHZ_DENIED: /** @type {const} */ ('authz_denied'),
  CSRF_REJECTED: /** @type {const} */ ('csrf_rejected'),
  RATE_LIMIT_EXCEEDED: /** @type {const} */ ('rate_limit_exceeded'),
})

const EVENT_SET = new Set(Object.values(SECURITY_LOG_EVENTS))

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f\u2028\u2029]/g

/**
 * @param {unknown} value
 * @param {number} [maxLen]
 * @returns {string | undefined}
 */
function sanitizeToken(value, maxLen = 200) {
  if (value == null) return undefined
  const cleaned = String(value)
    .replace(CONTROL_CHARS_RE, '')
    .trim()
  if (!cleaned) return undefined
  return cleaned.slice(0, maxLen)
}

/**
 * Chemin sans query string (évite tokens dans ?token=…).
 * @param {unknown} path
 * @returns {string | undefined}
 */
export function sanitizeSecurityLogPath(path) {
  const raw = sanitizeToken(path, 300)
  if (!raw) return undefined
  const noQuery = raw.split('?', 1)[0] || ''
  // Uniquement chemins absolus applicatifs.
  if (!noQuery.startsWith('/')) return undefined
  return noQuery.slice(0, 200)
}

/**
 * @param {unknown} method
 * @returns {string | undefined}
 */
function sanitizeMethod(method) {
  const m = sanitizeToken(method, 16)
  if (!m) return undefined
  const upper = m.toUpperCase()
  if (!/^[A-Z]+$/.test(upper)) return undefined
  return upper
}

/**
 * @param {unknown} status
 * @returns {number | undefined}
 */
function sanitizeStatus(status) {
  const n = Number(status)
  if (!Number.isInteger(n) || n < 100 || n > 599) return undefined
  return n
}

/**
 * @param {unknown} userId
 * @returns {string | undefined}
 */
function sanitizeUserId(userId) {
  const id = sanitizeToken(userId, 64)
  if (!id || !UUID_RE.test(id)) return undefined
  return id.toLowerCase()
}

/**
 * Empreinte IP déjà HMAC (hex) — ne jamais accepter une IP brute ici.
 * @param {unknown} ipHash
 * @returns {string | undefined}
 */
function sanitizeIpHash(ipHash) {
  const value = sanitizeToken(ipHash, 128)
  if (!value) return undefined
  if (!/^[a-f0-9]{32,128}$/i.test(value)) return undefined
  return value.toLowerCase()
}

/**
 * Journalise un événement de sécurité structuré.
 * Ne throw jamais.
 *
 * @param {{
 *   event: unknown,
 *   method?: unknown,
 *   path?: unknown,
 *   status?: unknown,
 *   requestId?: unknown,
 *   userId?: unknown,
 *   ipHash?: unknown,
 *   surface?: unknown,
 * }} input
 */
export function logSecurityEvent(input) {
  try {
    const event = sanitizeToken(input?.event, 64)
    if (!event || !EVENT_SET.has(/** @type {SecurityLogEventCode} */ (event))) {
      return
    }

    /** @type {Record<string, unknown>} */
    const payload = {
      event,
      timestamp: new Date().toISOString(),
    }

    const method = sanitizeMethod(input?.method)
    if (method) payload.method = method

    const path = sanitizeSecurityLogPath(input?.path)
    if (path) payload.path = path

    const status = sanitizeStatus(input?.status)
    if (status != null) payload.status = status

    // F09-03 — UUID serveur uniquement (compatible crypto.randomUUID).
    const requestIdRaw = sanitizeToken(input?.requestId, 128)
    if (requestIdRaw && UUID_RE.test(requestIdRaw)) {
      payload.requestId = requestIdRaw.toLowerCase()
    }

    const userId = sanitizeUserId(input?.userId)
    if (userId) payload.userId = userId

    const ipHash = sanitizeIpHash(input?.ipHash)
    if (ipHash) payload.ipHash = ipHash

    const surface = sanitizeToken(input?.surface, 64)
    if (surface && /^[a-z0-9_-]+$/i.test(surface)) {
      payload.surface = surface.toLowerCase()
    }

    console.error('[security]', payload)
  } catch {
    // Jamais bloquer la requête pour un échec de log.
  }
}
