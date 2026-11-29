/**
 * Orchestrateur d'application de la rétention Google Drive (F-02-B).
 *
 * Mise en corbeille uniquement via trashDriveFile (PATCH confirmé F-01).
 * Aucun DELETE. Aucun workflow. Aucun retry automatique.
 *
 * Fenêtre TOCTOU documentée : une modification concurrente reste possible
 * entre getDriveFile et trashDriveFile ; la confirmation stricte du PATCH
 * (id + trashed===true) est la seule preuve de succès de cette version.
 *
 * Verrou local : non implémenté ici — un verrou fichier ne protégerait pas
 * contre plusieurs machines / jobs ; concurrency Actions = étape ultérieure.
 *
 * Ne charge jamais de fichier .env depuis le disque.
 */

import { pathToFileURL } from 'node:url'
import {
  assertSafetyInvariants,
  computeRetentionPlan,
  parseBackupName,
} from './backupRetention.js'
import {
  getDriveFile,
  isValidFolderId,
  listAllDriveFiles,
  trashDriveFile,
} from './googleDriveBackupClient.js'
import { findCurrentBackupByName } from './inventoryDriveBackups.js'
import {
  assertAllFilesInFolder,
  fetchGoogleAccessToken,
  isRetentionAsOfAllowed,
  validateAccessToken,
} from './runBackupRetention.js'

/** Plafond absolu v1 — non configurable par environnement. */
export const MAX_TRASH_PER_RUN = 50

/**
 * Preuves d'activation — identité d'objet uniquement.
 * Seul `loadApplyRetentionConfig` peut enregistrer un config ici.
 * Non forgeable via `applyConfirmed: true` ou copie de propriétés.
 */
const authorizedApplyConfigs = new WeakSet()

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
 *   currentBackupName: string,
 *   clientId: string,
 *   clientSecret: string,
 *   refreshToken: string,
 *   asOfMs: number | null,
 * }} ApplyRetentionConfig
 *
 * @typedef {{
 *   id: string,
 *   name: string,
 * }} TrashedFile
 *
 * @typedef {{
 *   ok: true,
 *   mode: 'apply',
 *   asOfMs: number,
 *   asOfIso: string,
 *   listedCount: number,
 *   candidateCount: number,
 *   trashedConfirmed: TrashedFile[],
 *   trashedConfirmedCount: number,
 *   notProcessed: Array<{ id: string, name: string }>,
 *   notProcessedCount: number,
 *   ambiguous: null | { id: string, name: string, reason: string },
 *   stopReason: null | string,
 *   current: { id: string, name: string },
 *   driveModified: boolean,
 * }} ApplyRetentionSuccess
 *
 * @typedef {{
 *   ok: false,
 *   error: string,
 *   code: string,
 *   mode?: 'apply' | 'refused',
 *   asOfMs?: number,
 *   asOfIso?: string,
 *   listedCount?: number,
 *   candidateCount?: number,
 *   trashedConfirmed?: TrashedFile[],
 *   trashedConfirmedCount?: number,
 *   notProcessed?: Array<{ id: string, name: string }>,
 *   notProcessedCount?: number,
 *   ambiguous?: null | { id: string, name: string, reason: string },
 *   stopReason?: string,
 *   current?: { id: string, name: string },
 *   driveModified?: boolean,
 * }} ApplyRetentionFailure
 */

export class ApplyRetentionConfigError extends Error {
  /**
   * @param {string} message
   * @param {string} code
   */
  constructor(message, code) {
    super(message)
    this.name = 'ApplyRetentionConfigError'
    this.code = code
  }
}

/**
 * Charge et valide la configuration apply (double activation stricte).
 * Aucun trim sur RETENTION_DRY_RUN / RETENTION_APPLY.
 *
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined> | null | undefined} env
 * @returns {ApplyRetentionConfig}
 */
export function loadApplyRetentionConfig(env) {
  if (env == null || typeof env !== 'object') {
    throw new ApplyRetentionConfigError(
      'configuration absente',
      'config_missing',
    )
  }

  // Double activation — égalité stricte, sans trim
  if (env.RETENTION_DRY_RUN !== 'false') {
    throw new ApplyRetentionConfigError(
      'RETENTION_DRY_RUN doit être exactement "false"',
      'dry_run_gate',
    )
  }
  if (env.RETENTION_APPLY !== 'CONFIRM_TRASH') {
    throw new ApplyRetentionConfigError(
      'RETENTION_APPLY doit être exactement "CONFIRM_TRASH"',
      'apply_gate',
    )
  }

  // Plafond non configurable : toute présence de la variable est refusée
  if (Object.hasOwn(env, 'RETENTION_MAX_TRASH_PER_RUN')) {
    throw new ApplyRetentionConfigError(
      'RETENTION_MAX_TRASH_PER_RUN interdit (plafond fixe 50)',
      'max_trash_env_forbidden',
    )
  }

  if (Object.hasOwn(env, 'CURRENT_BACKUP_ID')) {
    throw new ApplyRetentionConfigError(
      'CURRENT_BACKUP_ID ne doit pas être fourni (dérivé du listing Drive uniquement)',
      'current_id_must_come_from_listing',
    )
  }

  const folderId = env.GDRIVE_FOLDER_ID
  if (!isValidFolderId(folderId)) {
    throw new ApplyRetentionConfigError(
      'GDRIVE_FOLDER_ID manquant ou invalide',
      'folder_id_invalid',
    )
  }

  const currentBackupName = env.CURRENT_BACKUP_NAME
  if (typeof currentBackupName !== 'string' || currentBackupName.length === 0) {
    throw new ApplyRetentionConfigError(
      'CURRENT_BACKUP_NAME manquant',
      'current_name_missing',
    )
  }
  if (!parseBackupName(currentBackupName)) {
    throw new ApplyRetentionConfigError(
      'CURRENT_BACKUP_NAME invalide',
      'current_name_invalid',
    )
  }

  const clientId = nonEmptyString(env.GDRIVE_CLIENT_ID)
  const clientSecret = nonEmptyString(env.GDRIVE_CLIENT_SECRET)
  const refreshToken = nonEmptyString(env.GDRIVE_REFRESH_TOKEN)
  if (!clientId || !clientSecret || !refreshToken) {
    throw new ApplyRetentionConfigError(
      'identifiants OAuth Google Drive manquants',
      'oauth_credentials_missing',
    )
  }

  let asOfMs = null
  const asOfRaw = env.RETENTION_AS_OF
  if (asOfRaw != null && String(asOfRaw).trim() !== '') {
    // Horloge de test uniquement — ne contourne jamais les gates d'activation
    if (!isRetentionAsOfAllowed(env)) {
      throw new ApplyRetentionConfigError(
        'RETENTION_AS_OF réservé aux tests (NODE_ENV=test)',
        'as_of_forbidden',
      )
    }
    asOfMs = parseAsOf(String(asOfRaw).trim())
    if (asOfMs == null) {
      throw new ApplyRetentionConfigError(
        'RETENTION_AS_OF invalide',
        'as_of_invalid',
      )
    }
  }

  const config = Object.freeze({
    folderId: /** @type {string} */ (folderId),
    currentBackupName,
    clientId,
    clientSecret,
    refreshToken,
    asOfMs,
  })
  authorizedApplyConfigs.add(config)
  return config
}

/**
 * Orchestration apply — dépendances injectables (tests mockés).
 *
 * Ordre des candidats : ordre déterministe de `plan.toTrash` tel que produit
 * par `computeRetentionPlan` (parcours des éligibles du listing).
 * Exécution séquentielle uniquement — un seul PATCH au plus en vol.
 *
 * @param {{
 *   config: ApplyRetentionConfig,
 *   fetchAccessToken?: typeof fetchGoogleAccessToken,
 *   listFiles?: typeof listAllDriveFiles,
 *   getFile?: typeof getDriveFile,
 *   trashFile?: typeof trashDriveFile,
 *   now?: () => number,
 *   logger?: { info?: Function, error?: Function },
 *   assertInvariants?: typeof assertSafetyInvariants,
 * }} deps
 * @returns {Promise<ApplyRetentionSuccess | ApplyRetentionFailure>}
 */
export async function applyBackupRetention({
  config,
  fetchAccessToken = fetchGoogleAccessToken,
  listFiles = listAllDriveFiles,
  getFile = getDriveFile,
  trashFile = trashDriveFile,
  now = () => Date.now(),
  logger = DEFAULT_LOGGER,
  assertInvariants = assertSafetyInvariants,
}) {
  const log = normalizeLogger(logger)

  try {
    assertApplyConfig(config)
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
  if (typeof getFile !== 'function') {
    return failLogged(log, 'getFile invalide', 'get_file_invalid')
  }
  if (typeof trashFile !== 'function') {
    return failLogged(log, 'trashFile invalide', 'trash_file_invalid')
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

  let asOfMs
  if (config.asOfMs != null) {
    if (!isRetentionAsOfAllowed(process.env)) {
      return failLogged(
        log,
        'asOfMs réservé aux tests (NODE_ENV=test)',
        'as_of_forbidden',
      )
    }
    if (!Number.isFinite(config.asOfMs)) {
      return failLogged(log, 'horloge de référence invalide', 'as_of_invalid')
    }
    asOfMs = config.asOfMs
  } else {
    asOfMs = now()
  }
  if (!Number.isFinite(asOfMs)) {
    return failLogged(log, 'horloge de référence invalide', 'as_of_invalid')
  }

  const listed = await listFiles({
    token: accessToken,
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

  const found = findCurrentBackupByName(listed.files, config.currentBackupName)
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

  // Pas de sauvetage silencieux du courant : présence dans toTrash brut → arrêt
  if (plan.toTrash.some((f) => f.id === current.id)) {
    return failLogged(
      log,
      'sauvegarde courante présente dans toTrash (plan brut)',
      'current_in_trash',
    )
  }

  if (!plan.toKeep.some((f) => f.id === current.id)) {
    return failLogged(
      log,
      'sauvegarde courante absente de toKeep',
      'current_not_in_keep',
    )
  }

  try {
    assertInvariants(plan, { id: current.id, name: current.name })
  } catch (err) {
    return failLogged(
      log,
      `invariant de sécurité violé: ${safeErrorMessage(err)}`,
      'invariant_violated',
    )
  }

  // Re-vérification explicite post-invariants
  if (plan.toTrash.some((f) => f.id === current.id)) {
    return failLogged(
      log,
      'sauvegarde courante présente dans toTrash',
      'current_in_trash',
    )
  }
  if (!plan.toKeep.some((f) => f.id === current.id)) {
    return failLogged(
      log,
      'sauvegarde courante absente de toKeep',
      'current_not_in_keep',
    )
  }

  const candidates = plan.toTrash
  const candidateCount = candidates.length
  const trashIdSet = new Set(candidates.map((f) => f.id))

  if (candidateCount > MAX_TRASH_PER_RUN) {
    return failLogged(
      log,
      `trop de candidats à la corbeille (${candidateCount} > ${MAX_TRASH_PER_RUN})`,
      'max_trash_exceeded',
    )
  }

  /** @type {TrashedFile[]} */
  const trashedConfirmed = []
  /** @type {null | { id: string, name: string, reason: string }} */
  let ambiguous = null
  /** @type {null | string} */
  let stopReason = null
  let stopIndex = candidates.length

  // Boucle séquentielle — aucun Promise.all, un PATCH au plus en vol
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]

    /** @type {{ ok: true } | { ok: false, error: string }} */
    let precheck
    try {
      precheck = await verifyCandidateBeforeTrash({
        candidate,
        current,
        folderId: config.folderId,
        trashIdSet,
        token: accessToken,
        getFile,
      })
    } catch {
      // Jamais de TypeError non capturée — rapport structuré conservé
      stopReason = 'erreur interne inattendue lors de la relecture'
      stopIndex = i
      log.error(stopReason)
      break
    }

    if (!precheck.ok) {
      stopReason = precheck.error
      stopIndex = i
      log.error(stopReason)
      break
    }

    let trashResult
    try {
      trashResult = await trashFile({
        token: accessToken,
        fileId: candidate.id,
      })
    } catch {
      // Exception = envoi possible — résultat ambigu (pas de retry)
      // Ne pas journaliser l'objet Error (secrets potentiels)
      ambiguous = {
        id: candidate.id,
        name: candidate.name,
        reason: 'exception lors du PATCH (résultat ambigu)',
      }
      stopReason = ambiguous.reason
      stopIndex = i
      log.error(stopReason)
      break
    }

    if (trashResult == null || typeof trashResult !== 'object') {
      ambiguous = {
        id: candidate.id,
        name: candidate.name,
        reason: 'réponse trash invalide (résultat ambigu)',
      }
      stopReason = ambiguous.reason
      stopIndex = i
      log.error(stopReason)
      break
    }

    if (trashResult.ok === true) {
      if (trashResult.fileId !== candidate.id) {
        ambiguous = {
          id: candidate.id,
          name: candidate.name,
          reason: 'confirmation trash id divergent (résultat ambigu)',
        }
        stopReason = ambiguous.reason
        stopIndex = i
        log.error(stopReason)
        break
      }
      trashedConfirmed.push({ id: candidate.id, name: candidate.name })
      continue
    }

    const rawTrashError =
      typeof trashResult.error === 'string' ? trashResult.error : 'erreur trash'

    // Erreur réseau : mutation peut avoir eu lieu → ambigu
    if (rawTrashError === 'erreur réseau') {
      ambiguous = {
        id: candidate.id,
        name: candidate.name,
        reason: 'erreur réseau pendant/après PATCH (résultat ambigu)',
      }
      stopReason = ambiguous.reason
      stopIndex = i
      log.error(stopReason)
      break
    }

    // Confirmation ambiguë F-01 (2xx sans preuve)
    if (rawTrashError.startsWith('confirmation ambiguë')) {
      const reason = safeExternalError(
        rawTrashError,
        'confirmation ambiguë',
      )
      ambiguous = {
        id: candidate.id,
        name: candidate.name,
        reason,
      }
      stopReason = reason
      stopIndex = i
      log.error(stopReason)
      break
    }

    // Refus HTTP / validation avant confirmation claire
    const trashError = safeExternalError(rawTrashError, 'erreur trash')
    stopReason = `PATCH refusé: ${trashError}`
    stopIndex = i
    log.error(stopReason)
    break
  }

  const notProcessed = candidates.slice(stopIndex).map((f) => ({
    id: f.id,
    name: f.name,
  }))

  const driveModified = trashedConfirmed.length > 0 || ambiguous != null
  const asOfIso = new Date(asOfMs).toISOString()

  if (stopReason != null) {
    /** @type {ApplyRetentionFailure} */
    const failure = {
      ok: false,
      error: stopReason,
      code: ambiguous != null ? 'trash_ambiguous' : 'apply_stopped',
      mode: 'apply',
      asOfMs,
      asOfIso,
      listedCount: listed.files.length,
      candidateCount,
      trashedConfirmed,
      trashedConfirmedCount: trashedConfirmed.length,
      notProcessed,
      notProcessedCount: notProcessed.length,
      ambiguous,
      stopReason,
      current: { id: current.id, name: current.name },
      driveModified,
    }
    printApplyReport(failure, log)
    return failure
  }

  /** @type {ApplyRetentionSuccess} */
  const success = {
    ok: true,
    mode: 'apply',
    asOfMs,
    asOfIso,
    listedCount: listed.files.length,
    candidateCount,
    trashedConfirmed,
    trashedConfirmedCount: trashedConfirmed.length,
    notProcessed: [],
    notProcessedCount: 0,
    ambiguous: null,
    stopReason: null,
    current: { id: current.id, name: current.name },
    driveModified: trashedConfirmed.length > 0,
  }
  printApplyReport(success, log)
  return success
}

/**
 * Relecture individuelle avant PATCH.
 * @param {{
 *   candidate: { id: string, name: string },
 *   current: { id: string, name: string },
 *   folderId: string,
 *   trashIdSet: Set<string>,
 *   token: string,
 *   getFile: typeof getDriveFile,
 * }} args
 */
async function verifyCandidateBeforeTrash({
  candidate,
  current,
  folderId,
  trashIdSet,
  token,
  getFile,
}) {
  if (!trashIdSet.has(candidate.id)) {
    return {
      ok: false,
      error: `candidat absent du plan figé: ${candidate.name}`,
    }
  }
  if (candidate.id === current.id) {
    return {
      ok: false,
      error: 'tentative de mise en corbeille de la sauvegarde courante',
    }
  }
  if (!parseBackupName(candidate.name)) {
    return {
      ok: false,
      error: `nom candidat invalide: ${candidate.name}`,
    }
  }

  let meta
  try {
    meta = await getFile({ token, fileId: candidate.id })
  } catch {
    return {
      ok: false,
      error: `relecture échouée (exception): ${candidate.name}`,
    }
  }

  if (meta == null || typeof meta !== 'object') {
    return {
      ok: false,
      error: `relecture invalide: ${candidate.name}`,
    }
  }
  if (meta.ok !== true) {
    const err = safeListError(
      typeof meta.error === 'string' ? meta.error : '',
    )
    return {
      ok: false,
      error: `relecture échouée (${err}): ${candidate.name}`,
    }
  }

  const file = meta.file
  if (file == null || typeof file !== 'object') {
    return {
      ok: false,
      error: `relecture malformée (file absent): ${candidate.name}`,
    }
  }
  if (typeof file.id !== 'string' || file.id.length === 0) {
    return {
      ok: false,
      error: `relecture malformée (id): ${candidate.name}`,
    }
  }
  if (typeof file.name !== 'string' || file.name.length === 0) {
    return {
      ok: false,
      error: `relecture malformée (name): ${candidate.name}`,
    }
  }
  if (!Array.isArray(file.parents)) {
    return {
      ok: false,
      error: `relecture malformée (parents): ${candidate.name}`,
    }
  }
  if (typeof file.trashed !== 'boolean') {
    return {
      ok: false,
      error: `relecture malformée (trashed): ${candidate.name}`,
    }
  }

  if (file.id !== candidate.id) {
    return {
      ok: false,
      error: `id divergent à la relecture: ${candidate.name}`,
    }
  }
  if (file.name !== candidate.name) {
    return {
      ok: false,
      error: `nom divergent à la relecture: ${candidate.name}`,
    }
  }
  if (file.parents.length !== 1 || file.parents[0] !== folderId) {
    return {
      ok: false,
      error: `parents invalides à la relecture: ${candidate.name}`,
    }
  }
  if (file.trashed !== false) {
    return {
      ok: false,
      error: `fichier déjà en corbeille ou trashed non false: ${candidate.name}`,
    }
  }
  if (file.id === current.id) {
    return {
      ok: false,
      error: 'relecture: fichier est la sauvegarde courante',
    }
  }
  if (!trashIdSet.has(file.id)) {
    return {
      ok: false,
      error: `éligibilité rompue (hors plan figé): ${candidate.name}`,
    }
  }
  if (!parseBackupName(file.name)) {
    return {
      ok: false,
      error: `éligibilité rompue (nom invalide): ${candidate.name}`,
    }
  }

  return { ok: true }
}

/**
 * Rapport structuré sans secrets.
 * @param {ApplyRetentionSuccess | ApplyRetentionFailure} result
 * @param {{ info: (...args: unknown[]) => void }} logger
 */
export function printApplyReport(result, logger = DEFAULT_LOGGER) {
  const log = normalizeLogger(logger)
  const mode = result.ok === true ? result.mode : (result.mode ?? 'refused')
  log.info('=== Rétention apply ===')
  log.info(`Mode: ${mode}`)
  if (typeof result.asOfIso === 'string') {
    log.info(`Date de référence UTC: ${result.asOfIso}`)
  }
  if (typeof result.listedCount === 'number') {
    log.info(`Fichiers listés: ${result.listedCount}`)
  }
  if (typeof result.candidateCount === 'number') {
    log.info(`Candidats: ${result.candidateCount}`)
  }
  const confirmed =
    typeof result.trashedConfirmedCount === 'number'
      ? result.trashedConfirmedCount
      : 0
  log.info(`Confirmés en corbeille: ${confirmed}`)
  const notProc =
    typeof result.notProcessedCount === 'number' ? result.notProcessedCount : 0
  log.info(`Non traités: ${notProc}`)
  if (result.ambiguous != null && typeof result.ambiguous === 'object') {
    log.info(
      `Ambigu: ${result.ambiguous.name} (${result.ambiguous.id}) — ${result.ambiguous.reason}`,
    )
  } else {
    log.info('Ambigu: aucun')
  }
  if (typeof result.stopReason === 'string' && result.stopReason.length > 0) {
    log.info(`Motif d'arrêt: ${result.stopReason}`)
  } else if (result.ok !== true && typeof result.error === 'string') {
    log.info(`Motif d'arrêt: ${result.error}`)
  } else {
    log.info("Motif d'arrêt: aucun")
  }
}

/**
 * Point d'entrée CLI — active uniquement via env (argv ignoré pour les gates).
 * @param {{
 *   env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
 *   argv?: string[],
 *   listFiles?: typeof listAllDriveFiles,
 *   getFile?: typeof getDriveFile,
 *   trashFile?: typeof trashDriveFile,
 *   fetchAccessToken?: typeof fetchGoogleAccessToken,
 *   now?: () => number,
 *   logger?: { info?: Function, error?: Function },
 *   exit?: (code: number) => void,
 * }} [options]
 */
export async function main(options = {}) {
  const env = options.env ?? process.env
  // argv est accepté pour tests d'absence d'effet — jamais utilisé pour l'activation
  void options.argv
  const logger = normalizeLogger(options.logger ?? DEFAULT_LOGGER)
  const exit = options.exit ?? ((code) => process.exit(code))

  let config
  try {
    config = loadApplyRetentionConfig(env)
  } catch (err) {
    logger.error(safeErrorMessage(err))
    exit(1)
    return
  }

  // Passer l'objet config autorisé tel quel (WeakSet = identité d'objet)
  let result
  try {
    result = await applyBackupRetention({
      config,
      listFiles: options.listFiles ?? listAllDriveFiles,
      getFile: options.getFile ?? getDriveFile,
      trashFile: options.trashFile ?? trashDriveFile,
      fetchAccessToken: options.fetchAccessToken ?? fetchGoogleAccessToken,
      now: options.now ?? (() => Date.now()),
      logger,
    })
  } catch (err) {
    logger.error(safeErrorMessage(err))
    exit(1)
    return
  }

  exit(result.ok ? 0 : 1)
}

/**
 * @param {ApplyRetentionConfig} config
 */
function assertApplyConfig(config) {
  if (config == null || typeof config !== 'object') {
    throw new ApplyRetentionConfigError(
      'configuration absente',
      'config_missing',
    )
  }
  // Preuve d'activation non forgeable (identité WeakSet)
  if (!authorizedApplyConfigs.has(config)) {
    throw new ApplyRetentionConfigError(
      'activation apply non autorisée (passer par loadApplyRetentionConfig)',
      'apply_not_authorized',
    )
  }
  if (!isValidFolderId(config.folderId)) {
    throw new ApplyRetentionConfigError(
      'GDRIVE_FOLDER_ID manquant ou invalide',
      'folder_id_invalid',
    )
  }
  if (
    typeof config.currentBackupName !== 'string' ||
    config.currentBackupName.length === 0 ||
    !parseBackupName(config.currentBackupName)
  ) {
    throw new ApplyRetentionConfigError(
      'CURRENT_BACKUP_NAME invalide',
      'current_name_invalid',
    )
  }
  if (
    typeof config.clientId !== 'string' ||
    config.clientId.length === 0 ||
    typeof config.clientSecret !== 'string' ||
    config.clientSecret.length === 0 ||
    typeof config.refreshToken !== 'string' ||
    config.refreshToken.length === 0
  ) {
    throw new ApplyRetentionConfigError(
      'identifiants OAuth Google Drive manquants',
      'oauth_credentials_missing',
    )
  }
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function nonEmptyString(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * @param {string} raw
 * @returns {number | null}
 */
function parseAsOf(raw) {
  if (/^\d+$/.test(raw)) {
    const n = Number(raw)
    return Number.isFinite(n) ? n : null
  }
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : null
}

/**
 * @param {{ info?: Function, error?: Function } | null | undefined} logger
 */
function normalizeLogger(logger) {
  return {
    info:
      logger && typeof logger.info === 'function'
        ? (...args) => {
            logger.info(...args)
          }
        : DEFAULT_LOGGER.info,
    error:
      logger && typeof logger.error === 'function'
        ? (...args) => {
            logger.error(...args)
          }
        : DEFAULT_LOGGER.error,
  }
}

/**
 * @param {string} error
 * @param {string} code
 * @returns {ApplyRetentionFailure}
 */
function fail(error, code) {
  return {
    ok: false,
    error,
    code,
    mode: 'refused',
    trashedConfirmed: [],
    trashedConfirmedCount: 0,
    notProcessed: [],
    notProcessedCount: 0,
    ambiguous: null,
    stopReason: error,
    driveModified: false,
  }
}

/**
 * @param {{ error: (...args: unknown[]) => void }} log
 * @param {string} error
 * @param {string} code
 */
function failLogged(log, error, code) {
  log.error(error)
  return fail(error, code)
}

/**
 * @param {unknown} err
 * @returns {ApplyRetentionFailure}
 */
function toFailure(err) {
  if (err instanceof ApplyRetentionConfigError) {
    return fail(err.message, err.code)
  }
  return fail(safeErrorMessage(err), 'config_error')
}

/**
 * @param {unknown} err
 */
function safeErrorMessage(err) {
  if (err instanceof ApplyRetentionConfigError) return err.message
  if (err instanceof Error) {
    const msg = err.message
    if (looksLikeSecretLeak(msg)) {
      return 'erreur interne'
    }
    return msg ? msg.slice(0, 200) : 'erreur interne'
  }
  return 'erreur interne'
}

/**
 * @param {unknown} error
 */
function safeListError(error) {
  if (typeof error !== 'string' || error.length === 0) return 'erreur inconnue'
  if (looksLikeSecretLeak(error)) {
    return 'erreur inconnue'
  }
  return error.slice(0, 200)
}

/**
 * @param {string} error
 * @param {string} fallback
 */
function safeExternalError(error, fallback) {
  if (typeof error !== 'string' || error.length === 0) return fallback
  if (looksLikeSecretLeak(error)) return fallback
  return error.slice(0, 200)
}

/** @param {string} text */
function looksLikeSecretLeak(text) {
  return /client_secret|refresh_token|access_token|Bearer\s|password|neon|postgresql:\/\//i.test(
    text,
  )
}

const isDirectRun =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] != null &&
  pathToFileURL(process.argv[1]).href === import.meta.url

if (isDirectRun) {
  // Activation uniquement via env — argv ne contrôle jamais les gates
  main({}).catch(() => {
    process.exit(1)
  })
}
