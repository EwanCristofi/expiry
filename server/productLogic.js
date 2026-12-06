import {
  getAcl7Variant,
  getCodeVariants,
  preferLongerCodes,
} from './codes.js'
import { sql, withPharmacy } from './db.js'
import { fixMojibake } from './encoding.js'
import { HttpError, publicHttpError } from './httpError.js'
import {
  GTIN_PATTERN,
  hasValidGtinCheckDigit,
} from './gtinCheckDigit.js'
import {
  PARAPHARMA_REF_MONTHLY_QUOTA,
  normalizeParapharmaRefStatus,
} from './parapharmaRefQuota.js'
import { requireStrictBoolean } from './strictBoolean.js'
import {
  assertZoneInScope,
  ZONE_ACCESS_DENIED_MESSAGE,
} from './zoneScope.js'

/**
 * @typedef {import('./zoneScope.js').ZoneScope} ZoneScope
 */

/**
 * Scope absent / invalide → fail-closed (staff, aucune zone).
 * Le bypass admin n’est jamais implicite : uniquement `scope.isAdmin === true`
 * (posé par `resolveZoneScope` depuis le rôle DB).
 * @param {ZoneScope | null | undefined} scope
 * @returns {ZoneScope}
 */
function effectiveZoneScope(scope) {
  if (
    scope == null ||
    typeof scope !== 'object' ||
    typeof scope.isAdmin !== 'boolean' ||
    !Array.isArray(scope.zoneIds)
  ) {
    return { isAdmin: false, zoneIds: [] }
  }
  return {
    isAdmin: scope.isAdmin === true,
    zoneIds: scope.zoneIds,
  }
}

const NOM_PRODUIT_MAX_LENGTH = 255

/** FAIL-03 — Message public pour date de péremption illisible / impossible. */
export const SCAN_EXPIRY_DATE_INVALID_MESSAGE =
  'Date de péremption invalide (attendu AAAA-MM-JJ)'

/** FAIL-04 — Message public pour chiffre de contrôle GS1 Mod-10 incorrect. */
export const SCAN_GTIN_CHECK_DIGIT_INVALID_MESSAGE =
  'Code GTIN invalide (chiffre de contrôle incorrect)'

/** PARTIAL-07 — zoneId body (nombre JSON entier positif sûr). */
export const SCAN_ZONE_ID_INVALID_MESSAGE = 'Identifiant de zone invalide'

/** PARTIAL-07 — typeProduit / type_produit allowlist. */
export const SCAN_TYPE_PRODUIT_INVALID_MESSAGE = 'Type de produit invalide'

/** @type {readonly ['medicament', 'parapharma', 'parapharmacie', 'inconnu']} */
export const SCAN_TYPE_PRODUIT_ALLOWED = Object.freeze([
  'medicament',
  'parapharma',
  'parapharmacie',
  'inconnu',
])

const SCAN_TYPE_PRODUIT_SET = new Set(SCAN_TYPE_PRODUIT_ALLOWED)

/** F-02 — Limites strictes de l'import groupé de zones. */
export const BULK_ZONES_MAX_COUNT = 200
export const ZONE_NAME_MAX_LENGTH = 100

/** F-07 — Pagination de listExpiryChecks (offset borné). */
export const EXPIRY_CHECKS_DEFAULT_LIMIT = 100
export const EXPIRY_CHECKS_MAX_LIMIT = 200
/** Plafond d'offset pour éviter des parcours coûteux côté Neon. */
export const EXPIRY_CHECKS_MAX_OFFSET = 10_000

export const EXPIRY_CHECKS_OFFSET_TOO_LARGE_MESSAGE =
  `La pagination est limitée à un décalage de ${EXPIRY_CHECKS_MAX_OFFSET} résultats. Affinez la zone ou le filtre « contrôlés ».`

/**
 * Normalise limit / offset.
 * - limit : clamp 1…MAX (défaut 100), jamais illimité.
 * - offset invalide / négatif → 0.
 * - offset > MAX → HTTP 400 explicite (jamais de clamp silencieux).
 * @param {unknown} limit
 * @param {unknown} offset
 * @returns {{ limit: number, offset: number }}
 */
export function normalizeExpiryChecksPagination(limit, offset) {
  const rawLimit = Number(limit)
  const truncatedLimit = Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : NaN
  const safeLimit =
    Number.isFinite(truncatedLimit) && truncatedLimit >= 1
      ? Math.min(truncatedLimit, EXPIRY_CHECKS_MAX_LIMIT)
      : EXPIRY_CHECKS_DEFAULT_LIMIT

  const rawOffset = Number(offset)
  const truncatedOffset = Number.isFinite(rawOffset)
    ? Math.trunc(rawOffset)
    : NaN

  if (
    Number.isFinite(truncatedOffset) &&
    truncatedOffset > EXPIRY_CHECKS_MAX_OFFSET
  ) {
    throw publicHttpError(EXPIRY_CHECKS_OFFSET_TOO_LARGE_MESSAGE, 400)
  }

  const safeOffset = Number.isFinite(truncatedOffset)
    ? Math.max(truncatedOffset, 0)
    : 0

  return { limit: safeLimit, offset: safeOffset }
}

/** @type {typeof withPharmacy} */
let withPharmacyImpl = withPharmacy
/** @type {typeof sql} */
let sqlImpl = sql

/**
 * Injection DB pour les tests (scans / zones). Passer `null` pour restaurer.
 * @param {null | { withPharmacy?: typeof withPharmacy, sql?: typeof sql }} overrides
 */
export function setSaveScanDbForTests(overrides) {
  if (overrides == null) {
    withPharmacyImpl = withPharmacy
    sqlImpl = sql
    return
  }
  if (overrides.withPharmacy) withPharmacyImpl = overrides.withPharmacy
  if (overrides.sql) sqlImpl = overrides.sql
}

/** Alias explicite pour les tests zones / resolve. */
export const setProductLogicDbForTests = setSaveScanDbForTests

/**
 * @param {unknown} gtin
 * @returns {string}
 */
function normalizeScanGtin(gtin) {
  if (typeof gtin !== 'string') {
    throw publicHttpError(
      'Le code GTIN doit être une chaîne de caractères',
      400,
    )
  }
  const normalized = gtin.trim()
  if (!GTIN_PATTERN.test(normalized)) {
    throw publicHttpError(
      'Code GTIN invalide (attendu 8, 12, 13 ou 14 chiffres)',
      400,
    )
  }
  if (!hasValidGtinCheckDigit(normalized)) {
    throw publicHttpError(SCAN_GTIN_CHECK_DIGIT_INVALID_MESSAGE, 400)
  }
  return normalized
}

/**
 * @param {unknown} nomProduit
 * @returns {{ absent: true, value: undefined } | { absent: false, value: string }}
 */
function normalizeScanNomProduit(nomProduit) {
  if (nomProduit === undefined) {
    return { absent: true, value: undefined }
  }
  if (typeof nomProduit !== 'string') {
    throw publicHttpError(
      'Le nom du produit doit être une chaîne de caractères',
      400,
    )
  }
  const value = nomProduit.trim()
  if (value.length > NOM_PRODUIT_MAX_LENGTH) {
    throw publicHttpError(
      `Le nom du produit ne peut pas dépasser ${NOM_PRODUIT_MAX_LENGTH} caractères`,
      400,
    )
  }
  return { absent: false, value }
}

/**
 * FAIL-03 — Date de péremption `YYYY-MM-DD` calendairement réelle.
 * Parse composants numériques + round-trip `Date.UTC` (pas `new Date(string)`,
 * qui peut normaliser des dates impossibles).
 *
 * @param {unknown} value
 * @returns {string} date normalisée (trim) `YYYY-MM-DD`
 */
export function parseScanExpiryDate(value) {
  if (value == null || value === '') {
    throw publicHttpError('GTIN et date de péremption obligatoires', 400)
  }
  if (typeof value !== 'string') {
    throw publicHttpError(SCAN_EXPIRY_DATE_INVALID_MESSAGE, 400)
  }
  const trimmed = value.trim()
  if (!trimmed) {
    throw publicHttpError('GTIN et date de péremption obligatoires', 400)
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    throw publicHttpError(SCAN_EXPIRY_DATE_INVALID_MESSAGE, 400)
  }

  const year = Number(trimmed.slice(0, 4))
  const month = Number(trimmed.slice(5, 7))
  const day = Number(trimmed.slice(8, 10))
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day)
  ) {
    throw publicHttpError(SCAN_EXPIRY_DATE_INVALID_MESSAGE, 400)
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    throw publicHttpError(SCAN_EXPIRY_DATE_INVALID_MESSAGE, 400)
  }

  // Date.UTC normalise les jours hors mois ; le round-trip les refuse.
  const utc = new Date(Date.UTC(year, month - 1, day))
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    throw publicHttpError(SCAN_EXPIRY_DATE_INVALID_MESSAGE, 400)
  }

  return trimmed
}

/**
 * Code SQLSTATE PostgreSQL éventuel (err.code ou err.cause.code).
 * @param {unknown} err
 * @returns {string | undefined}
 */
function readPgSqlState(err) {
  if (err == null || typeof err !== 'object') return undefined
  const direct = /** @type {{ code?: unknown }} */ (err).code
  if (typeof direct === 'string' && /^[0-9A-Z]{5}$/i.test(direct)) {
    return direct.toUpperCase()
  }
  const cause = /** @type {{ cause?: unknown }} */ (err).cause
  if (cause && typeof cause === 'object') {
    const nested = /** @type {{ code?: unknown }} */ (cause).code
    if (typeof nested === 'string' && /^[0-9A-Z]{5}$/i.test(nested)) {
      return nested.toUpperCase()
    }
  }
  return undefined
}

/**
 * Résolution produit (référentiels partagés).
 * SELECT via withPharmacy → rôle expiry_app (pas de SELECT direct runtime).
 * @param {string} rawCode
 * @param {string} pharmacyId
 * @returns {Promise<{ nomProduit: string, typeProduit: 'medicament' | 'parapharma' } | null>}
 */
export async function resolveProductName(rawCode, pharmacyId) {
  if (!rawCode) return null

  const cleanCode = String(rawCode).trim()
  const baseVariants = getCodeVariants(cleanCode)
  const acl7 = getAcl7Variant(cleanCode)
  const medVariants = preferLongerCodes(
    acl7 ? [...baseVariants, acl7] : baseVariants,
  )
  const paraVariants = preferLongerCodes(baseVariants)

  for (const code of medVariants) {
    const [medResult] = await withPharmacyImpl(pharmacyId, [
      sqlImpl`
        SELECT nom_medicament FROM medicaments_ref
        WHERE TRIM(cip13::text) = ${code}
        LIMIT 1
      `,
    ])
    if (medResult?.[0]?.nom_medicament) {
      return {
        nomProduit: String(fixMojibake(medResult[0].nom_medicament)),
        typeProduit: 'medicament',
      }
    }
  }

  for (const code of paraVariants) {
    const [paraResult] = await withPharmacyImpl(pharmacyId, [
      sqlImpl`
        SELECT nom_produit FROM parapharma_ref
        WHERE TRIM(gtin::text) = ${code}
        LIMIT 1
      `,
    ])
    if (paraResult?.[0]?.nom_produit) {
      return {
        nomProduit: String(fixMojibake(paraResult[0].nom_produit)),
        typeProduit: 'parapharma',
      }
    }
  }

  return null
}

function mapZone(row) {
  return {
    id: Number(row.id),
    nom_zone: row.nom_zone,
    is_verified: Boolean(row.is_verified),
  }
}

/**
 * @param {string} pharmacyId
 * @param {ZoneScope | null} [zoneScope]
 */
export async function listZones(pharmacyId, zoneScope = null) {
  const scope = effectiveZoneScope(zoneScope)
  const [rows] = await withPharmacyImpl(pharmacyId, [
    sqlImpl`
      SELECT id, nom_zone, is_verified
      FROM zones_stockage
      WHERE (
        ${scope.isAdmin}::boolean
        OR id = ANY(${scope.zoneIds}::int[])
      )
      ORDER BY nom_zone ASC
    `,
  ])
  return rows.map(mapZone)
}

/**
 * F-05 / F-02 — Nom de zone strict : string uniquement, trim, non vide,
 * ≤ {@link ZONE_NAME_MAX_LENGTH} caractères. Aucune conversion implicite,
 * aucune troncature.
 *
 * @param {unknown} raw
 * @param {{
 *   typeMessage?: string,
 *   emptyMessage?: string,
 * }} [options]
 * @returns {string}
 */
export function normalizeZoneName(raw, options = {}) {
  const typeMessage =
    options.typeMessage ?? 'Le nom de zone doit être une chaîne de caractères'
  const emptyMessage =
    options.emptyMessage ?? 'Le nom de zone est obligatoire'

  if (typeof raw !== 'string') {
    throw publicHttpError(typeMessage, 400)
  }
  const nom = raw.trim()
  if (!nom) {
    throw publicHttpError(emptyMessage, 400)
  }
  if (nom.length > ZONE_NAME_MAX_LENGTH) {
    throw publicHttpError(
      `Le nom de zone ne peut pas dépasser ${ZONE_NAME_MAX_LENGTH} caractères`,
      400,
    )
  }
  return nom
}

export async function createZone(pharmacyId, nomZone) {
  const nom = normalizeZoneName(nomZone)

  try {
    const [rows] = await withPharmacyImpl(pharmacyId, [
      sqlImpl`
        INSERT INTO zones_stockage (nom_zone, pharmacy_id)
        VALUES (${nom}, ${pharmacyId}::uuid)
        RETURNING id, nom_zone, is_verified
      `,
    ])
    return mapZone(rows[0])
  } catch (error) {
    if (error instanceof HttpError) throw error
    if (error?.code === '23505') {
      throw publicHttpError('Une zone avec ce nom existe déjà', 409)
    }
    throw error
  }
}

/**
 * Extrait le nom brut d'une entrée d'import groupé sans conversion implicite.
 * @param {unknown} item
 * @returns {unknown}
 */
function extractBulkZoneName(item) {
  if (typeof item === 'string') {
    return item
  }
  if (item === null || typeof item !== 'object' || Array.isArray(item)) {
    throw publicHttpError(
      'Chaque ligne doit contenir un nom_zone valide (chaîne de caractères)',
      400,
    )
  }
  const record = /** @type {Record<string, unknown>} */ (item)
  if (Object.hasOwn(record, 'nom_zone')) return record.nom_zone
  if (Object.hasOwn(record, 'nomZone')) return record.nomZone
  return undefined
}

/**
 * Insertion groupée de zones pour une pharmacie.
 * Ignore les doublons (même pharmacy_id + nom_zone).
 * Refuse tout import dépassant {@link BULK_ZONES_MAX_COUNT} zones ou
 * {@link ZONE_NAME_MAX_LENGTH} caractères par nom (aucune troncature).
 * @param {string} pharmacyId
 * @param {unknown} items
 * @returns {Promise<{ zones: Array<{ id: number, nom_zone: string }>, inserted: number, skipped: number }>}
 */
export async function bulkCreateZones(pharmacyId, items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw publicHttpError('Le tableau de zones est obligatoire', 400)
  }
  if (items.length > BULK_ZONES_MAX_COUNT) {
    throw publicHttpError(
      `L'import est limité à ${BULK_ZONES_MAX_COUNT} zones par requête`,
      400,
    )
  }

  const names = []
  const seen = new Set()

  for (const item of items) {
    const nom = normalizeZoneName(extractBulkZoneName(item), {
      typeMessage:
        'Chaque ligne doit contenir un nom_zone valide (chaîne de caractères)',
      emptyMessage: 'Chaque ligne doit contenir un nom_zone non vide',
    })
    const key = nom.toLocaleLowerCase('fr')
    if (seen.has(key)) continue
    seen.add(key)
    names.push(nom)
  }

  if (!names.length) {
    throw publicHttpError('Aucune zone valide à importer', 400)
  }

  // Requête paramétrée : au plus BULK_ZONES_MAX_COUNT noms + 1 pharmacyId.
  const valuesClause = names
    .map((_, index) => `($${index + 1}, $${names.length + 1}::uuid)`)
    .join(', ')
  const query = `
    INSERT INTO zones_stockage (nom_zone, pharmacy_id)
    VALUES ${valuesClause}
    ON CONFLICT (pharmacy_id, nom_zone) DO NOTHING
    RETURNING id, nom_zone
  `

  try {
    // Une seule INSERT dans la transaction withPharmacy → atomique.
    const [rows] = await withPharmacyImpl(pharmacyId, [
      sqlImpl.query(query, [...names, pharmacyId]),
    ])
    const zones = (rows ?? []).map(mapZone)
    return {
      zones,
      inserted: zones.length,
      skipped: names.length - zones.length,
    }
  } catch (error) {
    if (error instanceof HttpError) throw error
    if (error?.code === '23505') {
      throw publicHttpError('Une zone avec ce nom existe déjà', 409)
    }
    throw error
  }
}

/**
 * @param {string} pharmacyId
 * @param {number} id
 * @param {unknown} nomZone
 * @param {ZoneScope | null} [zoneScope]
 */
export async function renameZone(pharmacyId, id, nomZone, zoneScope = null) {
  if (!id) throw publicHttpError('Identifiant de zone manquant', 400)
  const nom = normalizeZoneName(nomZone)
  const scope = effectiveZoneScope(zoneScope)
  assertZoneInScope(Number(id), scope)

  try {
    const [rows] = await withPharmacyImpl(pharmacyId, [
      sqlImpl`
        UPDATE zones_stockage
        SET nom_zone = ${nom}
        WHERE id = ${id}
          AND (
            ${scope.isAdmin}::boolean
            OR id = ANY(${scope.zoneIds}::int[])
          )
        RETURNING id, nom_zone, is_verified
      `,
    ])
    if (!rows[0]) throw publicHttpError('Zone introuvable', 404)
    return mapZone(rows[0])
  } catch (error) {
    if (error instanceof HttpError) throw error
    if (error?.code === '23505') {
      throw publicHttpError('Une zone avec ce nom existe déjà', 409)
    }
    throw error
  }
}

/**
 * Marque ou dé-marque une zone comme vérifiée (campagne de contrôle).
 * @param {string} pharmacyId
 * @param {number} id
 * @param {boolean} isVerified
 */
/**
 * @param {string} pharmacyId
 * @param {number} id
 * @param {boolean} isVerified
 * @param {ZoneScope | null} [zoneScope]
 */
export async function setZoneVerified(
  pharmacyId,
  id,
  isVerified,
  zoneScope = null,
) {
  if (!id) throw publicHttpError('Identifiant de zone manquant', 400)
  const verified = requireStrictBoolean(isVerified, 'is_verified')
  const scope = effectiveZoneScope(zoneScope)
  assertZoneInScope(Number(id), scope)

  const [rows] = await withPharmacyImpl(pharmacyId, [
    sqlImpl`
      UPDATE zones_stockage
      SET is_verified = ${verified}
      WHERE id = ${id}
        AND (
          ${scope.isAdmin}::boolean
          OR id = ANY(${scope.zoneIds}::int[])
        )
      RETURNING id, nom_zone, is_verified
    `,
  ])
  if (!rows[0]) throw publicHttpError('Zone introuvable', 404)
  return mapZone(rows[0])
}

/**
 * Remet les zones du périmètre à « à faire » pour une nouvelle campagne.
 * @param {string} pharmacyId
 * @param {ZoneScope | null} [zoneScope]
 * @returns {Promise<{ updated: number }>}
 */
export async function resetAllZonesVerified(pharmacyId, zoneScope = null) {
  const scope = effectiveZoneScope(zoneScope)
  const [rows] = await withPharmacyImpl(pharmacyId, [
    sqlImpl`
      UPDATE zones_stockage
      SET is_verified = FALSE
      WHERE is_verified = TRUE
        AND (
          ${scope.isAdmin}::boolean
          OR id = ANY(${scope.zoneIds}::int[])
        )
      RETURNING id
    `,
  ])
  return { updated: rows?.length ?? 0 }
}

/**
 * @param {string} pharmacyId
 * @param {number} id
 * @param {ZoneScope | null} [zoneScope]
 */
export async function deleteZone(pharmacyId, id, zoneScope = null) {
  if (!id) throw publicHttpError('Identifiant de zone manquant', 400)
  const scope = effectiveZoneScope(zoneScope)
  assertZoneInScope(Number(id), scope)

  const [linked] = await withPharmacyImpl(pharmacyId, [
    sqlImpl`
      SELECT COUNT(*)::int AS count
      FROM scans
      WHERE zone_id = ${id}
        AND (
          ${scope.isAdmin}::boolean
          OR zone_id = ANY(${scope.zoneIds}::int[])
        )
    `,
  ])
  if ((linked[0]?.count ?? 0) > 0) {
    throw publicHttpError(
      'Impossible de supprimer : des produits sont encore associés à cette zone.',
      409,
    )
  }

  const [rows] = await withPharmacyImpl(pharmacyId, [
    sqlImpl`
      DELETE FROM zones_stockage
      WHERE id = ${id}
        AND (
          ${scope.isAdmin}::boolean
          OR id = ANY(${scope.zoneIds}::int[])
        )
      RETURNING id
    `,
  ])
  if (!rows[0]) throw publicHttpError('Zone introuvable', 404)
}

function formatScanDate(value) {
  if (!value) return ''
  if (typeof value === 'string') return value.slice(0, 10)
  if (value instanceof Date) {
    const y = value.getUTCFullYear()
    const m = String(value.getUTCMonth() + 1).padStart(2, '0')
    const d = String(value.getUTCDate()).padStart(2, '0')
    return `${y}-${m}-${d}`
  }
  return String(value).slice(0, 10)
}

/**
 * Recherche globale dans le stock scanné (péremptions).
 * @param {string} pharmacyId
 * @param {{
 *   q?: string,
 *   zoneId?: number | null,
 *   laboratoire?: string | null,
 *   limit?: number,
 *   zoneScope?: ZoneScope | null,
 * }} options
 */
export async function searchScans(
  pharmacyId,
  {
    q = '',
    zoneId = null,
    laboratoire = null,
    limit = 100,
    zoneScope = null,
  } = {},
) {
  const scope = effectiveZoneScope(zoneScope)
  const query = String(q ?? '').trim()
  const labFilter = String(laboratoire ?? '').trim()
  const hasZone = zoneId != null && Number.isFinite(Number(zoneId))
  const zoneFilterId = hasZone ? Number(zoneId) : 0
  if (hasZone) assertZoneInScope(zoneFilterId, scope)
  const hasLab = labFilter.length > 0
  const hasQuery = query.length >= 2

  if (!hasQuery && !hasZone && !hasLab) {
    return []
  }

  const pattern = hasQuery ? `%${query}%` : ''
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500)

  const [rows] = await withPharmacyImpl(pharmacyId, [
    sqlImpl`
      SELECT
        s.id,
        s.code_gtin,
        s.nom_produit,
        s.date_peremption::text AS date_peremption,
        s.quantite,
        s.zone_id,
        z.nom_zone,
        COALESCE(
          NULLIF(TRIM(m.laboratoire), ''),
          NULLIF(TRIM(p.laboratoire), '')
        ) AS laboratoire
      FROM scans s
      LEFT JOIN zones_stockage z ON z.id = s.zone_id
      LEFT JOIN medicaments_ref m
        ON TRIM(m.cip13::text) = TRIM(s.code_gtin::text)
      LEFT JOIN parapharma_ref p
        ON TRIM(p.gtin::text) = TRIM(s.code_gtin::text)
      WHERE (
          ${!hasQuery}::boolean
          OR s.nom_produit ILIKE ${pattern}
          OR s.code_gtin::text ILIKE ${pattern}
          OR z.nom_zone ILIKE ${pattern}
          OR COALESCE(
            NULLIF(TRIM(m.laboratoire), ''),
            NULLIF(TRIM(p.laboratoire), '')
          ) ILIKE ${pattern}
        )
        AND (
          ${!hasZone}::boolean
          OR s.zone_id = ${zoneFilterId}
        )
        AND (
          ${scope.isAdmin}::boolean
          OR s.zone_id = ANY(${scope.zoneIds}::int[])
        )
        AND (
          ${!hasLab}::boolean
          OR COALESCE(
            NULLIF(TRIM(m.laboratoire), ''),
            NULLIF(TRIM(p.laboratoire), '')
          ) ILIKE ${labFilter}
        )
      ORDER BY
        s.date_peremption ASC NULLS LAST,
        s.nom_produit ASC,
        z.nom_zone ASC NULLS LAST
      LIMIT ${safeLimit}
    `,
  ])

  return rows.map((row) => ({
    id: String(row.id),
    code_gtin: row.code_gtin,
    nom_produit: String(fixMojibake(row.nom_produit) ?? ''),
    date_peremption: formatScanDate(row.date_peremption),
    quantite: Number(row.quantite ?? 1),
    zone_id: row.zone_id == null ? null : Number(row.zone_id),
    nom_zone: row.nom_zone ?? null,
    laboratoire: row.laboratoire
      ? String(fixMojibake(row.laboratoire))
      : null,
  }))
}

/**
 * Laboratoires distincts présents dans le stock accessible.
 * Filtré par zones pour le staff (évite la fuite inter-zones).
 * @param {string} pharmacyId
 * @param {ZoneScope | null} [zoneScope]
 * @returns {Promise<string[]>}
 */
export async function listLaboratoires(pharmacyId, zoneScope = null) {
  const scope = effectiveZoneScope(zoneScope)
  const [rows] = await withPharmacyImpl(pharmacyId, [
    sqlImpl`
      SELECT DISTINCT
        COALESCE(
          NULLIF(TRIM(m.laboratoire), ''),
          NULLIF(TRIM(p.laboratoire), '')
        ) AS laboratoire
      FROM scans s
      LEFT JOIN medicaments_ref m
        ON TRIM(m.cip13::text) = TRIM(s.code_gtin::text)
      LEFT JOIN parapharma_ref p
        ON TRIM(p.gtin::text) = TRIM(s.code_gtin::text)
      WHERE COALESCE(
        NULLIF(TRIM(m.laboratoire), ''),
        NULLIF(TRIM(p.laboratoire), '')
      ) IS NOT NULL
        AND (
          ${scope.isAdmin}::boolean
          OR s.zone_id = ANY(${scope.zoneIds}::int[])
        )
      ORDER BY 1 ASC
    `,
  ])

  return rows
    .map((row) => String(fixMojibake(row.laboratoire) ?? '').trim())
    .filter(Boolean)
}

/**
 * Nombre de scans non vérifiés déjà périmés (date_peremption ≤ aujourd’hui).
 * Respecte le périmètre zones (admin = toute la pharmacie).
 * @param {string} pharmacyId
 * @param {ZoneScope | null} [zoneScope]
 * @returns {Promise<number>}
 */
export async function countOverdueUnverifiedScans(
  pharmacyId,
  zoneScope = null,
) {
  const scope = effectiveZoneScope(zoneScope)
  const [rows] = await withPharmacyImpl(pharmacyId, [
    sqlImpl`
      SELECT COUNT(*)::int AS count
      FROM scans s
      WHERE s.is_verified = FALSE
        AND s.date_peremption <= CURRENT_DATE
        AND (
          ${scope.isAdmin}::boolean
          OR s.zone_id = ANY(${scope.zoneIds}::int[])
        )
    `,
  ])
  return Number(rows?.[0]?.count ?? 0)
}

/**
 * Agrégats par zone pour un mois de péremption (périmètre pharmacie RLS).
 * Calculés sur l'ensemble du mois, indépendamment de la pagination.
 * @param {string} pharmacyId
 * @param {{ year: number, month: number, zoneScope?: ZoneScope | null }} options
 * @returns {Promise<{
 *   zones: Array<{ id: number, nom_zone: string, total: number, pending: number }>,
 *   total: number,
 *   pending: number,
 * }>}
 */
export async function listExpiryCheckZoneStats(
  pharmacyId,
  { year, month, zoneScope = null },
) {
  if (!year || !month || month < 1 || month > 12) {
    throw publicHttpError('Mois / année invalides', 400)
  }
  const scope = effectiveZoneScope(zoneScope)

  const [rows] = await withPharmacyImpl(pharmacyId, [
    sqlImpl`
      SELECT
        s.zone_id,
        z.nom_zone,
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE s.is_verified = FALSE)::int AS pending
      FROM scans s
      LEFT JOIN zones_stockage z ON z.id = s.zone_id
      WHERE EXTRACT(YEAR FROM s.date_peremption) = ${year}
        AND EXTRACT(MONTH FROM s.date_peremption) = ${month}
        AND s.zone_id IS NOT NULL
        AND (
          ${scope.isAdmin}::boolean
          OR s.zone_id = ANY(${scope.zoneIds}::int[])
        )
      GROUP BY s.zone_id, z.nom_zone
      ORDER BY z.nom_zone ASC NULLS LAST, s.zone_id ASC
    `,
  ])

  const zones = rows.map((row) => ({
    id: Number(row.zone_id),
    nom_zone: row.nom_zone ?? `Zone ${row.zone_id}`,
    total: Number(row.total ?? 0),
    pending: Number(row.pending ?? 0),
  }))

  return {
    zones,
    total: zones.reduce((sum, z) => sum + z.total, 0),
    pending: zones.reduce((sum, z) => sum + z.pending, 0),
  }
}

/**
 * Liste paginée des contrôles de péremption (pharmacie via RLS uniquement).
 * @param {string} pharmacyId
 * @param {{
 *   year: number,
 *   month: number,
 *   zoneId?: number | null,
 *   status?: string,
 *   sort?: string,
 *   limit?: unknown,
 *   offset?: unknown,
 *   zoneScope?: ZoneScope | null,
 * }} options
 * @returns {Promise<{
 *   items: Array<object>,
 *   total: number,
 *   limit: number,
 *   offset: number,
 * }>}
 */
export async function listExpiryChecks(
  pharmacyId,
  {
    year,
    month,
    zoneId = null,
    status = 'unverified',
    sort = 'date',
    limit = EXPIRY_CHECKS_DEFAULT_LIMIT,
    offset = 0,
    zoneScope = null,
  },
) {
  if (!year || !month || month < 1 || month > 12) {
    throw publicHttpError('Mois / année invalides', 400)
  }

  const scope = effectiveZoneScope(zoneScope)
  const { limit: safeLimit, offset: safeOffset } =
    normalizeExpiryChecksPagination(limit, offset)

  const onlyUnverified = status === 'unverified'
  const onlyVerified = status === 'verified'
  const allZones = zoneId == null
  const zoneFilterId = zoneId ?? 0
  if (!allZones) assertZoneInScope(zoneFilterId, scope)
  const sortByName = sort === 'name'

  // COUNT + page dans la même transaction RLS (withPharmacy).
  const [countRows, rows] = await withPharmacyImpl(pharmacyId, [
    sqlImpl`
      SELECT COUNT(*)::int AS total
      FROM scans s
      WHERE (
          ${allZones}::boolean
          OR s.zone_id = ${zoneFilterId}
        )
        AND (
          ${scope.isAdmin}::boolean
          OR s.zone_id = ANY(${scope.zoneIds}::int[])
        )
        AND EXTRACT(YEAR FROM s.date_peremption) = ${year}
        AND EXTRACT(MONTH FROM s.date_peremption) = ${month}
        AND (
          ${onlyUnverified}::boolean IS FALSE
          OR s.is_verified = FALSE
        )
        AND (
          ${onlyVerified}::boolean IS FALSE
          OR s.is_verified = TRUE
        )
    `,
    sqlImpl`
      SELECT
        s.id,
        s.code_gtin,
        s.nom_produit,
        s.date_peremption::text AS date_peremption,
        s.date_scan,
        s.quantite,
        s.is_verified,
        s.zone_id,
        z.nom_zone
      FROM scans s
      LEFT JOIN zones_stockage z ON z.id = s.zone_id
      WHERE (
          ${allZones}::boolean
          OR s.zone_id = ${zoneFilterId}
        )
        AND (
          ${scope.isAdmin}::boolean
          OR s.zone_id = ANY(${scope.zoneIds}::int[])
        )
        AND EXTRACT(YEAR FROM s.date_peremption) = ${year}
        AND EXTRACT(MONTH FROM s.date_peremption) = ${month}
        AND (
          ${onlyUnverified}::boolean IS FALSE
          OR s.is_verified = FALSE
        )
        AND (
          ${onlyVerified}::boolean IS FALSE
          OR s.is_verified = TRUE
        )
      ORDER BY
        s.is_verified ASC,
        CASE WHEN ${sortByName}::boolean THEN s.nom_produit END ASC NULLS LAST,
        CASE WHEN ${sortByName}::boolean THEN NULL ELSE s.date_scan END ASC NULLS LAST,
        s.nom_produit ASC,
        z.nom_zone ASC NULLS LAST,
        s.id ASC
      LIMIT ${safeLimit}
      OFFSET ${safeOffset}
    `,
  ])

  const total = Number(countRows?.[0]?.total ?? 0)

  const items = rows.map((row) => ({
    id: String(row.id),
    code_gtin: row.code_gtin,
    nom_produit: String(fixMojibake(row.nom_produit) ?? ''),
    date_peremption: formatScanDate(row.date_peremption),
    date_scan:
      row.date_scan == null
        ? null
        : row.date_scan instanceof Date
          ? row.date_scan.toISOString()
          : String(row.date_scan),
    quantite: Number(row.quantite ?? 1),
    is_verified: Boolean(row.is_verified),
    zone_id: row.zone_id == null ? null : Number(row.zone_id),
    nom_zone: row.nom_zone ?? null,
  }))

  return {
    items,
    total,
    limit: safeLimit,
    offset: safeOffset,
  }
}

/**
 * Bascule réversible is_verified (1er clic → contrôlé, 2e → à contrôler).
 * @param {string} pharmacyId
 * @param {string} scanId
 * @param {boolean} isVerified
 * @param {ZoneScope | null} [zoneScope]
 */
export async function setScanVerified(
  pharmacyId,
  scanId,
  isVerified,
  zoneScope = null,
) {
  if (!scanId) throw publicHttpError('Identifiant de scan manquant', 400)
  const verified = requireStrictBoolean(isVerified, 'is_verified')
  const scope = effectiveZoneScope(zoneScope)

  const [rows] = await withPharmacyImpl(pharmacyId, [
    sqlImpl`
      UPDATE scans
      SET is_verified = ${verified}
      WHERE id = ${scanId}::uuid
        AND (
          ${scope.isAdmin}::boolean
          OR zone_id = ANY(${scope.zoneIds}::int[])
        )
      RETURNING id, is_verified
    `,
  ])
  if (!rows[0]) throw publicHttpError('Produit introuvable', 404)
  return {
    id: String(rows[0].id),
    is_verified: Boolean(rows[0].is_verified),
  }
}

/**
 * PARTIAL-07 — `zoneId` body : nombre JSON, entier sûr, strictement positif.
 * Pas de coercition string→number.
 * @param {unknown} zoneId
 * @returns {number}
 */
export function requireScanZoneId(zoneId) {
  if (zoneId === undefined || zoneId === null) {
    throw publicHttpError(
      'Sélectionnez une zone de stockage avant d’enregistrer',
      400,
    )
  }
  if (
    typeof zoneId !== 'number' ||
    !Number.isSafeInteger(zoneId) ||
    zoneId < 1
  ) {
    throw publicHttpError(SCAN_ZONE_ID_INVALID_MESSAGE, 400)
  }
  return zoneId
}

/**
 * PARTIAL-07 — Résout `typeProduit` / `type_produit`.
 * Défaut `inconnu` uniquement si les deux clés sont absentes.
 * Priorité : `typeProduit` si la clé est présente, sinon `type_produit`.
 * Pas de fallback silencieux si la clé prioritaire vaut `null` / invalide.
 *
 * @param {Record<string, unknown> | null | undefined} payload
 * @returns {'medicament' | 'parapharma' | 'parapharmacie' | 'inconnu'}
 */
export function resolveScanTypeProduit(payload) {
  const src =
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? payload
      : {}
  const hasCamel = Object.prototype.hasOwnProperty.call(src, 'typeProduit')
  const hasSnake = Object.prototype.hasOwnProperty.call(src, 'type_produit')
  if (!hasCamel && !hasSnake) {
    return 'inconnu'
  }
  const raw = hasCamel ? src.typeProduit : src.type_produit
  if (typeof raw !== 'string' || !SCAN_TYPE_PRODUIT_SET.has(raw)) {
    throw publicHttpError(SCAN_TYPE_PRODUIT_INVALID_MESSAGE, 400)
  }
  return /** @type {'medicament' | 'parapharma' | 'parapharmacie' | 'inconnu'} */ (
    raw
  )
}

/**
 * @param {string} pharmacyId
 * @param {{
 *   gtin?: unknown,
 *   nomProduit?: unknown,
 *   datePeremption?: unknown,
 *   zoneId?: unknown,
 *   typeProduit?: unknown,
 *   type_produit?: unknown,
 *   nomManuel?: unknown,
 *   userId?: unknown,
 *   zoneScope?: ZoneScope | null,
 * }} [options]
 */
export async function saveScan(pharmacyId, options = {}) {
  const {
    gtin,
    nomProduit,
    datePeremption,
    zoneId,
    nomManuel,
    userId = null,
    zoneScope = null,
  } = options

  const normalizedGtin = normalizeScanGtin(gtin)
  const normalizedNom = normalizeScanNomProduit(nomProduit)
  // FAIL-03 — calendrier avant toute requête SQL de scan.
  const date = parseScanExpiryDate(datePeremption)
  // PARTIAL-07 — zoneId / typeProduit avant withPharmacy / SQL.
  const validatedZoneId = requireScanZoneId(zoneId)
  const scope = effectiveZoneScope(zoneScope)
  assertZoneInScope(validatedZoneId, scope)
  const typeProduit = resolveScanTypeProduit(options)

  // F-04 : absent/undefined → false (défaut historique) ; sinon booléen strict.
  const isManual =
    nomManuel === undefined
      ? false
      : requireStrictBoolean(nomManuel, 'nomManuel')
  const nomForScan = normalizedNom.absent ? undefined : normalizedNom.value
  const shouldInsertParapharmaRef =
    isManual &&
    (typeProduit === 'parapharma' ||
      typeProduit === 'parapharmacie' ||
      typeProduit === 'inconnu')

  if (shouldInsertParapharmaRef) {
    if (normalizedNom.absent || !normalizedNom.value) {
      throw publicHttpError(
        'Nom du produit obligatoire pour un enregistrement manuel',
        400,
      )
    }
    if (!userId) {
      throw publicHttpError('Identifiant utilisateur manquant', 400)
    }
  }

  /** @type {unknown[][]} */
  let inserted
  try {
    ;[inserted] = await withPharmacyImpl(pharmacyId, [
      sqlImpl`
      INSERT INTO scans (
        code_gtin,
        nom_produit,
        date_peremption,
        zone_id,
        quantite,
        pharmacy_id,
        is_manual
      )
      SELECT
        ${normalizedGtin},
        ${nomForScan},
        ${date}::date,
        ${validatedZoneId},
        1,
        ${pharmacyId}::uuid,
        ${isManual}
      WHERE EXISTS (
        SELECT 1 FROM zones_stockage
        WHERE id = ${validatedZoneId}
          AND (
            ${scope.isAdmin}::boolean
            OR id = ANY(${scope.zoneIds}::int[])
          )
      )
      ON CONFLICT (pharmacy_id, code_gtin, date_peremption, zone_id)
      DO UPDATE SET
        quantite = scans.quantite + 1,
        nom_produit = EXCLUDED.nom_produit,
        date_scan = NOW(),
        is_manual = scans.is_manual OR EXCLUDED.is_manual
      RETURNING
        id,
        nom_produit,
        date_peremption::text AS date_peremption,
        quantite
    `,
    ])
  } catch (err) {
    if (err instanceof HttpError) throw err
    // Filet local uniquement : datetime field overflow (pas un mapping global).
    if (readPgSqlState(err) === '22008') {
      throw publicHttpError(SCAN_EXPIRY_DATE_INVALID_MESSAGE, 400)
    }
    throw err
  }

  if (!inserted[0]) {
    throw publicHttpError('Zone introuvable pour cette pharmacie', 400)
  }

  /** @type {import('./parapharmaRefQuota.js').ParapharmaRefStatus | null} */
  let parapharmaRefStatus = null

  if (shouldInsertParapharmaRef) {
    // Fonction PL/pgSQL atomique (advisory lock + ON CONFLICT + ledger).
    // Le scan est déjà persisté : un refus de quota n'annule pas le scan.
    const refRows = await sqlImpl`
      SELECT status, created
      FROM try_create_parapharma_ref(
        ${normalizedGtin},
        ${normalizedNom.value},
        ${pharmacyId}::uuid,
        ${userId}::uuid,
        ${PARAPHARMA_REF_MONTHLY_QUOTA}
      )
    `
    parapharmaRefStatus = normalizeParapharmaRefStatus(refRows?.[0]?.status)
    if (!parapharmaRefStatus) {
      throw new Error('Réponse inattendue du quota parapharma_ref')
    }
  }

  const row = inserted[0]
  return {
    id: String(row.id),
    nom_produit: row.nom_produit,
    date_peremption: formatScanDate(row.date_peremption),
    quantite: Number(row.quantite ?? 1),
    parapharma_ref_status: parapharmaRefStatus,
  }
}

/**
 * Annule un scan de la pharmacie (RLS / withPharmacy) :
 * décrémente `quantite` si > 1, sinon supprime la ligne.
 * @param {string} pharmacyId
 * @param {string} scanId
 * @param {ZoneScope | null} [zoneScope]
 * @returns {Promise<{ id: string, deleted: boolean, quantite: number }>}
 */
export async function deleteScan(pharmacyId, scanId, zoneScope = null) {
  if (!scanId) throw publicHttpError('Identifiant de scan manquant', 400)
  const scope = effectiveZoneScope(zoneScope)

  const [existing] = await withPharmacyImpl(pharmacyId, [
    sqlImpl`
      SELECT id, quantite
      FROM scans
      WHERE id = ${scanId}::uuid
        AND (
          ${scope.isAdmin}::boolean
          OR zone_id = ANY(${scope.zoneIds}::int[])
        )
    `,
  ])
  if (!existing[0]) throw publicHttpError('Scan introuvable', 404)

  const qty = Number(existing[0].quantite ?? 1)
  if (qty > 1) {
    const [updated] = await withPharmacyImpl(pharmacyId, [
      sqlImpl`
        UPDATE scans
        SET quantite = quantite - 1
        WHERE id = ${scanId}::uuid
          AND (
            ${scope.isAdmin}::boolean
            OR zone_id = ANY(${scope.zoneIds}::int[])
          )
        RETURNING id, quantite
      `,
    ])
    return {
      id: String(updated[0].id),
      deleted: false,
      quantite: Number(updated[0].quantite),
    }
  }

  const [rows] = await withPharmacyImpl(pharmacyId, [
    sqlImpl`
      DELETE FROM scans
      WHERE id = ${scanId}::uuid
        AND (
          ${scope.isAdmin}::boolean
          OR zone_id = ANY(${scope.zoneIds}::int[])
        )
      RETURNING id
    `,
  ])
  if (!rows[0]) throw publicHttpError('Scan introuvable', 404)
  return { id: String(rows[0].id), deleted: true, quantite: 0 }
}

export { ZONE_ACCESS_DENIED_MESSAGE }

/**
 * Purge globale des scans périmés depuis plus de 3 mois.
 * Via `public.cleanup_expired_scans()` (F09-M021 SECURITY DEFINER /
 * expiry_cleanup_owner) — callable par expiry_runtime sans DELETE table.
 * @returns {Promise<{ deleted: number }>}
 */
export async function cleanupExpiredScans() {
  const rows = await sqlImpl`
    SELECT public.cleanup_expired_scans() AS deleted
  `
  const raw = rows?.[0]?.deleted
  const deleted = Number(raw ?? 0)
  if (!Number.isFinite(deleted) || deleted < 0) {
    throw new Error('Réponse invalide de cleanup_expired_scans')
  }
  return { deleted }
}
