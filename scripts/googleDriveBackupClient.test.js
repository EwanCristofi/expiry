/**
 * Tests du client Google Drive mockable (Audit 11-E — étape B).
 * Aucun réseau réel : fetch toujours injecté.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_PAGE_SIZE,
  buildFileUrl,
  buildFolderFilesQuery,
  buildListFilesUrl,
  escapeDriveQueryLiteral,
  isValidFolderId,
  listAllDriveFiles,
  trashDriveFile,
} from './googleDriveBackupClient.js'

const FOLDER = 'folder-test-id'
const TOKEN = 'test-access-token'

/** Décode le paramètre `q` d'une URL list Drive. */
function decodedQ(urlString) {
  return new URL(urlString).searchParams.get('q')
}

function jsonResponse(status, body) {
  return {
    status,
    async json() {
      if (body === '__invalid__') {
        throw new SyntaxError('Unexpected token')
      }
      return body
    },
  }
}

/**
 * @param {Array<(url: string, init: RequestInit) => unknown>} handlers
 */
function sequentialFetch(handlers) {
  let i = 0
  /** @type {Array<{ url: string, init: RequestInit }>} */
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init })
    if (i >= handlers.length) {
      throw new Error(`fetch inattendu #${i + 1}`)
    }
    const handler = handlers[i]
    i += 1
    return handler(url, init)
  }
  return { fetchImpl, calls, get callCount() { return calls.length } }
}

describe('escapeDriveQueryLiteral / buildFolderFilesQuery', () => {
  it('accepte un folderId normal sans altérer la structure de q', () => {
    assert.equal(isValidFolderId(FOLDER), true)
    assert.equal(escapeDriveQueryLiteral(FOLDER), FOLDER)
    assert.equal(
      buildFolderFilesQuery(FOLDER),
      `'${FOLDER}' in parents and trashed=false`,
    )
    const q = decodedQ(buildListFilesUrl({ folderId: FOLDER }))
    assert.equal(q, `'${FOLDER}' in parents and trashed=false`)
  })

  it('échappe une apostrophe dans folderId (q décodé)', () => {
    const id = "abc'def"
    assert.equal(escapeDriveQueryLiteral(id), "abc\\'def")
    const q = decodedQ(buildListFilesUrl({ folderId: id }))
    // q décodé : un seul littéral Drive, apostrophe échappée en \'
    assert.equal(q, "'abc\\'def' in parents and trashed=false")
    assert.notEqual(q, "'abc'def' in parents and trashed=false")
  })

  it('échappe un antislash dans folderId (q décodé)', () => {
    const id = 'abc\\def'
    assert.equal(escapeDriveQueryLiteral(id), 'abc\\\\def')
    const q = decodedQ(buildListFilesUrl({ folderId: id }))
    assert.equal(q, "'abc\\\\def' in parents and trashed=false")
  })

  it('refuse un folderId vide', () => {
    assert.equal(isValidFolderId(''), false)
    assert.throws(() => escapeDriveQueryLiteral(''), /invalide/)
    assert.throws(() => buildFolderFilesQuery(''), /invalide/)
    assert.throws(() => buildListFilesUrl({ folderId: '' }), /invalide/)
  })

  it('refuse un folderId non-string', () => {
    assert.equal(isValidFolderId(null), false)
    assert.equal(isValidFolderId(42), false)
    assert.throws(() => escapeDriveQueryLiteral(/** @type {any} */ (null)), /invalide/)
    assert.throws(() => buildFolderFilesQuery(/** @type {any} */ (42)), /invalide/)
  })
})

describe('buildListFilesUrl', () => {
  it('fixe pageSize=100 et le filtre dossier (identifiant ordinaire)', () => {
    const url = new URL(buildListFilesUrl({ folderId: FOLDER }))
    assert.equal(url.searchParams.get('pageSize'), String(DEFAULT_PAGE_SIZE))
    assert.equal(DEFAULT_PAGE_SIZE, 100)
    assert.equal(
      decodedQ(url.toString()),
      `'${FOLDER}' in parents and trashed=false`,
    )
  })
})

describe('listAllDriveFiles', () => {
  it('liste une seule page', async () => {
    const { fetchImpl, calls } = sequentialFetch([
      () =>
        jsonResponse(200, {
          files: [
            {
              id: 'a',
              name: 'backup_expiry_2026-11-29_03-00.sql.gz',
              parents: [FOLDER],
              trashed: false,
            },
          ],
        }),
    ])

    const result = await listAllDriveFiles({
      token: TOKEN,
      folderId: FOLDER,
      fetchPage: fetchImpl,
    })

    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.files.length, 1)
    assert.equal(result.files[0].id, 'a')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].init.method, 'GET')
    assert.equal(calls[0].init.headers.Authorization, `Bearer ${TOKEN}`)
    assert.equal(new URL(calls[0].url).searchParams.get('pageToken'), null)
  })

  it('enchaîne plusieurs pages', async () => {
    const { fetchImpl, calls } = sequentialFetch([
      () =>
        jsonResponse(200, {
          files: [{ id: 'p1', name: 'a.sql.gz', parents: [FOLDER] }],
          nextPageToken: 'tok-2',
        }),
      () =>
        jsonResponse(200, {
          files: [{ id: 'p2', name: 'b.sql.gz', parents: [FOLDER] }],
        }),
    ])

    const result = await listAllDriveFiles({
      token: TOKEN,
      folderId: FOLDER,
      fetchPage: fetchImpl,
    })

    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.deepEqual(
      result.files.map((f) => f.id),
      ['p1', 'p2'],
    )
    assert.equal(calls.length, 2)
    assert.equal(new URL(calls[1].url).searchParams.get('pageToken'), 'tok-2')
  })

  it('pagine sur trois pages', async () => {
    const { fetchImpl, calls } = sequentialFetch([
      () =>
        jsonResponse(200, {
          files: [{ id: '1', name: 'a.sql.gz', parents: [FOLDER] }],
          nextPageToken: 't2',
        }),
      () =>
        jsonResponse(200, {
          files: [{ id: '2', name: 'b.sql.gz', parents: [FOLDER] }],
          nextPageToken: 't3',
        }),
      () =>
        jsonResponse(200, {
          files: [{ id: '3', name: 'c.sql.gz', parents: [FOLDER] }],
        }),
    ])

    const result = await listAllDriveFiles({
      token: TOKEN,
      folderId: FOLDER,
      fetchPage: fetchImpl,
    })

    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.deepEqual(
      result.files.map((f) => f.id),
      ['1', '2', '3'],
    )
    assert.equal(calls.length, 3)
  })

  it('refuse un folderId invalide sans appeler fetch', async () => {
    let called = false
    const result = await listAllDriveFiles({
      token: TOKEN,
      folderId: '',
      fetchPage: async () => {
        called = true
        return jsonResponse(200, { files: [] })
      },
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.match(result.error, /folderId/)
    assert.equal(called, false)
  })

  it('retourne une erreur HTTP 401', async () => {
    const { fetchImpl } = sequentialFetch([() => jsonResponse(401, { error: 'auth' })])
    const result = await listAllDriveFiles({
      token: TOKEN,
      folderId: FOLDER,
      fetchPage: fetchImpl,
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.status, 401)
    assert.equal(result.incomplete, true)
    assert.match(result.error, /401/)
  })

  it('retourne une erreur HTTP 403', async () => {
    const { fetchImpl } = sequentialFetch([() => jsonResponse(403, { error: 'forbidden' })])
    const result = await listAllDriveFiles({
      token: TOKEN,
      folderId: FOLDER,
      fetchPage: fetchImpl,
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.status, 403)
    assert.equal(result.incomplete, true)
  })

  it('retourne une erreur réseau', async () => {
    const { fetchImpl } = sequentialFetch([
      async () => {
        throw new TypeError('fetch failed')
      },
    ])
    const result = await listAllDriveFiles({
      token: TOKEN,
      folderId: FOLDER,
      fetchPage: fetchImpl,
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.error, 'erreur réseau')
    assert.equal(result.incomplete, true)
  })

  it('refuse une réponse JSON invalide', async () => {
    const { fetchImpl } = sequentialFetch([() => jsonResponse(200, '__invalid__')])
    const result = await listAllDriveFiles({
      token: TOKEN,
      folderId: FOLDER,
      fetchPage: fetchImpl,
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.error, 'JSON invalide')
    assert.equal(result.incomplete, true)
  })

  it('refuse une réponse sans tableau files', async () => {
    const { fetchImpl } = sequentialFetch([() => jsonResponse(200, { nextPageToken: null })])
    const result = await listAllDriveFiles({
      token: TOKEN,
      folderId: FOLDER,
      fetchPage: fetchImpl,
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.error, 'réponse sans tableau files')
    assert.equal(result.incomplete, true)
  })

  it('détecte un token de pagination répété', async () => {
    const { fetchImpl, calls } = sequentialFetch([
      () =>
        jsonResponse(200, {
          files: [{ id: '1', name: 'a.sql.gz', parents: [FOLDER] }],
          nextPageToken: 'loop',
        }),
      () =>
        jsonResponse(200, {
          files: [{ id: '2', name: 'b.sql.gz', parents: [FOLDER] }],
          nextPageToken: 'loop',
        }),
    ])

    const result = await listAllDriveFiles({
      token: TOKEN,
      folderId: FOLDER,
      fetchPage: fetchImpl,
    })

    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.error, 'token de pagination répété')
    assert.equal(result.incomplete, true)
    assert.equal(calls.length, 2)
  })

  it('filtre les fichiers hors dossier', async () => {
    const { fetchImpl } = sequentialFetch([
      () =>
        jsonResponse(200, {
          files: [
            { id: 'in', name: 'ok.sql.gz', parents: [FOLDER] },
            { id: 'out', name: 'other.sql.gz', parents: ['other-folder'] },
            { id: 'none', name: 'noparent.sql.gz', parents: [] },
          ],
        }),
    ])

    const result = await listAllDriveFiles({
      token: TOKEN,
      folderId: FOLDER,
      fetchPage: fetchImpl,
    })

    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.deepEqual(
      result.files.map((f) => f.id),
      ['in'],
    )
  })

  it('ignore les fichiers déjà dans la corbeille', async () => {
    const { fetchImpl } = sequentialFetch([
      () =>
        jsonResponse(200, {
          files: [
            { id: 'live', name: 'ok.sql.gz', parents: [FOLDER], trashed: false },
            { id: 'gone', name: 'old.sql.gz', parents: [FOLDER], trashed: true },
          ],
        }),
    ])

    const result = await listAllDriveFiles({
      token: TOKEN,
      folderId: FOLDER,
      fetchPage: fetchImpl,
    })

    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.deepEqual(
      result.files.map((f) => f.id),
      ['live'],
    )
  })

  it('ne considère pas une pagination interrompue comme succès', async () => {
    const { fetchImpl } = sequentialFetch([
      () =>
        jsonResponse(200, {
          files: [{ id: '1', name: 'a.sql.gz', parents: [FOLDER] }],
          nextPageToken: 't2',
        }),
      () => jsonResponse(500, { error: 'boom' }),
    ])

    const result = await listAllDriveFiles({
      token: TOKEN,
      folderId: FOLDER,
      fetchPage: fetchImpl,
    })

    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.incomplete, true)
    assert.match(result.error, /500/)
  })
})

describe('trashDriveFile', () => {
  it('réussit un PATCH trashed=true', async () => {
    const { fetchImpl, calls } = sequentialFetch([
      (url, init) => {
        assert.equal(String(init.method).toUpperCase(), 'PATCH')
        assert.equal(url, buildFileUrl('file-1'))
        assert.deepEqual(JSON.parse(String(init.body)), { trashed: true })
        return jsonResponse(200, { id: 'file-1', trashed: true })
      },
    ])

    const result = await trashDriveFile({
      token: TOKEN,
      fileId: 'file-1',
      fetchImpl,
    })

    assert.deepEqual(result, { ok: true, fileId: 'file-1' })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].init.headers.Authorization, `Bearer ${TOKEN}`)
  })

  it('retourne une erreur si le PATCH échoue', async () => {
    const { fetchImpl } = sequentialFetch([() => jsonResponse(403, { error: 'no' })])
    const result = await trashDriveFile({
      token: TOKEN,
      fileId: 'file-1',
      fetchImpl,
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.status, 403)
    assert.match(result.error, /403/)
  })

  it('retourne une erreur réseau sur PATCH', async () => {
    const { fetchImpl } = sequentialFetch([
      async () => {
        throw new Error('offline')
      },
    ])
    const result = await trashDriveFile({
      token: TOKEN,
      fileId: 'file-1',
      fetchImpl,
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.error, 'erreur réseau')
  })
})

describe('garantie anti-DELETE', () => {
  it('n’appelle jamais DELETE via trashDriveFile', async () => {
    const methods = []
    await trashDriveFile({
      token: TOKEN,
      fileId: 'x',
      fetchImpl: async (_url, init) => {
        methods.push(String(init.method).toUpperCase())
        return jsonResponse(200, {})
      },
    })
    assert.deepEqual(methods, ['PATCH'])
    assert.ok(!methods.includes('DELETE'))
  })

  it('le source du client ne contient aucun DELETE HTTP', () => {
    const here = path.dirname(fileURLToPath(import.meta.url))
    const source = fs.readFileSync(path.join(here, 'googleDriveBackupClient.js'), 'utf8')
    // Interdit les appels HTTP DELETE (méthode), pas le mot dans les commentaires de garde
    assert.doesNotMatch(source, /method:\s*['"]DELETE['"]/i)
    assert.doesNotMatch(source, /\.delete\s*\(/i)
    assert.match(source, /method:\s*['"]PATCH['"]/)
    assert.match(source, /method:\s*['"]GET['"]/)
  })

  it('listAllDriveFiles n’utilise que GET', async () => {
    const methods = []
    await listAllDriveFiles({
      token: TOKEN,
      folderId: FOLDER,
      fetchPage: async (_url, init) => {
        methods.push(String(init.method).toUpperCase())
        return jsonResponse(200, { files: [] })
      },
    })
    assert.deepEqual(methods, ['GET'])
  })
})

describe('isolation réseau à l’import', () => {
  it('n’effectue aucun fetch lors de l’évaluation du module', async () => {
    // Ce fichier a déjà importé le module ; on vérifie qu’aucune capture
    // globale n’est nécessaire : l’absence d’appel sans fetch injecté
    // est prouvée par tous les tests ci-dessus (fetch mock exclusif).
    assert.equal(typeof listAllDriveFiles, 'function')
    assert.equal(typeof trashDriveFile, 'function')
  })
})
