/**
 * Entrée CI pour la rétention post-upload (Audit 11-E — étape D).
 *
 * - Force RETENTION_DRY_RUN=true (aucun mode destructif possible).
 * - Exige CURRENT_BACKUP_ID et CURRENT_BACKUP_NAME (réels, post-upload).
 * - Délègue à runBackupRetention.main (listing uniquement).
 * - Aucun import du client de corbeille ; aucun PATCH ni DELETE.
 */

import { pathToFileURL } from 'node:url'
import { main as runRetentionMain } from './runBackupRetention.js'

/**
 * Construit l'environnement CI pour la rétention.
 * Écrase toujours RETENTION_DRY_RUN à 'true'.
 * Ne propage aucun flag permettant d'activer un mode destructif.
 *
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env
 * @returns {{
 *   ok: true,
 *   env: Record<string, string>,
 * } | {
 *   ok: false,
 *   error: string,
 *   code: string,
 * }}
 */
export function buildWorkflowRetentionEnv(env) {
  if (env == null || typeof env !== 'object') {
    return {
      ok: false,
      error: 'configuration absente',
      code: 'config_missing',
    }
  }

  const currentBackupId = nonEmpty(env.CURRENT_BACKUP_ID)
  const currentBackupName = nonEmpty(env.CURRENT_BACKUP_NAME)
  if (!currentBackupId || !currentBackupName) {
    return {
      ok: false,
      error: 'CURRENT_BACKUP_ID et CURRENT_BACKUP_NAME requis',
      code: 'current_identity_missing',
    }
  }

  const folderId = nonEmpty(env.GDRIVE_FOLDER_ID)
  const clientId = nonEmpty(env.GDRIVE_CLIENT_ID)
  const clientSecret = nonEmpty(env.GDRIVE_CLIENT_SECRET)
  const refreshToken = nonEmpty(env.GDRIVE_REFRESH_TOKEN)

  if (!folderId || !clientId || !clientSecret || !refreshToken) {
    return {
      ok: false,
      error: 'identifiants Google Drive manquants',
      code: 'oauth_credentials_missing',
    }
  }

  /** @type {Record<string, string>} */
  const forced = {
    GDRIVE_FOLDER_ID: folderId,
    GDRIVE_CLIENT_ID: clientId,
    GDRIVE_CLIENT_SECRET: clientSecret,
    GDRIVE_REFRESH_TOKEN: refreshToken,
    CURRENT_BACKUP_ID: currentBackupId,
    CURRENT_BACKUP_NAME: currentBackupName,
    // Imposé — aucune valeur d'entrée ne peut le désactiver
    RETENTION_DRY_RUN: 'true',
  }

  const maxTrash = nonEmpty(env.RETENTION_MAX_TRASH_PER_RUN)
  if (maxTrash) {
    forced.RETENTION_MAX_TRASH_PER_RUN = maxTrash
  }

  // NODE_ENV propagé tel quel (RETENTION_AS_OF reste interdit hors test via C)
  const nodeEnv = nonEmpty(env.NODE_ENV)
  if (nodeEnv) {
    forced.NODE_ENV = nodeEnv
  }

  return { ok: true, env: forced }
}

/**
 * Point d'entrée CI.
 *
 * @param {{
 *   env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
 *   runRetentionMain?: typeof runRetentionMain,
 *   logger?: { info?: Function, error?: Function },
 *   exit?: (code: number) => void,
 * }} [options]
 */
export async function main(options = {}) {
  const env = options.env ?? process.env
  const logger = normalizeLogger(options.logger)
  const exit = options.exit ?? ((code) => process.exit(code))
  const retentionMain = options.runRetentionMain ?? runRetentionMain

  const built = buildWorkflowRetentionEnv(env)
  if (!built.ok) {
    logger.error(built.error)
    exit(1)
    return { ok: false, code: built.code, dryRun: true, driveModified: false }
  }

  // Double verrou : même si l'appelant passait dryRun false, l'env forcé l'interdit
  if (built.env.RETENTION_DRY_RUN !== 'true') {
    logger.error('RETENTION_DRY_RUN doit être strictement true')
    exit(1)
    return {
      ok: false,
      code: 'dry_run_required',
      dryRun: true,
      driveModified: false,
    }
  }

  let exitCode = 1
  await retentionMain({
    env: built.env,
    logger,
    exit: (code) => {
      exitCode = typeof code === 'number' ? code : 1
    },
  })

  exit(exitCode)
  return {
    ok: exitCode === 0,
    dryRun: true,
    driveModified: false,
    currentBackupId: built.env.CURRENT_BACKUP_ID,
    currentBackupName: built.env.CURRENT_BACKUP_NAME,
  }
}

/** @param {unknown} value */
function nonEmpty(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/** @param {unknown} logger */
function normalizeLogger(logger) {
  return {
    info:
      logger && typeof logger.info === 'function'
        ? logger.info.bind(logger)
        : (...args) => {
            console.log(...args)
          },
    error:
      logger && typeof logger.error === 'function'
        ? logger.error.bind(logger)
        : (...args) => {
            console.error(...args)
          },
  }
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
  main().catch(() => {
    console.error('échec de la rétention dry-run')
    process.exit(1)
  })
}
