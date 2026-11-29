/**
 * Inventaire réel Google Drive — dry-run uniquement (Audit 11-E — étape E-02-A).
 *
 * Chemin autorisé :
 *   OAuth POST (token) → Drive GET (listing paginé) → validation →
 *   identification de la sauvegarde courante → plan pur → rapport.
 *
 * Aucune mutation Drive. Aucun import de la corbeille ni d'upload.
 * Les dépendances réseau sont injectables (tests mockés ; pas de réseau en test).
 * Ne charge jamais de fichier .env depuis le disque.
 */

import { pathToFileURL } from 'node:url'
import {
  assertSafetyInvariants,
  classifyAge,
  computeRetentionPlan,
  parseBackupName,
} from './backupRetention.js'
import {
  isValidFolderId,
  listAllDriveFiles,
} from './googleDriveBackupClient.js'
import {
  assertAllFilesInFolder,
  fetchGoogleAccessToken,
  validateAccessToken,
} from './runBackupRetention.js'

export const DRY_RUN_BANNER = 'DRY-RUN — AUCUNE MODIFICATION GOOGLE DRIVE'

const REQUIRED_ENV_KEYS = [
  'GDRIVE_CLIENT_ID',
  'GDRIVE_CLIENT_SECRET',
  'GDRIVE_REFRESH_TOKEN',
  'GDRIVE_FOLDER_ID',
]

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
 *   currentBackupName: string,
 *   clientId: string,
 *   clientSecret: string,
 *   refreshToken: string,
 * }} InventoryConfig
 *
 * @typedef {{
 *   ok: true,
 *   dryRun: true,
 *   driveModified: false,
 *   asOfMs: number,
 *   asOfIso: string,
 *   listedCount: number,
 *   pageCount: number,
 *   eligibleCount: number,
 *   ignoredCount: number,
 *   keepCount: number,
 *   trashCount: number,
 *   current: { id: string, name: string },
 *   currentKept: true,
 *   plan: {
 *     toKeep: object[],
 *     toTrash: Array<object & { reason: string }>,
 *     ignored: object[],
 *   },
 * }} InventorySuccess
 *
 * @typedef {{
 *   ok: false,
 *   error: string,
 *   code: string,
 *   dryRun: true,
 *   driveModified: false,
 *   missingEnv?: string,
 * }} InventoryFailure
 */

/**
 * Charge la config inventaire depuis un objet env injecté (jamais un fichier disque).
 * Refuse tout mode autre que dry-run.
 * CURRENT_BACKUP_NAME est obligatoire (aucun fallback).
 * CURRENT_BACKUP_ID est refusé : l'ID doit venir exclusivement du listing Drive.
 *
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env
 * @returns {InventoryConfig}
 */
export function loadInventoryConfig(env) {
  if (env == null || typeof env !== 'object') {
    throw new InventoryConfigError('configuration absente', 'config_missing')
  }

  for (const key of REQUIRED_ENV_KEYS) {
    const value = nonEmptyString(env[key])
    if (!value) {
      throw new InventoryConfigError(
        `${key} manquant`,
        'env_missing',
        key,
      )
    }
  }

  const folderId = /** @type {string} */ (nonEmptyString(env.GDRIVE_FOLDER_ID))
  if (!isValidFolderId(folderId)) {
    throw new InventoryConfigError(
      'GDRIVE_FOLDER_ID manquant ou invalide',
      'folder_id_invalid',
      'GDRIVE_FOLDER_ID',
    )
  }

  // Dry-run imposé : absence de la variable = true ; toute valeur ≠ true → refus
  const dryRunRaw = env.RETENTION_DRY_RUN
  if (dryRunRaw != null && String(dryRunRaw).trim() !== '' && dryRunRaw !== 'true') {
    throw new InventoryConfigError(
      'RETENTION_DRY_RUN doit être strictement true (inventaire lecture seule)',
      'dry_run_required',
    )
  }

  // Aucun flag destructif accepté
  for (const banned of [
    'RETENTION_APPLY',
    'RETENTION_TRASH',
    'ALLOW_DESTRUCTIVE',
    'DRIVE_MUTATE',
  ]) {
    if (nonEmptyString(env[banned])) {
      throw new InventoryConfigError(
        `${banned} interdit pour l'inventaire lecture seule`,
        'destructive_flag_forbidden',
      )
    }
  }

  const currentBackupName = nonEmptyString(env.CURRENT_BACKUP_NAME)
  if (!currentBackupName) {
    throw new InventoryConfigError(
      'CURRENT_BACKUP_NAME manquant',
      'current_name_missing',
      'CURRENT_BACKUP_NAME',
    )
  }
  if (!parseBackupName(currentBackupName)) {
    throw new InventoryConfigError(
      'CURRENT_BACKUP_NAME invalide',
      'current_name_invalid',
    )
  }

  // CURRENT_BACKUP_ID fourni en entrée est ignoré / refusé : l'ID doit venir du listing
  if (nonEmptyString(env.CURRENT_BACKUP_ID)) {
    throw new InventoryConfigError(
      'CURRENT_BACKUP_ID ne doit pas être fourni (dérivé du listing Drive uniquement)',
      'current_id_must_come_from_listing',
    )
  }

  return {
    folderId,
    dryRun: true,
    currentBackupName,
    clientId: /** @type {string} */ (nonEmptyString(env.GDRIVE_CLIENT_ID)),
    clientSecret: /** @type {string} */ (nonEmptyString(env.GDRIVE_CLIENT_SECRET)),
    refreshToken: /** @type {string} */ (nonEmptyString(env.GDRIVE_REFRESH_TOKEN)),
  }
}

/**
 * Identifie la sauvegarde courante par nom exact dans le listing Drive.
 * Exige exactement un fichier ; l'ID est pris exclusivement dans la réponse.
 *
 * @param {Array<{ id?: unknown, name?: unknown, parents?: unknown }>} files
 * @param {string} expectedName
 * @returns {{ ok: true, current: { id: string, name: string } } | { ok: false, error: string, code: string }}
 */
export function findCurrentBackupByName(files, expectedName) {
  if (!Array.isArray(files)) {
    return {
      ok: false,
      error: 'liste Drive malformée',
      code: 'list_malformed',
    }
  }
  if (typeof expectedName !== 'string' || expectedName.length === 0) {
    return {
      ok: false,
      error: 'nom de sauvegarde courante manquant',
      code: 'current_name_missing',
    }
  }
  if (!parseBackupName(expectedName)) {
    return {
      ok: false,
      error: 'nom de sauvegarde courante invalide',
      code: 'current_name_invalid',
    }
  }

  const matches = files.filter(
    (f) => f && typeof f.name === 'string' && f.name === expectedName,
  )

  if (matches.length === 0) {
    return {
      ok: false,
      error: 'sauvegarde courante absente du dossier',
      code: 'current_missing',
    }
  }
  if (matches.length > 1) {
    return {
      ok: false,
      error: 'sauvegarde courante ambiguë (plusieurs fichiers du même nom)',
      code: 'current_ambiguous',
    }
  }

  const match = matches[0]
  const id = match.id
  if (typeof id !== 'string' || id.trim().length === 0) {
    return {
      ok: false,
      error: 'identifiant Drive de la sauvegarde courante absent ou invalide',
      code: 'current_id_invalid',
    }
  }

  return {
    ok: true,
    current: { id: id.trim(), name: expectedName },
  }
}

/**
 * Orchestration inventaire — dry-run uniquement, dépendances injectables.
 *
 * @param {{
 *   config: InventoryConfig,
 *   fetchAccessToken?: typeof fetchGoogleAccessToken,
 *   listFiles?: typeof listAllDriveFiles,
 *   now?: () => number,
 *   logger?: { info?: Function, error?: Function },
 * }} deps
 * @returns {Promise<InventorySuccess | InventoryFailure>}
 */
export async function runDriveInventory({
  config,
  fetchAccessToken = fetchGoogleAccessToken,
  listFiles = listAllDriveFiles,
  now = () => Date.now(),
  logger = DEFAULT_LOGGER,
}) {
  const log = normalizeLogger(logger)

  try {
    assertInventoryConfig(config)
  } catch (err) {
    const failure = toFailure(err)
    log.error(failure.error)
    return failure
  }

  if (typeof fetchAccessToken !== 'function') {
    return failLogged(log, 'fetchAccessToken invalide', 'token_fetch_invalid')
  }
  if (typeof listFiles !== 'function') {
    return failLogged(log, 'listFiles invalide', 'list_files_invalid')
  }
  if (typeof now !== 'function') {
    return failLogged(log, 'now invalide', 'now_invalid')
  }

  let token
  try {
    token = await fetchAccessToken({
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      refreshToken: config.refreshToken,
    })
  } catch (err) {
    return failLogged(
      log,
      `échec OAuth: ${safeErrorMessage(err)}`,
      'oauth_failed',
    )
  }

  const accessToken = validateAccessToken(token)
  if (accessToken == null) {
    return failLogged(log, 'jeton d\'accès manquant ou invalide', 'token_missing')
  }

  /** Compteur de pages GET (injectable via listFiles wrappé côté main). */
  let pageCount = 0
  /** @type {{ ok: boolean, files?: object[], incomplete?: boolean, error?: string }} */
  let listed
  try {
    listed = await listFiles({
      token: accessToken,
      folderId: config.folderId,
      onPage: () => {
        pageCount += 1
      },
    })
  } catch (err) {
    return failLogged(
      log,
      `liste Drive échouée: ${safeErrorMessage(err)}`,
      'list_failed',
    )
  }

  // Si listFiles est le client réel, onPage n'est pas supporté : pageCount
  // sera renseigné via le wrapper countingListFiles dans main().
  if (typeof listed?.pageCount === 'number' && listed.pageCount >= 0) {
    pageCount = listed.pageCount
  }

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

  // pageCount minimal = 1 si listing OK et non renseigné
  if (pageCount < 1) pageCount = 1

  const folderCheck = assertAllFilesInFolder(listed.files, config.folderId)
  if (!folderCheck.ok) {
    return failLogged(log, folderCheck.error, folderCheck.code)
  }

  const found = findCurrentBackupByName(listed.files, config.currentBackupName)
  if (!found.ok) {
    return failLogged(log, found.error, found.code)
  }
  const current = found.current

  const asOfMs = now()
  if (!Number.isFinite(asOfMs)) {
    return failLogged(log, 'horloge de référence invalide', 'as_of_invalid')
  }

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
    assertSafetyInvariants(plan, { id: current.id, name: current.name })
  } catch (err) {
    return failLogged(
      log,
      `invariant de sécurité violé: ${safeErrorMessage(err)}`,
      'invariant_violated',
    )
  }

  const toTrashWithReason = plan.toTrash.map((file) => ({
    ...file,
    reason: trashReason(file),
  }))

  const eligibleCount = plan.toKeep.length + toTrashWithReason.length

  /** @type {InventorySuccess} */
  const result = {
    ok: true,
    dryRun: true,
    driveModified: false,
    asOfMs,
    asOfIso: new Date(asOfMs).toISOString(),
    listedCount: listed.files.length,
    pageCount,
    eligibleCount,
    ignoredCount: plan.ignored.length,
    keepCount: plan.toKeep.length,
    trashCount: toTrashWithReason.length,
    current: { id: current.id, name: current.name },
    currentKept: true,
    plan: {
      toKeep: plan.toKeep,
      toTrash: toTrashWithReason,
      ignored: plan.ignored,
    },
  }

  printInventoryReport(result, log)
  return result
}

/**
 * Affiche le rapport d'inventaire (sans secrets).
 * @param {InventorySuccess} result
 * @param {{ info: (...args: unknown[]) => void }} logger
 */
export function printInventoryReport(result, logger = DEFAULT_LOGGER) {
  const log = normalizeLogger(logger)
  log.info('=== Inventaire Google Drive (rétention) ===')
  log.info(DRY_RUN_BANNER)
  log.info(`Date de référence UTC: ${result.asOfIso}`)
  log.info(`Fichiers listés: ${result.listedCount}`)
  log.info(`Pages lues: ${result.pageCount}`)
  log.info(`Sauvegardes éligibles: ${result.eligibleCount}`)
  log.info(`Fichiers ignorés: ${result.ignoredCount}`)
  log.info(`À conserver: ${result.keepCount}`)
  log.info(`Candidats à la corbeille: ${result.trashCount}`)
  log.info(
    `Sauvegarde courante: ${result.current.name} (id=${result.current.id}) — conservée: oui`,
  )

  if (result.plan.toTrash.length === 0) {
    log.info('Aucun candidat à la corbeille.')
  } else {
    log.info('Candidats à la corbeille:')
    for (const file of result.plan.toTrash) {
      const age =
        typeof file.ageDays === 'number' ? String(file.ageDays) : '?'
      const reason = typeof file.reason === 'string' ? file.reason : 'unknown'
      log.info(`  - ${file.name} | âge=${age} j | raison=${reason}`)
    }
  }

  log.info(DRY_RUN_BANNER)
}

/**
 * Wrapper listFiles qui compte les pages GET sans modifier le client B.
 *
 * @param {typeof listAllDriveFiles} listFiles
 * @param {(url: string, init: RequestInit) => Promise<Response>} [fetchPage]
 */
export function createCountingListFiles(listFiles, fetchPage) {
  return async function countingListFiles(opts) {
    let pageCount = 0
    const wrappedFetch = async (url, init) => {
      pageCount += 1
      if (typeof opts?.onPage === 'function') opts.onPage()
      if (typeof fetchPage === 'function') {
        return fetchPage(url, init)
      }
      return fetch(url, init)
    }

    const result = await listFiles({
      token: opts.token,
      folderId: opts.folderId,
      fetchPage: wrappedFetch,
    })

    if (result && typeof result === 'object') {
      return { ...result, pageCount }
    }
    return result
  }
}

/**
 * Point d'entrée CLI.
 * @param {{
 *   env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
 *   fetchAccessToken?: typeof fetchGoogleAccessToken,
 *   listFiles?: Function,
 *   now?: () => number,
 *   logger?: { info?: Function, error?: Function },
 *   exit?: (code: number) => void,
 * }} [options]
 */
export async function main(options = {}) {
  const env = options.env ?? process.env
  const logger = normalizeLogger(options.logger ?? DEFAULT_LOGGER)
  const exit = options.exit ?? ((code) => process.exit(code))
  const fetchAccessToken = options.fetchAccessToken ?? fetchGoogleAccessToken
  const now = options.now ?? (() => Date.now())

  let config
  try {
    config = loadInventoryConfig(env)
  } catch (err) {
    logger.error(safeErrorMessage(err))
    exit(1)
    return { ok: false, dryRun: true, driveModified: false }
  }

  // Secrets OAuth uniquement pour le fetch token ; jamais loggés
  const runtimeConfig = {
    folderId: config.folderId,
    dryRun: /** @type {true} */ (true),
    currentBackupName: config.currentBackupName,
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    refreshToken: config.refreshToken,
  }

  const listFiles =
    options.listFiles ??
    createCountingListFiles(listAllDriveFiles)

  let result
  try {
    result = await runDriveInventory({
      config: runtimeConfig,
      fetchAccessToken,
      listFiles,
      now,
      logger,
    })
  } catch (err) {
    logger.error(safeErrorMessage(err))
    exit(1)
    return { ok: false, dryRun: true, driveModified: false }
  }

  exit(result.ok ? 0 : 1)
  return result
}

export class InventoryConfigError extends Error {
  /**
   * @param {string} message
   * @param {string} code
   * @param {string} [missingEnv]
   */
  constructor(message, code, missingEnv) {
    super(message)
    this.name = 'InventoryConfigError'
    this.code = code
    if (missingEnv) this.missingEnv = missingEnv
  }
}

/**
 * @param {InventoryConfig} config
 */
function assertInventoryConfig(config) {
  if (config == null || typeof config !== 'object') {
    throw new InventoryConfigError('configuration absente', 'config_missing')
  }
  if (config.dryRun !== true) {
    throw new InventoryConfigError(
      'dry-run obligatoire pour l\'inventaire',
      'dry_run_required',
    )
  }
  if (!isValidFolderId(config.folderId)) {
    throw new InventoryConfigError(
      'GDRIVE_FOLDER_ID manquant ou invalide',
      'folder_id_invalid',
      'GDRIVE_FOLDER_ID',
    )
  }
  if (
    typeof config.currentBackupName !== 'string' ||
    !parseBackupName(config.currentBackupName)
  ) {
    throw new InventoryConfigError(
      'CURRENT_BACKUP_NAME invalide',
      'current_name_invalid',
    )
  }
  for (const [key, val] of [
    ['GDRIVE_CLIENT_ID', config.clientId],
    ['GDRIVE_CLIENT_SECRET', config.clientSecret],
    ['GDRIVE_REFRESH_TOKEN', config.refreshToken],
  ]) {
    if (typeof val !== 'string' || val.length === 0) {
      throw new InventoryConfigError(`${key} manquant`, 'env_missing', key)
    }
  }
}

/**
 * Force le fichier courant dans toKeep (même garantie que C, locale à E-02).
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
  return {
    ok: true,
    plan: {
      toKeep: [...plan.toKeep, inTrash],
      toTrash: plan.toTrash.filter((f) => f.id !== current.id),
      ignored: plan.ignored,
    },
  }
}

/** @param {{ ageDays?: number }} file */
function trashReason(file) {
  const bucket = classifyAge(file.ageDays)
  if (bucket === 'trash_candidate') return 'age_over_365'
  if (bucket === 'weekly') return 'weekly_not_selected'
  if (bucket === 'monthly') return 'monthly_not_selected'
  if (bucket === 'keep_all') return 'unexpected_keep_all'
  return 'invalid_age'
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
 * @returns {InventoryFailure}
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
  if (err instanceof InventoryConfigError) {
    /** @type {InventoryFailure} */
    const failure = {
      ok: false,
      error: err.message,
      code: err.code,
      dryRun: true,
      driveModified: false,
    }
    if (err.missingEnv) failure.missingEnv = err.missingEnv
    return failure
  }
  return fail(safeErrorMessage(err), 'config_invalid')
}

/** @param {unknown} err */
function safeErrorMessage(err) {
  if (err instanceof InventoryConfigError) return err.message
  if (err instanceof Error) {
    const msg = err.message
    if (looksLikeSecretLeak(msg)) return 'erreur interne'
    return msg || 'erreur interne'
  }
  return 'erreur interne'
}

/** @param {unknown} error */
function safeListError(error) {
  if (typeof error !== 'string' || error.length === 0) return 'erreur inconnue'
  if (looksLikeSecretLeak(error)) return 'erreur inconnue'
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
