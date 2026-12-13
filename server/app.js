import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { resolveCorsAllowOrigin } from './allowedOrigins.js'
import {
  AuthError,
  TOKEN_COOKIE,
  authenticateUser,
  bumpAuthSessionVersion,
  getAuthCookieOptions,
  getUserProfile,
  readBearerToken,
  registerPharmacy,
  requestPasswordReset,
  resetPasswordWithToken,
  resolveAuthSession,
  signToken,
} from './auth.js'
import { buildSessionAuthJson } from './authResponse.js'
import { jsonBodyLimitMiddleware } from './bodyLimit.js'
import { isTrustedCookieMutationRequest } from './csrfOrigin.js'
import {
  GENERIC_HTTP_ERROR_MESSAGE,
  classifyHttpError,
  logHttpError,
} from './httpError.js'
import { assertAuthRateLimit, RateLimitExceededError } from './rateLimit.js'
import {
  SECURITY_LOG_EVENTS,
  logSecurityEvent,
} from './securityEventLog.js'
import { resolveSessionToken } from './sessionToken.js'
import {
  bulkCreateZones,
  cleanupExpiredScans,
  countOverdueUnverifiedScans as countOverdueUnverifiedScansImported,
  createZone,
  deleteScan as deleteScanImported,
  deleteZone as deleteZoneImported,
  listExpiryChecks as listExpiryChecksImported,
  listExpiryCheckZoneStats as listExpiryCheckZoneStatsImported,
  listLaboratoires,
  listZones,
  renameZone as renameZoneImported,
  resetAllZonesVerified,
  resolveProductName as resolveProductNameImported,
  saveScan,
  searchScans as searchScansImported,
  setScanVerified as setScanVerifiedImported,
  setZoneVerified as setZoneVerifiedImported,
} from './productLogic.js'
import {
  computeAccessibleZoneIds as computeAccessibleZoneIdsImported,
  listUserZoneAssignments,
  replaceUserZoneAssignments,
} from './zoneAssignments.js'
import { resolveZoneScope } from './zoneScope.js'
import {
  createTeamMember,
  deleteTeamMember,
  listTeamMembers,
  updateTeamMember,
} from './team.js'
import {
  getAdminDashboard,
  updatePharmacyStatus as updatePharmacyStatusImported,
} from './admin.js'
import {
  getAdminLaboratoireGenerique,
  listAdminLaboratoiresGeneriques,
  listAdminLaboratoiresUnclassified,
  setAdminLaboratoireGenerique,
} from './adminLaboratoires.js'
import {
  applyAdminParapharmaImport,
  previewAdminParapharmaImport,
  publicPreview,
} from './adminParapharmaImport.js'
import { isPlatformAdmin } from './platformAdmin.js'
import {
  parseOptionalExpiryStatusQuery,
  parseRequiredExpiryMonthQuery,
  parseRequiredExpiryYearQuery,
} from './parseExpiryChecksQuery.js'
import {
  parseOptionalZoneIdQuery,
  parseRequiredPositiveIntPath,
} from './parseOptionalZoneIdQuery.js'
import {
  parseOptionalLaboratoireQuery,
  parseOptionalResolveCodeQuery,
  parseOptionalSearchQuery,
} from './parseSearchQueryBounds.js'
import { requireAuditUuid } from './securityAudit.js'
import {
  readOptionalStrictBoolean,
  readRequiredStrictBoolean,
  requireStrictBoolean,
} from './strictBoolean.js'
import { getPharmacyTrial } from './trial.js'

export { isPlatformAdmin } from './platformAdmin.js'

/** @type {typeof searchScansImported} */
let searchScans = searchScansImported
/** @type {typeof listExpiryChecksImported} */
let listExpiryChecks = listExpiryChecksImported
/** @type {typeof listExpiryCheckZoneStatsImported} */
let listExpiryCheckZoneStats = listExpiryCheckZoneStatsImported
/** @type {typeof countOverdueUnverifiedScansImported} */
let countOverdueUnverifiedScans = countOverdueUnverifiedScansImported
/** @type {typeof resolveProductNameImported} */
let resolveProductName = resolveProductNameImported
/** @type {typeof renameZoneImported} */
let renameZone = renameZoneImported
/** @type {typeof setZoneVerifiedImported} */
let setZoneVerified = setZoneVerifiedImported
/** @type {typeof deleteZoneImported} */
let deleteZone = deleteZoneImported
/** @type {typeof setScanVerifiedImported} */
let setScanVerified = setScanVerifiedImported
/** @type {typeof deleteScanImported} */
let deleteScan = deleteScanImported
/** @type {typeof updatePharmacyStatusImported} */
let updatePharmacyStatus = updatePharmacyStatusImported
/** @type {typeof computeAccessibleZoneIdsImported} */
let computeAccessibleZoneIds = computeAccessibleZoneIdsImported

/**
 * Injection du calcul des zones à la connexion (tests uniquement).
 * @param {null | typeof computeAccessibleZoneIdsImported} fn
 */
export function setLoginZoneIdsResolverForTests(fn) {
  computeAccessibleZoneIds = fn ?? computeAccessibleZoneIdsImported
}

/**
 * PARTIAL-03…06 — Remplace les fns métier pour tests HTTP.
 * @param {{
 *   searchScans?: typeof searchScansImported,
 *   listExpiryChecks?: typeof listExpiryChecksImported,
 *   listExpiryCheckZoneStats?: typeof listExpiryCheckZoneStatsImported,
 *   countOverdueUnverifiedScans?: typeof countOverdueUnverifiedScansImported,
 *   resolveProductName?: typeof resolveProductNameImported,
 *   renameZone?: typeof renameZoneImported,
 *   setZoneVerified?: typeof setZoneVerifiedImported,
 *   deleteZone?: typeof deleteZoneImported,
 *   setScanVerified?: typeof setScanVerifiedImported,
 *   deleteScan?: typeof deleteScanImported,
 *   updatePharmacyStatus?: typeof updatePharmacyStatusImported,
 * } | null} overrides
 */
export function setZoneIdQueryRouteFnsForTests(overrides) {
  if (overrides == null) {
    searchScans = searchScansImported
    listExpiryChecks = listExpiryChecksImported
    listExpiryCheckZoneStats = listExpiryCheckZoneStatsImported
    countOverdueUnverifiedScans = countOverdueUnverifiedScansImported
    resolveProductName = resolveProductNameImported
    renameZone = renameZoneImported
    setZoneVerified = setZoneVerifiedImported
    deleteZone = deleteZoneImported
    setScanVerified = setScanVerifiedImported
    deleteScan = deleteScanImported
    updatePharmacyStatus = updatePharmacyStatusImported
    return
  }
  if (overrides.searchScans !== undefined) {
    searchScans = overrides.searchScans
  }
  if (overrides.listExpiryChecks !== undefined) {
    listExpiryChecks = overrides.listExpiryChecks
  }
  if (overrides.listExpiryCheckZoneStats !== undefined) {
    listExpiryCheckZoneStats = overrides.listExpiryCheckZoneStats
  }
  if (overrides.countOverdueUnverifiedScans !== undefined) {
    countOverdueUnverifiedScans = overrides.countOverdueUnverifiedScans
  }
  if (overrides.resolveProductName !== undefined) {
    resolveProductName = overrides.resolveProductName
  }
  if (overrides.renameZone !== undefined) {
    renameZone = overrides.renameZone
  }
  if (overrides.setZoneVerified !== undefined) {
    setZoneVerified = overrides.setZoneVerified
  }
  if (overrides.deleteZone !== undefined) {
    deleteZone = overrides.deleteZone
  }
  if (overrides.setScanVerified !== undefined) {
    setScanVerified = overrides.setScanVerified
  }
  if (overrides.deleteScan !== undefined) {
    deleteScan = overrides.deleteScan
  }
  if (overrides.updatePharmacyStatus !== undefined) {
    updatePharmacyStatus = overrides.updatePharmacyStatus
  }
}

const app = new Hono()
const isProd = process.env.NODE_ENV === 'production'

/**
 * F09-03 — Identifiant de requête généré côté serveur uniquement.
 * Ne lit jamais X-Request-Id client ; n’écrit aucun header de réponse.
 */
app.use('*', async (c, next) => {
  c.set('requestId', randomUUID())
  await next()
})

app.use(
  '*',
  cors({
    // Hono : si la fonction renvoie null/undefined, ACAO n’est pas posé (pas de réflexion).
    origin: (origin) => resolveCorsAllowOrigin(origin),
    credentials: true,
  }),
)

/**
 * F-01 : plafond 256 Kio sur la taille réelle des corps HTTP.
 * Après CORS pour conserver les en-têtes ACAO sur les 413.
 * Complète `readBodyWithLimit` de l’adaptateur Vercel (body déjà lu avant Hono).
 */
app.use('*', jsonBodyLimitMiddleware())

/** Garantit charset=utf-8 sur les réponses JSON (accents médicaments, etc.). */
app.use('*', async (c, next) => {
  await next()
  const contentType = c.res.headers.get('Content-Type')
  if (contentType?.startsWith('application/json') && !/charset=/i.test(contentType)) {
    c.res.headers.set('Content-Type', 'application/json; charset=utf-8')
  }
})

/**
 * CSRF : mutations avec cookie de session uniquement.
 * GET/HEAD/OPTIONS et requêtes sans cookie (login, cron Bearer-only, etc.) : passent.
 */
app.use('*', async (c, next) => {
  const method = c.req.method.toUpperCase()
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return next()
  }
  const cookieToken = getCookie(c, TOKEN_COOKIE)
  if (!cookieToken) {
    return next()
  }
  if (!isTrustedCookieMutationRequest(c)) {
    logSecurityEvent({
      event: SECURITY_LOG_EVENTS.CSRF_REJECTED,
      method: c.req.method,
      path: c.req.path,
      status: 403,
      requestId: c.get('requestId'),
    })
    return jsonError(c, 403, 'Origine non autorisée')
  }
  return next()
})

function jsonError(c, status, message) {
  return c.json({ error: message }, status)
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
function isAuthLoginFailure(err) {
  return (
    err instanceof AuthError &&
    /** @type {{ expose?: boolean }} */ (err).expose === true &&
    (err.status === 401 || err.status === 403)
  )
}

/**
 * Réponse d’erreur classifiée : seul un message explicitement public est renvoyé.
 * @param {import('hono').Context} c
 * @param {unknown} err
 * @param {string} scope
 */
function respondError(c, err, scope) {
  const classified = classifyHttpError(err)
  const requestId = c.get('requestId')
  logHttpError(scope, err, classified, {
    method: c.req.method,
    path: c.req.path,
    requestId,
  })
  if (
    err instanceof RateLimitExceededError ||
    (classified.status === 429 &&
      /** @type {{ name?: string }} */ (err)?.name === 'RateLimitExceededError')
  ) {
    logSecurityEvent({
      event: SECURITY_LOG_EVENTS.RATE_LIMIT_EXCEEDED,
      method: c.req.method,
      path: c.req.path,
      status: 429,
      surface: 'rate_limit',
      requestId,
    })
  }
  const retryAfter = /** @type {{ retryAfterSec?: unknown }} */ (err)?.retryAfterSec
  if (
    classified.status === 429 &&
    typeof retryAfter === 'number' &&
    Number.isFinite(retryAfter) &&
    retryAfter > 0
  ) {
    c.header('Retry-After', String(Math.ceil(retryAfter)))
  }
  return jsonError(c, classified.status, classified.message)
}

/**
 * Auth : JWT crypto puis droits lus en DB (resolveAuthSession).
 * @param {import('hono').Context} c
 */
export async function requireAuth(c, next) {
  const bearer = readBearerToken(c.req.header('Authorization'))
  const cookieToken = getCookie(c, TOKEN_COOKIE)
  // Cookie prioritaire ; cookie présent mais invalide → 401 (pas de bascule Bearer).
  try {
    const session = await resolveAuthSession(
      resolveSessionToken(cookieToken, bearer),
    )
    if (!session) {
      return jsonError(c, 401, 'Non authentifié')
    }
    c.set('auth', session)
    await next()
  } catch (err) {
    // Fail-closed : jamais de fallback sur les claims JWT.
    return respondError(c, err, 'api/requireAuth')
  }
}

/**
 * Bloque l’accès métier si l’essai TRIAL est expiré (HTTP 402).
 * @param {import('hono').Context} c
 */
async function requireActiveTrial(c, next) {
  const auth = c.get('auth')
  try {
    const pharmacy = await getPharmacyTrial(auth.pharmacyId)
    if (!pharmacy) {
      return jsonError(c, 401, 'Pharmacie introuvable')
    }
    c.set('pharmacyTrial', pharmacy)
    if (pharmacy.suspended) {
      return jsonError(
        c,
        403,
        'Compte pharmacie suspendu. Contactez le support Expiry.',
      )
    }
    if (pharmacy.trialExpired) {
      return jsonError(
        c,
        402,
        'Période d’essai expirée. Souscrivez pour continuer.',
      )
    }
    await next()
  } catch (err) {
    return respondError(c, err, 'api/trial')
  }
}

/**
 * Admin d’une officine (équipe / paramètres).
 * Utilise auth.role issu de la DB (via requireAuth → resolveAuthSession).
 * @param {import('hono').Context} c
 */
export async function requireAdmin(c, next) {
  const auth = c.get('auth')
  const role = String(auth?.role || '').toLowerCase()
  if (role !== 'admin') {
    logSecurityEvent({
      event: SECURITY_LOG_EVENTS.AUTHZ_DENIED,
      method: c.req.method,
      path: c.req.path,
      status: 403,
      userId: auth?.userId,
      surface: 'require_admin',
      requestId: c.get('requestId'),
    })
    return jsonError(c, 403, 'Accès réservé aux administrateurs')
  }
  await next()
}

/**
 * Admin plateforme Expiry (suivi multi-pharmacies).
 * @param {import('hono').Context} c
 */
export async function requirePlatformAdmin(c, next) {
  const auth = c.get('auth')
  if (!isPlatformAdmin(auth)) {
    logSecurityEvent({
      event: SECURITY_LOG_EVENTS.AUTHZ_DENIED,
      method: c.req.method,
      path: c.req.path,
      status: 403,
      userId: auth?.userId,
      surface: 'require_platform_admin',
      requestId: c.get('requestId'),
    })
    return jsonError(c, 403, 'Accès réservé à l’administrateur plateforme')
  }
  await next()
}

app.get('/api/health', (c) => c.json({ ok: true }))

/**
 * Cron Vercel : purge des scans périmés > 3 mois.
 * Protégé par `Authorization: Bearer ${CRON_SECRET}`.
 */
app.get('/api/cron/cleanup', async (c) => {
  const cronSecret = process.env.CRON_SECRET
  const authHeader = c.req.header('Authorization')
  if (!cronSecret || authHeader !== `Bearer ${cronSecret}`) {
    return jsonError(c, 401, 'Non autorisé')
  }

  try {
    const result = await cleanupExpiredScans()
    return c.json({ ok: true, deleted: result.deleted })
  } catch (err) {
    return respondError(c, err, 'api/cron/cleanup')
  }
})

/**
 * @param {import('hono').Context} c
 * @param {Awaited<ReturnType<typeof authenticateUser>>} user
 * @param {200 | 201} [status=200]
 */
async function issueAuthResponse(c, user, status = 200) {
  // Périmètre zones calculé une seule fois à la connexion (admin inclus).
  const zoneIds = await computeAccessibleZoneIds(user.pharmacy_id, user.id)
  const token = await signToken({ ...user, zone_ids: zoneIds })
  setCookie(c, TOKEN_COOKIE, token, getAuthCookieOptions(isProd))
  // P1/P2 : le JWT n’est plus exposé dans le JSON (cookie HttpOnly uniquement).
  return c.json(buildSessionAuthJson(user, isPlatformAdmin), status)
}

app.post('/api/auth/login', async (c) => {
  try {
    const body = await c.req.json()
    await assertAuthRateLimit(c, 'login', { email: body?.email })
    const user = await authenticateUser(body?.email, body?.password)
    return await issueAuthResponse(c, user)
  } catch (err) {
    if (isAuthLoginFailure(err)) {
      logSecurityEvent({
        event: SECURITY_LOG_EVENTS.AUTH_LOGIN_FAILED,
        method: 'POST',
        path: '/api/auth/login',
        status: err.status,
        requestId: c.get('requestId'),
      })
    }
    return respondError(c, err, 'api/auth/login')
  }
})

app.post('/api/auth/register', async (c) => {
  try {
    const body = await c.req.json()
    await assertAuthRateLimit(c, 'register', { email: body?.email })
    const user = await registerPharmacy({
      nom: body?.nom ?? body?.pharmacyName ?? body?.nomPharmacie,
      email: body?.email,
      password: body?.password,
      siret: body?.siret,
    })
    return await issueAuthResponse(c, user, 201)
  } catch (err) {
    return respondError(c, err, 'api/auth/register')
  }
})

app.post('/api/auth/logout', async (c) => {
  // Option A : révocation globale via session_version avant suppression cookie.
  // userId uniquement depuis resolveAuthSession (jamais depuis le body client).
  const bearer = readBearerToken(c.req.header('Authorization'))
  const cookieToken = getCookie(c, TOKEN_COOKIE)
  const token = resolveSessionToken(cookieToken, bearer)

  try {
    const session = await resolveAuthSession(token)
    if (session) {
      const bumped = await bumpAuthSessionVersion(session.userId)
      if (!bumped) {
        return respondError(
          c,
          new AuthError('Révocation de session impossible', 500),
          'api/auth/logout',
        )
      }
    }
  } catch (err) {
    // Fail-closed : ne pas confirmer le logout ni effacer le cookie.
    return respondError(c, err, 'api/auth/logout')
  }

  deleteCookie(c, TOKEN_COOKIE, getAuthCookieOptions(isProd))
  return c.json({ ok: true })
})

app.post('/api/auth/forgot-password', async (c) => {
  try {
    const body = await c.req.json()
    await assertAuthRateLimit(c, 'forgot-password', { email: body?.email })
    // Ne pas transmettre Origin / Host : l’URL de reset vient uniquement de APP_URL.
    const result = await requestPasswordReset(body?.email)
    return c.json(result)
  } catch (err) {
    return respondError(c, err, 'api/auth/forgot-password')
  }
})

app.post('/api/auth/reset-password', async (c) => {
  try {
    const body = await c.req.json()
    await assertAuthRateLimit(c, 'reset-password', {
      resetToken: body?.token,
    })
    const result = await resetPasswordWithToken(body?.token, body?.password)
    return c.json(result)
  } catch (err) {
    return respondError(c, err, 'api/auth/reset-password')
  }
})

app.get('/api/auth/me', requireAuth, async (c) => {
  try {
    const auth = c.get('auth')
    const profile = await getUserProfile(auth.userId)
    if (!profile) return jsonError(c, 401, 'Session invalide')
    return c.json({
      user: {
        ...profile,
        is_platform_admin: isPlatformAdmin({
          userId: profile.id,
          email: profile.email,
        }),
      },
    })
  } catch (err) {
    return respondError(c, err, 'api/auth/me')
  }
})

app.get('/api/admin/dashboard', requireAuth, requirePlatformAdmin, async (c) => {
  try {
    const dashboard = await getAdminDashboard()
    return c.json(dashboard)
  } catch (err) {
    return respondError(c, err, 'api/admin/dashboard')
  }
})

app.patch(
  '/api/admin/pharmacies/:id/status',
  requireAuth,
  requirePlatformAdmin,
  async (c) => {
    try {
      const auth = c.get('auth')
      const body = await c.req.json()
      // PARTIAL-06 — UUID pharmacie avant DEFINER / SQL.
      const pharmacyId = requireAuditUuid(c.req.param('id'), 'pharmacy_id')
      const pharmacy = await updatePharmacyStatus(
        pharmacyId,
        body?.status,
        auth.userId,
      )
      return c.json({ pharmacy })
    } catch (err) {
      return respondError(c, err, 'api/admin/pharmacies/status')
    }
  },
)

app.get(
  '/api/admin/laboratoires',
  requireAuth,
  requirePlatformAdmin,
  async (c) => {
    try {
      const result = await listAdminLaboratoiresGeneriques(
        c.req.query('q'),
        c.req.query('limit'),
        c.req.query('offset'),
      )
      return c.json(result)
    } catch (err) {
      return respondError(c, err, 'api/admin/laboratoires')
    }
  },
)

app.get(
  '/api/admin/laboratoires/unclassified',
  requireAuth,
  requirePlatformAdmin,
  async (c) => {
    try {
      const result = await listAdminLaboratoiresUnclassified(
        c.req.query('q'),
        c.req.query('limit'),
        c.req.query('offset'),
      )
      return c.json(result)
    } catch (err) {
      return respondError(c, err, 'api/admin/laboratoires/unclassified')
    }
  },
)

app.get(
  '/api/admin/laboratoires/generique',
  requireAuth,
  requirePlatformAdmin,
  async (c) => {
    try {
      const result = await getAdminLaboratoireGenerique(c.req.query('nom'))
      return c.json(result)
    } catch (err) {
      return respondError(c, err, 'api/admin/laboratoires/generique')
    }
  },
)

app.patch(
  '/api/admin/laboratoires/rows/:id',
  requireAuth,
  requirePlatformAdmin,
  async (c) => {
    try {
      const body = await c.req.json()
      const row = await setAdminLaboratoireGenerique(
        c.req.param('id'),
        body?.nom_generique,
      )
      return c.json({ row })
    } catch (err) {
      return respondError(c, err, 'api/admin/laboratoires/rows/:id')
    }
  },
)

app.post(
  '/api/admin/parapharma-import/preview',
  requireAuth,
  requirePlatformAdmin,
  async (c) => {
    try {
      const auth = c.get('auth')
      const body = await c.req.json()
      const csvText = body?.csvText
      if (typeof csvText !== 'string') {
        return jsonError(c, 400, 'Le contenu CSV est obligatoire')
      }
      const preview = await previewAdminParapharmaImport({
        pharmacyId: auth.pharmacyId,
        csvRaw: csvText,
      })
      return c.json(publicPreview(preview))
    } catch (err) {
      return respondError(c, err, 'api/admin/parapharma-import/preview')
    }
  },
)

app.post(
  '/api/admin/parapharma-import/apply',
  requireAuth,
  requirePlatformAdmin,
  async (c) => {
    try {
      const auth = c.get('auth')
      const body = await c.req.json()
      const csvText = body?.csvText
      if (typeof csvText !== 'string') {
        return jsonError(c, 400, 'Le contenu CSV est obligatoire')
      }
      const confirm = body?.confirm
      if (confirm !== true) {
        return jsonError(c, 400, 'Confirmation d’import requise')
      }
      const result = await applyAdminParapharmaImport({
        pharmacyId: auth.pharmacyId,
        csvRaw: csvText,
      })
      return c.json(result)
    } catch (err) {
      return respondError(c, err, 'api/admin/parapharma-import/apply')
    }
  },
)

app.get('/api/products/resolve', requireAuth, requireActiveTrial, async (c) => {
  try {
    const auth = c.get('auth')
    const code = parseOptionalResolveCodeQuery(c.req.query('code'))
    const resolved = await resolveProductName(code, auth.pharmacyId)
    return c.json({ product: resolved })
  } catch (err) {
    return respondError(c, err, 'api/products/resolve')
  }
})

app.get('/api/zones', requireAuth, requireActiveTrial, async (c) => {
  try {
    const auth = c.get('auth')
    const zones = await listZones(auth.pharmacyId, resolveZoneScope(auth))
    return c.json({ zones })
  } catch (err) {
    return respondError(c, err, 'api/zones')
  }
})

app.post(
  '/api/zones',
  requireAuth,
  requireActiveTrial,
  requireAdmin,
  async (c) => {
    try {
      const auth = c.get('auth')
      const body = await c.req.json()
      const zone = await createZone(
        auth.pharmacyId,
        body?.nom_zone ?? body?.nomZone,
      )
      return c.json({ zone }, 201)
    } catch (err) {
      return respondError(c, err, 'api/zones POST')
    }
  },
)

app.post(
  '/api/zones/bulk',
  requireAuth,
  requireActiveTrial,
  requireAdmin,
  async (c) => {
    try {
      const auth = c.get('auth')
      const body = await c.req.json()
      const items = Array.isArray(body) ? body : body?.zones
      const result = await bulkCreateZones(auth.pharmacyId, items)
      return c.json(result, 201)
    } catch (err) {
      return respondError(c, err, 'api/zones/bulk')
    }
  },
)

app.patch(
  '/api/zones/:id',
  requireAuth,
  requireActiveTrial,
  requireAdmin,
  async (c) => {
    try {
      const auth = c.get('auth')
      const id = parseRequiredPositiveIntPath(c.req.param('id'))
      const body = await c.req.json()
      const zone = await renameZone(
        auth.pharmacyId,
        id,
        body?.nom_zone ?? body?.nomZone,
        resolveZoneScope(auth),
      )
      return c.json({ zone })
    } catch (err) {
      return respondError(c, err, 'api/zones PATCH')
    }
  },
)

app.patch(
  '/api/zones/:id/verified',
  requireAuth,
  requireActiveTrial,
  async (c) => {
    try {
      const auth = c.get('auth')
      const id = parseRequiredPositiveIntPath(c.req.param('id'))
      const body = await c.req.json()
      const isVerified = readRequiredStrictBoolean(body, [
        'is_verified',
        'isVerified',
      ])
      const zone = await setZoneVerified(
        auth.pharmacyId,
        id,
        isVerified,
        resolveZoneScope(auth),
      )
      return c.json({ zone })
    } catch (err) {
      return respondError(c, err, 'api/zones/verified')
    }
  },
)

app.post(
  '/api/zones/reset-verification',
  requireAuth,
  requireActiveTrial,
  async (c) => {
    try {
      const auth = c.get('auth')
      const result = await resetAllZonesVerified(
        auth.pharmacyId,
        resolveZoneScope(auth),
      )
      return c.json(result)
    } catch (err) {
      return respondError(c, err, 'api/zones/reset-verification')
    }
  },
)

app.delete(
  '/api/zones/:id',
  requireAuth,
  requireActiveTrial,
  requireAdmin,
  async (c) => {
    try {
      const auth = c.get('auth')
      const id = parseRequiredPositiveIntPath(c.req.param('id'))
      await deleteZone(auth.pharmacyId, id, resolveZoneScope(auth))
      return c.json({ ok: true })
    } catch (err) {
      return respondError(c, err, 'api/zones DELETE')
    }
  },
)

app.get('/api/scans/search', requireAuth, requireActiveTrial, async (c) => {
  try {
    const auth = c.get('auth')
    const q = parseOptionalSearchQuery(c.req.query('q'))
    const zoneId = parseOptionalZoneIdQuery(c.req.query('zoneId'))
    const laboratoire = parseOptionalLaboratoireQuery(c.req.query('laboratoire'))
    const limit = Number(c.req.query('limit') || 100)
    const items = await searchScans(auth.pharmacyId, {
      q,
      zoneId,
      laboratoire,
      limit: Number.isFinite(limit) ? limit : 100,
      zoneScope: resolveZoneScope(auth),
    })
    return c.json({ items })
  } catch (err) {
    return respondError(c, err, 'api/scans/search')
  }
})

app.get('/api/laboratoires', requireAuth, requireActiveTrial, async (c) => {
  try {
    const auth = c.get('auth')
    const laboratoires = await listLaboratoires(
      auth.pharmacyId,
      resolveZoneScope(auth),
    )
    return c.json({ laboratoires })
  } catch (err) {
    return respondError(c, err, 'api/laboratoires')
  }
})

app.get(
  '/api/expiry-checks/summary',
  requireAuth,
  requireActiveTrial,
  async (c) => {
    try {
      const auth = c.get('auth')
      const year = parseRequiredExpiryYearQuery(c.req.query('year'))
      const month = parseRequiredExpiryMonthQuery(c.req.query('month'))
      const summary = await listExpiryCheckZoneStats(auth.pharmacyId, {
        year,
        month,
        zoneScope: resolveZoneScope(auth),
      })
      return c.json(summary)
    } catch (err) {
      return respondError(c, err, 'api/expiry-checks/summary')
    }
  },
)

app.get(
  '/api/expiry-checks/overdue',
  requireAuth,
  requireActiveTrial,
  async (c) => {
    try {
      const auth = c.get('auth')
      const count = await countOverdueUnverifiedScans(
        auth.pharmacyId,
        resolveZoneScope(auth),
      )
      return c.json({ count })
    } catch (err) {
      return respondError(c, err, 'api/expiry-checks/overdue')
    }
  },
)

app.get('/api/expiry-checks', requireAuth, requireActiveTrial, async (c) => {
  try {
    const auth = c.get('auth')
    const year = parseRequiredExpiryYearQuery(c.req.query('year'))
    const month = parseRequiredExpiryMonthQuery(c.req.query('month'))
    const zoneId = parseOptionalZoneIdQuery(c.req.query('zoneId'))
    const status = parseOptionalExpiryStatusQuery(c.req.query('status'))
    const sort = c.req.query('sort') || 'date'
    const limit = c.req.query('limit')
    const offset = c.req.query('offset')
    // pharmacyId uniquement depuis la session — jamais depuis la query.
    const page = await listExpiryChecks(auth.pharmacyId, {
      year,
      month,
      zoneId,
      status,
      sort,
      limit,
      offset,
      zoneScope: resolveZoneScope(auth),
    })
    return c.json(page)
  } catch (err) {
    return respondError(c, err, 'api/expiry-checks')
  }
})

app.patch('/api/scans/:id/verified', requireAuth, requireActiveTrial, async (c) => {
  try {
    const auth = c.get('auth')
    const scanId = requireAuditUuid(c.req.param('id'), 'scan_id')
    const body = await c.req.json()
    const isVerified = readRequiredStrictBoolean(body, [
      'is_verified',
      'isVerified',
    ])
    const result = await setScanVerified(
      auth.pharmacyId,
      scanId,
      isVerified,
      resolveZoneScope(auth),
    )
    return c.json(result)
  } catch (err) {
    return respondError(c, err, 'api/scans/verified')
  }
})

app.post('/api/scans', requireAuth, requireActiveTrial, async (c) => {
  try {
    const auth = c.get('auth')
    const body = await c.req.json()
    const nomManuelField = readOptionalStrictBoolean(body, [
      'nomManuel',
      'nom_manuel',
    ])
    // PARTIAL-07 — ne pas masquer null/invalide via ?? 'inconnu' :
    // défaut uniquement si typeProduit et type_produit sont absents (saveScan).
    /** @type {Record<string, unknown>} */
    const scanPayload = {
      gtin: body?.gtin,
      nomProduit: body?.nomProduit ?? body?.nom_produit,
      datePeremption: body?.datePeremption ?? body?.date_peremption,
      zoneId: body?.zoneId ?? body?.zone_id,
      // Absent → false (comportement historique) ; présent invalide → 400.
      nomManuel: nomManuelField.present ? nomManuelField.value : false,
      userId: auth.userId,
      zoneScope: resolveZoneScope(auth),
    }
    if (body != null && typeof body === 'object' && !Array.isArray(body)) {
      if (Object.prototype.hasOwnProperty.call(body, 'typeProduit')) {
        scanPayload.typeProduit = body.typeProduit
      }
      if (Object.prototype.hasOwnProperty.call(body, 'type_produit')) {
        scanPayload.type_produit = body.type_produit
      }
    }
    const scan = await saveScan(auth.pharmacyId, scanPayload)
    return c.json({ ok: true, scan }, 201)
  } catch (err) {
    return respondError(c, err, 'api/scans POST')
  }
})

app.delete('/api/scans/:id', requireAuth, requireActiveTrial, async (c) => {
  try {
    const auth = c.get('auth')
    const scanId = requireAuditUuid(c.req.param('id'), 'scan_id')
    const result = await deleteScan(
      auth.pharmacyId,
      scanId,
      resolveZoneScope(auth),
    )
    return c.json({ ok: true, ...result })
  } catch (err) {
    return respondError(c, err, 'api/scans DELETE')
  }
})

app.get(
  '/api/team/users',
  requireAuth,
  requireActiveTrial,
  requireAdmin,
  async (c) => {
    try {
      const auth = c.get('auth')
      const users = await listTeamMembers(auth.pharmacyId)
      return c.json({ users })
    } catch (err) {
      return respondError(c, err, 'api/team/users GET')
    }
  },
)

app.post(
  '/api/team/users',
  requireAuth,
  requireActiveTrial,
  requireAdmin,
  async (c) => {
    try {
      const auth = c.get('auth')
      const body = await c.req.json()
      const result = await createTeamMember(auth.pharmacyId, auth.userId, {
        email: body?.email,
        nom: body?.nom ?? body?.name,
        role: body?.role,
        password: body?.password,
      })
      return c.json(result, 201)
    } catch (err) {
      return respondError(c, err, 'api/team/users POST')
    }
  },
)

app.get(
  '/api/team/users/:id/zones',
  requireAuth,
  requireActiveTrial,
  requireAdmin,
  async (c) => {
    try {
      const auth = c.get('auth')
      const userId = requireAuditUuid(c.req.param('id'), 'user_id')
      const result = await listUserZoneAssignments(auth.pharmacyId, userId)
      return c.json(result)
    } catch (err) {
      return respondError(c, err, 'api/team/users/zones GET')
    }
  },
)

app.put(
  '/api/team/users/:id/zones',
  requireAuth,
  requireActiveTrial,
  requireAdmin,
  async (c) => {
    try {
      const auth = c.get('auth')
      const userId = requireAuditUuid(c.req.param('id'), 'user_id')
      const body = await c.req.json()
      const result = await replaceUserZoneAssignments(
        auth.pharmacyId,
        userId,
        body?.zone_ids ?? body?.zoneIds,
      )
      return c.json(result)
    } catch (err) {
      return respondError(c, err, 'api/team/users/zones PUT')
    }
  },
)

app.patch(
  '/api/team/users/:id',
  requireAuth,
  requireActiveTrial,
  requireAdmin,
  async (c) => {
    try {
      const auth = c.get('auth')
      const body = await c.req.json()
      /** @type {{ nom?: string, role?: string, password?: string, is_active?: boolean }} */
      const patch = {
        nom: body?.nom ?? body?.name,
        role: body?.role,
        password: body?.password,
      }
      if (Object.prototype.hasOwnProperty.call(body ?? {}, 'is_active')) {
        patch.is_active = requireStrictBoolean(body.is_active, 'is_active')
      }
      const user = await updateTeamMember(
        auth.pharmacyId,
        auth.userId,
        c.req.param('id'),
        patch,
      )
      return c.json({ user })
    } catch (err) {
      return respondError(c, err, 'api/team/users PATCH')
    }
  },
)

app.delete(
  '/api/team/users/:id',
  requireAuth,
  requireActiveTrial,
  requireAdmin,
  async (c) => {
    try {
      const auth = c.get('auth')
      await deleteTeamMember(auth.pharmacyId, auth.userId, c.req.param('id'))
      return c.json({ ok: true })
    } catch (err) {
      return respondError(c, err, 'api/team/users DELETE')
    }
  },
)

app.onError((err, c) => {
  const classified = classifyHttpError(err)
  const requestId = c.get('requestId')
  logHttpError('api/onError', err, classified, {
    method: c.req.method,
    path: c.req.path,
    requestId,
  })
  if (
    err instanceof RateLimitExceededError ||
    (classified.status === 429 &&
      /** @type {{ name?: string }} */ (err)?.name === 'RateLimitExceededError')
  ) {
    logSecurityEvent({
      event: SECURITY_LOG_EVENTS.RATE_LIMIT_EXCEEDED,
      method: c.req.method,
      path: c.req.path,
      status: 429,
      surface: 'on_error',
      requestId,
    })
  }
  const retryAfter = /** @type {{ retryAfterSec?: unknown }} */ (err)?.retryAfterSec
  if (
    classified.status === 429 &&
    typeof retryAfter === 'number' &&
    Number.isFinite(retryAfter) &&
    retryAfter > 0
  ) {
    c.header('Retry-After', String(Math.ceil(retryAfter)))
  }
  return jsonError(c, classified.status, classified.message)
})

/** Routes de test uniquement : onError + corrélation requestId HTTP/sécurité. */
if (process.env.NODE_ENV === 'test') {
  app.get('/api/__test_on_error', () => {
    throw new Error('relation does not exist')
  })
  app.get('/api/__test_request_id_correlation', (c) => {
    logSecurityEvent({
      event: SECURITY_LOG_EVENTS.CSRF_REJECTED,
      method: c.req.method,
      path: c.req.path,
      status: 403,
      requestId: c.get('requestId'),
      surface: 'test_correlation',
    })
    throw new Error('correlation-test-internal')
  })
}

export default app
export { GENERIC_HTTP_ERROR_MESSAGE }
