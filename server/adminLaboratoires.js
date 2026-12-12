import { createSql } from './db.js'
import {
  HttpError,
  internalHttpError,
  logServerError,
  publicHttpError,
} from './httpError.js'
import { parseRequiredName } from './parseRequiredName.js'
import { requireAuditUuid } from './securityAudit.js'

/** Sources d’alias autorisées (M026 / lot 1). */
export const LABORATOIRE_ALIAS_SOURCES = Object.freeze([
  'manuel',
  'csv',
  'bdpm',
  'lgo',
  'seed',
])

const ALIAS_SOURCE_SET = new Set(LABORATOIRE_ALIAS_SOURCES)

/** Source imposée pour les créations via l’admin lot 1. */
export const LABORATOIRE_ALIAS_SOURCE_MANUEL = 'manuel'

export const LABORATOIRES_DEFAULT_LIMIT = 50
export const LABORATOIRES_MAX_LIMIT = 100
export const LABORATOIRES_MAX_OFFSET = 10_000

export const LABORATOIRES_OFFSET_TOO_LARGE_MESSAGE =
  `La pagination est limitée à un décalage de ${LABORATOIRES_MAX_OFFSET} résultats. Affinez la recherche.`

/** @type {null | (() => ReturnType<typeof createSql>)} */
let adminLaboratoiresSqlFactoryForTests = null

/**
 * Injection du client SQL (tests uniquement). Passer `null` pour restaurer Neon.
 * @param {null | (() => ReturnType<typeof createSql>)} factory
 */
export function setAdminLaboratoiresSqlFactoryForTests(factory) {
  adminLaboratoiresSqlFactoryForTests = factory
}

function getSql() {
  return adminLaboratoiresSqlFactoryForTests
    ? adminLaboratoiresSqlFactoryForTests()
    : createSql()
}

/**
 * Normalisation M026 : lower(btrim(value)).
 * @param {string} value
 * @returns {string}
 */
export function normalizeLaboratoireKey(value) {
  return String(value).trim().toLowerCase()
}

/**
 * Échappe `%`, `_` et `!` pour un motif LIKE avec `ESCAPE '!'`.
 * Les caractères saisis par l’utilisateur restent littéraux.
 * @param {string} value
 * @returns {string}
 */
export function escapeLaboratoireLikePattern(value) {
  return String(value)
    .replace(/!/g, '!!')
    .replace(/%/g, '!%')
    .replace(/_/g, '!_')
}

/**
 * @param {unknown} limit
 * @param {unknown} offset
 * @returns {{ limit: number, offset: number }}
 */
export function normalizeLaboratoiresPagination(limit, offset) {
  const rawLimit = Number(limit)
  const truncatedLimit = Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : NaN
  const safeLimit =
    Number.isFinite(truncatedLimit) && truncatedLimit >= 1
      ? Math.min(truncatedLimit, LABORATOIRES_MAX_LIMIT)
      : LABORATOIRES_DEFAULT_LIMIT

  const rawOffset = Number(offset)
  const truncatedOffset = Number.isFinite(rawOffset)
    ? Math.trunc(rawOffset)
    : NaN

  if (
    Number.isFinite(truncatedOffset) &&
    truncatedOffset > LABORATOIRES_MAX_OFFSET
  ) {
    throw publicHttpError(LABORATOIRES_OFFSET_TOO_LARGE_MESSAGE, 400)
  }

  const safeOffset = Number.isFinite(truncatedOffset)
    ? Math.max(truncatedOffset, 0)
    : 0

  return { limit: safeLimit, offset: safeOffset }
}

/**
 * @param {unknown} raw
 * @returns {string | null}
 */
export function parseLaboratoiresSearchQuery(raw) {
  if (raw == null || raw === '') return null
  if (typeof raw !== 'string') {
    throw publicHttpError('Le paramètre q doit être une chaîne', 400)
  }
  const q = raw.trim()
  if (!q) return null
  if (q.length > 200) {
    throw publicHttpError('La recherche ne peut pas dépasser 200 caractères', 400)
  }
  return q
}

/**
 * Déballe le JSONB renvoyé par Neon (`rows[0].result` objet ou string JSON).
 * Exporté pour tests unitaires (M-04).
 * @param {unknown} rows
 * @returns {Record<string, unknown>}
 */
export function unwrapJsonbResult(rows) {
  const raw = Array.isArray(rows) ? rows[0]?.result : undefined
  if (raw == null) {
    throw new Error('Réponse SQL laboratoires vide')
  }
  if (typeof raw === 'string') {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Réponse SQL laboratoires JSON invalide')
    }
    return /** @type {Record<string, unknown>} */ (parsed)
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return /** @type {Record<string, unknown>} */ (raw)
  }
  throw new Error('Réponse SQL laboratoires de type inattendu')
}

/**
 * Mappe uniquement les SQLSTATE / messages métier contrôlés (`expiry:*`).
 * Un `22023` inattendu n’est PAS converti en 400 (M-05).
 * Exporté pour tests unitaires.
 * @param {unknown} err
 * @returns {never}
 */
export function mapLaboratoireSqlError(err) {
  const code = String(
    /** @type {{ code?: unknown, cause?: { code?: unknown } }} */ (err)?.code ??
      /** @type {{ cause?: { code?: unknown } }} */ (err)?.cause?.code ??
      '',
  )
  const message = String(
    /** @type {{ message?: unknown, cause?: { message?: unknown } }} */ (err)
      ?.message ??
      /** @type {{ cause?: { message?: unknown } }} */ (err)?.cause?.message ??
      '',
  )

  if (code === 'P0404' || /expiry:not_found/i.test(message)) {
    throw publicHttpError('Laboratoire introuvable', 404)
  }
  if (/expiry:offset_too_large/i.test(message)) {
    throw publicHttpError(LABORATOIRES_OFFSET_TOO_LARGE_MESSAGE, 400)
  }
  if (/expiry:bad_param/i.test(message)) {
    throw publicHttpError('Paramètres invalides', 400)
  }
  throw err
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function toIsoOrNull(value) {
  if (value == null || value === '') return null
  const d = new Date(/** @type {string | number | Date} */ (value))
  if (Number.isNaN(d.getTime())) return null
  return d.toISOString()
}

/**
 * @param {Record<string, unknown>} row
 */
function mapLaboratoire(row) {
  return {
    id: String(row.id ?? ''),
    nom_canonique: String(row.nom_canonique ?? ''),
    nom_normalise: String(row.nom_normalise ?? ''),
    created_at: toIsoOrNull(row.created_at),
    updated_at: toIsoOrNull(row.updated_at),
  }
}

/**
 * @param {Record<string, unknown>} row
 */
function mapAlias(row) {
  return {
    id: String(row.id ?? ''),
    laboratoire_id: String(row.laboratoire_id ?? ''),
    alias: String(row.alias ?? ''),
    alias_normalise: String(row.alias_normalise ?? ''),
    source: String(row.source ?? ''),
    created_at: toIsoOrNull(row.created_at),
  }
}

/**
 * @param {string} message
 * @param {string} code
 * @param {ReturnType<typeof mapLaboratoire> | null} [existing]
 * @param {ReturnType<typeof mapAlias> | null} [existingAlias]
 */
function conflictError(message, code, existing = null, existingAlias = null) {
  const err = publicHttpError(message, 409, { code })
  if (existing) err.existing = existing
  if (existingAlias) err.existing_alias = existingAlias
  return err
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
export function isAdminLaboratoireConflictError(err) {
  return (
    err instanceof HttpError &&
    err.expose === true &&
    err.status === 409 &&
    typeof err.code === 'string' &&
    (err.code === 'LABORATOIRE_NOM_CONFLICT' ||
      err.code === 'LABORATOIRE_ALIAS_CONFLICT')
  )
}

/**
 * Corps JSON 409 avec laboratoire / alias existant si disponible.
 * @param {HttpError & { existing?: unknown, existing_alias?: unknown }} err
 */
export function laboratoireConflictBody(err) {
  /** @type {Record<string, unknown>} */
  const body = {
    error: err.message,
    code: err.code,
  }
  if (err.existing != null) body.existing = err.existing
  if (err.existing_alias != null) body.existing_alias = err.existing_alias
  return body
}

/**
 * @param {unknown} q
 * @param {unknown} limit
 * @param {unknown} offset
 */
export async function listAdminLaboratoires(q, limit, offset) {
  const search = parseLaboratoiresSearchQuery(q)
  const { limit: safeLimit, offset: safeOffset } =
    normalizeLaboratoiresPagination(limit, offset)
  const sql = getSql()

  try {
    const rows = await sql`
      SELECT public.admin_laboratoires_list(
        ${search},
        ${safeLimit}::integer,
        ${safeOffset}::integer
      ) AS result
    `
    const payload = unwrapJsonbResult(rows)
    const itemsRaw = Array.isArray(payload.items) ? payload.items : []
    return {
      total: Number(payload.total ?? 0),
      limit: Number(payload.limit ?? safeLimit),
      offset: Number(payload.offset ?? safeOffset),
      items: itemsRaw.map((row) =>
        mapLaboratoire(/** @type {Record<string, unknown>} */ (row)),
      ),
    }
  } catch (err) {
    if (err instanceof HttpError) throw err
    try {
      mapLaboratoireSqlError(err)
    } catch (mapped) {
      if (mapped instanceof HttpError) throw mapped
    }
    logServerError('adminLaboratoires/list', err)
    throw internalHttpError(err)
  }
}

/**
 * @param {unknown} nomCanoniqueRaw
 */
export async function createAdminLaboratoire(nomCanoniqueRaw) {
  const nom_canonique = parseRequiredName(nomCanoniqueRaw, {
    typeMessage: 'Le nom canonique doit être une chaîne de caractères',
    emptyMessage: 'Le nom canonique est obligatoire',
    tooLongMessage: 'Le nom canonique ne peut pas dépasser 100 caractères',
  })
  const sql = getSql()

  try {
    const rows = await sql`
      SELECT public.admin_laboratoire_create(${nom_canonique}) AS result
    `
    const payload = unwrapJsonbResult(rows)
    if (payload.ok === false) {
      if (payload.code === 'LABORATOIRE_NOM_CONFLICT') {
        const existing =
          payload.existing &&
          typeof payload.existing === 'object' &&
          !Array.isArray(payload.existing)
            ? mapLaboratoire(
                /** @type {Record<string, unknown>} */ (payload.existing),
              )
            : null
        throw conflictError(
          'Un laboratoire avec ce nom existe déjà',
          'LABORATOIRE_NOM_CONFLICT',
          existing,
        )
      }
      logServerError('adminLaboratoires/create unexpected conflict payload', {
        code: payload.code,
      })
      throw internalHttpError()
    }

    const lab =
      payload.laboratoire &&
      typeof payload.laboratoire === 'object' &&
      !Array.isArray(payload.laboratoire)
        ? /** @type {Record<string, unknown>} */ (payload.laboratoire)
        : null
    if (!lab) {
      throw new Error('Réponse create laboratoire incomplète')
    }
    return mapLaboratoire(lab)
  } catch (err) {
    if (err instanceof HttpError) throw err
    try {
      mapLaboratoireSqlError(err)
    } catch (mapped) {
      if (mapped instanceof HttpError) throw mapped
    }
    logServerError('adminLaboratoires/create', err)
    throw internalHttpError(err)
  }
}

/**
 * @param {unknown} idRaw
 */
export async function getAdminLaboratoire(idRaw) {
  const id = requireAuditUuid(idRaw, 'laboratoire_id')
  const sql = getSql()

  try {
    const rows = await sql`
      SELECT public.admin_laboratoire_get(${id}::uuid) AS result
    `
    const payload = unwrapJsonbResult(rows)
    const lab =
      payload.laboratoire &&
      typeof payload.laboratoire === 'object' &&
      !Array.isArray(payload.laboratoire)
        ? /** @type {Record<string, unknown>} */ (payload.laboratoire)
        : null
    if (!lab) {
      throw publicHttpError('Laboratoire introuvable', 404)
    }
    const aliasesRaw = Array.isArray(payload.aliases) ? payload.aliases : []
    return {
      laboratoire: mapLaboratoire(lab),
      aliases: aliasesRaw.map((row) =>
        mapAlias(/** @type {Record<string, unknown>} */ (row)),
      ),
    }
  } catch (err) {
    if (err instanceof HttpError) throw err
    try {
      mapLaboratoireSqlError(err)
    } catch (mapped) {
      if (mapped instanceof HttpError) throw mapped
    }
    logServerError('adminLaboratoires/get', err)
    throw internalHttpError(err)
  }
}

/**
 * @param {unknown} idRaw
 * @param {unknown} aliasRaw
 * @param {unknown} [sourceRaw]
 */
export async function createAdminLaboratoireAlias(idRaw, aliasRaw, sourceRaw) {
  const laboratoireId = requireAuditUuid(idRaw, 'laboratoire_id')

  if (sourceRaw !== undefined && sourceRaw !== null) {
    if (typeof sourceRaw !== 'string') {
      throw publicHttpError('La source doit être une chaîne de caractères', 400)
    }
    const source = sourceRaw.trim().toLowerCase()
    if (!ALIAS_SOURCE_SET.has(source)) {
      throw publicHttpError(
        'Source d’alias non autorisée (manuel, csv, bdpm, lgo, seed)',
        400,
      )
    }
    if (source !== LABORATOIRE_ALIAS_SOURCE_MANUEL) {
      throw publicHttpError(
        'Seule la source « manuel » est acceptée pour cet endpoint',
        400,
      )
    }
  }

  const alias = parseRequiredName(aliasRaw, {
    typeMessage: 'L’alias doit être une chaîne de caractères',
    emptyMessage: 'L’alias est obligatoire',
    tooLongMessage: 'L’alias ne peut pas dépasser 100 caractères',
  })
  const sql = getSql()

  try {
    const rows = await sql`
      SELECT public.admin_laboratoire_alias_create(
        ${laboratoireId}::uuid,
        ${alias}
      ) AS result
    `
    const payload = unwrapJsonbResult(rows)
    if (payload.ok === false) {
      if (payload.code === 'LABORATOIRE_ALIAS_CONFLICT') {
        const existing =
          payload.existing &&
          typeof payload.existing === 'object' &&
          !Array.isArray(payload.existing)
            ? mapLaboratoire(
                /** @type {Record<string, unknown>} */ (payload.existing),
              )
            : null
        const existingAlias =
          payload.existing_alias &&
          typeof payload.existing_alias === 'object' &&
          !Array.isArray(payload.existing_alias)
            ? mapAlias(
                /** @type {Record<string, unknown>} */ (payload.existing_alias),
              )
            : null
        throw conflictError(
          'Cet alias est déjà associé à un laboratoire',
          'LABORATOIRE_ALIAS_CONFLICT',
          existing,
          existingAlias,
        )
      }
      logServerError('adminLaboratoires/createAlias unexpected conflict payload', {
        code: payload.code,
      })
      throw internalHttpError()
    }

    const aliasRow =
      payload.alias &&
      typeof payload.alias === 'object' &&
      !Array.isArray(payload.alias)
        ? /** @type {Record<string, unknown>} */ (payload.alias)
        : null
    if (!aliasRow) {
      throw new Error('Réponse create alias incomplète')
    }
    return mapAlias(aliasRow)
  } catch (err) {
    if (err instanceof HttpError) throw err
    try {
      mapLaboratoireSqlError(err)
    } catch (mapped) {
      if (mapped instanceof HttpError) throw mapped
    }
    logServerError('adminLaboratoires/createAlias', err)
    throw internalHttpError(err)
  }
}
