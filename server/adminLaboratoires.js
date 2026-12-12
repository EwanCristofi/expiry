import { createSql } from './db.js'
import {
  HttpError,
  internalHttpError,
  logServerError,
  publicHttpError,
} from './httpError.js'
import { parseRequiredName } from './parseRequiredName.js'
import { requireAuditUuid } from './securityAudit.js'
import { isLaboratoireTableSource } from './laboratoiresTableSource.js'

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
function mapRefRow(row) {
  const table_source = String(row.table_source ?? '')
  if (!isLaboratoireTableSource(table_source)) {
    throw new Error('table_source SQL inattendu')
  }
  return {
    id: String(row.id ?? ''),
    nom_generique:
      row.nom_generique == null || row.nom_generique === ''
        ? null
        : String(row.nom_generique),
    nom_laboratoire: String(row.nom_laboratoire ?? ''),
    table_source,
    created_at: toIsoOrNull(row.created_at),
    updated_at: toIsoOrNull(row.updated_at),
  }
}

/**
 * @param {Record<string, unknown>} row
 */
function mapGeneriqueItem(row) {
  return {
    nom_generique: String(row.nom_generique ?? ''),
    nb_noms: Number(row.nb_noms ?? 0),
  }
}

/**
 * Liste des noms génériques distincts (admin).
 * @param {unknown} q
 * @param {unknown} limit
 * @param {unknown} offset
 */
export async function listAdminLaboratoiresGeneriques(q, limit, offset) {
  const search = parseLaboratoiresSearchQuery(q)
  const { limit: safeLimit, offset: safeOffset } =
    normalizeLaboratoiresPagination(limit, offset)
  const sql = getSql()

  try {
    const rows = await sql`
      SELECT public.admin_laboratoires_generiques_list(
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
        mapGeneriqueItem(/** @type {Record<string, unknown>} */ (row)),
      ),
    }
  } catch (err) {
    if (err instanceof HttpError) throw err
    try {
      mapLaboratoireSqlError(err)
    } catch (mapped) {
      if (mapped instanceof HttpError) throw mapped
    }
    logServerError('adminLaboratoires/listGeneriques', err)
    throw internalHttpError(err)
  }
}

/**
 * @param {unknown} nomGeneriqueRaw
 */
export async function getAdminLaboratoireGenerique(nomGeneriqueRaw) {
  const nom_generique = parseRequiredName(nomGeneriqueRaw, {
    typeMessage: 'Le nom générique doit être une chaîne de caractères',
    emptyMessage: 'Le nom générique est obligatoire',
    tooLongMessage: 'Le nom générique ne peut pas dépasser 100 caractères',
  })
  const sql = getSql()

  try {
    const rows = await sql`
      SELECT public.admin_laboratoire_generique_get(${nom_generique}) AS result
    `
    const payload = unwrapJsonbResult(rows)
    const rowsRaw = Array.isArray(payload.rows) ? payload.rows : []
    return {
      nom_generique: String(payload.nom_generique ?? nom_generique),
      rows: rowsRaw.map((row) =>
        mapRefRow(/** @type {Record<string, unknown>} */ (row)),
      ),
    }
  } catch (err) {
    if (err instanceof HttpError) throw err
    try {
      mapLaboratoireSqlError(err)
    } catch (mapped) {
      if (mapped instanceof HttpError) throw mapped
    }
    logServerError('adminLaboratoires/getGenerique', err)
    throw internalHttpError(err)
  }
}

/**
 * @param {unknown} q
 * @param {unknown} limit
 * @param {unknown} offset
 */
export async function listAdminLaboratoiresUnclassified(q, limit, offset) {
  const search = parseLaboratoiresSearchQuery(q)
  const { limit: safeLimit, offset: safeOffset } =
    normalizeLaboratoiresPagination(limit, offset)
  const sql = getSql()

  try {
    const rows = await sql`
      SELECT public.admin_laboratoires_unclassified_list(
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
        mapRefRow(/** @type {Record<string, unknown>} */ (row)),
      ),
    }
  } catch (err) {
    if (err instanceof HttpError) throw err
    try {
      mapLaboratoireSqlError(err)
    } catch (mapped) {
      if (mapped instanceof HttpError) throw mapped
    }
    logServerError('adminLaboratoires/listUnclassified', err)
    throw internalHttpError(err)
  }
}

/**
 * Assigne ou efface le nom générique d’une ligne laboratoires_ref.
 * @param {unknown} idRaw
 * @param {unknown} nomGeneriqueRaw — null / '' pour déclasser
 */
export async function setAdminLaboratoireGenerique(idRaw, nomGeneriqueRaw) {
  const id = requireAuditUuid(idRaw, 'laboratoire_id')

  let nom_generique = null
  if (nomGeneriqueRaw != null && nomGeneriqueRaw !== '') {
    nom_generique = parseRequiredName(nomGeneriqueRaw, {
      typeMessage: 'Le nom générique doit être une chaîne de caractères',
      emptyMessage: 'Le nom générique est obligatoire',
      tooLongMessage: 'Le nom générique ne peut pas dépasser 100 caractères',
    })
  }

  const sql = getSql()

  try {
    const rows = await sql`
      SELECT public.admin_laboratoire_set_generique(
        ${id}::uuid,
        ${nom_generique}
      ) AS result
    `
    const payload = unwrapJsonbResult(rows)
    const row =
      payload.row &&
      typeof payload.row === 'object' &&
      !Array.isArray(payload.row)
        ? /** @type {Record<string, unknown>} */ (payload.row)
        : null
    if (!row) {
      throw new Error('Réponse set_generique incomplète')
    }
    return mapRefRow(row)
  } catch (err) {
    if (err instanceof HttpError) throw err
    try {
      mapLaboratoireSqlError(err)
    } catch (mapped) {
      if (mapped instanceof HttpError) throw mapped
    }
    logServerError('adminLaboratoires/setGenerique', err)
    throw internalHttpError(err)
  }
}
