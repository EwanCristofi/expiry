/**
 * Orchestration dry-run de la rétention des sauvegardes (Audit 11-E — étape C).
 *
 * DRY-RUN uniquement : aucune action destructive Drive (corbeille / suppression).
 * Les dépendances réseau (listFiles, fetch token) sont injectables.
 * Ne charge jamais de fichier d'environnement depuis le disque.
 */

import { pathToFileURL } from 'node:url'
import {
  assertSafetyInvariants,
  classifyAge,
  computeRetentionPlan,
  parseBackupName,
} from './backupRetention.js'
import { isValidFolderId, listAllDriveFiles } from './googleDriveBackupClient.js'

export const DEFAULT_MAX_TRASH_PER_RUN = 50
export const ABSOLUTE_MAX_TRASH_PER_RUN = 500
export const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token'

const DEFAULT_LOGGER = {
  info: (...args) => {
    console.log(...args)
  },
  error: (...args) => {
    console.error(...args)
  },
}

/**
 * @typedef {{
 *   folderId: string,
 *   dryRun: true,
 *   maxTrashPerRun: number,
 *   asOfMs: number | null,
 *   currentBackupId: string,
 *   currentBackupName: string,
 *   token?: string,
 *   clientId?: string,
 *   clientSecret?: string,
 *   refreshToken?: string,
 * }} RetentionConfig
 *
 * @typedef {{
 *   ok: true,
 *   dryRun: true,
 *   asOfMs: number,
 *   asOfIso: string,
 *   listedCount: number,
 *   keepCount: number,
 *   trashCount: number,
 *   ignoredCount: number,
 *   current: { id: string, name: string },
 *   plan: {
 *     toKeep: object[],
 *     toTrash: Array<object & { reason: string }>,
 *     ignored: object[],
 *   },
 *   driveModified: false,
 * }} RetentionSuccess
 *
 * @typedef {{
 *   ok: false,
 *   error: string,
 *   code: string,
 *   dryRun?: true,
 *   driveModified: false,
 * }} RetentionFailure
 */

/**
 * Charge et valide la configuration depuis un objet env injecté (jamais un fichier disque).
 * Les valeurs sensibles ne sont jamais renvoyées dans les messages d'erreur.
 *
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env
 * @param {{ requireOAuth?: boolean }} [options]
 * @returns {RetentionConfig}
 */
export function loadRetentionConfig(env, options = {}) {
  if (env == null || typeof env !== 'object') {
    throw new RetentionConfigError(
      'configuration absente',
      'config_missing',
    )
  }

  const folderId = env.GDRIVE_FOLDER_ID
  if (!isValidFolderId(folderId)) {
    throw new RetentionConfigError(
      'GDRIVE_FOLDER_ID manquant ou invalide',
      'folder_id_invalid',
    )
  }

  const dryRunRaw = env.RETENTION_DRY_RUN
  if (dryRunRaw !== 'true') {
    throw new RetentionConfigError(
      'RETENTION_DRY_RUN doit être strictement true',
      'dry_run_required',
    )
  }

  const maxRaw = env.RETENTION_MAX_TRASH_PER_RUN
  let maxTrashPerRun = DEFAULT_MAX_TRASH_PER_RUN
  if (maxRaw != null && String(maxRaw).trim() !== '') {
    const parsed = Number(String(maxRaw).trim())
    if (
      !Number.isInteger(parsed) ||
      parsed < 1 ||
      parsed > ABSOLUTE_MAX_TRASH_PER_RUN ||
      !Number.isSafeInteger(parsed)
    ) {
      throw new RetentionConfigError(
        'RETENTION_MAX_TRASH_PER_RUN invalide',
        'max_trash_invalid',
      )
    }
    maxTrashPerRun = parsed
  }

  let asOfMs = null
  const asOfRaw = env.RETENTION_AS_OF
  if (asOfRaw != null && String(asOfRaw).trim() !== '') {
    if (!isRetentionAsOfAllowed(env)) {
      throw new RetentionConfigError(
        'RETENTION_AS_OF réservé aux tests (NODE_ENV=test)',
        'as_of_forbidden',
      )
    }
    asOfMs = parseAsOf(String(asOfRaw).trim())
    if (asOfMs == null) {
      throw new RetentionConfigError(
        'RETENTION_AS_OF invalide',
        'as_of_invalid',
      )
    }
  }

  const currentBackupId = nonEmptyString(env.CURRENT_BACKUP_ID)
  const currentBackupName = nonEmptyString(env.CURRENT_BACKUP_NAME)
  if (!currentBackupId || !currentBackupName) {
    throw new RetentionConfigError(
      'CURRENT_BACKUP_ID et CURRENT_BACKUP_NAME requis',
      'current_identity_missing',
    )
  }
  if (!parseBackupName(currentBackupName)) {
    throw new RetentionConfigError(
      'CURRENT_BACKUP_NAME invalide',
      'current_invalid',
    )
  }

  /** @type {RetentionConfig} */
  const config = {
    folderId: /** @type {string} */ (folderId),
    dryRun: true,
    maxTrashPerRun,
    asOfMs,
    currentBackupId,
    currentBackupName,
  }

  if (options.requireOAuth === true) {
    const clientId = nonEmptyString(env.GDRIVE_CLIENT_ID)
    const clientSecret = nonEmptyString(env.GDRIVE_CLIENT_SECRET)
    const refreshToken = nonEmptyString(env.GDRIVE_REFRESH_TOKEN)
    if (!clientId || !clientSecret || !refreshToken) {
      throw new RetentionConfigError(
        'identifiants OAuth Google Drive manquants',
        'oauth_credentials_missing',
      )
    }
    config.clientId = clientId
    config.clientSecret = clientSecret
    config.refreshToken = refreshToken
  }

  return config
}

/**
 * RETENTION_AS_OF / asOfMs autorisé uniquement lorsque NODE_ENV === 'test'.
 * Aucun autre flag d'environnement n'est accepté.
 *
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined> | null | undefined} [env]
 */
export function isRetentionAsOfAllowed(env = process.env) {
  if (env == null || typeof env !== 'object') return false
  return env.NODE_ENV === 'test'
}

/**
 * Échange un refresh token contre un access token.
 * Injectable / testable — ne journalise jamais les secrets ni la réponse brute.
 *
 * @param {{
 *   clientId: string,
 *   clientSecret: string,
 *   refreshToken: string,
 *   fetchImpl?: typeof fetch,
 * }} params
 * @returns {Promise<string>}
 */
export async function fetchGoogleAccessToken({
  clientId,
  clientSecret,
  refreshToken,
  fetchImpl = fetch,
}) {
  if (
    typeof clientId !== 'string' ||
    clientId.length === 0 ||
    typeof clientSecret !== 'string' ||
    clientSecret.length === 0 ||
    typeof refreshToken !== 'string' ||
    refreshToken.length === 0
  ) {
    throw new RetentionConfigError(
      'identifiants OAuth Google Drive manquants',
      'oauth_credentials_missing',
    )
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetchImpl invalide')
  }

  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  })

  let response
  try {
    response = await fetchImpl(OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: body.toString(),
    })
  } catch {
    throw new Error('échec de récupération du jeton OAuth (réseau)')
  }

  if (!response || typeof response.status !== 'number') {
    throw new Error('échec de récupération du jeton OAuth (réponse invalide)')
  }

  if (response.status < 200 || response.status >= 300) {
    throw new Error(`échec de récupération du jeton OAuth (HTTP ${response.status})`)
  }

  let payload
  try {
    payload = await response.json()
  } catch {
    throw new Error('échec de récupération du jeton OAuth (JSON invalide)')
  }

  const rawToken =
    payload != null && typeof payload === 'object'
      ? /** @type {{ access_token?: unknown }} */ (payload).access_token
      : undefined

  const token = validateAccessToken(rawToken)
  if (token == null) {
    throw new Error('échec de récupération du jeton OAuth (jeton absent)')
  }

  return token
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
export function validateAccessToken(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  return trimmed
}

/**
 * Orchestration principale — dry-run uniquement, dépendances injectables.
 *
 * @param {{
 *   config: RetentionConfig,
 *   listFiles: (opts: { token: string, folderId: string }) => Promise<{
 *     ok: boolean,
 *     files?: Array<{ id: string, name: string, parents?: string[] }>,
 *     incomplete?: boolean,
 *     error?: string,
 *   }>,
 *   now?: () => number,
 *   logger?: { info?: (...args: unknown[]) => void, error?: (...args: unknown[]) => void },
 *   assertInvariants?: typeof assertSafetyInvariants,
 * }} deps
 * @returns {Promise<RetentionSuccess | RetentionFailure>}
 */
export async function runBackupRetention({
  config,
  listFiles,
  now = () => Date.now(),
  logger = DEFAULT_LOGGER,
  assertInvariants = assertSafetyInvariants,
}) {
  const log = normalizeLogger(logger)

  try {
    assertRunnableConfig(config)
  } catch (err) {
    const failure = toFailure(err)
    log.error(failure.error)
    return failure
  }

  if (typeof listFiles !== 'function') {
    const failure = fail('listFiles invalide', 'list_files_invalid')
    log.error(failure.error)
    return failure
  }
  if (typeof now !== 'function') {
    const failure = fail('now invalide', 'now_invalid')
    log.error(failure.error)
    return failure
  }

  const token = validateAccessToken(config.token)
  if (token == null) {
    const failure = fail('jeton d\'accès manquant ou invalide', 'token_missing')
    log.error(failure.error)
    return failure
  }

  let asOfMs
  if (config.asOfMs != null) {
    // Empêche de contourner le verrou RETENTION_AS_OF via config injectée hors tests
    if (!isRetentionAsOfAllowed(process.env)) {
      const failure = fail(
        'asOfMs réservé aux tests (NODE_ENV=test)',
        'as_of_forbidden',
      )
      log.error(failure.error)
      return failure
    }
    if (!Number.isFinite(config.asOfMs)) {
      const failure = fail('horloge de référence invalide', 'as_of_invalid')
      log.error(failure.error)
      return failure
    }
    asOfMs = config.asOfMs
  } else {
    asOfMs = now()
  }
  if (!Number.isFinite(asOfMs)) {
    const failure = fail('horloge de référence invalide', 'as_of_invalid')
    log.error(failure.error)
    return failure
  }

  // listFiles peut lever (erreur réseau) — propagation volontaire
  const listed = await listFiles({
    token,
    folderId: config.folderId,
  })

  if (listed == null || typeof listed !== 'object') {
    return failLogged(log, 'liste Drive invalide', 'list_invalid')
  }
  if (listed.ok !== true) {
    return failLogged(
      log,
      `liste Drive échouée: ${safeListError(listed.error)}`,
      'list_failed',
    )
  }
  if (listed.incomplete === true) {
    return failLogged(log, 'liste Drive incomplète', 'list_incomplete')
  }
  if (!Array.isArray(listed.files)) {
    return failLogged(log, 'liste Drive malformée', 'list_malformed')
  }
  if (listed.files.length === 0) {
    return failLogged(log, 'liste Drive vide', 'list_empty')
  }

  const folderCheck = assertAllFilesInFolder(listed.files, config.folderId)
  if (!folderCheck.ok) {
    return failLogged(log, folderCheck.error, folderCheck.code)
  }

  const found = findCurrentBackup(listed.files, config)
  if (!found.ok) {
    return failLogged(log, found.error, found.code)
  }
  const current = found.current

  let plan
  try {
    plan = computeRetentionPlan(listed.files, asOfMs)
  } catch (err) {
    return failLogged(
      log,
      `erreur du moteur de rétention: ${safeErrorMessage(err)}`,
      'engine_error',
    )
  }

  const ensured = ensureCurrentKept(plan, current)
  if (!ensured.ok) {
    return failLogged(log, ensured.error, ensured.code)
  }
  plan = ensured.plan

  try {
    assertInvariants(plan, { id: current.id, name: current.name })
  } catch (err) {
    return failLogged(
      log,
      `invariant de sécurité violé: ${safeErrorMessage(err)}`,
      'invariant_violated',
    )
  }

  if (plan.toTrash.length > config.maxTrashPerRun) {
    return failLogged(
      log,
      `trop de candidats à la corbeille (${plan.toTrash.length} > ${config.maxTrashPerRun})`,
      'max_trash_exceeded',
    )
  }

  const toTrashWithReason = plan.toTrash.map((file) => ({
    ...file,
    reason: trashReason(file),
  }))

  /** @type {RetentionSuccess} */
  const result = {
    ok: true,
    dryRun: true,
    asOfMs,
    asOfIso: new Date(asOfMs).toISOString(),
    listedCount: listed.files.length,
    keepCount: plan.toKeep.length,
    trashCount: toTrashWithReason.length,
    ignoredCount: plan.ignored.length,
    current: { id: current.id, name: current.name },
    plan: {
      toKeep: plan.toKeep,
      toTrash: toTrashWithReason,
      ignored: plan.ignored,
    },
    driveModified: false,
  }

  printRetentionReport(result, log)
  return result
}

/**
 * Affiche le plan de rétention (sans secrets).
 * @param {RetentionSuccess} result
 * @param {{ info: (...args: unknown[]) => void }} logger
 */
export function printRetentionReport(result, logger = DEFAULT_LOGGER) {
  const log = normalizeLogger(logger)
  log.info('=== Plan de rétention (DRY-RUN) ===')
  log.info(`Date de référence UTC: ${result.asOfIso}`)
  log.info(`Fichiers listés: ${result.listedCount}`)
  log.info(`Conservés: ${result.keepCount}`)
  log.info(`Candidats à la corbeille: ${result.trashCount}`)
  log.info(`Ignorés: ${result.ignoredCount}`)
  log.info(`Run courant: ${result.current.name} (${result.current.id})`)

  if (result.plan.toTrash.length === 0) {
    log.info('Aucun candidat à la corbeille.')
  } else {
    log.info('Détail des candidats:')
    for (const file of result.plan.toTrash) {
      const age =
        typeof file.ageDays === 'number' ? String(file.ageDays) : '?'
      const reason = typeof file.reason === 'string' ? file.reason : 'unknown'
      log.info(`  - ${file.name} | âge=${age} j | raison=${reason}`)
    }
  }

  log.info('Aucune modification Google Drive effectuée.')
}

/**
 * Point d'entrée CLI (listing réel possible, trash jamais).
 * @param {{
 *   env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
 *   listFiles?: typeof listAllDriveFiles,
 *   fetchAccessToken?: typeof fetchGoogleAccessToken,
 *   now?: () => number,
 *   logger?: { info?: Function, error?: Function },
 *   exit?: (code: number) => void,
 * }} [options]
 */
export async function main(options = {}) {
  const env = options.env ?? process.env
  const logger = normalizeLogger(options.logger ?? DEFAULT_LOGGER)
  const exit = options.exit ?? ((code) => process.exit(code))
  const listFiles = options.listFiles ?? listAllDriveFiles
  const fetchAccessToken = options.fetchAccessToken ?? fetchGoogleAccessToken
  const now = options.now ?? (() => Date.now())

  let config
  try {
    config = loadRetentionConfig(env, { requireOAuth: true })
  } catch (err) {
    logger.error(safeErrorMessage(err))
    exit(1)
    return
  }

  let token
  try {
    token = await fetchAccessToken({
      clientId: /** @type {string} */ (config.clientId),
      clientSecret: /** @type {string} */ (config.clientSecret),
      refreshToken: /** @type {string} */ (config.refreshToken),
    })
  } catch (err) {
    logger.error(safeErrorMessage(err))
    exit(1)
    return
  }

  // Ne jamais conserver les secrets OAuth dans l'objet passé à l'orchestration
  const runtimeConfig = {
    folderId: config.folderId,
    dryRun: /** @type {true} */ (true),
    maxTrashPerRun: config.maxTrashPerRun,
    asOfMs: config.asOfMs,
    currentBackupId: config.currentBackupId,
    currentBackupName: config.currentBackupName,
    token,
  }

  let result
  try {
    result = await runBackupRetention({
      config: runtimeConfig,
      listFiles,
      now,
      logger,
    })
  } catch (err) {
    logger.error(safeErrorMessage(err))
    exit(1)
    return
  }

  exit(result.ok ? 0 : 1)
}

export class RetentionConfigError extends Error {
  /**
   * @param {string} message
   * @param {string} code
   */
  constructor(message, code) {
    super(message)
    this.name = 'RetentionConfigError'
    this.code = code
  }
}

/**
 * @param {RetentionConfig} config
 */
function assertRunnableConfig(config) {
  if (config == null || typeof config !== 'object') {
    throw new RetentionConfigError('configuration absente', 'config_missing')
  }
  if (!isValidFolderId(config.folderId)) {
    throw new RetentionConfigError(
      'GDRIVE_FOLDER_ID manquant ou invalide',
      'folder_id_invalid',
    )
  }
  if (config.dryRun !== true) {
    throw new RetentionConfigError(
      'RETENTION_DRY_RUN doit être strictement true',
      'dry_run_required',
    )
  }
  if (
    !Number.isInteger(config.maxTrashPerRun) ||
    config.maxTrashPerRun < 1 ||
    config.maxTrashPerRun > ABSOLUTE_MAX_TRASH_PER_RUN ||
    !Number.isSafeInteger(config.maxTrashPerRun)
  ) {
    throw new RetentionConfigError(
      'RETENTION_MAX_TRASH_PER_RUN invalide',
      'max_trash_invalid',
    )
  }
  if (
    typeof config.currentBackupId !== 'string' ||
    config.currentBackupId.length === 0 ||
    typeof config.currentBackupName !== 'string' ||
    config.currentBackupName.length === 0
  ) {
    throw new RetentionConfigError(
      'CURRENT_BACKUP_ID et CURRENT_BACKUP_NAME requis',
      'current_identity_missing',
    )
  }
  if (!parseBackupName(config.currentBackupName)) {
    throw new RetentionConfigError(
      'CURRENT_BACKUP_NAME invalide',
      'current_invalid',
    )
  }
}

/**
 * Tout fichier listé doit appartenir au dossier attendu.
 * @param {Array<{ id?: unknown, name?: unknown, parents?: unknown }>} files
 * @param {string} folderId
 * @returns {{ ok: true } | { ok: false, error: string, code: string }}
 */
export function assertAllFilesInFolder(files, folderId) {
  if (!isValidFolderId(folderId)) {
    return {
      ok: false,
      error: 'GDRIVE_FOLDER_ID manquant ou invalide',
      code: 'folder_id_invalid',
    }
  }
  for (const file of files) {
    if (file == null || typeof file !== 'object') {
      return {
        ok: false,
        error: 'fichier Drive malformé',
        code: 'list_malformed',
      }
    }
    const parents = file.parents
    if (
      !Array.isArray(parents) ||
      parents.length !== 1 ||
      parents[0] !== folderId
    ) {
      return {
        ok: false,
        error: 'fichier hors dossier ou parents invalides',
        code: 'file_outside_folder',
      }
    }
  }
  return { ok: true }
}

/**
 * @param {Array<{ id: string, name: string }>} files
 * @param {RetentionConfig} config
 * @returns {{ ok: true, current: { id: string, name: string } } | { ok: false, error: string, code: string }}
 */
export function findCurrentBackup(files, config) {
  const expectedId = config.currentBackupId
  const expectedName = config.currentBackupName

  if (
    typeof expectedId !== 'string' ||
    expectedId.length === 0 ||
    typeof expectedName !== 'string' ||
    expectedName.length === 0
  ) {
    return {
      ok: false,
      error: 'identité du run courant incomplète',
      code: 'current_identity_missing',
    }
  }

  if (!parseBackupName(expectedName)) {
    return {
      ok: false,
      error: 'nom du run courant invalide',
      code: 'current_invalid',
    }
  }

  const byId = files.filter((f) => f && f.id === expectedId)
  if (byId.length === 0) {
    return {
      ok: false,
      error: 'sauvegarde du run courant absente du dossier',
      code: 'current_missing',
    }
  }
  if (byId.length > 1) {
    return {
      ok: false,
      error: 'identifiant du run courant ambigu',
      code: 'current_ambiguous',
    }
  }

  const byName = files.filter(
    (f) => f && typeof f.name === 'string' && f.name === expectedName,
  )
  if (byName.length === 0) {
    // id trouvé mais aucun fichier avec le nom attendu → divergence
    return {
      ok: false,
      error: 'nom du run courant divergent',
      code: 'current_name_mismatch',
    }
  }
  if (byName.length > 1) {
    return {
      ok: false,
      error: 'nom du run courant ambigu',
      code: 'current_ambiguous',
    }
  }

  const matchId = byId[0]
  const matchName = byName[0]
  if (matchId.id !== matchName.id || matchId.name !== matchName.name) {
    return {
      ok: false,
      error: 'association ID/nom du run courant incohérente',
      code: 'current_name_mismatch',
    }
  }

  if (matchId.name !== expectedName) {
    return {
      ok: false,
      error: 'nom du run courant divergent',
      code: 'current_name_mismatch',
    }
  }

  if (typeof matchId.id !== 'string' || matchId.id.length === 0) {
    return {
      ok: false,
      error: 'identifiant du run courant invalide',
      code: 'current_invalid',
    }
  }

  if (!parseBackupName(matchId.name)) {
    return {
      ok: false,
      error: 'nom du run courant invalide',
      code: 'current_invalid',
    }
  }

  return { ok: true, current: { id: matchId.id, name: matchId.name } }
}

/**
 * Force le fichier du run courant dans toKeep (spec 11-E).
 * Ne protège jamais un fichier ignored / invalide.
 * @param {{ toKeep: object[], toTrash: object[], ignored: object[] }} plan
 * @param {{ id: string, name: string }} current
 */
function ensureCurrentKept(plan, current) {
  const inKeep = plan.toKeep.find((f) => f.id === current.id)
  const inTrash = plan.toTrash.find((f) => f.id === current.id)
  const inIgnored = plan.ignored.find(
    (f) => typeof f?.id === 'string' && f.id === current.id && f.id !== '',
  )

  if (inIgnored && !inKeep && !inTrash) {
    return {
      ok: false,
      error: 'sauvegarde du run courant non éligible',
      code: 'current_not_eligible',
    }
  }

  if (!inKeep && !inTrash) {
    return {
      ok: false,
      error: 'sauvegarde du run courant absente du plan éligible',
      code: 'current_not_eligible',
    }
  }

  if (inKeep) {
    return { ok: true, plan }
  }

  // Présent dans toTrash → forcer conservation (identité déjà validée)
  return {
    ok: true,
    plan: {
      toKeep: [...plan.toKeep, inTrash],
      toTrash: plan.toTrash.filter((f) => f.id !== current.id),
      ignored: plan.ignored,
    },
  }
}

/**
 * @param {{ ageDays?: number }} file
 */
function trashReason(file) {
  const bucket = classifyAge(file.ageDays)
  if (bucket === 'trash_candidate') return 'age_over_365'
  if (bucket === 'weekly') return 'weekly_not_selected'
  if (bucket === 'monthly') return 'monthly_not_selected'
  if (bucket === 'keep_all') return 'unexpected_keep_all'
  return 'invalid_age'
}

/**
 * @param {string} raw
 * @returns {number | null}
 */
function parseAsOf(raw) {
  if (/^\d+$/.test(raw)) {
    const ms = Number(raw)
    return Number.isFinite(ms) ? ms : null
  }
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : null
}

/** @param {unknown} value */
function nonEmptyString(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/** @param {unknown} logger */
function normalizeLogger(logger) {
  const info =
    logger && typeof logger.info === 'function'
      ? logger.info.bind(logger)
      : DEFAULT_LOGGER.info
  const error =
    logger && typeof logger.error === 'function'
      ? logger.error.bind(logger)
      : DEFAULT_LOGGER.error
  return { info, error }
}

/**
 * @param {string} error
 * @param {string} code
 * @returns {RetentionFailure}
 */
function fail(error, code) {
  return { ok: false, error, code, dryRun: true, driveModified: false }
}

/**
 * @param {{ error: (...args: unknown[]) => void }} log
 * @param {string} error
 * @param {string} code
 */
function failLogged(log, error, code) {
  const failure = fail(error, code)
  log.error(failure.error)
  return failure
}

/** @param {unknown} err */
function toFailure(err) {
  if (err instanceof RetentionConfigError) {
    return fail(err.message, err.code)
  }
  return fail(safeErrorMessage(err), 'config_invalid')
}

/** @param {unknown} err */
function safeErrorMessage(err) {
  if (err instanceof RetentionConfigError) return err.message
  if (err instanceof Error) {
    const msg = err.message
    if (looksLikeSecretLeak(msg)) {
      return 'erreur interne'
    }
    return msg || 'erreur interne'
  }
  return 'erreur interne'
}

/** @param {unknown} error */
function safeListError(error) {
  if (typeof error !== 'string' || error.length === 0) return 'erreur inconnue'
  if (looksLikeSecretLeak(error)) {
    return 'erreur inconnue'
  }
  return error.slice(0, 200)
}

/** @param {string} text */
function looksLikeSecretLeak(text) {
  return /client_secret|refresh_token|access_token|Bearer\s|password|neon|postgresql:\/\//i.test(
    text,
  )
}

function isExecutedAsCli() {
  if (typeof process === 'undefined' || !Array.isArray(process.argv)) {
    return false
  }
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return import.meta.url === pathToFileURL(entry).href
  } catch {
    return false
  }
}

if (isExecutedAsCli()) {
  main().catch((err) => {
    console.error(safeErrorMessage(err))
    process.exit(1)
  })
}
