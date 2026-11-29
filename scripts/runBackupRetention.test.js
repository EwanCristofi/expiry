/**
 * Tests de l'orchestration dry-run (Audit 11-E — étape C + corrections 11-C-02/03).
 * Aucun réseau réel : listFiles / fetch toujours mockés.
 */
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ABSOLUTE_MAX_TRASH_PER_RUN,
  DEFAULT_MAX_TRASH_PER_RUN,
  OAUTH_TOKEN_URL,
  RetentionConfigError,
  assertAllFilesInFolder,
  fetchGoogleAccessToken,
  findCurrentBackup,
  isRetentionAsOfAllowed,
  loadRetentionConfig,
  main,
  printRetentionReport,
  runBackupRetention,
  validateAccessToken,
} from './runBackupRetention.js'

const AS_OF = Date.UTC(2026, 10, 29, 12, 0, 0)
const FOLDER = 'folder-retention-test'
const TOKEN = 'test-access-token-not-a-secret-for-prod'

/** NODE_ENV=test requis pour asOfMs / RETENTION_AS_OF dans les appels programmatiques. */
const PREV_NODE_ENV = process.env.NODE_ENV
before(() => {
  process.env.NODE_ENV = 'test'
})
after(() => {
  if (PREV_NODE_ENV === undefined) delete process.env.NODE_ENV
  else process.env.NODE_ENV = PREV_NODE_ENV
})

function nameAt(y, m, d, hh = 3, mm = 0) {
  const Y = String(y).padStart(4, '0')
  const M = String(m).padStart(2, '0')
  const D = String(d).padStart(2, '0')
  const H = String(hh).padStart(2, '0')
  const Min = String(mm).padStart(2, '0')
  return `backup_expiry_${Y}-${M}-${D}_${H}-${Min}.sql.gz`
}

function file(id, y, m, d, hh = 3, mm = 0, parents = [FOLDER]) {
  return { id, name: nameAt(y, m, d, hh, mm), parents: [...parents] }
}

function baseEnv(overrides = {}) {
  return {
    GDRIVE_FOLDER_ID: FOLDER,
    RETENTION_DRY_RUN: 'true',
    CURRENT_BACKUP_ID: 'current',
    CURRENT_BACKUP_NAME: nameAt(2026, 11, 29),
    ...overrides,
  }
}

function baseConfig(overrides = {}) {
  return {
    folderId: FOLDER,
    dryRun: /** @type {true} */ (true),
    maxTrashPerRun: DEFAULT_MAX_TRASH_PER_RUN,
    asOfMs: AS_OF,
    currentBackupId: 'current',
    currentBackupName: nameAt(2026, 11, 29),
    token: TOKEN,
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
  }
}

function listOk(files) {
  return async () => ({ ok: true, files, incomplete: false })
}

describe('loadRetentionConfig — R1 RETENTION_AS_OF', () => {
  it('refuse RETENTION_AS_OF hors mode test', () => {
    assert.equal(isRetentionAsOfAllowed({ NODE_ENV: 'production' }), false)
    assert.equal(isRetentionAsOfAllowed({ NODE_ENV: 'development' }), false)
    assert.equal(
      isRetentionAsOfAllowed({
        NODE_ENV: 'production',
        ALLOW_RETENTION_AS_OF: 'true',
      }),
      false,
    )
    assert.throws(
      () =>
        loadRetentionConfig(
          baseEnv({
            NODE_ENV: 'production',
            RETENTION_AS_OF: '2026-11-29T12:00:00.000Z',
          }),
        ),
      (err) =>
        err instanceof RetentionConfigError && err.code === 'as_of_forbidden',
    )
  })

  it('refuse ALLOW_RETENTION_AS_OF comme contournement', () => {
    assert.throws(
      () =>
        loadRetentionConfig(
          baseEnv({
            NODE_ENV: 'production',
            ALLOW_RETENTION_AS_OF: 'true',
            RETENTION_AS_OF: String(AS_OF),
          }),
        ),
      (err) =>
        err instanceof RetentionConfigError && err.code === 'as_of_forbidden',
    )
  })

  it('accepte RETENTION_AS_OF uniquement si NODE_ENV=test', () => {
    const config = loadRetentionConfig(
      baseEnv({
        NODE_ENV: 'test',
        RETENTION_AS_OF: '2026-11-29T12:00:00.000Z',
      }),
    )
    assert.equal(config.asOfMs, AS_OF)
  })
})

describe('loadRetentionConfig — D2 identité + D3 plafond', () => {
  it('accepte une configuration valide', () => {
    const config = loadRetentionConfig(baseEnv())
    assert.equal(config.folderId, FOLDER)
    assert.equal(config.dryRun, true)
    assert.equal(config.maxTrashPerRun, DEFAULT_MAX_TRASH_PER_RUN)
    assert.equal(config.currentBackupId, 'current')
    assert.equal(config.asOfMs, null)
  })

  it('exige ID et nom simultanément', () => {
    assert.throws(
      () =>
        loadRetentionConfig(
          baseEnv({ CURRENT_BACKUP_ID: '', CURRENT_BACKUP_NAME: nameAt(2026, 11, 29) }),
        ),
      (err) =>
        err instanceof RetentionConfigError &&
        err.code === 'current_identity_missing',
    )
    assert.throws(
      () =>
        loadRetentionConfig(
          baseEnv({ CURRENT_BACKUP_ID: 'current', CURRENT_BACKUP_NAME: '' }),
        ),
      (err) =>
        err instanceof RetentionConfigError &&
        err.code === 'current_identity_missing',
    )
  })

  it('refuse un nom de backup invalide avant listing', () => {
    assert.throws(
      () =>
        loadRetentionConfig(
          baseEnv({ CURRENT_BACKUP_NAME: 'not-a-backup.txt' }),
        ),
      (err) =>
        err instanceof RetentionConfigError && err.code === 'current_invalid',
    )
  })

  it('parse les bornes du plafond 1 / 50 / 500 et refuse 501', () => {
    assert.equal(
      loadRetentionConfig(baseEnv({ RETENTION_MAX_TRASH_PER_RUN: '1' }))
        .maxTrashPerRun,
      1,
    )
    assert.equal(
      loadRetentionConfig(baseEnv({ RETENTION_MAX_TRASH_PER_RUN: '50' }))
        .maxTrashPerRun,
      50,
    )
    assert.equal(
      loadRetentionConfig(baseEnv({ RETENTION_MAX_TRASH_PER_RUN: '500' }))
        .maxTrashPerRun,
      ABSOLUTE_MAX_TRASH_PER_RUN,
    )
    assert.throws(
      () =>
        loadRetentionConfig(baseEnv({ RETENTION_MAX_TRASH_PER_RUN: '501' })),
      (err) =>
        err instanceof RetentionConfigError && err.code === 'max_trash_invalid',
    )
    assert.throws(
      () =>
        loadRetentionConfig(baseEnv({ RETENTION_MAX_TRASH_PER_RUN: '0' })),
      /RETENTION_MAX_TRASH_PER_RUN/,
    )
    assert.throws(
      () =>
        loadRetentionConfig(baseEnv({ RETENTION_MAX_TRASH_PER_RUN: '1.5' })),
      /RETENTION_MAX_TRASH_PER_RUN/,
    )
    assert.throws(
      () =>
        loadRetentionConfig(baseEnv({ RETENTION_MAX_TRASH_PER_RUN: 'abc' })),
      /RETENTION_MAX_TRASH_PER_RUN/,
    )
  })

  it('exige les secrets OAuth seulement si requireOAuth', () => {
    assert.doesNotThrow(() => loadRetentionConfig(baseEnv()))
    assert.throws(
      () => loadRetentionConfig(baseEnv(), { requireOAuth: true }),
      (err) =>
        err instanceof RetentionConfigError &&
        err.code === 'oauth_credentials_missing',
    )
  })

  it('refuse RETENTION_DRY_RUN différent de true', () => {
    for (const value of ['false', 'FALSE', '1', 'yes', '', undefined]) {
      assert.throws(
        () =>
          loadRetentionConfig(
            baseEnv({ RETENTION_DRY_RUN: /** @type {any} */ (value) }),
          ),
        (err) =>
          err instanceof RetentionConfigError &&
          err.code === 'dry_run_required',
      )
    }
  })

  it('refuse une configuration invalide sans exposer de secrets', () => {
    try {
      loadRetentionConfig(
        baseEnv({
          GDRIVE_CLIENT_SECRET: 'super-secret-value-xyz',
          RETENTION_DRY_RUN: 'false',
        }),
      )
      assert.fail('attendu throw')
    } catch (err) {
      assert.ok(err instanceof RetentionConfigError)
      assert.doesNotMatch(String(err.message), /super-secret-value-xyz/)
    }
  })
})

describe('validateAccessToken / fetchGoogleAccessToken — D5', () => {
  it('valide les formes de access_token', () => {
    assert.equal(validateAccessToken(null), null)
    assert.equal(validateAccessToken(undefined), null)
    assert.equal(validateAccessToken(''), null)
    assert.equal(validateAccessToken('   '), null)
    assert.equal(validateAccessToken(42), null)
    assert.equal(validateAccessToken('atok'), 'atok')
    assert.equal(validateAccessToken('  atok  '), 'atok')
  })

  it('récupère un access token via fetch injecté', async () => {
    /** @type {Array<{ url: string, init: RequestInit }>} */
    const calls = []
    const fetchImpl = async (url, init) => {
      calls.push({ url: String(url), init })
      return {
        status: 200,
        async json() {
          return { access_token: 'atok', expires_in: 3600 }
        },
      }
    }
    const token = await fetchGoogleAccessToken({
      clientId: 'cid',
      clientSecret: 'csecret',
      refreshToken: 'rtoken',
      fetchImpl: /** @type {any} */ (fetchImpl),
    })
    assert.equal(token, 'atok')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, OAUTH_TOKEN_URL)
  })

  it('refuse null / undefined / vide / espaces dans la réponse OAuth', async () => {
    for (const access_token of [null, undefined, '', '   ']) {
      const fetchImpl = async () => ({
        status: 200,
        async json() {
          return { access_token }
        },
      })
      await assert.rejects(
        () =>
          fetchGoogleAccessToken({
            clientId: 'cid',
            clientSecret: 'csecret',
            refreshToken: 'rtoken',
            fetchImpl: /** @type {any} */ (fetchImpl),
          }),
        /jeton absent/,
      )
    }
  })

  it('refuse sans exposer les secrets en cas d’échec HTTP', async () => {
    const fetchImpl = async () => ({
      status: 401,
      async json() {
        return { error: 'invalid_client', error_description: 'csecret-leaked' }
      },
    })
    await assert.rejects(
      () =>
        fetchGoogleAccessToken({
          clientId: 'cid',
          clientSecret: 'csecret-leaked',
          refreshToken: 'rtoken-leaked',
          fetchImpl: /** @type {any} */ (fetchImpl),
        }),
      (err) => {
        assert.ok(err instanceof Error)
        assert.doesNotMatch(err.message, /csecret-leaked|rtoken-leaked/)
        return /HTTP 401/.test(err.message)
      },
    )
  })
})

describe('findCurrentBackup — D2', () => {
  it('accepte une association ID/nom unique', () => {
    const files = [file('current', 2026, 11, 29), file('other', 2026, 11, 28)]
    const found = findCurrentBackup(files, baseConfig())
    assert.equal(found.ok, true)
    if (!found.ok) return
    assert.equal(found.current.id, 'current')
  })

  it('signale current_missing', () => {
    const found = findCurrentBackup([file('other', 2026, 11, 28)], baseConfig())
    assert.equal(found.ok, false)
    if (found.ok) return
    assert.equal(found.code, 'current_missing')
  })

  it('signale current_name_mismatch', () => {
    const files = [
      { id: 'current', name: nameAt(2026, 11, 28), parents: [FOLDER] },
    ]
    const found = findCurrentBackup(files, baseConfig())
    assert.equal(found.ok, false)
    if (found.ok) return
    assert.equal(found.code, 'current_name_mismatch')
  })

  it('signale current_ambiguous sur homonymes', () => {
    const name = nameAt(2026, 11, 29)
    const files = [
      { id: 'current', name, parents: [FOLDER] },
      { id: 'other', name, parents: [FOLDER] },
    ]
    const found = findCurrentBackup(files, baseConfig())
    assert.equal(found.ok, false)
    if (found.ok) return
    assert.equal(found.code, 'current_ambiguous')
  })

  it('signale current_ambiguous sur id dupliqué', () => {
    const files = [
      file('current', 2026, 11, 29),
      { id: 'current', name: nameAt(2026, 11, 29), parents: [FOLDER] },
    ]
    const found = findCurrentBackup(files, baseConfig())
    assert.equal(found.ok, false)
    if (found.ok) return
    assert.equal(found.code, 'current_ambiguous')
  })
})

describe('assertAllFilesInFolder — R3 parent unique', () => {
  it('accepte parents = [folderId] exactement', () => {
    assert.equal(
      assertAllFilesInFolder([file('a', 2026, 11, 29)], FOLDER).ok,
      true,
    )
  })

  it('refuse un parent incorrect', () => {
    const result = assertAllFilesInFolder(
      [file('a', 2026, 11, 29, 3, 0, ['other-folder'])],
      FOLDER,
    )
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, 'file_outside_folder')
  })

  it('refuse un parent absent', () => {
    const result = assertAllFilesInFolder(
      [{ id: 'a', name: nameAt(2026, 11, 29) }],
      FOLDER,
    )
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, 'file_outside_folder')
  })

  it('refuse un tableau parents vide', () => {
    const result = assertAllFilesInFolder(
      [{ id: 'a', name: nameAt(2026, 11, 29), parents: [] }],
      FOLDER,
    )
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, 'file_outside_folder')
  })

  it('refuse plusieurs parents même si folderId est inclus', () => {
    const result = assertAllFilesInFolder(
      [file('a', 2026, 11, 29, 3, 0, [FOLDER, 'other-folder'])],
      FOLDER,
    )
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, 'file_outside_folder')
  })

  it('refuse parents non-tableau', () => {
    const result = assertAllFilesInFolder(
      [{ id: 'a', name: nameAt(2026, 11, 29), parents: /** @type {any} */ ('x') }],
      FOLDER,
    )
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, 'file_outside_folder')
  })
})

describe('runBackupRetention', () => {
  it('calcule et affiche un plan pour une liste complète valide', async () => {
    const logger = memoryLogger()
    const files = [
      file('current', 2026, 11, 29),
      file('old', 2025, 1, 1),
      { id: 'noise', name: 'readme.txt', parents: [FOLDER] },
    ]
    const result = await runBackupRetention({
      config: baseConfig(),
      listFiles: listOk(files),
      now: () => AS_OF,
      logger,
    })

    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.dryRun, true)
    assert.equal(result.driveModified, false)
    assert.equal(result.listedCount, 3)
    assert.equal(result.keepCount, 1)
    assert.equal(result.trashCount, 1)
    assert.equal(result.ignoredCount, 1)
    assert.match(logger.infos.join('\n'), /Aucune modification Google Drive effectuée/)
  })

  it('refuse une liste vide', async () => {
    const result = await runBackupRetention({
      config: baseConfig(),
      listFiles: listOk([]),
      now: () => AS_OF,
      logger: memoryLogger(),
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, 'list_empty')
  })

  it('refuse ok:false', async () => {
    const result = await runBackupRetention({
      config: baseConfig(),
      listFiles: async () => ({ ok: false, error: 'HTTP 403', incomplete: true }),
      now: () => AS_OF,
      logger: memoryLogger(),
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, 'list_failed')
  })

  it('refuse incomplete:true', async () => {
    const result = await runBackupRetention({
      config: baseConfig(),
      listFiles: async () => ({
        ok: true,
        files: [file('current', 2026, 11, 29)],
        incomplete: true,
      }),
      now: () => AS_OF,
      logger: memoryLogger(),
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, 'list_incomplete')
  })

  it('propage une erreur réseau de listFiles', async () => {
    await assert.rejects(
      () =>
        runBackupRetention({
          config: baseConfig(),
          listFiles: async () => {
            throw new Error('socket hang up')
          },
          now: () => AS_OF,
          logger: memoryLogger(),
        }),
      /socket hang up/,
    )
  })

  it('refuse si la sauvegarde du run courant est absente', async () => {
    const result = await runBackupRetention({
      config: baseConfig(),
      listFiles: listOk([file('other', 2026, 11, 28)]),
      now: () => AS_OF,
      logger: memoryLogger(),
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, 'current_missing')
  })

  it('refuse un fichier hors dossier (D6)', async () => {
    const result = await runBackupRetention({
      config: baseConfig(),
      listFiles: listOk([
        file('current', 2026, 11, 29),
        file('intruder', 2026, 11, 28, 3, 0, ['other-folder']),
      ]),
      now: () => AS_OF,
      logger: memoryLogger(),
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, 'file_outside_folder')
  })

  it('refuse un parent absent sur un fichier listé (D6)', async () => {
    const result = await runBackupRetention({
      config: baseConfig(),
      listFiles: listOk([
        { id: 'current', name: nameAt(2026, 11, 29) },
      ]),
      now: () => AS_OF,
      logger: memoryLogger(),
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, 'file_outside_folder')
  })

  it('détecte un id courant dupliqué avant le moteur', async () => {
    const result = await runBackupRetention({
      config: baseConfig(),
      listFiles: async () => ({
        ok: true,
        files: [
          file('current', 2026, 11, 29),
          { id: 'current', name: nameAt(2026, 11, 28), parents: [FOLDER] },
        ],
        incomplete: false,
      }),
      now: () => AS_OF,
      logger: memoryLogger(),
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, 'current_ambiguous')
  })

  it('signale une erreur du moteur sur ids éligibles dupliqués hors courant', async () => {
    const result = await runBackupRetention({
      config: baseConfig(),
      listFiles: listOk([
        file('current', 2026, 11, 29),
        file('dup', 2026, 11, 28),
        { id: 'dup', name: nameAt(2026, 11, 27), parents: [FOLDER] },
      ]),
      now: () => AS_OF,
      logger: memoryLogger(),
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, 'engine_error')
  })

  it('signale un run courant non éligible (ignored)', async () => {
    // Nom config valide mais fichier Drive avec même id et nom futur → ignored
    // Pour ignorer : on pointe current vers un fichier au nom invalide — refusé en config.
    // Utiliser un fichier présent avec nom valide mais age négatif (futur vs asOf).
    const futureName = nameAt(2027, 1, 1)
    const result = await runBackupRetention({
      config: baseConfig({
        currentBackupId: 'future',
        currentBackupName: futureName,
      }),
      listFiles: listOk([
        { id: 'future', name: futureName, parents: [FOLDER] },
        file('other', 2026, 11, 29),
      ]),
      now: () => AS_OF,
      logger: memoryLogger(),
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, 'current_not_eligible')
  })

  it('signale un invariant violé', async () => {
    const result = await runBackupRetention({
      config: baseConfig(),
      listFiles: listOk([file('current', 2026, 11, 29)]),
      now: () => AS_OF,
      logger: memoryLogger(),
      assertInvariants: () => {
        throw new Error('assertSafetyInvariants: fichier courant absent de toKeep')
      },
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, 'invariant_violated')
  })

  it('refuse si le maximum de candidats est dépassé', async () => {
    const files = [file('current', 2026, 11, 29)]
    for (let i = 0; i < 3; i += 1) {
      files.push(file(`old-${i}`, 2024, 1, 1 + i))
    }
    const result = await runBackupRetention({
      config: baseConfig({ maxTrashPerRun: 2 }),
      listFiles: listOk(files),
      now: () => AS_OF,
      logger: memoryLogger(),
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, 'max_trash_exceeded')
  })

  it('refuse dryRun !== true au runtime', async () => {
    const result = await runBackupRetention({
      config: baseConfig({ dryRun: /** @type {any} */ (false) }),
      listFiles: listOk([file('current', 2026, 11, 29)]),
      now: () => AS_OF,
      logger: memoryLogger(),
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, 'dry_run_required')
  })

  it('injecte now et logger', async () => {
    const logger = memoryLogger()
    let nowCalls = 0
    const fixed = Date.UTC(2026, 10, 29, 18, 0, 0)
    const result = await runBackupRetention({
      config: baseConfig({ asOfMs: null }),
      listFiles: listOk([file('current', 2026, 11, 29)]),
      now: () => {
        nowCalls += 1
        return fixed
      },
      logger,
    })
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(nowCalls, 1)
    assert.equal(result.asOfMs, fixed)
    assert.ok(logger.infos.length > 0)
  })

  it('force la conservation du run courant même s’il serait trashé', async () => {
    const result = await runBackupRetention({
      config: baseConfig({
        currentBackupId: 'ancient',
        currentBackupName: nameAt(2024, 1, 1),
      }),
      listFiles: listOk([
        file('ancient', 2024, 1, 1),
        file('recent', 2026, 11, 29),
      ]),
      now: () => AS_OF,
      logger: memoryLogger(),
    })
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.ok(result.plan.toKeep.some((f) => f.id === 'ancient'))
    assert.ok(!result.plan.toTrash.some((f) => f.id === 'ancient'))
  })

  it('refuse asOfMs injecté hors NODE_ENV=test (R1)', async () => {
    const prev = process.env.NODE_ENV
    process.env.NODE_ENV = 'production'
    try {
      const result = await runBackupRetention({
        config: baseConfig({ asOfMs: AS_OF }),
        listFiles: listOk([file('current', 2026, 11, 29)]),
        now: () => AS_OF,
        logger: memoryLogger(),
      })
      assert.equal(result.ok, false)
      if (result.ok) return
      assert.equal(result.code, 'as_of_forbidden')
    } finally {
      process.env.NODE_ENV = prev
    }
  })

  it('autorise asOfMs injecté seulement si NODE_ENV=test (R1)', async () => {
    assert.equal(process.env.NODE_ENV, 'test')
    const result = await runBackupRetention({
      config: baseConfig({ asOfMs: AS_OF }),
      listFiles: listOk([file('current', 2026, 11, 29)]),
      now: () => Date.UTC(2099, 0, 1),
      logger: memoryLogger(),
    })
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.asOfMs, AS_OF)
  })

  it('accepte asOfMs null hors test via now() (R1)', async () => {
    const prev = process.env.NODE_ENV
    process.env.NODE_ENV = 'production'
    try {
      const fixed = Date.UTC(2026, 10, 29, 15, 0, 0)
      const result = await runBackupRetention({
        config: baseConfig({ asOfMs: null }),
        listFiles: listOk([file('current', 2026, 11, 29)]),
        now: () => fixed,
        logger: memoryLogger(),
      })
      assert.equal(result.ok, true)
      if (!result.ok) return
      assert.equal(result.asOfMs, fixed)
    } finally {
      process.env.NODE_ENV = prev
    }
  })

  it('refuse les tokens injectés invalides sans les journaliser (R2)', async () => {
    for (const bad of [null, undefined, '', '   ']) {
      const logger = memoryLogger()
      const result = await runBackupRetention({
        config: baseConfig({ token: /** @type {any} */ (bad) }),
        listFiles: async () => {
          throw new Error('listFiles ne doit pas être appelé')
        },
        now: () => AS_OF,
        logger,
      })
      assert.equal(result.ok, false)
      if (result.ok) return
      assert.equal(result.code, 'token_missing')
      const joined = [...logger.infos, ...logger.errors, result.error].join('\n')
      assert.doesNotMatch(joined, /listFiles ne doit pas/)
      if (typeof bad === 'string' && bad.trim() === '' && bad.length > 0) {
        // espaces : ne pas echo le token
        assert.doesNotMatch(joined, / {3}/)
      }
    }
  })

  it('accepte un token injecté valide (R2)', async () => {
    const result = await runBackupRetention({
      config: baseConfig({ token: `  ${TOKEN}  ` }),
      listFiles: listOk([file('current', 2026, 11, 29)]),
      now: () => AS_OF,
      logger: memoryLogger(),
    })
    assert.equal(result.ok, true)
  })

  it('refuse un fichier à plusieurs parents (R3)', async () => {
    const result = await runBackupRetention({
      config: baseConfig(),
      listFiles: listOk([
        file('current', 2026, 11, 29, 3, 0, [FOLDER, 'extra']),
      ]),
      now: () => AS_OF,
      logger: memoryLogger(),
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, 'file_outside_folder')
  })
})

describe('preuve absence d’API destructive', () => {
  it('le source C n’importe ni n’appelle aucune API destructive', () => {
    const here = path.dirname(fileURLToPath(import.meta.url))
    const source = fs.readFileSync(
      path.join(here, 'runBackupRetention.js'),
      'utf8',
    )
    assert.doesNotMatch(source, /trashDriveFile/)
    assert.doesNotMatch(source, /files\.delete/i)
    assert.doesNotMatch(source, /method:\s*['"]DELETE['"]/i)
    assert.doesNotMatch(source, /method:\s*['"]PATCH['"]/i)
    assert.doesNotMatch(source, /from\s+['"]dotenv['"]/)
    assert.doesNotMatch(source, /readFileSync\s*\(/)
    assert.doesNotMatch(source, /@neondatabase/)
    assert.doesNotMatch(source, /ALLOW_RETENTION_AS_OF/)
    assert.match(
      source,
      /import\s*\{\s*isValidFolderId,\s*listAllDriveFiles\s*\}\s*from\s*'\.\/googleDriveBackupClient\.js'/,
    )
  })

  it('runBackupRetention n’émet aucun appel HTTP destructif via listFiles', async () => {
    /** @type {Array<{ token: string, folderId: string, method?: string }>} */
    const calls = []
    const result = await runBackupRetention({
      config: baseConfig(),
      listFiles: async (opts) => {
        calls.push({ ...opts, method: 'GET' })
        assert.equal(Object.hasOwn(opts, 'method'), false)
        return {
          ok: true,
          files: [file('current', 2026, 11, 29)],
          incomplete: false,
        }
      },
      now: () => AS_OF,
      logger: memoryLogger(),
    })
    assert.equal(result.ok, true)
    assert.equal(calls.length, 1)
    assert.equal(result.driveModified, false)
  })
})

describe('printRetentionReport / main', () => {
  it('printRetentionReport rappelle le dry-run', () => {
    const logger = memoryLogger()
    printRetentionReport(
      {
        ok: true,
        dryRun: true,
        asOfMs: AS_OF,
        asOfIso: new Date(AS_OF).toISOString(),
        listedCount: 1,
        keepCount: 1,
        trashCount: 0,
        ignoredCount: 0,
        current: { id: 'current', name: nameAt(2026, 11, 29) },
        plan: { toKeep: [], toTrash: [], ignored: [] },
        driveModified: false,
      },
      logger,
    )
    assert.match(logger.infos.join('\n'), /Aucune modification Google Drive/)
  })

  it('main échoue proprement sans OAuth et sans réseau', async () => {
    const logger = memoryLogger()
    /** @type {number[]} */
    const exits = []
    await main({
      env: baseEnv(),
      logger,
      exit: (code) => {
        exits.push(code)
      },
      listFiles: async () => {
        throw new Error('réseau interdit dans ce test')
      },
      fetchAccessToken: async () => {
        throw new Error('réseau interdit dans ce test')
      },
    })
    assert.deepEqual(exits, [1])
    assert.doesNotMatch(logger.errors.join('\n'), /réseau interdit/)
  })

  it('main refuse RETENTION_AS_OF en prod (R1)', async () => {
    const logger = memoryLogger()
    /** @type {number[]} */
    const exits = []
    await main({
      env: baseEnv({
        NODE_ENV: 'production',
        RETENTION_AS_OF: String(AS_OF),
        GDRIVE_CLIENT_ID: 'cid',
        GDRIVE_CLIENT_SECRET: 'csecret',
        GDRIVE_REFRESH_TOKEN: 'rtoken',
      }),
      logger,
      exit: (code) => {
        exits.push(code)
      },
      fetchAccessToken: async () => TOKEN,
      listFiles: listOk([file('current', 2026, 11, 29)]),
    })
    assert.deepEqual(exits, [1])
    assert.match(logger.errors.join('\n'), /RETENTION_AS_OF/)
  })

  it('main refuse ALLOW_RETENTION_AS_OF comme contournement (R1)', async () => {
    const logger = memoryLogger()
    /** @type {number[]} */
    const exits = []
    await main({
      env: baseEnv({
        NODE_ENV: 'production',
        ALLOW_RETENTION_AS_OF: 'true',
        RETENTION_AS_OF: String(AS_OF),
        GDRIVE_CLIENT_ID: 'cid',
        GDRIVE_CLIENT_SECRET: 'csecret',
        GDRIVE_REFRESH_TOKEN: 'rtoken',
      }),
      logger,
      exit: (code) => {
        exits.push(code)
      },
      fetchAccessToken: async () => TOKEN,
      listFiles: listOk([file('current', 2026, 11, 29)]),
    })
    assert.deepEqual(exits, [1])
    assert.match(logger.errors.join('\n'), /RETENTION_AS_OF|réservé aux tests/)
  })

  it('main enchaîne token mock + listFiles mock jusqu’au succès', async () => {
    const logger = memoryLogger()
    /** @type {number[]} */
    const exits = []
    let tokenFetched = false
    await main({
      env: baseEnv({
        NODE_ENV: 'test',
        GDRIVE_CLIENT_ID: 'cid',
        GDRIVE_CLIENT_SECRET: 'csecret',
        GDRIVE_REFRESH_TOKEN: 'rtoken',
        RETENTION_AS_OF: String(AS_OF),
      }),
      logger,
      exit: (code) => {
        exits.push(code)
      },
      fetchAccessToken: async () => {
        tokenFetched = true
        return TOKEN
      },
      listFiles: listOk([file('current', 2026, 11, 29)]),
      now: () => AS_OF,
    })
    assert.equal(tokenFetched, true)
    assert.deepEqual(exits, [0])
    assert.match(logger.infos.join('\n'), /DRY-RUN/)
  })
})
