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

/** Contraintes UNIQUE M026 — collisions nom. */
const NOM_UNIQUE_CONSTRAINTS = new Set([
  'laboratoires_ref_nom_normalise_key',
  'laboratoires_ref_nom_canonique_key',
])

/** Contraintes UNIQUE M026 — collisions alias. */
const ALIAS_UNIQUE_CONSTRAINTS = new Set([
  'laboratoires_aliases_alias_normalise_key',
  'laboratoires_aliases_alias_key',
])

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
 * @param {unknown} err
 * @returns {string | null}
 */
function uniqueConstraintName(err) {
  if (!err || typeof err !== 'object') return null
  const e = /** @type {{ code?: unknown, constraint?: unknown, message?: unknown, detail?: unknown, cause?: unknown }} */ (
    err
  )
  const code = String(e.code ?? e.cause?.code ?? '')
  if (code !== '23505') return null

  const direct = String(e.constraint || '').trim()
  if (direct) return direct

  const causeConstraint =
    e.cause && typeof e.cause === 'object'
      ? String(
          /** @type {{ constraint?: unknown }} */ (e.cause).constraint || '',
        ).trim()
      : ''
  if (causeConstraint) return causeConstraint

  const blob = `${e.message ?? ''} ${e.detail ?? ''}`
  const match = blob.match(
    /constraint\s+"?(laboratoires_(?:ref|aliases)_[a-z0-9_]+)"?/i,
  )
  return match ? match[1] : null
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
    const searchKey = search ? normalizeLaboratoireKey(search) : null
    const likePattern = searchKey
      ? `%${escapeLaboratoireLikePattern(searchKey)}%`
      : null

    const rows = likePattern
      ? await sql`
          SELECT
            id,
            nom_canonique,
            nom_normalise,
            created_at,
            updated_at,
            COUNT(*) OVER()::int AS total_count
          FROM public.laboratoires_ref
          WHERE
            nom_normalise LIKE ${likePattern} ESCAPE '!'
            OR lower(nom_canonique) LIKE ${likePattern} ESCAPE '!'
          ORDER BY nom_normalise ASC, id ASC
          LIMIT ${safeLimit}
          OFFSET ${safeOffset}
        `
      : await sql`
          SELECT
            id,
            nom_canonique,
            nom_normalise,
            created_at,
            updated_at,
            COUNT(*) OVER()::int AS total_count
          FROM public.laboratoires_ref
          ORDER BY nom_normalise ASC, id ASC
          LIMIT ${safeLimit}
          OFFSET ${safeOffset}
        `

    const total = rows.length > 0 ? Number(rows[0].total_count ?? 0) : 0
    return {
      total,
      limit: safeLimit,
      offset: safeOffset,
      items: rows.map((row) =>
        mapLaboratoire(/** @type {Record<string, unknown>} */ (row)),
      ),
    }
  } catch (err) {
    if (err instanceof HttpError) throw err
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
  const nom_normalise = normalizeLaboratoireKey(nom_canonique)
  const sql = getSql()

  try {
    const rows = await sql`
      INSERT INTO public.laboratoires_ref (nom_canonique, nom_normalise)
      VALUES (${nom_canonique}, ${nom_normalise})
      RETURNING id, nom_canonique, nom_normalise, created_at, updated_at
    `
    return mapLaboratoire(/** @type {Record<string, unknown>} */ (rows[0]))
  } catch (err) {
    if (err instanceof HttpError) throw err
    const constraint = uniqueConstraintName(err)
    if (constraint && NOM_UNIQUE_CONSTRAINTS.has(constraint)) {
      const existing = await findLaboratoireByNomNormalise(nom_normalise)
      throw conflictError(
        'Un laboratoire avec ce nom existe déjà',
        'LABORATOIRE_NOM_CONFLICT',
        existing,
      )
    }
    if (/** @type {{ code?: unknown }} */ (err)?.code === '23505') {
      // 23505 hors contraintes labo connues → ne pas masquer en 409 métier.
      logServerError('adminLaboratoires/create unexpected unique', err)
      throw internalHttpError(err)
    }
    logServerError('adminLaboratoires/create', err)
    throw internalHttpError(err)
  }
}

/**
 * @param {string} nomNormalise
 * @returns {Promise<ReturnType<typeof mapLaboratoire> | null>}
 */
async function findLaboratoireByNomNormalise(nomNormalise) {
  const sql = getSql()
  try {
    const rows = await sql`
      SELECT id, nom_canonique, nom_normalise, created_at, updated_at
      FROM public.laboratoires_ref
      WHERE nom_normalise = ${nomNormalise}
      LIMIT 1
    `
    if (!rows[0]) return null
    return mapLaboratoire(/** @type {Record<string, unknown>} */ (rows[0]))
  } catch (err) {
    logServerError('adminLaboratoires/findByNomNormalise', err)
    return null
  }
}

/**
 * @param {unknown} idRaw
 */
export async function getAdminLaboratoire(idRaw) {
  const id = requireAuditUuid(idRaw, 'laboratoire_id')
  const sql = getSql()

  try {
    const labRows = await sql`
      SELECT id, nom_canonique, nom_normalise, created_at, updated_at
      FROM public.laboratoires_ref
      WHERE id = ${id}::uuid
      LIMIT 1
    `
    if (!labRows[0]) {
      throw publicHttpError('Laboratoire introuvable', 404)
    }

    const aliasRows = await sql`
      SELECT id, laboratoire_id, alias, alias_normalise, source, created_at
      FROM public.laboratoires_aliases
      WHERE laboratoire_id = ${id}::uuid
      ORDER BY alias_normalise ASC, id ASC
    `

    return {
      laboratoire: mapLaboratoire(
        /** @type {Record<string, unknown>} */ (labRows[0]),
      ),
      aliases: aliasRows.map((row) =>
        mapAlias(/** @type {Record<string, unknown>} */ (row)),
      ),
    }
  } catch (err) {
    if (err instanceof HttpError) throw err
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
  const alias_normalise = normalizeLaboratoireKey(alias)
  const sql = getSql()

  try {
    const labRows = await sql`
      SELECT id
      FROM public.laboratoires_ref
      WHERE id = ${laboratoireId}::uuid
      LIMIT 1
    `
    if (!labRows[0]) {
      throw publicHttpError('Laboratoire introuvable', 404)
    }

    const rows = await sql`
      INSERT INTO public.laboratoires_aliases (
        laboratoire_id,
        alias,
        alias_normalise,
        source
      )
      VALUES (
        ${laboratoireId}::uuid,
        ${alias},
        ${alias_normalise},
        ${LABORATOIRE_ALIAS_SOURCE_MANUEL}
      )
      RETURNING id, laboratoire_id, alias, alias_normalise, source, created_at
    `
    return mapAlias(/** @type {Record<string, unknown>} */ (rows[0]))
  } catch (err) {
    if (err instanceof HttpError) throw err
    const constraint = uniqueConstraintName(err)
    if (constraint && ALIAS_UNIQUE_CONSTRAINTS.has(constraint)) {
      const existingAlias = await findAliasByNormalise(alias_normalise)
      const existingLab = existingAlias
        ? await findLaboratoireById(existingAlias.laboratoire_id)
        : null
      throw conflictError(
        'Cet alias est déjà associé à un laboratoire',
        'LABORATOIRE_ALIAS_CONFLICT',
        existingLab,
        existingAlias,
      )
    }
    if (/** @type {{ code?: unknown }} */ (err)?.code === '23505') {
      logServerError('adminLaboratoires/createAlias unexpected unique', err)
      throw internalHttpError(err)
    }
    logServerError('adminLaboratoires/createAlias', err)
    throw internalHttpError(err)
  }
}

/**
 * @param {string} aliasNormalise
 */
async function findAliasByNormalise(aliasNormalise) {
  const sql = getSql()
  try {
    const rows = await sql`
      SELECT id, laboratoire_id, alias, alias_normalise, source, created_at
      FROM public.laboratoires_aliases
      WHERE alias_normalise = ${aliasNormalise}
      LIMIT 1
    `
    if (!rows[0]) return null
    return mapAlias(/** @type {Record<string, unknown>} */ (rows[0]))
  } catch (err) {
    logServerError('adminLaboratoires/findAliasByNormalise', err)
    return null
  }
}

/**
 * @param {string} id
 */
async function findLaboratoireById(id) {
  const sql = getSql()
  try {
    const rows = await sql`
      SELECT id, nom_canonique, nom_normalise, created_at, updated_at
      FROM public.laboratoires_ref
      WHERE id = ${id}::uuid
      LIMIT 1
    `
    if (!rows[0]) return null
    return mapLaboratoire(/** @type {Record<string, unknown>} */ (rows[0]))
  } catch (err) {
    logServerError('adminLaboratoires/findById', err)
    return null
  }
}
