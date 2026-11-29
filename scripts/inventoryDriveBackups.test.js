/**
 * Tests inventaire Drive dry-run (Audit 11-E — E-02-A).
 * Aucun réseau réel : fetch / listFiles / token toujours mockés.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DRY_RUN_BANNER,
  InventoryConfigError,
  createCountingListFiles,
  findCurrentBackupByName,
  loadInventoryConfig,
  main,
  printInventoryReport,
  runDriveInventory,
} from './inventoryDriveBackups.js'

const FOLDER = 'folder-inventory-test'
const AS_OF = Date.UTC(2026, 10, 29, 20, 0, 0)
/** Nom explicite obligatoire — aucun fallback dans le module inventaire. */
const CURRENT_NAME = 'backup_expiry_2026-11-29_19-44.sql.gz'
const CURRENT_ID = 'drive-id-current-abc'

function nameAt(y, m, d, hh = 3, mm = 0) {
  const Y = String(y).padStart(4, '0')
  const M = String(m).padStart(2, '0')
  const D = String(d).padStart(2, '0')
  const H = String(hh).padStart(2, '0')
  const Min = String(mm).padStart(2, '0')
  return `backup_expiry_${Y}-${M}-${D}_${H}-${Min}.sql.gz`
}

function file(id, name, parents = [FOLDER]) {
  return { id, name, parents: [...parents] }
}

function baseEnv(overrides = {}) {
  return {
    GDRIVE_CLIENT_ID: 'cid-test',
    GDRIVE_CLIENT_SECRET: 'csecret-test-not-for-prod',
    GDRIVE_REFRESH_TOKEN: 'rtoken-test-not-for-prod',
    GDRIVE_FOLDER_ID: FOLDER,
    RETENTION_DRY_RUN: 'true',
    CURRENT_BACKUP_NAME: CURRENT_NAME,
    ...overrides,
  }
}

function baseConfig(overrides = {}) {
  return {
    folderId: FOLDER,
    dryRun: /** @type {true} */ (true),
    currentBackupName: CURRENT_NAME,
    clientId: 'cid-test',
    clientSecret: 'csecret-test-not-for-prod',
    refreshToken: 'rtoken-test-not-for-prod',
    ...overrides,
  }
}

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
    allText() {
      return [...infos, ...errors].join('\n')
    },
  }
}

function listOk(files, pageCount = 1) {
  return async () => ({ ok: true, files, incomplete: false, pageCount })
}

describe('loadInventoryConfig', () => {
  it('accepte une config valide avec CURRENT_BACKUP_NAME explicite', () => {
    const config = loadInventoryConfig(baseEnv())
    assert.equal(config.dryRun, true)
    assert.equal(config.folderId, FOLDER)
    assert.equal(config.currentBackupName, CURRENT_NAME)
  })

  it('accepte un autre nom valide fourni explicitement', () => {
    const other = nameAt(2026, 11, 28, 12, 30)
    const config = loadInventoryConfig(baseEnv({ CURRENT_BACKUP_NAME: other }))
    assert.equal(config.currentBackupName, other)
  })

  it('signale le nom exact de chaque variable manquante', () => {
    for (const key of [
      'GDRIVE_CLIENT_ID',
      'GDRIVE_CLIENT_SECRET',
      'GDRIVE_REFRESH_TOKEN',
      'GDRIVE_FOLDER_ID',
    ]) {
      const env = baseEnv({ [key]: '' })
      assert.throws(
        () => loadInventoryConfig(env),
        (err) =>
          err instanceof InventoryConfigError &&
          err.code === 'env_missing' &&
          err.missingEnv === key &&
          err.message.includes(key),
      )
    }
  })

  it('refuse CURRENT_BACKUP_NAME absent', () => {
    const env = baseEnv()
    delete env.CURRENT_BACKUP_NAME
    assert.throws(
      () => loadInventoryConfig(env),
      (err) =>
        err instanceof InventoryConfigError &&
        err.code === 'current_name_missing' &&
        err.missingEnv === 'CURRENT_BACKUP_NAME',
    )
  })

  it('refuse CURRENT_BACKUP_NAME vide ou blanc', () => {
    for (const bad of ['', '   ']) {
      assert.throws(
        () => loadInventoryConfig(baseEnv({ CURRENT_BACKUP_NAME: bad })),
        (err) =>
          err instanceof InventoryConfigError &&
          err.code === 'current_name_missing',
      )
    }
  })

  it('refuse un nom malformé', () => {
    assert.throws(
      () =>
        loadInventoryConfig(
          baseEnv({ CURRENT_BACKUP_NAME: 'backup_expiry_2026-11-29.sql.gz' }),
        ),
      (err) =>
        err instanceof InventoryConfigError &&
        err.code === 'current_name_invalid',
    )
  })

  it('refuse une date calendaire impossible', () => {
    assert.throws(
      () =>
        loadInventoryConfig(
          baseEnv({ CURRENT_BACKUP_NAME: nameAt(2025, 2, 29) }),
        ),
      (err) =>
        err instanceof InventoryConfigError &&
        err.code === 'current_name_invalid',
    )
  })

  it('refuse RETENTION_DRY_RUN ≠ true', () => {
    assert.throws(
      () => loadInventoryConfig(baseEnv({ RETENTION_DRY_RUN: 'false' })),
      (err) =>
        err instanceof InventoryConfigError && err.code === 'dry_run_required',
    )
  })

  it('refuse les flags destructifs', () => {
    assert.throws(
      () => loadInventoryConfig(baseEnv({ RETENTION_APPLY: '1' })),
      (err) =>
        err instanceof InventoryConfigError &&
        err.code === 'destructive_flag_forbidden',
    )
  })

  it('refuse CURRENT_BACKUP_ID fourni en entrée', () => {
    assert.throws(
      () => loadInventoryConfig(baseEnv({ CURRENT_BACKUP_ID: 'invented-id' })),
      (err) =>
        err instanceof InventoryConfigError &&
        err.code === 'current_id_must_come_from_listing',
    )
  })

  it('n’expose aucun secret dans les messages d’erreur', () => {
    try {
      loadInventoryConfig(
        baseEnv({
          GDRIVE_CLIENT_SECRET: 'super-secret-leak-xyz',
          RETENTION_DRY_RUN: 'false',
        }),
      )
      assert.fail('attendu throw')
    } catch (err) {
      assert.doesNotMatch(String(err.message), /super-secret-leak-xyz/)
    }
  })
})

describe('findCurrentBackupByName', () => {
  it('trouve la sauvegarde courante une seule fois et prend l’ID Drive', () => {
    const files = [
      file(CURRENT_ID, CURRENT_NAME),
      file('other', nameAt(2026, 11, 28)),
    ]
    const found = findCurrentBackupByName(files, CURRENT_NAME)
    assert.equal(found.ok, true)
    if (!found.ok) return
    assert.deepEqual(found.current, { id: CURRENT_ID, name: CURRENT_NAME })
  })

  it('signale current_missing si absente', () => {
    const found = findCurrentBackupByName(
      [file('other', nameAt(2026, 11, 28))],
      CURRENT_NAME,
    )
    assert.equal(found.ok, false)
    if (found.ok) return
    assert.equal(found.code, 'current_missing')
  })

  it('signale current_ambiguous si plusieurs homonymes', () => {
    const found = findCurrentBackupByName(
      [
        file('id-a', CURRENT_NAME),
        file('id-b', CURRENT_NAME),
      ],
      CURRENT_NAME,
    )
    assert.equal(found.ok, false)
    if (found.ok) return
    assert.equal(found.code, 'current_ambiguous')
  })

  it('signale current_id_invalid si l’ID est absent ou vide', () => {
    for (const badId of ['', '   ', null, undefined, 42]) {
      const found = findCurrentBackupByName(
        [{ id: badId, name: CURRENT_NAME, parents: [FOLDER] }],
        CURRENT_NAME,
      )
      assert.equal(found.ok, false)
      if (found.ok) return
      assert.equal(found.code, 'current_id_invalid')
    }
  })
})

describe('runDriveInventory', () => {
  it('calcule un plan quand la sauvegarde courante est unique', async () => {
    const logger = memoryLogger()
    const result = await runDriveInventory({
      config: baseConfig(),
      fetchAccessToken: async () => 'atok-test',
      listFiles: listOk([
        file(CURRENT_ID, CURRENT_NAME),
        file('old', nameAt(2024, 1, 1)),
      ], 2),
      now: () => AS_OF,
      logger,
    })
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.dryRun, true)
    assert.equal(result.driveModified, false)
    assert.equal(result.current.id, CURRENT_ID)
    assert.equal(result.currentKept, true)
    assert.equal(result.pageCount, 2)
    assert.ok(result.listedCount >= 2)
    assert.ok(result.keepCount >= 1)
    assert.ok(logger.allText().includes(DRY_RUN_BANNER))
    assert.doesNotMatch(logger.allText(), /csecret-test|rtoken-test|atok-test/)
  })

  it('arrête sans plan si la sauvegarde courante est absente', async () => {
    const result = await runDriveInventory({
      config: baseConfig(),
      fetchAccessToken: async () => 'atok',
      listFiles: listOk([file('other', nameAt(2026, 11, 28))]),
      now: () => AS_OF,
      logger: memoryLogger(),
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, 'current_missing')
    assert.equal(result.driveModified, false)
  })

  it('arrête si la sauvegarde courante est ambiguë', async () => {
    const result = await runDriveInventory({
      config: baseConfig(),
      fetchAccessToken: async () => 'atok',
      listFiles: listOk([
        file('a', CURRENT_NAME),
        file('b', CURRENT_NAME),
      ]),
      now: () => AS_OF,
      logger: memoryLogger(),
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, 'current_ambiguous')
  })

  it('arrête si l’ID Drive de la sauvegarde courante est invalide', async () => {
    const result = await runDriveInventory({
      config: baseConfig(),
      fetchAccessToken: async () => 'atok',
      listFiles: listOk([
        { id: '', name: CURRENT_NAME, parents: [FOLDER] },
      ]),
      now: () => AS_OF,
      logger: memoryLogger(),
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, 'current_id_invalid')
  })

  it('refuse un listing incomplet', async () => {
    const result = await runDriveInventory({
      config: baseConfig(),
      fetchAccessToken: async () => 'atok',
      listFiles: async () => ({
        ok: false,
        error: 'HTTP 500',
        incomplete: true,
      }),
      now: () => AS_OF,
      logger: memoryLogger(),
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.ok(
      result.code === 'list_failed' || result.code === 'list_incomplete',
    )
  })

  it('refuse incomplete:true même si ok:true', async () => {
    const result = await runDriveInventory({
      config: baseConfig(),
      fetchAccessToken: async () => 'atok',
      listFiles: async () => ({
        ok: true,
        files: [file(CURRENT_ID, CURRENT_NAME)],
        incomplete: true,
      }),
      now: () => AS_OF,
      logger: memoryLogger(),
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, 'list_incomplete')
  })

  it('refuse un fichier hors dossier / multi-parent', async () => {
    const result = await runDriveInventory({
      config: baseConfig(),
      fetchAccessToken: async () => 'atok',
      listFiles: listOk([
        file(CURRENT_ID, CURRENT_NAME),
        file('x', nameAt(2026, 11, 28), [FOLDER, 'other']),
      ]),
      now: () => AS_OF,
      logger: memoryLogger(),
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, 'file_outside_folder')
  })

  it('signale un échec OAuth sans fuite de secret', async () => {
    const logger = memoryLogger()
    const result = await runDriveInventory({
      config: baseConfig({
        clientSecret: 'secret-should-not-leak',
        refreshToken: 'refresh-should-not-leak',
      }),
      fetchAccessToken: async () => {
        throw new Error('échec de récupération du jeton OAuth (HTTP 401)')
      },
      listFiles: listOk([file(CURRENT_ID, CURRENT_NAME)]),
      now: () => AS_OF,
      logger,
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, 'oauth_failed')
    assert.doesNotMatch(logger.allText(), /secret-should-not-leak|refresh-should-not-leak/)
  })

  it('refuse dryRun !== true au runtime', async () => {
    const result = await runDriveInventory({
      config: /** @type {any} */ ({ ...baseConfig(), dryRun: false }),
      fetchAccessToken: async () => 'atok',
      listFiles: listOk([file(CURRENT_ID, CURRENT_NAME)]),
      now: () => AS_OF,
      logger: memoryLogger(),
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, 'dry_run_required')
  })
})

describe('garantie lecture seule / anti-mutation', () => {
  it('le source n’importe ni trashDriveFile ni upload et n’a aucun fallback de nom', () => {
    const here = path.dirname(fileURLToPath(import.meta.url))
    const source = fs.readFileSync(
      path.join(here, 'inventoryDriveBackups.js'),
      'utf8',
    )
    assert.doesNotMatch(source, /import\s+.*trashDriveFile/)
    assert.doesNotMatch(source, /\btrashDriveFile\s*\(/)
    assert.doesNotMatch(source, /uploadBackupToDrive/)
    assert.doesNotMatch(source, /method:\s*['"]PATCH['"]/i)
    assert.doesNotMatch(source, /method:\s*['"]DELETE['"]/i)
    assert.doesNotMatch(source, /from\s+['"]dotenv['"]/)
    assert.doesNotMatch(source, /readFileSync\s*\(/)
    assert.doesNotMatch(source, /dotenv\.config/)
    assert.doesNotMatch(source, /DEFAULT_CURRENT_BACKUP_NAME/)
    assert.doesNotMatch(
      source,
      /CURRENT_BACKUP_NAME\)\s*\?\?\s*|nonEmptyString\(env\.CURRENT_BACKUP_NAME\)\s*\?\?/,
    )
    assert.match(
      source,
      /import\s*\{[^}]*listAllDriveFiles[^}]*\}\s*from\s*'\.\/googleDriveBackupClient\.js'/,
    )
    assert.match(
      source,
      /import\s*\{[^}]*fetchGoogleAccessToken[^}]*\}\s*from\s*'\.\/runBackupRetention\.js'/,
    )
    // Import nommé restreint : pas de symbole de mutation depuis le client Drive
    assert.match(
      source,
      /import\s*\{\s*isValidFolderId,\s*listAllDriveFiles,\s*\}\s*from\s*'\.\/googleDriveBackupClient\.js'/,
    )
  })

  it('n’émet aucun appel HTTP autre que ceux injectés (pas de mutation)', async () => {
    /** @type {string[]} */
    const methods = []
    const result = await runDriveInventory({
      config: baseConfig(),
      fetchAccessToken: async () => {
        methods.push('POST-oauth')
        return 'atok'
      },
      listFiles: async () => {
        methods.push('GET-list')
        return {
          ok: true,
          files: [file(CURRENT_ID, CURRENT_NAME)],
          incomplete: false,
          pageCount: 1,
        }
      },
      now: () => AS_OF,
      logger: memoryLogger(),
    })
    assert.equal(result.ok, true)
    assert.deepEqual(methods, ['POST-oauth', 'GET-list'])
    assert.ok(!methods.some((m) => /PATCH|DELETE|upload/i.test(m)))
    if (result.ok) assert.equal(result.driveModified, false)
  })

  it('createCountingListFiles ne fait que GET via fetchPage', async () => {
    /** @type {string[]} */
    const methods = []
    const fakeList = async ({ fetchPage }) => {
      await fetchPage('https://www.googleapis.com/drive/v3/files', {
        method: 'GET',
        headers: { Authorization: 'Bearer atok' },
      })
      return {
        ok: true,
        files: [file(CURRENT_ID, CURRENT_NAME)],
      }
    }
    const counting = createCountingListFiles(
      /** @type {any} */ (fakeList),
      async (_url, init) => {
        methods.push(String(init.method).toUpperCase())
        return {
          status: 200,
          async json() {
            return { files: [] }
          },
        }
      },
    )
    const result = await counting({ token: 'atok', folderId: FOLDER })
    assert.equal(result.ok, true)
    assert.equal(result.pageCount, 1)
    assert.deepEqual(methods, ['GET'])
  })
})

describe('printInventoryReport / main', () => {
  it('affiche le bandeau dry-run et les compteurs sans secrets', () => {
    const logger = memoryLogger()
    printInventoryReport(
      {
        ok: true,
        dryRun: true,
        driveModified: false,
        asOfMs: AS_OF,
        asOfIso: new Date(AS_OF).toISOString(),
        listedCount: 3,
        pageCount: 2,
        eligibleCount: 2,
        ignoredCount: 1,
        keepCount: 1,
        trashCount: 1,
        current: { id: CURRENT_ID, name: CURRENT_NAME },
        currentKept: true,
        plan: {
          toKeep: [{ id: CURRENT_ID, name: CURRENT_NAME, ageDays: 0 }],
          toTrash: [
            {
              id: 'old',
              name: nameAt(2024, 1, 1),
              ageDays: 1000,
              reason: 'age_over_365',
            },
          ],
          ignored: [{ id: 'x', name: 'notes.txt' }],
        },
      },
      logger,
    )
    const text = logger.allText()
    assert.match(text, /Fichiers listés: 3/)
    assert.match(text, /Pages lues: 2/)
    assert.match(text, /Candidats à la corbeille: 1/)
    assert.match(text, /conservée: oui/)
    assert.ok(text.includes(DRY_RUN_BANNER))
    assert.doesNotMatch(text, /Bearer|access_token|client_secret/i)
  })

  it('main échoue proprement si un secret manque (nom seul)', async () => {
    const logger = memoryLogger()
    let code = -1
    await main({
      env: baseEnv({ GDRIVE_CLIENT_SECRET: '' }),
      logger,
      exit: (c) => {
        code = c
      },
      fetchAccessToken: async () => {
        throw new Error('ne doit pas être appelé')
      },
      listFiles: async () => {
        throw new Error('ne doit pas être appelé')
      },
    })
    assert.equal(code, 1)
    assert.match(logger.allText(), /GDRIVE_CLIENT_SECRET/)
    assert.doesNotMatch(logger.allText(), /csecret-test/)
  })

  it('main enchaîne token mock + list mock jusqu’au succès', async () => {
    const logger = memoryLogger()
    let code = -1
    const result = await main({
      env: baseEnv(),
      logger,
      exit: (c) => {
        code = c
      },
      fetchAccessToken: async () => 'atok',
      listFiles: listOk([
        file(CURRENT_ID, CURRENT_NAME),
        file('keep2', nameAt(2026, 11, 20)),
      ], 1),
      now: () => AS_OF,
    })
    assert.equal(code, 0)
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.driveModified, false)
    assert.equal(result.current.id, CURRENT_ID)
  })

  it('main échoue si CURRENT_BACKUP_NAME est absent', async () => {
    const logger = memoryLogger()
    let code = -1
    const env = baseEnv()
    delete env.CURRENT_BACKUP_NAME
    await main({
      env,
      logger,
      exit: (c) => {
        code = c
      },
      fetchAccessToken: async () => {
        throw new Error('ne doit pas être appelé')
      },
      listFiles: async () => {
        throw new Error('ne doit pas être appelé')
      },
    })
    assert.equal(code, 1)
    assert.match(logger.allText(), /CURRENT_BACKUP_NAME/)
  })
})

describe('workflow inventaire — CURRENT_BACKUP_NAME explicite', () => {
  const yamlPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    '.github',
    'workflows',
    'inventory-drive-backups-temp.yml',
  )
  const yaml = fs.readFileSync(yamlPath, 'utf8')

  it('exige un input workflow_dispatch current_backup_name', () => {
    assert.match(yaml, /workflow_dispatch:/)
    assert.match(yaml, /current_backup_name:/)
    assert.match(yaml, /required:\s*true/)
  })

  it('valide le format du nom avant l’inventaire', () => {
    assert.match(yaml, /Validate current_backup_name input/)
    assert.match(
      yaml,
      /backup_expiry_\[0-9\]\{4\}-\[0-9\]\{2\}-\[0-9\]\{2\}_\[0-9\]\{2\}-\[0-9\]\{2\}\\\.sql\\\.gz/,
    )
    const validateIdx = yaml.indexOf('Validate current_backup_name input')
    const inventoryIdx = yaml.indexOf('Inventory Drive backups (dry-run read-only)')
    assert.ok(validateIdx > 0 && inventoryIdx > validateIdx)
  })

  it('transmet CURRENT_BACKUP_NAME et jamais CURRENT_BACKUP_ID', () => {
    assert.match(
      yaml,
      /CURRENT_BACKUP_NAME:\s*\$\{\{\s*inputs\.current_backup_name\s*\}\}/,
    )
    assert.doesNotMatch(yaml, /CURRENT_BACKUP_ID\s*:/)
    assert.match(yaml, /RETENTION_DRY_RUN:\s*"true"/)
  })
})
