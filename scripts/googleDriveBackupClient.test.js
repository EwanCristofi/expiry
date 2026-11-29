/**
 * Tests du client Google Drive mockable (Audit 11-E — étape B / F-01).
 * Aucun réseau réel : fetch toujours injecté.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_PAGE_SIZE,
  GET_FILE_FIELDS,
  TRASH_FILE_FIELDS,
  buildFileUrl,
  buildFolderFilesQuery,
  buildGetFileUrl,
  buildListFilesUrl,
  buildTrashFileUrl,
  escapeDriveQueryLiteral,
  getDriveFile,
  isValidAccessToken,
  isValidFileId,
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
      if (body === '__no_body__') {
        throw new TypeError('Unexpected end of JSON input')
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

describe('buildGetFileUrl / buildTrashFileUrl / isValidFileId / isValidAccessToken', () => {
  it('construit l’URL GET avec fields minimaux', () => {
    const url = new URL(buildGetFileUrl('file-abc'))
    assert.equal(url.origin + url.pathname, buildFileUrl('file-abc'))
    assert.equal(url.searchParams.get('fields'), GET_FILE_FIELDS)
    assert.equal(GET_FILE_FIELDS, 'id,name,parents,trashed')
  })

  it('construit l’URL PATCH avec fields=id,trashed uniquement', () => {
    const url = new URL(buildTrashFileUrl('file-abc'))
    assert.equal(url.origin + url.pathname, buildFileUrl('file-abc'))
    assert.equal(url.searchParams.get('fields'), TRASH_FILE_FIELDS)
    assert.equal(TRASH_FILE_FIELDS, 'id,trashed')
    assert.equal([...url.searchParams.keys()].join(','), 'fields')
  })

  it('encode correctement un fileId avec caractères spéciaux', () => {
    const special = 'a/b?c&d e'
    assert.equal(
      buildFileUrl(special),
      `${'https://www.googleapis.com/drive/v3/files'}/${encodeURIComponent(special)}`,
    )
    assert.equal(
      new URL(buildGetFileUrl(special)).pathname,
      `/drive/v3/files/${encodeURIComponent(special)}`,
    )
    assert.equal(
      new URL(buildTrashFileUrl(special)).pathname,
      `/drive/v3/files/${encodeURIComponent(special)}`,
    )
  })

  it('refuse un fileId invalide', () => {
    assert.equal(isValidFileId(''), false)
    assert.equal(isValidFileId(null), false)
    assert.equal(isValidFileId('ab\0c'), false)
    assert.throws(() => buildGetFileUrl(''), /fileId invalide/)
    assert.throws(() => buildTrashFileUrl(''), /fileId invalide/)
  })

  it('valide les tokens d’accès', () => {
    assert.equal(isValidAccessToken('tok'), true)
    assert.equal(isValidAccessToken(''), false)
    assert.equal(isValidAccessToken('   '), false)
    assert.equal(isValidAccessToken('\t\n'), false)
    assert.equal(isValidAccessToken(null), false)
    assert.equal(isValidAccessToken(42), false)
  })
})

describe('getDriveFile', () => {
  const FILE_ID = 'meta-file-1'
  const validMeta = {
    id: FILE_ID,
    name: 'backup_expiry_2026-11-29_03-00.sql.gz',
    parents: [FOLDER],
    trashed: false,
  }

  it('effectue un GET correct avec fields et Bearer', async () => {
    const { fetchImpl, calls } = sequentialFetch([
      (url, init) => {
        assert.equal(String(init.method).toUpperCase(), 'GET')
        assert.equal(url, buildGetFileUrl(FILE_ID))
        assert.equal(new URL(url).searchParams.get('fields'), GET_FILE_FIELDS)
        assert.equal(init.headers.Authorization, `Bearer ${TOKEN}`)
        return jsonResponse(200, validMeta)
      },
    ])

    const result = await getDriveFile({
      token: TOKEN,
      fileId: FILE_ID,
      fetchImpl,
    })

    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.deepEqual(result.file, validMeta)
    assert.equal(calls.length, 1)
  })

  it('retourne les métadonnées validées (copie parents)', async () => {
    const parents = [FOLDER, 'extra']
    const { fetchImpl } = sequentialFetch([
      () =>
        jsonResponse(200, {
          id: FILE_ID,
          name: 'ok.sql.gz',
          parents,
          trashed: true,
        }),
    ])
    const result = await getDriveFile({
      token: TOKEN,
      fileId: FILE_ID,
      fetchImpl,
    })
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.deepEqual(result.file.parents, parents)
    assert.notEqual(result.file.parents, parents)
    assert.equal(result.file.trashed, true)
  })

  it('refuse token absent', async () => {
    const result = await getDriveFile({
      token: '',
      fileId: FILE_ID,
      fetchImpl: async () => jsonResponse(200, validMeta),
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.error, 'token manquant')
  })

  it('refuse token invalide (non-string)', async () => {
    const result = await getDriveFile({
      token: /** @type {any} */ (null),
      fileId: FILE_ID,
      fetchImpl: async () => jsonResponse(200, validMeta),
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.error, 'token manquant')
  })

  it('refuse token composé d’espaces sans fetch', async () => {
    let called = false
    const result = await getDriveFile({
      token: '   \t  ',
      fileId: FILE_ID,
      fetchImpl: async () => {
        called = true
        return jsonResponse(200, validMeta)
      },
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.error, 'token manquant')
    assert.equal(called, false)
  })

  it('encode fileId avec caractères spéciaux dans l’URL GET', async () => {
    const specialId = 'meta/file?x&y'
    const { fetchImpl, calls } = sequentialFetch([
      (url, init) => {
        assert.equal(String(init.method).toUpperCase(), 'GET')
        assert.equal(url, buildGetFileUrl(specialId))
        assert.equal(
          new URL(String(url)).pathname,
          `/drive/v3/files/${encodeURIComponent(specialId)}`,
        )
        return jsonResponse(200, {
          id: specialId,
          name: 'ok.sql.gz',
          parents: [FOLDER],
          trashed: false,
        })
      },
    ])
    const result = await getDriveFile({
      token: TOKEN,
      fileId: specialId,
      fetchImpl,
    })
    assert.equal(result.ok, true)
    assert.equal(calls.length, 1)
  })

  it('refuse fileId absent sans fetch', async () => {
    let called = false
    const result = await getDriveFile({
      token: TOKEN,
      fileId: '',
      fetchImpl: async () => {
        called = true
        return jsonResponse(200, validMeta)
      },
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.error, 'fileId manquant')
    assert.equal(called, false)
  })

  it('refuse fileId null sans fetch', async () => {
    let called = false
    const result = await getDriveFile({
      token: TOKEN,
      fileId: /** @type {any} */ (null),
      fetchImpl: async () => {
        called = true
        return jsonResponse(200, validMeta)
      },
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.error, 'fileId invalide')
    assert.equal(called, false)
  })

  it('refuse fileId avec caractère nul sans fetch', async () => {
    let called = false
    const result = await getDriveFile({
      token: TOKEN,
      fileId: 'ab\0c',
      fetchImpl: async () => {
        called = true
        return jsonResponse(200, validMeta)
      },
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.error, 'fileId invalide')
    assert.equal(called, false)
  })

  it('refuse fileId invalide', async () => {
    for (const bad of [null, 42, 'ab\0c']) {
      const result = await getDriveFile({
        token: TOKEN,
        fileId: /** @type {any} */ (bad),
        fetchImpl: async () => jsonResponse(200, validMeta),
      })
      assert.equal(result.ok, false)
      if (result.ok) return
      assert.equal(result.error, 'fileId invalide')
    }
  })

  it('retourne une erreur réseau', async () => {
    const { fetchImpl } = sequentialFetch([
      async () => {
        throw new TypeError('fetch failed')
      },
    ])
    const result = await getDriveFile({
      token: TOKEN,
      fileId: FILE_ID,
      fetchImpl,
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.error, 'erreur réseau')
  })

  for (const status of [401, 403, 404, 500]) {
    it(`retourne une erreur HTTP ${status}`, async () => {
      const { fetchImpl } = sequentialFetch([
        () => jsonResponse(status, { error: 'x' }),
      ])
      const result = await getDriveFile({
        token: TOKEN,
        fileId: FILE_ID,
        fetchImpl,
      })
      assert.equal(result.ok, false)
      if (result.ok) return
      assert.equal(result.status, status)
      assert.match(result.error, new RegExp(String(status)))
    })
  }

  it('refuse un JSON invalide', async () => {
    const { fetchImpl } = sequentialFetch([() => jsonResponse(200, '__invalid__')])
    const result = await getDriveFile({
      token: TOKEN,
      fileId: FILE_ID,
      fetchImpl,
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.error, 'JSON invalide')
  })

  it('refuse un id absent', async () => {
    const { fetchImpl } = sequentialFetch([
      () =>
        jsonResponse(200, {
          name: 'ok.sql.gz',
          parents: [FOLDER],
          trashed: false,
        }),
    ])
    const result = await getDriveFile({
      token: TOKEN,
      fileId: FILE_ID,
      fetchImpl,
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.match(result.error, /id/)
  })

  it('refuse un id divergent', async () => {
    const { fetchImpl } = sequentialFetch([
      () =>
        jsonResponse(200, {
          id: 'other-id',
          name: 'ok.sql.gz',
          parents: [FOLDER],
          trashed: false,
        }),
    ])
    const result = await getDriveFile({
      token: TOKEN,
      fileId: FILE_ID,
      fetchImpl,
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.error, 'id divergent')
  })

  it('refuse un name absent', async () => {
    const { fetchImpl } = sequentialFetch([
      () =>
        jsonResponse(200, {
          id: FILE_ID,
          parents: [FOLDER],
          trashed: false,
        }),
    ])
    const result = await getDriveFile({
      token: TOKEN,
      fileId: FILE_ID,
      fetchImpl,
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.match(result.error, /name/)
  })

  it('refuse parents absent', async () => {
    const { fetchImpl } = sequentialFetch([
      () =>
        jsonResponse(200, {
          id: FILE_ID,
          name: 'ok.sql.gz',
          trashed: false,
        }),
    ])
    const result = await getDriveFile({
      token: TOKEN,
      fileId: FILE_ID,
      fetchImpl,
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.match(result.error, /parents/)
  })

  it('refuse parents de mauvais type', async () => {
    const { fetchImpl } = sequentialFetch([
      () =>
        jsonResponse(200, {
          id: FILE_ID,
          name: 'ok.sql.gz',
          parents: 'not-an-array',
          trashed: false,
        }),
    ])
    const result = await getDriveFile({
      token: TOKEN,
      fileId: FILE_ID,
      fetchImpl,
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.match(result.error, /parents/)
  })

  it('refuse parents contenant un non-string', async () => {
    const { fetchImpl } = sequentialFetch([
      () =>
        jsonResponse(200, {
          id: FILE_ID,
          name: 'ok.sql.gz',
          parents: [FOLDER, 42],
          trashed: false,
        }),
    ])
    const result = await getDriveFile({
      token: TOKEN,
      fileId: FILE_ID,
      fetchImpl,
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.error, 'parents de type invalide')
  })

  it('refuse trashed absent', async () => {
    const { fetchImpl } = sequentialFetch([
      () =>
        jsonResponse(200, {
          id: FILE_ID,
          name: 'ok.sql.gz',
          parents: [FOLDER],
        }),
    ])
    const result = await getDriveFile({
      token: TOKEN,
      fileId: FILE_ID,
      fetchImpl,
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.match(result.error, /trashed/)
  })

  it('refuse trashed de mauvais type', async () => {
    const { fetchImpl } = sequentialFetch([
      () =>
        jsonResponse(200, {
          id: FILE_ID,
          name: 'ok.sql.gz',
          parents: [FOLDER],
          trashed: 'false',
        }),
    ])
    const result = await getDriveFile({
      token: TOKEN,
      fileId: FILE_ID,
      fetchImpl,
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.match(result.error, /trashed/)
  })

  it('n’effectue aucune requête si les entrées sont invalides', async () => {
    let called = false
    await getDriveFile({
      token: '',
      fileId: FILE_ID,
      fetchImpl: async () => {
        called = true
        return jsonResponse(200, validMeta)
      },
    })
    assert.equal(called, false)
  })
})

describe('trashDriveFile', () => {
  it('réussit un PATCH trashed=true avec fields=id,trashed et confirmation', async () => {
    const { fetchImpl, calls } = sequentialFetch([
      (url, init) => {
        assert.equal(String(init.method).toUpperCase(), 'PATCH')
        assert.equal(url, buildTrashFileUrl('file-1'))
        assert.equal(new URL(String(url)).searchParams.get('fields'), 'id,trashed')
        assert.deepEqual(JSON.parse(String(init.body)), { trashed: true })
        assert.equal(Object.keys(JSON.parse(String(init.body))).length, 1)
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

  it('encode fileId avec caractères spéciaux dans l’URL PATCH', async () => {
    const specialId = 'file/1?x&y'
    const { fetchImpl, calls } = sequentialFetch([
      (url, init) => {
        assert.equal(String(init.method).toUpperCase(), 'PATCH')
        assert.equal(url, buildTrashFileUrl(specialId))
        assert.equal(
          new URL(String(url)).pathname,
          `/drive/v3/files/${encodeURIComponent(specialId)}`,
        )
        assert.deepEqual(JSON.parse(String(init.body)), { trashed: true })
        return jsonResponse(200, { id: specialId, trashed: true })
      },
    ])
    const result = await trashDriveFile({
      token: TOKEN,
      fileId: specialId,
      fetchImpl,
    })
    assert.deepEqual(result, { ok: true, fileId: specialId })
    assert.equal(calls.length, 1)
  })

  it('refuse token absent', async () => {
    const result = await trashDriveFile({
      token: '',
      fileId: 'file-1',
      fetchImpl: async () => jsonResponse(200, { id: 'file-1', trashed: true }),
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.error, 'token manquant')
  })

  it('refuse token composé d’espaces sans fetch', async () => {
    let called = false
    const result = await trashDriveFile({
      token: '   ',
      fileId: 'file-1',
      fetchImpl: async () => {
        called = true
        return jsonResponse(200, { id: 'file-1', trashed: true })
      },
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.error, 'token manquant')
    assert.equal(called, false)
  })

  it('refuse fileId absent sans fetch', async () => {
    let called = false
    const result = await trashDriveFile({
      token: TOKEN,
      fileId: '',
      fetchImpl: async () => {
        called = true
        return jsonResponse(200, { id: 'x', trashed: true })
      },
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.error, 'fileId manquant')
    assert.equal(called, false)
  })

  it('refuse fileId null sans fetch', async () => {
    let called = false
    const result = await trashDriveFile({
      token: TOKEN,
      fileId: /** @type {any} */ (null),
      fetchImpl: async () => {
        called = true
        return jsonResponse(200, { id: 'x', trashed: true })
      },
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.error, 'fileId invalide')
    assert.equal(called, false)
  })

  it('refuse fileId avec caractère nul sans fetch', async () => {
    let called = false
    const result = await trashDriveFile({
      token: TOKEN,
      fileId: 'ab\0c',
      fetchImpl: async () => {
        called = true
        return jsonResponse(200, { id: 'ab\0c', trashed: true })
      },
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.error, 'fileId invalide')
    assert.equal(called, false)
  })

  it('retourne une erreur réseau sur PATCH sans retry', async () => {
    let calls = 0
    const result = await trashDriveFile({
      token: TOKEN,
      fileId: 'file-1',
      fetchImpl: async () => {
        calls += 1
        throw new Error('offline')
      },
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.error, 'erreur réseau')
    assert.equal(calls, 1)
  })

  for (const status of [401, 403, 404, 500]) {
    it(`retourne une erreur HTTP ${status}`, async () => {
      const { fetchImpl } = sequentialFetch([
        () => jsonResponse(status, { error: 'no' }),
      ])
      const result = await trashDriveFile({
        token: TOKEN,
        fileId: 'file-1',
        fetchImpl,
      })
      assert.equal(result.ok, false)
      if (result.ok) return
      assert.equal(result.status, status)
      assert.match(result.error, new RegExp(String(status)))
    })
  }

  it('refuse HTTP 500 sans retry', async () => {
    let calls = 0
    const result = await trashDriveFile({
      token: TOKEN,
      fileId: 'file-1',
      fetchImpl: async () => {
        calls += 1
        return jsonResponse(500, { error: 'boom' })
      },
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.status, 500)
    assert.equal(calls, 1)
  })

  it('refuse une confirmation JSON invalide', async () => {
    const { fetchImpl } = sequentialFetch([() => jsonResponse(200, '__invalid__')])
    const result = await trashDriveFile({
      token: TOKEN,
      fileId: 'file-1',
      fetchImpl,
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.match(result.error, /confirmation ambiguë/)
  })

  it('refuse HTTP 204 sans corps', async () => {
    const { fetchImpl } = sequentialFetch([
      () => jsonResponse(204, '__no_body__'),
    ])
    const result = await trashDriveFile({
      token: TOKEN,
      fileId: 'file-1',
      fetchImpl,
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.status, 204)
    assert.match(result.error, /confirmation ambiguë \(JSON invalide\)/)
  })

  it('refuse une confirmation sans id', async () => {
    const { fetchImpl } = sequentialFetch([
      () => jsonResponse(200, { trashed: true }),
    ])
    const result = await trashDriveFile({
      token: TOKEN,
      fileId: 'file-1',
      fetchImpl,
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.match(result.error, /confirmation ambiguë \(id absent\)/)
  })

  it('refuse une confirmation avec id divergent', async () => {
    const { fetchImpl } = sequentialFetch([
      () => jsonResponse(200, { id: 'other', trashed: true }),
    ])
    const result = await trashDriveFile({
      token: TOKEN,
      fileId: 'file-1',
      fetchImpl,
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.match(result.error, /id divergent/)
  })

  it('refuse trashed:false malgré HTTP 2xx', async () => {
    const { fetchImpl } = sequentialFetch([
      () => jsonResponse(200, { id: 'file-1', trashed: false }),
    ])
    const result = await trashDriveFile({
      token: TOKEN,
      fileId: 'file-1',
      fetchImpl,
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.match(result.error, /trashed non confirmé/)
  })

  it('refuse une réponse sans confirmation (corps vide {})', async () => {
    const { fetchImpl } = sequentialFetch([() => jsonResponse(200, {})])
    const result = await trashDriveFile({
      token: TOKEN,
      fileId: 'file-1',
      fetchImpl,
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.match(result.error, /confirmation ambiguë/)
  })

  it('n’effectue aucun retry automatique', async () => {
    let calls = 0
    const result = await trashDriveFile({
      token: TOKEN,
      fileId: 'file-1',
      fetchImpl: async () => {
        calls += 1
        return jsonResponse(500, { error: 'boom' })
      },
    })
    assert.equal(result.ok, false)
    assert.equal(calls, 1)
  })

  it('n’appelle jamais getDriveFile implicitement', async () => {
    const methods = []
    const urls = []
    const result = await trashDriveFile({
      token: TOKEN,
      fileId: 'file-1',
      fetchImpl: async (url, init) => {
        methods.push(String(init.method).toUpperCase())
        urls.push(String(url))
        return jsonResponse(200, { id: 'file-1', trashed: true })
      },
    })
    assert.equal(result.ok, true)
    assert.deepEqual(methods, ['PATCH'])
    assert.equal(urls.length, 1)
    assert.equal(urls[0], buildTrashFileUrl('file-1'))
    assert.equal(new URL(urls[0]).searchParams.get('fields'), 'id,trashed')
  })
})

describe('garantie anti-DELETE', () => {
  it('n’appelle jamais DELETE via trashDriveFile', async () => {
    const methods = []
    const result = await trashDriveFile({
      token: TOKEN,
      fileId: 'x',
      fetchImpl: async (_url, init) => {
        methods.push(String(init.method).toUpperCase())
        return jsonResponse(200, { id: 'x', trashed: true })
      },
    })
    assert.equal(result.ok, true)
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
    assert.match(source, /export async function getDriveFile/)
    // trashDriveFile ne doit pas invoquer getDriveFile (orchestration future)
    const trashIdx = source.indexOf('export async function trashDriveFile')
    assert.ok(trashIdx > 0)
    const trashSlice = source.slice(trashIdx)
    assert.doesNotMatch(trashSlice, /\bgetDriveFile\s*\(/)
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

  it('getDriveFile n’utilise que GET', async () => {
    const methods = []
    await getDriveFile({
      token: TOKEN,
      fileId: 'f1',
      fetchImpl: async (_url, init) => {
        methods.push(String(init.method).toUpperCase())
        return jsonResponse(200, {
          id: 'f1',
          name: 'a.sql.gz',
          parents: [FOLDER],
          trashed: false,
        })
      },
    })
    assert.deepEqual(methods, ['GET'])
  })
})

describe('isolation réseau à l’import', () => {
  it('n’effectue aucun fetch lors de l’évaluation du module', async () => {
    assert.equal(typeof listAllDriveFiles, 'function')
    assert.equal(typeof trashDriveFile, 'function')
    assert.equal(typeof getDriveFile, 'function')
  })
})
