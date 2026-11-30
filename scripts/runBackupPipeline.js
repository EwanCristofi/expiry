/**
 * Orchestration post-dump du backup (Audit 11-E — étape D).
 *
 * Ordre strict : gzip → upload → rétention dry-run.
 * Toutes les dépendances sont injectables (aucun réseau à l'import).
 * Aucune opération destructive Drive (PATCH / DELETE / trash).
 * Le mode dry-run est imposé ; aucun chemin ne peut l'éteindre.
 */

/**
 * @typedef {{
 *   ok: true,
 * } | {
 *   ok: false,
 *   error: string,
 *   code?: string,
 * }} GzipStepResult
 *
 * @typedef {{
 *   ok: true,
 *   fileId: string,
 *   fileName: string,
 * } | {
 *   ok: false,
 *   error: string,
 *   code?: string,
 * }} UploadStepResult
 *
 * @typedef {{
 *   currentBackupId: string,
 *   currentBackupName: string,
 *   dryRun: true,
 * }} RetentionStepInput
 *
 * @typedef {{
 *   ok: boolean,
 *   dryRun?: boolean,
 *   driveModified?: boolean,
 *   error?: string,
 *   code?: string,
 * }} RetentionStepResult
 */

export const PIPELINE_STEPS = Object.freeze([
  'gzip',
  'upload',
  'retention',
])

/**
 * Construit l'entrée rétention à partir du résultat d'upload réel.
 * Refuse tout identifiant inventé / absent. Force dryRun: true.
 *
 * @param {{ fileId?: unknown, fileName?: unknown }} upload
 * @returns {{ ok: true, input: RetentionStepInput } | { ok: false, error: string, code: string }}
 */
export function buildRetentionInputFromUpload(upload) {
  if (upload == null || typeof upload !== 'object') {
    return {
      ok: false,
      error: 'résultat d\'upload invalide',
      code: 'upload_result_invalid',
    }
  }

  const fileId =
    typeof upload.fileId === 'string' ? upload.fileId.trim() : ''
  const fileName =
    typeof upload.fileName === 'string' ? upload.fileName.trim() : ''

  if (!fileId || !fileName) {
    return {
      ok: false,
      error: 'CURRENT_BACKUP_ID et CURRENT_BACKUP_NAME requis après upload',
      code: 'current_identity_missing',
    }
  }

  return {
    ok: true,
    input: {
      currentBackupId: fileId,
      currentBackupName: fileName,
      dryRun: true,
    },
  }
}

/**
 * Pipeline : vérification gzip → upload Drive → rétention dry-run.
 * La rétention n'est jamais appelée si gzip ou upload échoue,
 * ou si l'upload ne renvoie pas un identifiant / nom réels.
 *
 * @param {{
 *   backupFilePath: string,
 *   backupFileName: string,
 *   verifyGzip: (filePath: string) => Promise<GzipStepResult> | GzipStepResult,
 *   uploadBackup: (opts: {
 *     filePath: string,
 *     fileName: string,
 *   }) => Promise<UploadStepResult> | UploadStepResult,
 *   runRetention: (input: RetentionStepInput) => Promise<RetentionStepResult> | RetentionStepResult,
 * }} deps
 */
export async function runBackupPipeline(deps) {
  if (deps == null || typeof deps !== 'object') {
    return failClosed('pipeline', 'dépendances absentes', 'deps_missing')
  }

  const {
    backupFilePath,
    backupFileName,
    verifyGzip,
    uploadBackup,
    runRetention,
  } = deps

  if (typeof backupFilePath !== 'string' || backupFilePath.length === 0) {
    return failClosed('gzip', 'chemin de sauvegarde manquant', 'backup_path_missing')
  }
  if (typeof backupFileName !== 'string' || backupFileName.length === 0) {
    return failClosed('gzip', 'nom de sauvegarde manquant', 'backup_name_missing')
  }
  if (typeof verifyGzip !== 'function') {
    return failClosed('gzip', 'verifyGzip invalide', 'verify_gzip_invalid')
  }
  if (typeof uploadBackup !== 'function') {
    return failClosed('upload', 'uploadBackup invalide', 'upload_invalid')
  }
  if (typeof runRetention !== 'function') {
    return failClosed('retention', 'runRetention invalide', 'retention_invalid')
  }

  /** @type {string[]} */
  const completedSteps = []

  let gzipResult
  try {
    gzipResult = await verifyGzip(backupFilePath)
  } catch (err) {
    return {
      ok: false,
      step: 'gzip',
      error: 'échec de la vérification gzip',
      code: 'gzip_threw',
      retentionRan: false,
      driveModified: false,
      dryRun: true,
      completedSteps,
      detail: safeMessage(err),
    }
  }

  if (gzipResult == null || typeof gzipResult !== 'object' || gzipResult.ok !== true) {
    return {
      ok: false,
      step: 'gzip',
      error:
        gzipResult && typeof gzipResult === 'object' && typeof gzipResult.error === 'string'
          ? gzipResult.error
          : 'vérification gzip échouée',
      code:
        gzipResult && typeof gzipResult === 'object' && typeof gzipResult.code === 'string'
          ? gzipResult.code
          : 'gzip_failed',
      retentionRan: false,
      driveModified: false,
      dryRun: true,
      completedSteps,
    }
  }
  completedSteps.push('gzip')

  let uploadResult
  try {
    uploadResult = await uploadBackup({
      filePath: backupFilePath,
      fileName: backupFileName,
    })
  } catch (err) {
    return {
      ok: false,
      step: 'upload',
      error: 'échec de l\'upload Google Drive',
      code: 'upload_threw',
      retentionRan: false,
      driveModified: false,
      dryRun: true,
      completedSteps,
      detail: safeMessage(err),
    }
  }

  if (
    uploadResult == null ||
    typeof uploadResult !== 'object' ||
    uploadResult.ok !== true
  ) {
    return {
      ok: false,
      step: 'upload',
      error:
        uploadResult &&
        typeof uploadResult === 'object' &&
        typeof uploadResult.error === 'string'
          ? uploadResult.error
          : 'upload Google Drive échoué',
      code:
        uploadResult &&
        typeof uploadResult === 'object' &&
        typeof uploadResult.code === 'string'
          ? uploadResult.code
          : 'upload_failed',
      retentionRan: false,
      driveModified: false,
      dryRun: true,
      completedSteps,
    }
  }

  // Identité courante = uniquement ce que l'upload a réellement renvoyé
  const identity = buildRetentionInputFromUpload({
    fileId: uploadResult.fileId,
    fileName:
      typeof uploadResult.fileName === 'string' && uploadResult.fileName.length > 0
        ? uploadResult.fileName
        : backupFileName,
  })

  if (!identity.ok) {
    return {
      ok: false,
      step: 'upload',
      error: identity.error,
      code: identity.code,
      retentionRan: false,
      driveModified: false,
      dryRun: true,
      completedSteps,
    }
  }

  completedSteps.push('upload')

  // dryRun toujours true — aucune option pour le désactiver
  const retentionInput = {
    currentBackupId: identity.input.currentBackupId,
    currentBackupName: identity.input.currentBackupName,
    dryRun: /** @type {true} */ (true),
  }

  let retentionResult
  try {
    retentionResult = await runRetention(retentionInput)
  } catch (err) {
    return {
      ok: false,
      step: 'retention',
      error: 'échec de la rétention dry-run',
      code: 'retention_threw',
      retentionRan: true,
      driveModified: false,
      dryRun: true,
      completedSteps,
      currentBackupId: retentionInput.currentBackupId,
      currentBackupName: retentionInput.currentBackupName,
      detail: safeMessage(err),
    }
  }

  completedSteps.push('retention')

  const retentionOk = retentionResult != null && retentionResult.ok === true
  const driveModified =
    retentionResult != null &&
    typeof retentionResult === 'object' &&
    retentionResult.driveModified === true

  // Sécurité : même si un mock renvoie driveModified, le pipeline refuse
  if (driveModified) {
    return {
      ok: false,
      step: 'retention',
      error: 'modification Drive interdite en dry-run',
      code: 'drive_modified_forbidden',
      retentionRan: true,
      driveModified: false,
      dryRun: true,
      completedSteps,
      currentBackupId: retentionInput.currentBackupId,
      currentBackupName: retentionInput.currentBackupName,
      retention: retentionResult,
    }
  }

  return {
    ok: retentionOk,
    step: 'retention',
    retentionRan: true,
    driveModified: false,
    dryRun: true,
    completedSteps,
    currentBackupId: retentionInput.currentBackupId,
    currentBackupName: retentionInput.currentBackupName,
    retentionInput,
    retention: retentionResult,
    error: retentionOk
      ? undefined
      : retentionResult && typeof retentionResult.error === 'string'
        ? retentionResult.error
        : 'rétention dry-run échouée',
    code: retentionOk
      ? undefined
      : retentionResult && typeof retentionResult.code === 'string'
        ? retentionResult.code
        : 'retention_failed',
  }
}

/**
 * @param {string} step
 * @param {string} error
 * @param {string} code
 */
function failClosed(step, error, code) {
  return {
    ok: false,
    step,
    error,
    code,
    retentionRan: false,
    driveModified: false,
    dryRun: true,
    completedSteps: /** @type {string[]} */ ([]),
  }
}

/** @param {unknown} err */
function safeMessage(err) {
  if (err instanceof Error) {
    const msg = err.message || ''
    if (/client_secret|refresh_token|access_token|Bearer\s|password|neon|postgresql:\/\//i.test(msg)) {
      return 'erreur interne'
    }
    return msg.slice(0, 200) || 'erreur interne'
  }
  return 'erreur interne'
}
