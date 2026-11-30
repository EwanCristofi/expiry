/**
 * Tests pipeline backup + rétention (Audit 11-E — étape D).
 * Aucun réseau réel : verifyGzip / upload / retention toujours mockés.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  PIPELINE_STEPS,
  buildRetentionInputFromUpload,
  runBackupPipeline,
} from './runBackupPipeline.js'
import {
  buildWorkflowRetentionEnv,
  main as workflowRetentionMain,
} from './runBackupWorkflowRetention.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BACKUP_NAME = 'backup_expiry_2026-11-29_03-00.sql.gz'
const DRIVE_ID = 'drive-file-id-from-api-abc123'

function memoryLogger() {
  /** @type {string[]} */
  const infos = []
  /** @type {string[]} */
  const errors = []
  return {
    infos,
    errors,
    info: (...args) => {
      infos.push(args.map(String).join(' '))
    },
    error: (...args) => {
      errors.push(args.map(String).join(' '))
    },
  }
}

function okGzip() {
  return async () => ({ ok: true })
}

function okUpload(fileId = DRIVE_ID, fileName = BACKUP_NAME) {
  return async ({ fileName: requestedName }) => ({
    ok: true,
    fileId,
    fileName: fileName || requestedName,
  })
}

describe('buildRetentionInputFromUpload', () => {
  it('transmet l’identifiant et le nom réellement renvoyés', () => {
    const result = buildRetentionInputFromUpload({
      fileId: DRIVE_ID,
      fileName: BACKUP_NAME,
    })
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.input.currentBackupId, DRIVE_ID)
    assert.equal(result.input.currentBackupName, BACKUP_NAME)
    assert.equal(result.input.dryRun, true)
  })

  it('échoue fermé si l’identifiant manque', () => {
    const result = buildRetentionInputFromUpload({
      fileId: '',
      fileName: BACKUP_NAME,
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, 'current_identity_missing')
  })

  it('échoue fermé si le nom manque', () => {
    const result = buildRetentionInputFromUpload({
      fileId: DRIVE_ID,
      fileName: '   ',
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, 'current_identity_missing')
  })
})

describe('runBackupPipeline — ordre et échecs', () => {
  it('exécute gzip → upload → rétention dans cet ordre', async () => {
    /** @type {string[]} */
    const order = []
    const result = await runBackupPipeline({
      backupFilePath: `/tmp/${BACKUP_NAME}`,
      backupFileName: BACKUP_NAME,
      verifyGzip: async () => {
        order.push('gzip')
        return { ok: true }
      },
      uploadBackup: async () => {
        order.push('upload')
        return { ok: true, fileId: DRIVE_ID, fileName: BACKUP_NAME }
      },
      runRetention: async (input) => {
        order.push('retention')
        assert.equal(input.dryRun, true)
        assert.equal(input.currentBackupId, DRIVE_ID)
        assert.equal(input.currentBackupName, BACKUP_NAME)
        return { ok: true, dryRun: true, driveModified: false }
      },
    })

    assert.equal(result.ok, true)
    assert.deepEqual(order, ['gzip', 'upload', 'retention'])
    assert.deepEqual(result.completedSteps, ['gzip', 'upload', 'retention'])
    assert.deepEqual(PIPELINE_STEPS, ['gzip', 'upload', 'retention'])
    assert.equal(result.dryRun, true)
    assert.equal(result.driveModified, false)
    assert.equal(result.retentionRan, true)
  })

  it('n’exécute pas la rétention si l’upload échoue', async () => {
    let retentionCalls = 0
    const result = await runBackupPipeline({
      backupFilePath: `/tmp/${BACKUP_NAME}`,
      backupFileName: BACKUP_NAME,
      verifyGzip: okGzip(),
      uploadBackup: async () => ({ ok: false, error: 'upload refusé', code: 'upload_failed' }),
      runRetention: async () => {
        retentionCalls += 1
        return { ok: true, dryRun: true, driveModified: false }
      },
    })

    assert.equal(result.ok, false)
    assert.equal(result.step, 'upload')
    assert.equal(result.retentionRan, false)
    assert.equal(retentionCalls, 0)
    assert.deepEqual(result.completedSteps, ['gzip'])
    assert.equal(result.driveModified, false)
  })

  it('n’exécute pas la rétention si la vérification gzip échoue', async () => {
    let uploadCalls = 0
    let retentionCalls = 0
    const result = await runBackupPipeline({
      backupFilePath: `/tmp/${BACKUP_NAME}`,
      backupFileName: BACKUP_NAME,
      verifyGzip: async () => ({ ok: false, error: 'gzip corrompu', code: 'gzip_failed' }),
      uploadBackup: async () => {
        uploadCalls += 1
        return { ok: true, fileId: DRIVE_ID, fileName: BACKUP_NAME }
      },
      runRetention: async () => {
        retentionCalls += 1
        return { ok: true, dryRun: true, driveModified: false }
      },
    })

    assert.equal(result.ok, false)
    assert.equal(result.step, 'gzip')
    assert.equal(result.retentionRan, false)
    assert.equal(uploadCalls, 0)
    assert.equal(retentionCalls, 0)
    assert.deepEqual(result.completedSteps, [])
  })

  it('transmet l’identifiant réellement retourné par l’upload', async () => {
    const realId = 'real-id-from-drive-api-xyz'
    /** @type {object | null} */
    let received = null
    const result = await runBackupPipeline({
      backupFilePath: `/tmp/${BACKUP_NAME}`,
      backupFileName: BACKUP_NAME,
      verifyGzip: okGzip(),
      uploadBackup: okUpload(realId, BACKUP_NAME),
      runRetention: async (input) => {
        received = input
        return { ok: true, dryRun: true, driveModified: false }
      },
    })

    assert.equal(result.ok, true)
    assert.equal(result.currentBackupId, realId)
    assert.ok(received)
    assert.equal(/** @type {{ currentBackupId: string }} */ (received).currentBackupId, realId)
    // Pas d’identifiant inventé / reconstruit
    assert.notEqual(realId, BACKUP_NAME)
  })

  it('transmet le nom exact du fichier uploadé', async () => {
    const exactName = 'backup_expiry_2026-11-29_19-44.sql.gz'
    /** @type {object | null} */
    let received = null
    const result = await runBackupPipeline({
      backupFilePath: `/tmp/${exactName}`,
      backupFileName: exactName,
      verifyGzip: okGzip(),
      uploadBackup: async ({ fileName }) => ({
        ok: true,
        fileId: DRIVE_ID,
        fileName,
      }),
      runRetention: async (input) => {
        received = input
        return { ok: true, dryRun: true, driveModified: false }
      },
    })

    assert.equal(result.ok, true)
    assert.equal(result.currentBackupName, exactName)
    assert.equal(
      /** @type {{ currentBackupName: string }} */ (received).currentBackupName,
      exactName,
    )
  })

  it('impose dryRun: true à la rétention', async () => {
    /** @type {object | null} */
    let received = null
    const result = await runBackupPipeline({
      backupFilePath: `/tmp/${BACKUP_NAME}`,
      backupFileName: BACKUP_NAME,
      verifyGzip: okGzip(),
      uploadBackup: okUpload(),
      runRetention: async (input) => {
        received = input
        return { ok: true, dryRun: input.dryRun, driveModified: false }
      },
    })

    assert.equal(result.ok, true)
    assert.equal(result.dryRun, true)
    assert.equal(/** @type {{ dryRun: boolean }} */ (received).dryRun, true)
    assert.equal(result.retentionInput.dryRun, true)
  })

  it('échoue fermé si l’upload ne renvoie pas d’identifiant', async () => {
    let retentionCalls = 0
    const result = await runBackupPipeline({
      backupFilePath: `/tmp/${BACKUP_NAME}`,
      backupFileName: BACKUP_NAME,
      verifyGzip: okGzip(),
      uploadBackup: async () =>
        /** @type {{ ok: true, fileId: string, fileName: string }} */ (
          /** @type {unknown} */ ({ ok: true, fileId: '', fileName: BACKUP_NAME })
        ),
      runRetention: async () => {
        retentionCalls += 1
        return { ok: true, dryRun: true, driveModified: false }
      },
    })

    assert.equal(result.ok, false)
    assert.equal(result.code, 'current_identity_missing')
    assert.equal(result.retentionRan, false)
    assert.equal(retentionCalls, 0)
  })

  it('n’invente jamais un identifiant Drive (échec si absent de l’upload)', async () => {
    let retentionCalls = 0
    const result = await runBackupPipeline({
      backupFilePath: `/tmp/${BACKUP_NAME}`,
      backupFileName: BACKUP_NAME,
      verifyGzip: okGzip(),
      uploadBackup: async () =>
        /** @type {{ ok: true, fileId: string, fileName: string }} */ (
          /** @type {unknown} */ ({
            ok: true,
            fileId: null,
            fileName: BACKUP_NAME,
          })
        ),
      runRetention: async () => {
        retentionCalls += 1
        return { ok: true, dryRun: true, driveModified: false }
      },
    })

    assert.equal(result.ok, false)
    assert.equal(result.code, 'current_identity_missing')
    assert.equal(result.retentionRan, false)
    assert.equal(retentionCalls, 0)
    assert.equal(Object.hasOwn(result, 'currentBackupId'), false)
  })

  it('refuse un driveModified: true renvoyé par la rétention', async () => {
    const result = await runBackupPipeline({
      backupFilePath: `/tmp/${BACKUP_NAME}`,
      backupFileName: BACKUP_NAME,
      verifyGzip: okGzip(),
      uploadBackup: okUpload(),
      runRetention: async () => ({
        ok: true,
        dryRun: true,
        driveModified: true,
      }),
    })

    assert.equal(result.ok, false)
    assert.equal(result.code, 'drive_modified_forbidden')
    assert.equal(result.driveModified, false)
  })
})

describe('buildWorkflowRetentionEnv — dry-run forcé', () => {
  const base = {
    GDRIVE_FOLDER_ID: 'folder1',
    GDRIVE_CLIENT_ID: 'cid',
    GDRIVE_CLIENT_SECRET: 'csecret',
    GDRIVE_REFRESH_TOKEN: 'rtoken',
    CURRENT_BACKUP_ID: DRIVE_ID,
    CURRENT_BACKUP_NAME: BACKUP_NAME,
  }

  it('force RETENTION_DRY_RUN=true même si l’env entrant dit false', () => {
    const result = buildWorkflowRetentionEnv({
      ...base,
      RETENTION_DRY_RUN: 'false',
    })
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.env.RETENTION_DRY_RUN, 'true')
  })

  it('refuse une identité courante manquante', () => {
    const result = buildWorkflowRetentionEnv({
      ...base,
      CURRENT_BACKUP_ID: '',
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, 'current_identity_missing')
  })

  it('ne propage aucun flag destructif', () => {
    const result = buildWorkflowRetentionEnv({
      ...base,
      RETENTION_APPLY: 'true',
      RETENTION_TRASH: 'true',
      ALLOW_DESTRUCTIVE: 'true',
    })
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.env.RETENTION_DRY_RUN, 'true')
    assert.equal(Object.hasOwn(result.env, 'RETENTION_APPLY'), false)
    assert.equal(Object.hasOwn(result.env, 'RETENTION_TRASH'), false)
    assert.equal(Object.hasOwn(result.env, 'ALLOW_DESTRUCTIVE'), false)
  })
})

describe('workflowRetentionMain', () => {
  it('passe l’identité upload et dry-run forcé à la rétention', async () => {
    /** @type {Record<string, string> | null} */
    let seenEnv = null
    const logger = memoryLogger()
    /** @type {number[]} */
    const exits = []

    const result = await workflowRetentionMain({
      env: {
        GDRIVE_FOLDER_ID: 'folder1',
        GDRIVE_CLIENT_ID: 'cid',
        GDRIVE_CLIENT_SECRET: 'csecret',
        GDRIVE_REFRESH_TOKEN: 'rtoken',
        CURRENT_BACKUP_ID: DRIVE_ID,
        CURRENT_BACKUP_NAME: BACKUP_NAME,
        RETENTION_DRY_RUN: 'false',
      },
      runRetentionMain: async ({ env, exit }) => {
        seenEnv = /** @type {Record<string, string>} */ (env)
        exit(0)
      },
      logger,
      exit: (code) => {
        exits.push(code)
      },
    })

    assert.ok(seenEnv)
    assert.equal(seenEnv.RETENTION_DRY_RUN, 'true')
    assert.equal(seenEnv.CURRENT_BACKUP_ID, DRIVE_ID)
    assert.equal(seenEnv.CURRENT_BACKUP_NAME, BACKUP_NAME)
    assert.equal(result.ok, true)
    assert.equal(result.dryRun, true)
    assert.equal(result.driveModified, false)
    assert.deepEqual(exits, [0])
  })

  it('échoue sans lancer la rétention si l’identifiant manque', async () => {
    let retentionCalls = 0
    const logger = memoryLogger()
    /** @type {number[]} */
    const exits = []

    await workflowRetentionMain({
      env: {
        GDRIVE_FOLDER_ID: 'folder1',
        GDRIVE_CLIENT_ID: 'cid',
        GDRIVE_CLIENT_SECRET: 'csecret',
        GDRIVE_REFRESH_TOKEN: 'rtoken',
        CURRENT_BACKUP_NAME: BACKUP_NAME,
        RETENTION_DRY_RUN: 'true',
      },
      runRetentionMain: async () => {
        retentionCalls += 1
      },
      logger,
      exit: (code) => {
        exits.push(code)
      },
    })

    assert.equal(retentionCalls, 0)
    assert.deepEqual(exits, [1])
    assert.match(logger.errors.join('\n'), /CURRENT_BACKUP_ID/)
  })
})

describe('preuve absence PATCH / DELETE / trash (étape D)', () => {
  it('runBackupPipeline.js n’expose aucune API destructive', () => {
    const source = fs.readFileSync(path.join(HERE, 'runBackupPipeline.js'), 'utf8')
    assert.doesNotMatch(source, /trashDriveFile/)
    assert.doesNotMatch(source, /files\.delete/i)
    assert.doesNotMatch(source, /method:\s*['"]DELETE['"]/i)
    assert.doesNotMatch(source, /method:\s*['"]PATCH['"]/i)
    assert.doesNotMatch(source, /RETENTION_DRY_RUN\s*=\s*['"]false['"]/)
    assert.doesNotMatch(source, /dryRun:\s*false/)
  })

  it('runBackupWorkflowRetention.js n’importe aucune API destructive', () => {
    const source = fs.readFileSync(
      path.join(HERE, 'runBackupWorkflowRetention.js'),
      'utf8',
    )
    assert.doesNotMatch(source, /import\s+.*trashDriveFile/)
    assert.doesNotMatch(source, /from\s+['"]\.\/googleDriveBackupClient\.js['"]/)
    assert.doesNotMatch(source, /files\.delete/i)
    assert.doesNotMatch(source, /method:\s*['"]DELETE['"]/i)
    assert.doesNotMatch(source, /method:\s*['"]PATCH['"]/i)
    assert.doesNotMatch(source, /googleDriveBackupClient/)
    assert.match(source, /RETENTION_DRY_RUN:\s*['"]true['"]/)
    assert.match(
      source,
      /from\s+['"]\.\/runBackupRetention\.js['"]/,
    )
  })

  it('le pipeline n’appelle jamais runRetention avec dryRun false', async () => {
    /** @type {boolean[]} */
    const dryFlags = []
    await runBackupPipeline({
      backupFilePath: `/tmp/${BACKUP_NAME}`,
      backupFileName: BACKUP_NAME,
      verifyGzip: okGzip(),
      uploadBackup: okUpload(),
      runRetention: async (input) => {
        dryFlags.push(input.dryRun === true)
        return { ok: true, dryRun: true, driveModified: false }
      },
    })
    assert.deepEqual(dryFlags, [true])
  })
})

describe('contrat workflow backup-db.yml', () => {
  const workflowPath = path.join(
    HERE,
    '..',
    '.github',
    'workflows',
    'backup-db.yml',
  )
  const yaml = fs.readFileSync(workflowPath, 'utf8')

  it('vérifie gzip avant upload, puis rétention après', () => {
    const gzipIdx = yaml.indexOf('Verify gzip integrity')
    const uploadIdx = yaml.indexOf('Upload to Google Drive')
    const retentionIdx = yaml.indexOf('Retention dry-run')
    assert.ok(gzipIdx > 0)
    assert.ok(uploadIdx > gzipIdx)
    assert.ok(retentionIdx > uploadIdx)
    assert.match(yaml, /gzip -t/)
  })

  it('exporte l’identifiant via le script Bash sécurisé', () => {
    assert.match(yaml, /bash scripts\/uploadBackupToDrive\.sh/)
    assert.match(yaml, /CURRENT_BACKUP_NAME:\s*\$\{\{\s*env\.BACKUP_FILE\s*\}\}/)
    assert.match(yaml, /CURRENT_BACKUP_ID:\s*\$\{\{\s*env\.CURRENT_BACKUP_ID\s*\}\}/)
  })

  it('impose RETENTION_DRY_RUN literal true sans mode destructif', () => {
    assert.match(yaml, /RETENTION_DRY_RUN:\s*"true"/)
    assert.doesNotMatch(yaml, /RETENTION_DRY_RUN:\s*"false"/)
    assert.doesNotMatch(yaml, /RETENTION_DRY_RUN:\s*\$\{\{/)
    assert.doesNotMatch(yaml, /trashDriveFile/)
    assert.doesNotMatch(yaml, /RETENTION_APPLY/)
    assert.match(yaml, /runBackupWorkflowRetention\.js/)
  })

  it('n’exécute pas la rétention sans étapes précédentes (ordre YAML)', () => {
    const exportIdx = yaml.indexOf('Export and compress database')
    const gzipIdx = yaml.indexOf('Verify gzip integrity')
    const uploadIdx = yaml.indexOf('Upload to Google Drive')
    const retentionIdx = yaml.indexOf('Retention dry-run')
    assert.ok(exportIdx < gzipIdx)
    assert.ok(gzipIdx < uploadIdx)
    assert.ok(uploadIdx < retentionIdx)
  })
})
