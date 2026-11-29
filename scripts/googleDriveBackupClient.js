/**
 * Client Google Drive mockable pour la rétention des backups (Audit 11-E — étape B / F-01).
 * Aucun appel réseau à l'import. Les appels HTTP passent par fetch injecté.
 *
 * Suppression définitive interdite : seul PATCH `{ trashed: true }` est exposé.
 * getDriveFile / trashDriveFile restent des primitives clientes (aucun orchestrateur apply).
 */

export const DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files'
export const DEFAULT_PAGE_SIZE = 100
export const GET_FILE_FIELDS = 'id,name,parents,trashed'
export const TRASH_FILE_FIELDS = 'id,trashed'

/**
 * @typedef {{ id: string, name: string, parents?: string[], trashed?: boolean, createdTime?: string }} DriveFile
 * @typedef {{
 *   id: string,
 *   name: string,
 *   parents: string[],
 *   trashed: boolean,
 * }} DriveFileMetadata
 * @typedef {{
 *   ok: true,
 *   files: DriveFile[],
 * } | {
 *   ok: false,
 *   error: string,
 *   incomplete?: boolean,
 *   status?: number,
 * }} ListDriveFilesResult
 * @typedef {{
 *   ok: true,
 *   file: DriveFileMetadata,
 * } | {
 *   ok: false,
 *   error: string,
 *   status?: number,
 * }} GetDriveFileResult
 * @typedef {{
 *   ok: true,
 *   fileId: string,
 * } | {
 *   ok: false,
 *   error: string,
 *   status?: number,
 * }} TrashDriveFileResult
 */

/**
 * Valide un folderId avant insertion dans une requête Drive.
 * @param {unknown} folderId
 * @returns {folderId is string}
 */
export function isValidFolderId(folderId) {
  return (
    typeof folderId === 'string' &&
    folderId.length > 0 &&
    !folderId.includes('\0')
  )
}

/**
 * Échappe une valeur pour un littéral entre apostrophes du langage de
 * requête Google Drive (search files).
 * Règle API : `\` → `\\`, `'` → `\'` (antislash d'abord).
 * @param {string} value
 * @returns {string}
 */
export function escapeDriveQueryLiteral(value) {
  if (!isValidFolderId(value)) {
    throw new TypeError('escapeDriveQueryLiteral: valeur invalide')
  }
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

/**
 * Construit le filtre `q` (littéral folderId échappé + trashed=false).
 * @param {string} folderId
 * @returns {string}
 */
export function buildFolderFilesQuery(folderId) {
  if (!isValidFolderId(folderId)) {
    throw new TypeError('buildFolderFilesQuery: folderId invalide')
  }
  const literal = escapeDriveQueryLiteral(folderId)
  return `'${literal}' in parents and trashed=false`
}

/**
 * Construit l'URL list Drive v3 (pageSize=100, champs minimaux).
 * @param {{ folderId: string, pageToken?: string|null, pageSize?: number }} params
 */
export function buildListFilesUrl({ folderId, pageToken = null, pageSize = DEFAULT_PAGE_SIZE }) {
  const q = buildFolderFilesQuery(folderId)
  const url = new URL(DRIVE_FILES_URL)
  url.searchParams.set('q', q)
  url.searchParams.set('pageSize', String(pageSize))
  url.searchParams.set(
    'fields',
    'nextPageToken,files(id,name,parents,trashed,createdTime)',
  )
  url.searchParams.set('spaces', 'drive')
  if (pageToken) {
    url.searchParams.set('pageToken', pageToken)
  }
  return url.toString()
}

/**
 * @param {string} fileId
 */
export function buildFileUrl(fileId) {
  return `${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}`
}

/**
 * URL GET métadonnées d'un fichier (champs minimaux pour la rétention).
 * @param {string} fileId
 */
export function buildGetFileUrl(fileId) {
  if (!isValidFileId(fileId)) {
    throw new TypeError('buildGetFileUrl: fileId invalide')
  }
  const url = new URL(buildFileUrl(fileId))
  url.searchParams.set('fields', GET_FILE_FIELDS)
  return url.toString()
}

/**
 * URL PATCH corbeille (champs de confirmation uniquement).
 * @param {string} fileId
 */
export function buildTrashFileUrl(fileId) {
  if (!isValidFileId(fileId)) {
    throw new TypeError('buildTrashFileUrl: fileId invalide')
  }
  const url = new URL(buildFileUrl(fileId))
  url.searchParams.set('fields', TRASH_FILE_FIELDS)
  return url.toString()
}

/**
 * @param {unknown} fileId
 * @returns {fileId is string}
 */
export function isValidFileId(fileId) {
  return (
    typeof fileId === 'string' &&
    fileId.length > 0 &&
    !fileId.includes('\0')
  )
}

/**
 * Token Bearer non vide (refuse espaces seuls).
 * @param {unknown} token
 * @returns {token is string}
 */
export function isValidAccessToken(token) {
  return typeof token === 'string' && token.trim().length > 0
}

/**
 * fetchPage par défaut (réel). Les tests injectent toujours un mock.
 * @param {string} url
 * @param {RequestInit} init
 */
async function defaultFetchPage(url, init) {
  return fetch(url, init)
}

/**
 * Liste tous les fichiers d'un dossier Drive, pagination complète obligatoire.
 *
 * @param {{
 *   token: string,
 *   folderId: string,
 *   fetchPage?: (url: string, init: RequestInit) => Promise<Response>,
 *   pageSize?: number,
 * }} options
 * @returns {Promise<ListDriveFilesResult>}
 */
export async function listAllDriveFiles({
  token,
  folderId,
  fetchPage = defaultFetchPage,
  pageSize = DEFAULT_PAGE_SIZE,
}) {
  if (typeof token !== 'string' || token.length === 0) {
    return { ok: false, error: 'token manquant' }
  }
  if (!isValidFolderId(folderId)) {
    return { ok: false, error: 'folderId invalide' }
  }
  if (typeof fetchPage !== 'function') {
    return { ok: false, error: 'fetchPage invalide' }
  }

  /** @type {DriveFile[]} */
  const collected = []
  /** @type {Set<string>} */
  const seenPageTokens = new Set()
  let pageToken = null
  let pageCount = 0

  for (;;) {
    pageCount += 1
    if (pageCount > 10_000) {
      return {
        ok: false,
        error: 'pagination trop longue',
        incomplete: true,
      }
    }

    let url
    try {
      url = buildListFilesUrl({ folderId, pageToken, pageSize })
    } catch {
      return { ok: false, error: 'folderId invalide', incomplete: true }
    }
    let response
    try {
      response = await fetchPage(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
      })
    } catch {
      return {
        ok: false,
        error: 'erreur réseau',
        incomplete: true,
      }
    }

    if (!response || typeof response.status !== 'number') {
      return {
        ok: false,
        error: 'réponse HTTP invalide',
        incomplete: true,
      }
    }

    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        error: `HTTP ${response.status}`,
        status: response.status,
        incomplete: true,
      }
    }

    if (response.status < 200 || response.status >= 300) {
      return {
        ok: false,
        error: `HTTP ${response.status}`,
        status: response.status,
        incomplete: true,
      }
    }

    let body
    try {
      body = await response.json()
    } catch {
      return {
        ok: false,
        error: 'JSON invalide',
        incomplete: true,
        status: response.status,
      }
    }

    if (body == null || typeof body !== 'object' || !Array.isArray(body.files)) {
      return {
        ok: false,
        error: 'réponse sans tableau files',
        incomplete: true,
        status: response.status,
      }
    }

    for (const raw of body.files) {
      if (raw == null || typeof raw !== 'object') continue
      if (raw.trashed === true) continue
      const parents = Array.isArray(raw.parents) ? raw.parents : []
      if (!parents.includes(folderId)) continue
      if (typeof raw.id !== 'string' || raw.id.length === 0) continue
      if (typeof raw.name !== 'string') continue
      collected.push({
        id: raw.id,
        name: raw.name,
        parents: [...parents],
        trashed: false,
        ...(typeof raw.createdTime === 'string'
          ? { createdTime: raw.createdTime }
          : {}),
      })
    }

    const next = body.nextPageToken
    if (next == null || next === '') {
      return { ok: true, files: collected }
    }

    if (typeof next !== 'string') {
      return {
        ok: false,
        error: 'nextPageToken invalide',
        incomplete: true,
      }
    }

    if (seenPageTokens.has(next)) {
      return {
        ok: false,
        error: 'token de pagination répété',
        incomplete: true,
      }
    }
    seenPageTokens.add(next)
    // Aussi détecter si le token renvoyé est identique à celui qu'on vient d'envoyer
    if (pageToken !== null && next === pageToken) {
      return {
        ok: false,
        error: 'token de pagination répété',
        incomplete: true,
      }
    }
    pageToken = next
  }
}

/**
 * Relit les métadonnées d'un fichier Drive (GET uniquement).
 * N'accepte que des champs validés ; aucun champ absent n'est inventé.
 *
 * @param {{
 *   token: string,
 *   fileId: string,
 *   fetchImpl?: (url: string, init: RequestInit) => Promise<Response>,
 * }} options
 * @returns {Promise<GetDriveFileResult>}
 */
export async function getDriveFile({
  token,
  fileId,
  fetchImpl = defaultFetchPage,
}) {
  if (!isValidAccessToken(token)) {
    return { ok: false, error: 'token manquant' }
  }
  if (!isValidFileId(fileId)) {
    return {
      ok: false,
      error:
        typeof fileId === 'string' && fileId.length === 0
          ? 'fileId manquant'
          : 'fileId invalide',
    }
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, error: 'fetchImpl invalide' }
  }

  let url
  try {
    url = buildGetFileUrl(fileId)
  } catch {
    return { ok: false, error: 'fileId invalide' }
  }

  let response
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
    })
  } catch {
    return { ok: false, error: 'erreur réseau' }
  }

  if (!response || typeof response.status !== 'number') {
    return { ok: false, error: 'réponse HTTP invalide' }
  }

  if (response.status < 200 || response.status >= 300) {
    return {
      ok: false,
      error: `HTTP ${response.status}`,
      status: response.status,
    }
  }

  let body
  try {
    body = await response.json()
  } catch {
    return {
      ok: false,
      error: 'JSON invalide',
      status: response.status,
    }
  }

  const parsed = parseDriveFileMetadata(body, fileId)
  if (!parsed.ok) {
    return {
      ok: false,
      error: parsed.error,
      status: response.status,
    }
  }

  return { ok: true, file: parsed.file }
}

/**
 * Met un fichier à la corbeille (PATCH uniquement — jamais DELETE).
 * Exige une confirmation JSON : id identique + trashed === true.
 * N'appelle jamais getDriveFile (la vérification pré/post est à l'orchestration).
 *
 * @param {{
 *   token: string,
 *   fileId: string,
 *   fetchImpl?: (url: string, init: RequestInit) => Promise<Response>,
 * }} options
 * @returns {Promise<TrashDriveFileResult>}
 */
export async function trashDriveFile({
  token,
  fileId,
  fetchImpl = defaultFetchPage,
}) {
  if (!isValidAccessToken(token)) {
    return { ok: false, error: 'token manquant' }
  }
  if (!isValidFileId(fileId)) {
    return {
      ok: false,
      error:
        typeof fileId === 'string' && fileId.length === 0
          ? 'fileId manquant'
          : 'fileId invalide',
    }
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, error: 'fetchImpl invalide' }
  }

  let url
  try {
    url = buildTrashFileUrl(fileId)
  } catch {
    return { ok: false, error: 'fileId invalide' }
  }
  const init = {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ trashed: true }),
  }

  if (String(init.method).toUpperCase() === 'DELETE') {
    return { ok: false, error: 'DELETE interdit' }
  }

  let response
  try {
    response = await fetchImpl(url, init)
  } catch {
    return { ok: false, error: 'erreur réseau' }
  }

  if (!response || typeof response.status !== 'number') {
    return { ok: false, error: 'réponse HTTP invalide' }
  }

  if (response.status < 200 || response.status >= 300) {
    return {
      ok: false,
      error: `HTTP ${response.status}`,
      status: response.status,
    }
  }

  let body
  try {
    body = await response.json()
  } catch {
    return {
      ok: false,
      error: 'confirmation ambiguë (JSON invalide)',
      status: response.status,
    }
  }

  if (body == null || typeof body !== 'object') {
    return {
      ok: false,
      error: 'confirmation ambiguë (métadonnées absentes)',
      status: response.status,
    }
  }

  const confirmedId = /** @type {{ id?: unknown, trashed?: unknown }} */ (body).id
  const confirmedTrashed =
    /** @type {{ id?: unknown, trashed?: unknown }} */ (body).trashed

  if (typeof confirmedId !== 'string' || confirmedId.length === 0) {
    return {
      ok: false,
      error: 'confirmation ambiguë (id absent)',
      status: response.status,
    }
  }
  if (confirmedId !== fileId) {
    return {
      ok: false,
      error: 'confirmation ambiguë (id divergent)',
      status: response.status,
    }
  }
  if (confirmedTrashed !== true) {
    return {
      ok: false,
      error: 'confirmation ambiguë (trashed non confirmé)',
      status: response.status,
    }
  }

  return { ok: true, fileId }
}

/**
 * @param {unknown} body
 * @param {string} expectedFileId
 * @returns {{ ok: true, file: DriveFileMetadata } | { ok: false, error: string }}
 */
function parseDriveFileMetadata(body, expectedFileId) {
  if (body == null || typeof body !== 'object') {
    return { ok: false, error: 'métadonnées manquantes' }
  }

  const raw = /** @type {{ id?: unknown, name?: unknown, parents?: unknown, trashed?: unknown }} */ (
    body
  )

  if (typeof raw.id !== 'string' || raw.id.length === 0) {
    return { ok: false, error: 'id absent ou invalide' }
  }
  if (raw.id !== expectedFileId) {
    return { ok: false, error: 'id divergent' }
  }
  if (typeof raw.name !== 'string' || raw.name.length === 0) {
    return { ok: false, error: 'name absent ou invalide' }
  }
  if (!Array.isArray(raw.parents)) {
    return { ok: false, error: 'parents absent ou invalide' }
  }
  for (const parent of raw.parents) {
    if (typeof parent !== 'string') {
      return { ok: false, error: 'parents de type invalide' }
    }
  }
  if (typeof raw.trashed !== 'boolean') {
    return { ok: false, error: 'trashed absent ou invalide' }
  }

  return {
    ok: true,
    file: {
      id: raw.id,
      name: raw.name,
      parents: [...raw.parents],
      trashed: raw.trashed,
    },
  }
}
