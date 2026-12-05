import { randomBytes } from 'node:crypto'
import { SignJWT, jwtVerify } from 'jose'
import { createSql } from './db.js'
import {
  HttpError,
  internalHttpError,
  logServerError,
} from './httpError.js'
import {
  isValidEmailFormat,
  normalizeEmail,
  parseRequiredEmail,
} from './normalizeEmail.js'
import { NAME_MAX_LENGTH, parseRequiredName } from './parseRequiredName.js'
import {
  assertPasswordUtf8ByteLimit,
  comparePasswordWithBcrypt,
  hashPasswordWithBcrypt,
} from './passwordLimit.js'
import {
  isPlatformAdmin,
  isReservedPlatformAdminEmail,
} from './platformAdmin.js'
import { generateResetTokenPair, hashResetToken } from './resetToken.js'
import { parseValidSiret } from './siret.js'
import {
  JWT_MAX_BYTES,
  ZONE_IDS_CLAIM_INVALID_MESSAGE,
  normalizeZoneIdsForSign,
  parseJwtZoneIds,
} from './zoneScope.js'

export {
  EMAIL_MAX_LENGTH,
  isValidEmailFormat,
  normalizeEmail,
  parseRequiredEmail,
} from './normalizeEmail.js'

export { NAME_MAX_LENGTH, parseRequiredName } from './parseRequiredName.js'

export { hashResetToken, generateResetTokenPair } from './resetToken.js'
export { HttpError, internalHttpError, publicHttpError } from './httpError.js'

/** @type {null | (() => ReturnType<typeof createSql>)} */
let authSqlFactoryForTests = null

/**
 * Injection SQL auth (register / profile) — tests uniquement.
 * @param {null | (() => ReturnType<typeof createSql>)} factory
 */
export function setAuthSqlFactoryForTests(factory) {
  authSqlFactoryForTests = factory
}

function getAuthSql() {
  return authSqlFactoryForTests ? authSqlFactoryForTests() : createSql()
}

const TOKEN_COOKIE = 'expiry_token'
/** TTL JWT (jose) — aligné sur AUTH_COOKIE_MAX_AGE_SEC. */
const TOKEN_TTL = '7d'
/** maxAge cookie en secondes (7 jours). */
export const AUTH_COOKIE_MAX_AGE_SEC = 60 * 60 * 24 * 7
const BCRYPT_ROUNDS = 12
const TRIAL_DAYS = 7

/**
 * Options Set-Cookie / deleteCookie pour `expiry_token` (host-only, pas de Domain).
 * @param {boolean} [isProduction=process.env.NODE_ENV === 'production']
 */
export function getAuthCookieOptions(
  isProduction = process.env.NODE_ENV === 'production',
) {
  return {
    httpOnly: true,
    sameSite: /** @type {const} */ ('Lax'),
    secure: Boolean(isProduction),
    path: '/',
    maxAge: AUTH_COOKIE_MAX_AGE_SEC,
  }
}

/**
 * @param {{
 *   pharmacy_id: unknown,
 *   pharmacy_nom: unknown,
 *   pharmacy_code_client: unknown,
 *   pharmacy_siret?: unknown,
 *   pharmacy_status?: unknown,
 *   pharmacy_trial_ends_at?: unknown,
 * }} row
 */
function mapPharmacy(row) {
  return {
    id: String(row.pharmacy_id),
    nom: row.pharmacy_nom,
    code_client: row.pharmacy_code_client,
    siret: row.pharmacy_siret ? String(row.pharmacy_siret) : null,
    status: row.pharmacy_status ? String(row.pharmacy_status) : null,
    trial_ends_at: row.pharmacy_trial_ends_at
      ? new Date(row.pharmacy_trial_ends_at).toISOString()
      : null,
  }
}

/**
 * Génère un `code_client` unique à partir du nom de pharmacie.
 * @param {string} nom
 */
function generateCodeClient(nom) {
  const slug = String(nom)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '')
    .slice(0, 8)
    .toUpperCase()
  const suffix = randomBytes(3).toString('hex').toUpperCase()
  return `${slug || 'PHARMA'}-${suffix}`
}

/**
 * @param {unknown} err
 */
function isUniqueViolation(err) {
  return err?.code === '23505' || /duplicate key|unique constraint/i.test(String(err?.message || ''))
}

/**
 * Extrait le token `expiry:*` d’une erreur PostgreSQL DEFINER.
 * @param {unknown} err
 * @returns {string | null}
 */
function expiryToken(err) {
  const message = String(
    /** @type {{ message?: unknown, detail?: unknown }} */ (err)?.message ??
      /** @type {{ detail?: unknown }} */ (err)?.detail ??
      '',
  )
  const match = message.match(/expiry:[a-z0-9_]+/i)
  return match ? match[0].toLowerCase() : null
}

/**
 * Traduit SQLSTATE / tokens M017 Auth → AuthError métier.
 * @param {unknown} err
 * @returns {AuthError | null}
 */
function mapAuthDefinerError(err) {
  if (err instanceof HttpError) return /** @type {AuthError} */ (err)
  const code = String(/** @type {{ code?: unknown }} */ (err)?.code ?? '')
  const token = expiryToken(err)
  if (code === '22023' || token === 'expiry:bad_param') {
    return publicAuthError('Paramètres invalides', 400)
  }
  return null
}

/**
 * Erreur auth / métier liée à l’authentification.
 *
 * L’exposition client est **opt-in** : passer `{ expose: true }` uniquement
 * pour les messages métier destinés à l’utilisateur. Un AuthError n’est jamais
 * public du seul fait de son statut 4xx.
 *
 * Erreurs techniques / config / SQL → `expose` omis (false) ou `internalHttpError`.
 */
export class AuthError extends HttpError {
  /**
   * @param {string} message
   * @param {number} [status=401]
   * @param {{ expose?: boolean, code?: string, cause?: unknown }} [options]
   */
  constructor(message, status = 401, options = {}) {
    super(message, {
      status,
      expose: options.expose === true,
      code: options.code,
      cause: options.cause,
    })
    this.name = 'AuthError'
  }
}

/** AuthError métier explicitement publique. */
export function publicAuthError(message, status = 401) {
  return new AuthError(message, status, { expose: true })
}

function getJwtSecret() {
  const secret = process.env.JWT_SECRET
  if (!secret || secret.length < 16) {
    throw new AuthError(
      'JWT_SECRET manquant ou trop court (min. 16 caractères)',
      500,
    )
  }
  return new TextEncoder().encode(secret)
}

/**
 * Version lue depuis le claim JWT.
 * - absent / null → 0 (JWT legacy d’avant la migration)
 * - entier ≥ 0 → cette valeur
 * - tout autre type / non entier / négatif → null (rejet)
 *
 * @param {unknown} raw
 * @returns {number | null}
 */
export function parseJwtSessionVersion(raw) {
  if (raw === undefined || raw === null) return 0
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) return null
  return raw
}

/**
 * Version lue depuis la ligne users (strict : pas de fallback 0 si absente/invalide).
 *
 * @param {unknown} raw
 * @returns {number | null}
 */
export function parseDbSessionVersion(raw) {
  if (typeof raw === 'bigint') {
    if (raw < 0n || raw > BigInt(Number.MAX_SAFE_INTEGER)) return null
    return Number(raw)
  }
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) return null
  return raw
}

/**
 * Fail-closed : seul le booléen strict `true` / `false` est accepté.
 * @param {unknown} raw
 * @returns {boolean | null}
 */
export function parseDbIsActive(raw) {
  if (raw === true) return true
  if (raw === false) return false
  return null
}

/**
 * @param {{
 *   id: string,
 *   pharmacy_id: string,
 *   role: string,
 *   email: string,
 *   session_version: number,
 *   zone_ids?: unknown,
 * }} user
 */
export async function signToken(user) {
  const sessionVersion = parseDbSessionVersion(user.session_version)
  if (sessionVersion === null) {
    throw new AuthError('session_version invalide pour émettre un JWT', 500)
  }
  const zoneIds = normalizeZoneIdsForSign(user.zone_ids)
  if (zoneIds === null) {
    throw new AuthError('zone_ids invalide pour émettre un JWT', 500)
  }
  const token = await new SignJWT({
    pharmacy_id: user.pharmacy_id,
    role: user.role,
    email: user.email,
    session_version: sessionVersion,
    zone_ids: zoneIds,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(String(user.id))
    .setIssuedAt()
    .setExpirationTime(TOKEN_TTL)
    .sign(getJwtSecret())

  if (Buffer.byteLength(token, 'utf8') > JWT_MAX_BYTES) {
    throw new AuthError(
      'Trop de zones accessibles pour la session (cookie)',
      500,
    )
  }
  return token
}

/**
 * Session d’autorisation (forme consommée par les routes).
 * `zoneIds` provient exclusivement du JWT vérifié.
 * `role` / `pharmacyId` / `email` proviennent de la DB.
 * @typedef {{
 *   userId: string,
 *   pharmacyId: string,
 *   role: string,
 *   email: string,
 *   zoneIds: number[],
 * }} AuthSession
 */

/**
 * Ligne minimale users pour l’auth (hors RLS tenant).
 * @typedef {{
 *   id: string,
 *   email: string,
 *   role: string,
 *   pharmacy_id: string,
 *   session_version: number,
 *   is_active: unknown,
 * }} AuthUserRow
 */

/**
 * @param {string} userId
 * @returns {Promise<AuthUserRow | null>}
 */
async function defaultFindAuthUserById(userId) {
  // M017 : public.auth_find_user_by_id — pas de password_hash.
  const sql = getAuthSql()
  const rows = await sql`
    SELECT id, email, role, pharmacy_id, session_version, is_active
    FROM public.auth_find_user_by_id(${userId}::uuid)
  `
  const row = rows[0]
  if (!row) return null
  const sessionVersion = parseDbSessionVersion(row.session_version)
  if (sessionVersion === null) return null
  return {
    id: String(row.id),
    email: String(row.email || ''),
    role: String(row.role || 'staff'),
    pharmacy_id: String(row.pharmacy_id),
    session_version: sessionVersion,
    is_active: row.is_active,
  }
}

/** @type {null | ((userId: string) => Promise<AuthUserRow | null>)} */
let authUserFinderOverride = null

/**
 * Injection du lookup users (tests uniquement). Passer `null` pour restaurer Neon.
 * @param {null | ((userId: string) => Promise<AuthUserRow | null>)} fn
 */
export function setAuthUserFinderForTests(fn) {
  authUserFinderOverride = fn
}

/**
 * Lit l’utilisateur courant par id (source de vérité des droits).
 * N’utilise jamais le pharmacy_id du JWT.
 *
 * @param {string} userId
 * @returns {Promise<AuthUserRow | null>}
 * @throws {AuthError} status 500 si la base est indisponible
 */
export async function loadAuthUser(userId) {
  const id = String(userId ?? '').trim()
  if (!id) return null
  try {
    const finder = authUserFinderOverride ?? defaultFindAuthUserById
    return await finder(id)
  } catch (err) {
    if (err instanceof HttpError) throw err
    const mapped = mapAuthDefinerError(err)
    if (mapped) throw mapped
    logServerError('auth/loadAuthUser', err)
    throw internalHttpError(err)
  }
}

/**
 * Vérification cryptographique du JWT uniquement (signature + expiration).
 * Ne lit pas la base. Extrait `sub` + `session_version` (legacy absent → 0)
 * + `zone_ids` (absent / invalide → rejet).
 *
 * @param {string | undefined} token
 * @returns {Promise<{
 *   userId: string,
 *   sessionVersion: number,
 *   zoneIds: number[],
 * } | null>}
 */
export async function verifyToken(token) {
  if (!token) return null
  try {
    const { payload } = await jwtVerify(token, getJwtSecret())
    const userId = payload.sub
    if (!userId) return null
    const sessionVersion = parseJwtSessionVersion(payload.session_version)
    if (sessionVersion === null) return null
    const zoneIds = parseJwtZoneIds(payload.zone_ids)
    if (zoneIds === null) return null
    return {
      userId: String(userId),
      sessionVersion,
      zoneIds,
    }
  } catch {
    return null
  }
}

/**
 * JWT crypto puis relecture DB → contexte auth actuel.
 * Les claims role / pharmacy_id / email du JWT sont ignorés.
 * `zone_ids` est lu exclusivement depuis le JWT vérifié.
 * `session_version` JWT doit correspondre à la valeur DB (strict).
 * `is_active` doit être strictement `true` (fail-closed).
 * Ne consulte pas `pharmacies.status` (réservé au login / requireActiveTrial).
 *
 * @param {string | undefined} token
 * @returns {Promise<AuthSession | null>} null si JWT invalide, compte absent, inactif ou version mismatch
 * @throws {AuthError} status 500 si la lecture users échoue (pas de fallback JWT)
 */
export async function resolveAuthSession(token) {
  const claims = await verifyToken(token)
  if (!claims) return null

  const user = await loadAuthUser(claims.userId)
  if (!user) return null

  if (parseDbIsActive(user.is_active) !== true) return null

  const dbVersion = parseDbSessionVersion(user.session_version)
  if (dbVersion === null) return null
  if (claims.sessionVersion !== dbVersion) return null

  return {
    userId: user.id,
    pharmacyId: user.pharmacy_id,
    role: user.role,
    email: user.email,
    zoneIds: claims.zoneIds,
  }
}

export { ZONE_IDS_CLAIM_INVALID_MESSAGE }

/** @type {null | ((userId: string) => Promise<boolean>)} */
let bumpSessionVersionOverride = null

/**
 * Injection bump session_version (tests uniquement). Passer `null` pour restaurer.
 * @param {null | ((userId: string) => Promise<boolean>)} fn
 */
export function setBumpAuthSessionVersionForTests(fn) {
  bumpSessionVersionOverride = fn
}

/**
 * Incrémente `users.session_version` via DEFINER M023 (révocation globale JWT).
 * @param {string} userId
 * @returns {Promise<boolean>} true uniquement si une ligne a été modifiée
 * @throws {AuthError} status 500 si la base est indisponible
 */
export async function bumpAuthSessionVersion(userId) {
  const id = String(userId ?? '').trim()
  if (!id) {
    throw new AuthError('Révocation de session impossible (userId manquant)', 500)
  }
  try {
    if (bumpSessionVersionOverride) {
      return Boolean(await bumpSessionVersionOverride(id))
    }
    const sql = getAuthSql()
    const rows = await sql`
      SELECT public.auth_bump_session_version(${id}::uuid) AS bumped
    `
    return Boolean(rows[0]?.bumped)
  } catch (err) {
    if (err instanceof HttpError) throw err
    const mapped = mapAuthDefinerError(err)
    if (mapped) throw mapped
    logServerError('auth/bumpAuthSessionVersion', err)
    throw internalHttpError(err)
  }
}

/**
 * Ligne login (users ⋈ pharmacies). Tests uniquement.
 * @typedef {{
 *   id: unknown,
 *   email: unknown,
 *   password_hash: string,
 *   nom: unknown,
 *   role: unknown,
 *   pharmacy_id: unknown,
 *   session_version: unknown,
 *   is_active: unknown,
 *   pharmacy_nom: unknown,
 *   pharmacy_code_client: unknown,
 *   pharmacy_siret?: unknown,
 *   pharmacy_status?: unknown,
 *   pharmacy_trial_ends_at?: unknown,
 * }} LoginUserRow
 */

/** @type {null | ((email: string) => Promise<LoginUserRow | null>)} */
let loginUserFinderOverride = null

/**
 * Injection du lookup login (tests uniquement). Passer `null` pour restaurer Neon.
 * @param {null | ((email: string) => Promise<LoginUserRow | null>)} fn
 */
export function setLoginUserFinderForTests(fn) {
  loginUserFinderOverride = fn
}

/**
 * @param {string} email
 * @returns {Promise<LoginUserRow | null>}
 */
async function defaultFindLoginUserByEmail(email) {
  // M017 : seule fonction DEFINER autorisée à retourner password_hash (bcrypt interne).
  const sql = getAuthSql()
  const rows = await sql`
    SELECT
      id,
      email,
      password_hash,
      nom,
      role,
      pharmacy_id,
      session_version,
      is_active,
      pharmacy_nom,
      pharmacy_code_client,
      pharmacy_siret,
      pharmacy_status,
      pharmacy_trial_ends_at
    FROM public.auth_find_user_by_email(${email})
  `
  return rows[0] ?? null
}

/**
 * PARTIAL-01 — type + format email avant lookup (anti type-confusion / SQL inutile).
 * Erreur générique 401 (anti-énumération) — ne pas réutiliser parseRequiredEmail (400).
 *
 * @param {unknown} email
 * @param {unknown} password
 */
export async function authenticateUser(email, password) {
  // Pas de String() : tableaux / objets / nombres ne doivent jamais atteindre le finder.
  if (typeof email !== 'string') {
    throw publicAuthError('Identifiants invalides')
  }
  const normalized = normalizeEmail(email)
  if (!isValidEmailFormat(normalized)) {
    throw publicAuthError('Identifiants invalides')
  }
  if (!password) {
    throw publicAuthError('Email et mot de passe obligatoires')
  }

  let user
  try {
    const finder = loginUserFinderOverride ?? defaultFindLoginUserByEmail
    user = await finder(normalized)
  } catch (err) {
    if (err instanceof HttpError) throw err
    const mapped = mapAuthDefinerError(err)
    if (mapped) throw mapped
    logServerError('auth/authenticateUser', err)
    throw internalHttpError(err)
  }

  if (!user) {
    throw publicAuthError('Identifiants invalides')
  }

  // F-03 : compare protégé (type / >72 octets UTF-8 → false, message générique).
  const ok = await comparePasswordWithBcrypt(password, user.password_hash)
  if (!ok) {
    throw publicAuthError('Identifiants invalides')
  }

  // Après vérification du mot de passe uniquement (évite de révéler l’état avant).
  if (parseDbIsActive(user.is_active) !== true) {
    throw publicAuthError('Compte désactivé', 403)
  }

  const pharmacyStatus = String(user.pharmacy_status ?? '')
    .trim()
    .toUpperCase()
  if (pharmacyStatus === 'SUSPENDED') {
    const platform = isPlatformAdmin({
      userId: String(user.id),
      email: String(user.email || ''),
    })
    if (!platform) {
      throw publicAuthError(
        'Compte pharmacie suspendu. Contactez le support Expiry.',
        403,
      )
    }
  }

  const sessionVersion = parseDbSessionVersion(user.session_version)
  if (sessionVersion === null) {
    throw new AuthError('Compte invalide (session_version)', 500)
  }

  return {
    id: String(user.id),
    email: user.email,
    nom: user.nom,
    role: user.role,
    pharmacy_id: String(user.pharmacy_id),
    session_version: sessionVersion,
    pharmacy: mapPharmacy(user),
  }
}

/**
 * Crée une pharmacie + un compte administrateur.
 * @param {{ nom?: string, email?: string, password?: string, siret?: string }} input
 */
export async function registerPharmacy(input) {
  // PARTIAL-02 — nom pharmacie : type / trim / non vide / max avant bcrypt et SQL.
  const nom = parseRequiredName(input?.nom, {
    throwError: (message) => {
      throw publicAuthError(message, 400)
    },
    typeMessage: 'Le nom de pharmacie doit être une chaîne de caractères',
    emptyMessage: 'Nom de pharmacie, email et mot de passe obligatoires',
    tooLongMessage: `Le nom de pharmacie ne peut pas dépasser ${NAME_MAX_LENGTH} caractères`,
  })
  const rawPassword = input?.password
  const siret = parseValidSiret(input?.siret)

  if (!siret) {
    throw publicAuthError('SIRET invalide (14 chiffres, contrôle Luhn)', 400)
  }
  // FAIL-02 — type / format / longueur avant toute écriture (et avant bcrypt).
  const normalized = parseRequiredEmail(input?.email)
  if (rawPassword == null || rawPassword === '') {
    throw publicAuthError(
      'Nom de pharmacie, email et mot de passe obligatoires',
      400,
    )
  }
  if (isReservedPlatformAdminEmail(normalized)) {
    throw publicAuthError('Cet email est déjà utilisé', 409)
  }
  const password = assertPasswordUtf8ByteLimit(rawPassword)
  if (password.length < 8) {
    throw publicAuthError('Le mot de passe doit contenir au moins 8 caractères', 400)
  }

  const sql = getAuthSql()
  const trialEndsAt = new Date(
    Date.now() + TRIAL_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString()

  try {
    const passwordHash = await hashPasswordWithBcrypt(password, BCRYPT_ROUNDS)
    const codeClient = generateCodeClient(nom)

    // M017 : pharmacie + admin atomiques (évite une pharmacie orpheline).
    const rows = await sql`
      SELECT
        id,
        email,
        nom,
        role,
        pharmacy_id,
        session_version,
        pharmacy_nom,
        pharmacy_code_client,
        pharmacy_siret,
        pharmacy_status,
        pharmacy_trial_ends_at
      FROM public.pharmacy_register(
        ${nom},
        ${normalized},
        ${passwordHash},
        ${siret},
        ${codeClient},
        ${trialEndsAt}::timestamptz
      )
    `

    const user = rows[0]
    if (!user) {
      throw new AuthError('Inscription impossible', 500)
    }

    const sessionVersion = parseDbSessionVersion(user.session_version)
    if (sessionVersion === null) {
      throw new AuthError('Inscription impossible (session_version)', 500)
    }

    return {
      id: String(user.id),
      email: user.email,
      nom: user.nom,
      role: user.role,
      pharmacy_id: String(user.pharmacy_id),
      session_version: sessionVersion,
      pharmacy: mapPharmacy(user),
    }
  } catch (err) {
    if (err instanceof HttpError) throw err
    const mapped = mapAuthDefinerError(err)
    if (mapped) throw mapped
    if (isUniqueViolation(err)) {
      const detail = String(err?.detail || err?.message || '')
      if (/siret/i.test(detail)) {
        throw publicAuthError(
          'Ce SIRET est déjà associé à un espace pharmacie',
          409,
        )
      }
      throw publicAuthError('Cet email est déjà utilisé', 409)
    }
    logServerError('auth/registerPharmacy', err)
    throw internalHttpError(err)
  }
}

/**
 * @param {string} userId
 */
export async function getUserProfile(userId) {
  try {
    const sql = getAuthSql()
    const rows = await sql`
      SELECT
        id,
        email,
        nom,
        role,
        pharmacy_id,
        pharmacy_nom,
        pharmacy_code_client,
        pharmacy_siret,
        pharmacy_status,
        pharmacy_trial_ends_at
      FROM public.auth_get_user_profile(${userId}::uuid)
    `
    const user = rows[0]
    if (!user) return null
    return {
      id: String(user.id),
      email: user.email,
      nom: user.nom,
      role: user.role,
      pharmacy_id: String(user.pharmacy_id),
      pharmacy: mapPharmacy(user),
    }
  } catch (err) {
    if (err instanceof HttpError) throw err
    const mapped = mapAuthDefinerError(err)
    if (mapped) throw mapped
    logServerError('auth/getUserProfile', err)
    throw internalHttpError(err)
  }
}

export function readBearerToken(authHeader) {
  if (!authHeader) return null
  const [scheme, token] = String(authHeader).split(' ')
  if (scheme?.toLowerCase() !== 'bearer' || !token) return null
  return token
}

const RESET_TOKEN_TTL_MS = 60 * 60 * 1000
/** Message public unique (anti-énumération) — toujours le même statut/JSON côté client. */
export const NEUTRAL_FORGOT_PASSWORD_MESSAGE =
  'Si un compte est associé à cette adresse, un lien de réinitialisation vient d’être envoyé.'
/** Alias interne — préférer {@link NEUTRAL_FORGOT_PASSWORD_MESSAGE}. */
const NEUTRAL_FORGOT_MESSAGE = NEUTRAL_FORGOT_PASSWORD_MESSAGE
const DEV_FALLBACK_APP_URL = 'http://localhost:5173'

/**
 * @returns {boolean}
 */
export function isProductionEnv() {
  return process.env.NODE_ENV === 'production'
}

/**
 * Normalise et valide une URL d’application (liens e-mail uniquement).
 * N’accepte jamais Origin / Host / x-forwarded-* — uniquement `APP_URL`.
 *
 * @param {string} raw
 * @param {{ requireHttps?: boolean }} [options]
 * @returns {string} URL sans slash final
 */
export function normalizeAppUrl(raw, options = {}) {
  const requireHttps = Boolean(options.requireHttps)
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) {
    throw new AuthError(
      'APP_URL manquante : définissez l’URL publique HTTPS de l’application',
      500,
    )
  }

  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new AuthError('APP_URL invalide (URL absolue attendue)', 500)
  }

  if (parsed.username || parsed.password) {
    throw new AuthError(
      'APP_URL invalide (identifiants interdits dans l’URL)',
      500,
    )
  }

  const protocol = parsed.protocol.toLowerCase()
  if (requireHttps) {
    if (protocol !== 'https:') {
      throw new AuthError(
        'APP_URL invalide en production : HTTPS obligatoire',
        500,
      )
    }
  } else if (protocol !== 'http:' && protocol !== 'https:') {
    throw new AuthError('APP_URL invalide (http ou https attendu)', 500)
  }

  const path =
    parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/$/, '')
  return `${parsed.origin}${path}`
}

/**
 * URL publique de l’app pour les liens e-mail (reset password).
 *
 * - Production : `APP_URL` obligatoire, HTTPS uniquement. Aucun fallback
 *   Origin / Host / x-forwarded-host. Pas de `VITE_*` / `NEXT_PUBLIC_*`.
 * - Développement : `APP_URL` si définie (http/https), sinon localhost.
 *
 * Les en-têtes de requête éventuels sont volontairement ignorés.
 *
 * @param {unknown} [_req] ignoré (compatibilité d’appel)
 * @returns {string}
 */
export function resolveAppUrl(_req) {
  const fromEnv = process.env.APP_URL
  const requireHttps = isProductionEnv()

  if (fromEnv != null && String(fromEnv).trim() !== '') {
    return normalizeAppUrl(fromEnv, { requireHttps })
  }

  if (requireHttps) {
    throw new AuthError(
      'APP_URL manquante : définissez l’URL publique HTTPS de l’application',
      500,
    )
  }

  return DEV_FALLBACK_APP_URL
}

/**
 * Construit le chemin relatif de reset (évite toute redirection ouverte).
 * @param {string} token
 */
export function buildPasswordResetPath(token) {
  return `/reset-password?token=${encodeURIComponent(String(token ?? ''))}`
}

/**
 * Accès DB pour le flux reset (injectable en tests).
 * @typedef {{
 *   findUserByEmail: (email: string) => Promise<{ id: string, email: string } | null>,
 *   saveResetTokenHash: (userId: string, tokenHash: string, expiresAt: string) => Promise<boolean | void>,
 *   clearResetTokenHashIfMatch: (userId: string, tokenHash: string) => Promise<boolean>,
 *   findUserByResetTokenHash: (tokenHash: string) => Promise<{ id: string, reset_token_expires: unknown } | null>,
 *   consumeResetToken: (
 *     userId: string,
 *     passwordHash: string,
 *     tokenHash: string,
 *     nowMs: number,
 *   ) => Promise<boolean>,
 * }} PasswordResetStore
 */

/**
 * @returns {PasswordResetStore}
 */
function createNeonPasswordResetStore() {
  return {
    async findUserByEmail(email) {
      const sql = getAuthSql()
      const rows = await sql`
        SELECT id, email
        FROM public.auth_find_email_id(${email})
      `
      return rows[0]
        ? { id: String(rows[0].id), email: String(rows[0].email) }
        : null
    },
    async saveResetTokenHash(userId, tokenHash, expiresAt) {
      const sql = getAuthSql()
      const rows = await sql`
        SELECT public.password_reset_save_token(
          ${userId}::uuid,
          ${tokenHash},
          ${expiresAt}::timestamptz
        ) AS saved
      `
      return Boolean(rows[0]?.saved)
    },
    /**
     * Invalide le jeton seulement s’il correspond encore à `tokenHash`
     * (ne touche pas un jeton plus récent ni `session_version`).
     */
    async clearResetTokenHashIfMatch(userId, tokenHash) {
      const sql = getAuthSql()
      const rows = await sql`
        SELECT public.password_reset_clear_token(
          ${userId}::uuid,
          ${tokenHash}
        ) AS cleared
      `
      return Boolean(rows[0]?.cleared)
    },
    async findUserByResetTokenHash(tokenHash) {
      const sql = getAuthSql()
      const rows = await sql`
        SELECT id, reset_token_expires
        FROM public.password_reset_find_by_hash(${tokenHash})
      `
      return rows[0]
        ? {
            id: String(rows[0].id),
            reset_token_expires: rows[0].reset_token_expires,
          }
        : null
    },
    /**
     * Consommation atomique M017 : hash + expiration + bump session_version + audit
     * dans `password_reset_consume` (single-winner sous concurrence).
     * @returns {Promise<boolean>} true si une ligne a été mise à jour
     */
    async consumeResetToken(userId, passwordHash, tokenHash, nowMs) {
      const sql = getAuthSql()
      const nowIso = new Date(nowMs).toISOString()
      const rows = await sql`
        SELECT public.password_reset_consume(
          ${userId}::uuid,
          ${passwordHash},
          ${tokenHash},
          ${nowIso}::timestamptz
        ) AS consumed
      `
      return Boolean(rows[0]?.consumed)
    },
  }
}

/**
 * Surcharges forgot-password (tests uniquement).
 * @type {null | {
 *   store?: PasswordResetStore,
 *   sendEmail?: (payload: { to: string, from: string, resetUrl: string }) => Promise<void>,
 *   generateTokenPair?: () => { token: string, tokenHash: string },
 * }}
 */
let passwordResetOverridesForTests = null

/**
 * Injection forgot-password (tests). `null` restaure le comportement réel.
 * @param {null | {
 *   store?: PasswordResetStore,
 *   sendEmail?: (payload: { to: string, from: string, resetUrl: string }) => Promise<void>,
 *   generateTokenPair?: () => { token: string, tokenHash: string },
 * }} overrides
 */
export function setPasswordResetOverridesForTests(overrides) {
  passwordResetOverridesForTests = overrides
}

/**
 * Échappement HTML (texte et attributs entre guillemets doubles).
 * Ne remplace pas un encodage URL : à appliquer sur une URL déjà construite.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Corps HTML de l’e-mail de réinitialisation (Resend).
 * `resetUrl` est échappé pour href et texte.
 *
 * @param {string} resetUrl
 * @returns {string}
 */
export function buildPasswordResetEmailHtml(resetUrl) {
  const safeUrl = escapeHtml(resetUrl)
  return `
      <div style="font-family: system-ui, -apple-system, Segoe UI, sans-serif; max-width: 480px; margin: 0 auto; color: #0f172a;">
        <h1 style="font-size: 20px; font-weight: 600; color: #134e4a; margin: 0 0 16px;">Expiry</h1>
        <p style="font-size: 15px; line-height: 1.5; margin: 0 0 12px;">
          Vous avez demandé la réinitialisation de votre mot de passe.
        </p>
        <p style="font-size: 15px; line-height: 1.5; margin: 0 0 24px;">
          Ce lien est valable une heure. Si vous n’êtes pas à l’origine de cette demande, ignorez cet e-mail.
        </p>
        <p style="margin: 0 0 24px;">
          <a href="${safeUrl}"
             style="display: inline-block; background: #0f766e; color: #ffffff; text-decoration: none; font-weight: 600; font-size: 14px; padding: 12px 20px; border-radius: 8px;">
            Réinitialiser mon mot de passe
          </a>
        </p>
        <p style="font-size: 12px; line-height: 1.5; color: #64748b; margin: 0;">
          Si le bouton ne fonctionne pas, copiez ce lien dans votre navigateur :<br />
          <a href="${safeUrl}" style="color: #0f766e; word-break: break-all;">${safeUrl}</a>
        </p>
      </div>
    `
}

/**
 * @param {{
 *   to: string,
 *   from: string,
 *   resetUrl: string,
 * }} payload
 */
async function sendPasswordResetEmail(payload) {
  const apiKey = process.env.RESEND_API_KEY
  if (!apiKey) {
    logServerError('auth/requestPasswordReset', {
      name: 'ConfigError',
      code: 'RESEND_API_KEY',
    })
    throw new AuthError('Envoi d’e-mail indisponible', 500, {
      code: 'RESEND_API_KEY',
    })
  }

  const { Resend } = await import('resend')
  const resend = new Resend(apiKey)
  const { error } = await resend.emails.send({
    from: payload.from,
    to: payload.to,
    subject: 'Réinitialisation de votre mot de passe Expiry',
    html: buildPasswordResetEmailHtml(payload.resetUrl),
  })

  if (error) {
    logServerError('auth/requestPasswordReset/resend', {
      name: error?.name,
      code: typeof error?.statusCode === 'number' ? String(error.statusCode) : error?.name,
    })
    throw new AuthError('Envoi d’e-mail impossible', 500, {
      code: 'RESEND_SEND',
    })
  }
}

/**
 * Journalise un échec d’envoi sans PII / secrets / token.
 * @param {unknown} err
 */
function logPasswordResetSendFailure(err) {
  const e =
    err && typeof err === 'object'
      ? /** @type {{ name?: string, code?: unknown, status?: unknown }} */ (err)
      : null
  logServerError('auth/requestPasswordReset/send', {
    name: e?.name || 'Error',
    code:
      e?.code != null
        ? String(e.code)
        : typeof e?.status === 'number'
          ? String(e.status)
          : 'RESEND_SEND_FAILED',
  })
}

/**
 * Crée un jeton de reset et envoie l’e-mail via Resend.
 * Réponse publique toujours neutre (anti-énumération) pour les chemins
 * compte absent / envoi OK / échec fournisseur — sauf erreurs DB/config URL.
 * Le jeton clair n’est jamais persisté : seule l’empreinte SHA-256 est stockée.
 * `session_version` n’est pas modifié ici (uniquement à la consommation du jeton).
 *
 * F08-03 : sur compte absent, on exécute la même génération locale de jeton
 * (randomBytes + SHA-256) que sur le chemin existant pour égaliser le coût
 * crypto. La latence réseau Resend reste non masquée — élimination totale
 * irréaliste sans délai artificiel ou appel factice au fournisseur.
 *
 * @param {string} email
 * @param {{
 *   store?: PasswordResetStore,
 *   sendEmail?: (payload: { to: string, from: string, resetUrl: string }) => Promise<void>,
 *   generateTokenPair?: () => { token: string, tokenHash: string },
 *   now?: () => number,
 * }} [options]
 */
export async function requestPasswordReset(email, options = {}) {
  // F08-05 — type + format avant lookup (réponse 400 ; pas d’énumération).
  if (email != null && typeof email !== 'string') {
    throw publicAuthError('Adresse e-mail invalide', 400)
  }
  const normalized = normalizeEmail(email)

  if (!normalized) {
    throw publicAuthError('Email obligatoire', 400)
  }
  if (!isValidEmailFormat(normalized)) {
    throw publicAuthError('Adresse e-mail invalide', 400)
  }

  // Fail-closed avant toute écriture DB si l’URL de lien est indisponible.
  const appUrl = resolveAppUrl()
  const testOv = passwordResetOverridesForTests
  const store = options.store ?? testOv?.store ?? createNeonPasswordResetStore()
  const sendEmail =
    options.sendEmail ?? testOv?.sendEmail ?? sendPasswordResetEmail
  const generatePair =
    options.generateTokenPair ??
    testOv?.generateTokenPair ??
    generateResetTokenPair
  const nowMs = options.now?.() ?? Date.now()

  let user
  try {
    user = await store.findUserByEmail(normalized)
  } catch (err) {
    if (err instanceof HttpError) throw err
    logServerError('auth/requestPasswordReset', err)
    throw internalHttpError(err)
  }

  if (!user) {
    // F08-03 — égalisation coût crypto local (pas de sleep, pas d’appel Resend).
    generatePair()
    return { message: NEUTRAL_FORGOT_MESSAGE }
  }

  const { token, tokenHash } = generatePair()
  const expiresAt = new Date(nowMs + RESET_TOKEN_TTL_MS).toISOString()

  try {
    // Persiste uniquement l’empreinte — jamais le jeton clair.
    // false = UPDATE 0 ligne (compte disparu entre lookup et save) :
    // même réponse neutre qu’un compte absent, sans envoi d’e-mail.
    const saved = await store.saveResetTokenHash(
      String(user.id),
      tokenHash,
      expiresAt,
    )
    if (saved === false) {
      return { message: NEUTRAL_FORGOT_MESSAGE }
    }
  } catch (err) {
    if (err instanceof HttpError) throw err
    logServerError('auth/requestPasswordReset/update', err)
    throw internalHttpError(err)
  }

  const from =
    process.env.EMAIL_FROM || 'Expiry <ne-pas-repondre@expiry.fr>'
  const resetUrl = `${appUrl}${buildPasswordResetPath(token)}`

  try {
    await sendEmail({
      to: String(user.email),
      from,
      resetUrl,
    })
  } catch (err) {
    // F08-01 : l’échec d’envoi ne doit plus remonter en 500 au client.
    // sendPasswordResetEmail a déjà journalisé RESEND_API_KEY / RESEND_SEND.
    const sendCode =
      err && typeof err === 'object' && 'code' in err
        ? String(/** @type {{ code?: unknown }} */ (err).code || '')
        : ''
    if (sendCode !== 'RESEND_API_KEY' && sendCode !== 'RESEND_SEND') {
      logPasswordResetSendFailure(err)
    }

    // F08-02 : invalider uniquement le hash qu’on vient de créer.
    try {
      const cleared = await store.clearResetTokenHashIfMatch(
        String(user.id),
        tokenHash,
      )
      if (!cleared) {
        logServerError('auth/requestPasswordReset/clear', {
          name: 'ResetTokenClearMiss',
          code: 'RESET_TOKEN_CLEAR_MISS',
        })
      }
    } catch (clearErr) {
      logServerError('auth/requestPasswordReset/clear', {
        name:
          clearErr && typeof clearErr === 'object' && 'name' in clearErr
            ? String(/** @type {{ name?: unknown }} */ (clearErr).name || 'Error')
            : 'Error',
        code: 'RESET_TOKEN_CLEAR_FAILED',
      })
    }

    return { message: NEUTRAL_FORGOT_MESSAGE }
  }

  return { message: NEUTRAL_FORGOT_MESSAGE }
}

/**
 * Valide le jeton et met à jour le mot de passe (bcrypt, mêmes rounds que l’inscription).
 * Lookup via SHA-256(token) ; consommation atomique (hash + expiration + invalidation
 * + session_version) dans `consumeResetToken` — pas de fenêtre SELECT puis UPDATE.
 *
 * @param {string} token
 * @param {string} password
 * @param {{
 *   store?: PasswordResetStore,
 *   now?: () => number,
 * }} [options]
 */
export async function resetPasswordWithToken(token, password, options = {}) {
  const rawToken = String(token ?? '').trim()
  const rawPassword = password

  if (!rawToken || rawPassword == null || rawPassword === '') {
    throw publicAuthError('Jeton et mot de passe obligatoires', 400)
  }
  const nextPassword = assertPasswordUtf8ByteLimit(rawPassword)
  if (nextPassword.length < 8) {
    throw publicAuthError(
      'Le mot de passe doit contenir au moins 8 caractères',
      400,
    )
  }

  const store = options.store ?? createNeonPasswordResetStore()
  const nowMs = options.now?.() ?? Date.now()
  const tokenHash = hashResetToken(rawToken)

  let user
  try {
    user = await store.findUserByResetTokenHash(tokenHash)
  } catch (err) {
    if (err instanceof HttpError) throw err
    logServerError('auth/resetPasswordWithToken', err)
    throw internalHttpError(err)
  }

  const expiresAt = user?.reset_token_expires
    ? new Date(user.reset_token_expires).getTime()
    : 0
  if (!user || !expiresAt || expiresAt <= nowMs) {
    throw publicAuthError(
      'Ce lien est invalide ou a expiré. Veuillez faire une nouvelle demande.',
      400,
    )
  }

  const passwordHash = await hashPasswordWithBcrypt(nextPassword, BCRYPT_ROUNDS)

  let consumed
  try {
    // F08-06 : vérifie hash + expiration et consomme en une seule opération.
    consumed = await store.consumeResetToken(
      String(user.id),
      passwordHash,
      tokenHash,
      nowMs,
    )
  } catch (err) {
    if (err instanceof HttpError) throw err
    logServerError('auth/resetPasswordWithToken/update', err)
    throw internalHttpError(err)
  }

  if (!consumed) {
    throw publicAuthError(
      'Ce lien est invalide ou a expiré. Veuillez faire une nouvelle demande.',
      400,
    )
  }

  return { ok: true }
}

export { TOKEN_COOKIE }
