/**
 * Tests orchestrateur applyBackupRetention (F-02-B / F-02-B-R).
 * Aucun réseau réel : OAuth / list / get / trash toujours mockés.
 */
import assert from 'node:assert/strict'
import { describe, it, before, after } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ApplyRetentionConfigError,
  MAX_TRASH_PER_RUN,
  applyBackupRetention,
  loadApplyRetentionConfig,
  main,
  printApplyReport,
} from './applyBackupRetention.js'

/** NODE_ENV=test requis pour asOfMs injecté (même contrat que runBackupRetention). */
const PREV_NODE_ENV = process.env.NODE_ENV
before(() => {
  process.env.NODE_ENV = 'test'
})
after(() => {
  if (PREV_NODE_ENV === undefined) delete process.env.NODE_ENV
  else process.env.NODE_ENV = PREV_NODE_ENV
})

const FOLDER = 'folder-apply-test'
/** Référence UTC fixe pour des âges déterministes. */
const AS_OF = Date.UTC(2026, 10, 29, 20, 0, 0)
const CURRENT_NAME = 'backup_expiry_2026-11-29_19-44.sql.gz'
const CURRENT_ID = 'drive-id-current'

function nameAt(y, m, d, hh = 3, mm = 0) {
  const Y = String(y).padStart(4, '0')
  const M = String(m).padStart(2, '0')
  const D = String(d).padStart(2, '0')
  const H = String(hh).padStart(2, '0')
  const Min = String(mm).padStart(2, '0')
  return `backup_expiry_${Y}-${M}-${D}_${H}-${Min}.sql.gz`
}

function file(id, name, parents = [FOLDER]) {
  return { id, name, parents: [...parents], trashed: false }
}

function baseEnv(overrides = {}) {
  /** @type {Record<string, string | undefined>} */
  const env = {
    GDRIVE_CLIENT_ID: 'cid-test',
    GDRIVE_CLIENT_SECRET: 'csecret-test-not-for-prod',
    GDRIVE_REFRESH_TOKEN: 'rtoken-test-not-for-prod',
    GDRIVE_FOLDER_ID: FOLDER,
    RETENTION_DRY_RUN: 'false',
    RETENTION_APPLY: 'CONFIRM_TRASH',
    CURRENT_BACKUP_NAME: CURRENT_NAME,
    NODE_ENV: 'test',
    RETENTION_AS_OF: String(AS_OF),
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) {
      delete env[k]
    } else {
      env[k] = v
    }
  }
  return env
}

/** Config autorisée — uniquement via loadApplyRetentionConfig (gates + WeakSet). */
function authorizedConfig(envOverrides = {}) {
  return loadApplyRetentionConfig(baseEnv(envOverrides))
}

/** Objet config construit à la main — non autorisé. */
function forgedConfig(overrides = {}) {
  return {
    folderId: FOLDER,
    currentBackupName: CURRENT_NAME,
    clientId: 'cid-test',
    clientSecret: 'csecret-test-not-for-prod',
    refreshToken: 'rtoken-test-not-for-prod',
    asOfMs: AS_OF,
    applyConfirmed: true,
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

function mockToken() {
  return async () => 'access-token-test'
}

/**
 * Listing minimal : courant récent + N vieux trash_candidate (>365j).
 * @param {number} trashCount
 */
function listingWithTrashCandidates(trashCount) {
  const files = [file(CURRENT_ID, CURRENT_NAME)]
  for (let i = 0; i < trashCount; i += 1) {
    // 2024-01 → âge > 365 jours vs AS_OF 2026-11-29
    const day = (i % 28) + 1
    const month = (i % 12) + 1
    files.push(
      file(
        `old-${i}`,
        nameAt(2024, month, day, 3, i % 60),
      ),
    )
  }
  return files
}

function listOk(files) {
  return async () => ({ ok: true, files })
}

function getMetaOk(filesById) {
  return async ({ fileId }) => {
    const f = filesById.get(fileId)
    if (!f) {
      return { ok: false, error: 'HTTP 404', status: 404 }
    }
    return {
      ok: true,
      file: {
        id: f.id,
        name: f.name,
        parents: [...(f.parents ?? [FOLDER])],
        trashed: f.trashed === true ? true : false,
      },
    }
  }
}

describe('MAX_TRASH_PER_RUN', () => {
  it('est fixé à 50', () => {
    assert.equal(MAX_TRASH_PER_RUN, 50)
  })
})

describe('loadApplyRetentionConfig — double activation', () => {
  it('accepte la double activation exacte', () => {
    const config = loadApplyRetentionConfig(baseEnv())
    assert.equal(config.folderId, FOLDER)
    assert.equal(config.currentBackupName, CURRENT_NAME)
  })

  it('refuse double activation absente', () => {
    const env = baseEnv({
      RETENTION_DRY_RUN: undefined,
      RETENTION_APPLY: undefined,
    })
    assert.throws(
      () => loadApplyRetentionConfig(env),
      (err) =>
        err instanceof ApplyRetentionConfigError && err.code === 'dry_run_gate',
    )
  })

  it('refuse RETENTION_DRY_RUN incorrect', () => {
    for (const bad of ['true', 'False', ' false', 'false ', '', '   ']) {
      assert.throws(
        () => loadApplyRetentionConfig(baseEnv({ RETENTION_DRY_RUN: bad })),
        /RETENTION_DRY_RUN/,
      )
    }
  })

  it('refuse RETENTION_APPLY incorrect', () => {
    for (const bad of [
      'true',
      'confirm_trash',
      'CONFIRM_TRASH ',
      ' CONFIRM_TRASH',
      '',
      '1',
    ]) {
      assert.throws(
        () => loadApplyRetentionConfig(baseEnv({ RETENTION_APPLY: bad })),
        /RETENTION_APPLY/,
      )
    }
  })

  it('refuse si seule la première variable est correcte', () => {
    assert.throws(
      () =>
        loadApplyRetentionConfig(
          baseEnv({ RETENTION_DRY_RUN: 'false', RETENTION_APPLY: 'yes' }),
        ),
      /RETENTION_APPLY/,
    )
  })

  it('refuse si seule la seconde variable est correcte', () => {
    assert.throws(
      () =>
        loadApplyRetentionConfig(
          baseEnv({
            RETENTION_DRY_RUN: 'true',
            RETENTION_APPLY: 'CONFIRM_TRASH',
          }),
        ),
      /RETENTION_DRY_RUN/,
    )
  })

  it('refuse RETENTION_MAX_TRASH_PER_RUN présent', () => {
    for (const value of ['50', '1', '', 'abc']) {
      const env = baseEnv({ RETENTION_MAX_TRASH_PER_RUN: value })
      assert.throws(
        () => loadApplyRetentionConfig(env),
        (err) =>
          err instanceof ApplyRetentionConfigError &&
          err.code === 'max_trash_env_forbidden',
      )
    }
  })

  it('refuse CURRENT_BACKUP_ID présent', () => {
    assert.throws(
      () =>
        loadApplyRetentionConfig(baseEnv({ CURRENT_BACKUP_ID: 'invented' })),
      /CURRENT_BACKUP_ID/,
    )
  })

  it('refuse CURRENT_BACKUP_NAME absent', () => {
    assert.throws(
      () =>
        loadApplyRetentionConfig(baseEnv({ CURRENT_BACKUP_NAME: undefined })),
      /CURRENT_BACKUP_NAME/,
    )
  })

  it('refuse CURRENT_BACKUP_NAME invalide', () => {
    assert.throws(
      () =>
        loadApplyRetentionConfig(
          baseEnv({ CURRENT_BACKUP_NAME: 'not-a-backup.txt' }),
        ),
      /CURRENT_BACKUP_NAME/,
    )
  })
})

describe('R1 — preuve d’activation non forgeable', () => {
  it('refuse un config construit à la main (applyConfirmed: true) sans réseau', async () => {
    let oauth = 0
    let list = 0
    let get = 0
    let trash = 0
    const result = await applyBackupRetention({
      config: /** @type {any} */ (forgedConfig()),
      fetchAccessToken: async () => {
        oauth += 1
        return 'tok'
      },
      listFiles: async () => {
        list += 1
        return { ok: true, files: [] }
      },
      getFile: async () => {
        get += 1
        return { ok: false, error: 'no' }
      },
      trashFile: async () => {
        trash += 1
        return { ok: true, fileId: 'x' }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'apply_not_authorized')
    assert.equal(oauth, 0)
    assert.equal(list, 0)
    assert.equal(get, 0)
    assert.equal(trash, 0)
  })

  it('refuse une copie/spread d’un config autorisé (nouvelle identité)', async () => {
    const legit = authorizedConfig()
    const copy = { ...legit, applyConfirmed: true }
    let oauth = 0
    let trash = 0
    const result = await applyBackupRetention({
      config: /** @type {any} */ (copy),
      fetchAccessToken: async () => {
        oauth += 1
        return 'tok'
      },
      listFiles: async () => ({ ok: true, files: [file(CURRENT_ID, CURRENT_NAME)] }),
      getFile: async () => ({ ok: false, error: 'no' }),
      trashFile: async () => {
        trash += 1
        return { ok: true, fileId: 'x' }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'apply_not_authorized')
    assert.equal(oauth, 0)
    assert.equal(trash, 0)
  })

  it('accepte uniquement le config issu de loadApplyRetentionConfig', async () => {
    const files = [file(CURRENT_ID, CURRENT_NAME)]
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: listOk(files),
      getFile: async () => ({ ok: false, error: 'no' }),
      trashFile: async () => ({ ok: true, fileId: 'x' }),
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.candidateCount, 0)
  })
})

describe('main — argv sans effet', () => {
  it('refuse malgré argv --apply / CONFIRM_TRASH si env non activé', async () => {
    let exitCode = null
    const logger = memoryLogger()
    let trashCalls = 0
    await main({
      env: baseEnv({
        RETENTION_DRY_RUN: 'true',
        RETENTION_APPLY: undefined,
      }),
      argv: ['node', 'applyBackupRetention.js', '--apply', 'CONFIRM_TRASH'],
      logger,
      exit: (code) => {
        exitCode = code
      },
      fetchAccessToken: mockToken(),
      listFiles: listOk([file(CURRENT_ID, CURRENT_NAME)]),
      getFile: async () => {
        throw new Error('get ne doit pas être appelé')
      },
      trashFile: async () => {
        trashCalls += 1
        return { ok: true, fileId: 'x' }
      },
    })
    assert.equal(exitCode, 1)
    assert.equal(trashCalls, 0)
    assert.match(logger.allText(), /RETENTION_DRY_RUN|RETENTION_APPLY/)
  })
})

describe('applyBackupRetention — sauvegarde courante', () => {
  it('refuse sauvegarde absente sans PATCH', async () => {
    let trashCalls = 0
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: listOk([file('other', nameAt(2024, 1, 1))]),
      getFile: async () => ({ ok: false, error: 'no' }),
      trashFile: async () => {
        trashCalls += 1
        return { ok: true, fileId: 'x' }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'current_missing')
    assert.equal(trashCalls, 0)
  })

  it('refuse sauvegarde ambiguë sans PATCH', async () => {
    let trashCalls = 0
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: listOk([
        file('a', CURRENT_NAME),
        file('b', CURRENT_NAME),
      ]),
      getFile: async () => ({ ok: false, error: 'no' }),
      trashFile: async () => {
        trashCalls += 1
        return { ok: true, fileId: 'x' }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'current_ambiguous')
    assert.equal(trashCalls, 0)
  })

  it('refuse ID courant invalide sans PATCH', async () => {
    let trashCalls = 0
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: listOk([{ id: '   ', name: CURRENT_NAME, parents: [FOLDER] }]),
      getFile: async () => ({ ok: false, error: 'no' }),
      trashFile: async () => {
        trashCalls += 1
        return { ok: true, fileId: 'x' }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'current_id_invalid')
    assert.equal(trashCalls, 0)
  })

  it('refuse si courant dans toTrash brut (pas de rescue)', async () => {
    let trashCalls = 0
    // Courant très ancien → trash_candidate
    const oldCurrent = nameAt(2020, 1, 1)
    const result = await applyBackupRetention({
      config: authorizedConfig({ CURRENT_BACKUP_NAME: oldCurrent }),
      fetchAccessToken: mockToken(),
      listFiles: listOk([
        file('cur-old', oldCurrent),
        file('other-old', nameAt(2020, 2, 1)),
      ]),
      getFile: async () => ({ ok: false, error: 'no' }),
      trashFile: async () => {
        trashCalls += 1
        return { ok: true, fileId: 'x' }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'current_in_trash')
    assert.equal(trashCalls, 0)
  })

  it('refuse si courant absent de toKeep (futur → ignored)', async () => {
    let trashCalls = 0
    const futureName = nameAt(2099, 1, 1)
    const result = await applyBackupRetention({
      config: authorizedConfig({ CURRENT_BACKUP_NAME: futureName }),
      fetchAccessToken: mockToken(),
      listFiles: listOk([file(CURRENT_ID, futureName)]),
      getFile: async () => ({ ok: false, error: 'no' }),
      trashFile: async () => {
        trashCalls += 1
        return { ok: true, fileId: 'x' }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'current_not_in_keep')
    assert.equal(trashCalls, 0)
  })
})

describe('applyBackupRetention — plafond', () => {
  it('succès avec zéro candidat (aucun PATCH)', async () => {
    let trashCalls = 0
    let getCalls = 0
    const files = [file(CURRENT_ID, CURRENT_NAME)]
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: listOk(files),
      getFile: async () => {
        getCalls += 1
        return { ok: false, error: 'no' }
      },
      trashFile: async () => {
        trashCalls += 1
        return { ok: true, fileId: 'x' }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.candidateCount, 0)
    assert.equal(result.trashedConfirmedCount, 0)
    assert.equal(trashCalls, 0)
    assert.equal(getCalls, 0)
  })

  it('accepte exactement 50 candidats et PATCHe 50 fois', async () => {
    const files = listingWithTrashCandidates(50)
    const byId = new Map(files.map((f) => [f.id, f]))
    let trashCalls = 0
    const order = []
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: listOk(files),
      getFile: getMetaOk(byId),
      trashFile: async ({ fileId }) => {
        trashCalls += 1
        order.push(fileId)
        return { ok: true, fileId }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.candidateCount, 50)
    assert.equal(result.trashedConfirmedCount, 50)
    assert.equal(trashCalls, 50)
    // Séquentiel : pas de doublon, ordre stable
    assert.equal(new Set(order).size, 50)
  })

  it('refuse 51 candidats sans aucun PATCH', async () => {
    const files = listingWithTrashCandidates(51)
    let trashCalls = 0
    let getCalls = 0
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: listOk(files),
      getFile: async () => {
        getCalls += 1
        return { ok: false, error: 'no' }
      },
      trashFile: async () => {
        trashCalls += 1
        return { ok: true, fileId: 'x' }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'max_trash_exceeded')
    assert.equal(trashCalls, 0)
    assert.equal(getCalls, 0)
  })
})

describe('applyBackupRetention — relecture et PATCH', () => {
  function setupTwoCandidates() {
    const files = listingWithTrashCandidates(2)
    const byId = new Map(files.map((f) => [f.id, f]))
    return { files, byId }
  }

  it('confirme un PATCH correct', async () => {
    const { files, byId } = setupTwoCandidates()
    let trashCalls = 0
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: listOk(files),
      getFile: getMetaOk(byId),
      trashFile: async ({ fileId }) => {
        trashCalls += 1
        return { ok: true, fileId }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.trashedConfirmedCount, 2)
    assert.equal(trashCalls, 2)
  })

  it('refuse mauvais ID à la relecture sans PATCH', async () => {
    const { files, byId } = setupTwoCandidates()
    let trashCalls = 0
    const getFile = async ({ fileId }) => {
      const base = await getMetaOk(byId)({ fileId })
      if (base.ok) {
        return { ok: true, file: { ...base.file, id: 'wrong-id' } }
      }
      return base
    }
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: listOk(files),
      getFile,
      trashFile: async () => {
        trashCalls += 1
        return { ok: true, fileId: 'x' }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    assert.equal(trashCalls, 0)
    assert.match(result.error, /id divergent/)
  })

  it('refuse nom différent à la relecture sans PATCH', async () => {
    const { files, byId } = setupTwoCandidates()
    let trashCalls = 0
    const getFile = async ({ fileId }) => {
      const base = await getMetaOk(byId)({ fileId })
      if (base.ok) {
        return {
          ok: true,
          file: { ...base.file, name: nameAt(2023, 6, 15) },
        }
      }
      return base
    }
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: listOk(files),
      getFile,
      trashFile: async () => {
        trashCalls += 1
        return { ok: true, fileId: 'x' }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    assert.equal(trashCalls, 0)
    assert.match(result.error, /nom divergent/)
  })

  it('refuse parent différent sans PATCH', async () => {
    const { files, byId } = setupTwoCandidates()
    let trashCalls = 0
    const getFile = async ({ fileId }) => {
      const base = await getMetaOk(byId)({ fileId })
      if (base.ok) {
        return {
          ok: true,
          file: { ...base.file, parents: ['other-folder'] },
        }
      }
      return base
    }
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: listOk(files),
      getFile,
      trashFile: async () => {
        trashCalls += 1
        return { ok: true, fileId: 'x' }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    assert.equal(trashCalls, 0)
    assert.match(result.error, /parents invalides/)
  })

  it('refuse plusieurs parents sans PATCH', async () => {
    const { files, byId } = setupTwoCandidates()
    let trashCalls = 0
    const getFile = async ({ fileId }) => {
      const base = await getMetaOk(byId)({ fileId })
      if (base.ok) {
        return {
          ok: true,
          file: { ...base.file, parents: [FOLDER, 'extra'] },
        }
      }
      return base
    }
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: listOk(files),
      getFile,
      trashFile: async () => {
        trashCalls += 1
        return { ok: true, fileId: 'x' }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    assert.equal(trashCalls, 0)
    assert.match(result.error, /parents invalides/)
  })

  it('refuse fichier déjà en corbeille sans PATCH', async () => {
    const { files, byId } = setupTwoCandidates()
    let trashCalls = 0
    const getFile = async ({ fileId }) => {
      const base = await getMetaOk(byId)({ fileId })
      if (base.ok) {
        return { ok: true, file: { ...base.file, trashed: true } }
      }
      return base
    }
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: listOk(files),
      getFile,
      trashFile: async () => {
        trashCalls += 1
        return { ok: true, fileId: 'x' }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    assert.equal(trashCalls, 0)
    assert.match(result.error, /corbeille/)
  })

  it('refuse fichier absent à la relecture sans PATCH', async () => {
    const { files } = setupTwoCandidates()
    let trashCalls = 0
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: listOk(files),
      getFile: async () => ({ ok: false, error: 'HTTP 404', status: 404 }),
      trashFile: async () => {
        trashCalls += 1
        return { ok: true, fileId: 'x' }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    assert.equal(trashCalls, 0)
    assert.match(result.error, /relecture/)
  })

  it('refuse éligibilité rompue (hors plan) sans PATCH', async () => {
    const { files, byId } = setupTwoCandidates()
    let trashCalls = 0
    const getFile = async ({ fileId }) => {
      const base = await getMetaOk(byId)({ fileId })
      if (base.ok) {
        return {
          ok: true,
          file: { ...base.file, name: 'broken-name.txt' },
        }
      }
      return base
    }
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: listOk(files),
      getFile,
      trashFile: async () => {
        trashCalls += 1
        return { ok: true, fileId: 'x' }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    assert.equal(trashCalls, 0)
    // nom divergent déclenché avant parseBackupName final
    assert.match(result.error, /nom divergent|éligibilité/)
  })

  it('arrête au premier échec PATCH HTTP et ne traite pas la suite', async () => {
    const { files, byId } = setupTwoCandidates()
    let trashCalls = 0
    const trashedIds = []
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: listOk(files),
      getFile: getMetaOk(byId),
      trashFile: async ({ fileId }) => {
        trashCalls += 1
        trashedIds.push(fileId)
        return { ok: false, error: 'HTTP 500', status: 500 }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    assert.equal(trashCalls, 1)
    assert.equal(result.trashedConfirmedCount, 0)
    assert.equal(result.notProcessedCount, 2)
    assert.equal(result.ambiguous, null)
    assert.match(result.error, /PATCH refusé/)
  })

  it('classe erreur réseau PATCH comme ambiguë et arrête', async () => {
    const { files, byId } = setupTwoCandidates()
    let trashCalls = 0
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: listOk(files),
      getFile: getMetaOk(byId),
      trashFile: async () => {
        trashCalls += 1
        return { ok: false, error: 'erreur réseau' }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'trash_ambiguous')
    assert.ok(result.ambiguous)
    assert.equal(trashCalls, 1)
    assert.equal(result.notProcessedCount, 2)
    assert.equal(result.driveModified, true)
  })

  it('classe confirmation JSON ambiguë et arrête', async () => {
    const { files, byId } = setupTwoCandidates()
    let trashCalls = 0
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: listOk(files),
      getFile: getMetaOk(byId),
      trashFile: async () => {
        trashCalls += 1
        return {
          ok: false,
          error: 'confirmation ambiguë (JSON invalide)',
          status: 200,
        }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'trash_ambiguous')
    assert.equal(trashCalls, 1)
    assert.equal(result.notProcessedCount, 2)
  })

  it('n’effectue aucun retry sur échec', async () => {
    const { files, byId } = setupTwoCandidates()
    let trashCalls = 0
    await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: listOk(files),
      getFile: getMetaOk(byId),
      trashFile: async () => {
        trashCalls += 1
        return { ok: false, error: 'HTTP 503', status: 503 }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(trashCalls, 1)
  })

  it('après succès puis échec au candidat k, ne traite pas k+1…', async () => {
    const files = listingWithTrashCandidates(3)
    const byId = new Map(files.map((f) => [f.id, f]))
    let trashCalls = 0
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: listOk(files),
      getFile: getMetaOk(byId),
      trashFile: async ({ fileId }) => {
        trashCalls += 1
        if (trashCalls === 1) {
          return { ok: true, fileId }
        }
        return { ok: false, error: 'HTTP 403', status: 403 }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    assert.equal(trashCalls, 2)
    assert.equal(result.trashedConfirmedCount, 1)
    assert.equal(result.notProcessedCount, 2)
  })

  it('exécute les PATCH séquentiellement (jamais en parallèle)', async () => {
    const files = listingWithTrashCandidates(3)
    const byId = new Map(files.map((f) => [f.id, f]))
    let inFlight = 0
    let maxInFlight = 0
    await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: listOk(files),
      getFile: getMetaOk(byId),
      trashFile: async ({ fileId }) => {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        await Promise.resolve()
        inFlight -= 1
        return { ok: true, fileId }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(maxInFlight, 1)
  })
})

describe('R3 — meta.file invalide', () => {
  it('refuse { ok: true } sans file — aucun PATCH', async () => {
    const files = listingWithTrashCandidates(2)
    let trashCalls = 0
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: listOk(files),
      getFile: async () => /** @type {any} */ ({ ok: true }),
      trashFile: async () => {
        trashCalls += 1
        return { ok: true, fileId: 'x' }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    assert.equal(trashCalls, 0)
    assert.match(result.error, /file absent|malformée/)
    assert.equal(result.driveModified, false)
  })

  it('refuse { ok: true, file: null } — aucun PATCH', async () => {
    const files = listingWithTrashCandidates(2)
    let trashCalls = 0
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: listOk(files),
      getFile: async () => /** @type {any} */ ({ ok: true, file: null }),
      trashFile: async () => {
        trashCalls += 1
        return { ok: true, fileId: 'x' }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    assert.equal(trashCalls, 0)
    assert.match(result.error, /file absent|malformée/)
  })

  it('refuse file sans champs obligatoires — aucun PATCH', async () => {
    const files = listingWithTrashCandidates(1)
    let trashCalls = 0
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: listOk(files),
      getFile: async () =>
        /** @type {any} */ ({ ok: true, file: { id: 'old-0' } }),
      trashFile: async () => {
        trashCalls += 1
        return { ok: true, fileId: 'x' }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    assert.equal(trashCalls, 0)
    assert.match(result.error, /malformée/)
  })

  it('après 1 PATCH confirmé, file absent → stop structuré, driveModified true', async () => {
    const files = listingWithTrashCandidates(3)
    const byId = new Map(files.map((f) => [f.id, f]))
    let getCalls = 0
    let trashCalls = 0
    const logger = memoryLogger()
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: listOk(files),
      getFile: async ({ fileId }) => {
        getCalls += 1
        if (getCalls === 1) {
          return getMetaOk(byId)({ fileId })
        }
        return /** @type {any} */ ({ ok: true })
      },
      trashFile: async ({ fileId }) => {
        trashCalls += 1
        return { ok: true, fileId }
      },
      logger,
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    assert.equal(trashCalls, 1)
    assert.equal(result.trashedConfirmedCount, 1)
    assert.ok(result.notProcessedCount >= 2)
    assert.equal(result.driveModified, true)
    assert.match(result.error, /file absent|malformée/)
    assert.doesNotMatch(logger.allText(), /TypeError|Cannot read properties/i)
  })
})

describe('R2 — redaction des erreurs', () => {
  const LEAK_OAUTH =
    'oauth down access_token=LEAKED_ACCESS_TOKEN_XYZ client_secret=LEAKED_CLIENT_SECRET_ABC'
  const LEAK_LIST =
    'list failed refresh_token=LEAKED_REFRESH_TOKEN_999 Bearer LEAKED_BEARER'
  const LEAK_GET =
    'HTTP 500 access_token=LEAKED_GET_TOKEN_111 client_secret=LEAKED_GET_SECRET'
  const LEAK_PATCH =
    'HTTP 500 refresh_token=LEAKED_PATCH_RToken_222 access_token=LEAKED_PATCH_AT'

  it('redacte les secrets dans une erreur OAuth', async () => {
    const logger = memoryLogger()
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: async () => {
        throw new Error(LEAK_OAUTH)
      },
      listFiles: async () => {
        throw new Error('list ne doit pas être appelé')
      },
      getFile: async () => ({ ok: false, error: 'no' }),
      trashFile: async () => ({ ok: true, fileId: 'x' }),
      logger,
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'oauth_failed')
    const text = logger.allText() + '\n' + result.error
    assert.doesNotMatch(text, /LEAKED_ACCESS_TOKEN_XYZ/)
    assert.doesNotMatch(text, /LEAKED_CLIENT_SECRET_ABC/)
    assert.doesNotMatch(text, /access_token=/)
    assert.doesNotMatch(text, /client_secret=/)
    assert.match(text, /erreur interne|échec OAuth/)
  })

  it('redacte les secrets dans une erreur de listing', async () => {
    const logger = memoryLogger()
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: async () => ({ ok: false, error: LEAK_LIST }),
      getFile: async () => ({ ok: false, error: 'no' }),
      trashFile: async () => ({ ok: true, fileId: 'x' }),
      logger,
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    const text = logger.allText() + '\n' + result.error
    assert.doesNotMatch(text, /LEAKED_REFRESH_TOKEN_999/)
    assert.doesNotMatch(text, /LEAKED_BEARER/)
    assert.doesNotMatch(text, /refresh_token=/)
    assert.doesNotMatch(text, /Bearer\s+LEAKED/)
  })

  it('redacte les secrets dans une erreur de relecture GET', async () => {
    const files = listingWithTrashCandidates(1)
    const logger = memoryLogger()
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: listOk(files),
      getFile: async () => ({ ok: false, error: LEAK_GET }),
      trashFile: async () => ({ ok: true, fileId: 'x' }),
      logger,
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    const text = logger.allText() + '\n' + result.error
    assert.doesNotMatch(text, /LEAKED_GET_TOKEN_111/)
    assert.doesNotMatch(text, /LEAKED_GET_SECRET/)
    assert.doesNotMatch(text, /access_token=/)
  })

  it('redacte les secrets dans une erreur PATCH', async () => {
    const files = listingWithTrashCandidates(1)
    const byId = new Map(files.map((f) => [f.id, f]))
    const logger = memoryLogger()
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: listOk(files),
      getFile: getMetaOk(byId),
      trashFile: async () => ({ ok: false, error: LEAK_PATCH, status: 500 }),
      logger,
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    const text = logger.allText() + '\n' + result.error
    assert.doesNotMatch(text, /LEAKED_PATCH_RToken_222/)
    assert.doesNotMatch(text, /LEAKED_PATCH_AT/)
    assert.doesNotMatch(text, /refresh_token=/)
    assert.doesNotMatch(text, /access_token=/)
  })
})

describe('applyBackupRetention — aucun PATCH avant validation', () => {
  it('n’appelle ni get ni trash si listing incomplet', async () => {
    let getCalls = 0
    let trashCalls = 0
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: mockToken(),
      listFiles: async () => ({
        ok: false,
        incomplete: true,
        error: 'pagination',
      }),
      getFile: async () => {
        getCalls += 1
        return { ok: false, error: 'no' }
      },
      trashFile: async () => {
        trashCalls += 1
        return { ok: true, fileId: 'x' }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    assert.equal(getCalls, 0)
    assert.equal(trashCalls, 0)
  })

  it('n’appelle ni get ni trash si OAuth échoue', async () => {
    let getCalls = 0
    let trashCalls = 0
    const result = await applyBackupRetention({
      config: authorizedConfig(),
      fetchAccessToken: async () => {
        throw new Error('oauth down')
      },
      listFiles: async () => {
        throw new Error('list ne doit pas être appelé')
      },
      getFile: async () => {
        getCalls += 1
        return { ok: false, error: 'no' }
      },
      trashFile: async () => {
        trashCalls += 1
        return { ok: true, fileId: 'x' }
      },
      logger: memoryLogger(),
      now: () => AS_OF,
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'oauth_failed')
    assert.equal(getCalls, 0)
    assert.equal(trashCalls, 0)
  })
})

describe('sécurité source et journalisation', () => {
  it('le source ne contient aucun DELETE HTTP ni ensureCurrentKept', () => {
    const here = path.dirname(fileURLToPath(import.meta.url))
    const source = fs.readFileSync(
      path.join(here, 'applyBackupRetention.js'),
      'utf8',
    )
    assert.doesNotMatch(source, /method:\s*['"]DELETE['"]/i)
    assert.doesNotMatch(source, /\.delete\s*\(/i)
    assert.doesNotMatch(source, /\bensureCurrentKept\s*\(/)
    assert.doesNotMatch(source, /from ['"].*ensureCurrentKept/)
    assert.match(source, /\bgetDriveFile\b/)
    assert.match(source, /\btrashDriveFile\b/)
    assert.match(source, /TOCTOU/)
    assert.match(source, /authorizedApplyConfigs|WeakSet/)
    assert.match(source, /looksLikeSecretLeak/)
  })

  it('printApplyReport n’expose pas de secrets', () => {
    const logger = memoryLogger()
    printApplyReport(
      {
        ok: true,
        mode: 'apply',
        asOfMs: AS_OF,
        asOfIso: new Date(AS_OF).toISOString(),
        listedCount: 1,
        candidateCount: 0,
        trashedConfirmed: [],
        trashedConfirmedCount: 0,
        notProcessed: [],
        notProcessedCount: 0,
        ambiguous: null,
        stopReason: null,
        current: { id: CURRENT_ID, name: CURRENT_NAME },
        driveModified: false,
      },
      logger,
    )
    const text = logger.allText()
    assert.doesNotMatch(text, /access-token|csecret|rtoken|Bearer/i)
  })

  it('NODE_ENV=test ne contourne pas les gates d’activation', () => {
    assert.throws(
      () =>
        loadApplyRetentionConfig(
          baseEnv({
            NODE_ENV: 'test',
            RETENTION_DRY_RUN: 'true',
            RETENTION_APPLY: 'CONFIRM_TRASH',
          }),
        ),
      /RETENTION_DRY_RUN/,
    )
  })
})
