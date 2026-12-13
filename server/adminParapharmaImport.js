/**
 * Import admin CSV → parapharma_ref uniquement (M029).
 * Preview via SELECT (withPharmacy / expiry_app).
 * Apply via DEFINER (expiry_runtime → EXECUTE).
 *
 * Règles :
 * - jamais écraser nom_produit existant ;
 * - laboratoire CSV remplace / complète ; CSV vide ne vide pas la base ;
 * - sync laboratoires_ref (parapharma_ref, nom_generique NULL) sans écraser.
 */

import { sql, withPharmacy, createSql } from './db.js'
import { decodeImportBuffer } from './encoding.js'
import {
  GTIN_PATTERN,
  hasValidGtinCheckDigit,
} from './gtinCheckDigit.js'
import { publicHttpError } from './httpError.js'
import { buildUnclassifiedLaboratoireRows } from './laboratoiresRefSync.js'

export const DESIGNATION_MAX_LENGTH = 255
export const LABORATOIRE_MAX_LENGTH = 100
/** Plafond CSV brut (reste sous la limite body HTTP 256 Kio). */
export const MAX_ADMIN_PARAPHARMA_CSV_BYTES = 200 * 1024

export const HEADER_EAN = 'ean'
export const HEADER_DESIGNATION = 'designation'
export const HEADER_LABORATOIRE = 'laboratoire'

/** @type {typeof withPharmacy} */
let withPharmacyImpl = withPharmacy
/** @type {typeof sql} */
let sqlImpl = sql
/** @type {null | (() => ReturnType<typeof createSql>)} */
let runtimeSqlFactoryForTests = null

/**
 * @param {{
 *   withPharmacy?: typeof withPharmacy,
 *   sql?: typeof sql,
 *   createSql?: () => ReturnType<typeof createSql>,
 * } | null} overrides
 */
export function setAdminParapharmaImportDbForTests(overrides) {
  if (overrides == null) {
    withPharmacyImpl = withPharmacy
    sqlImpl = sql
    runtimeSqlFactoryForTests = null
    return
  }
  if (overrides.withPharmacy) withPharmacyImpl = overrides.withPharmacy
  if (overrides.sql) sqlImpl = overrides.sql
  if (overrides.createSql) runtimeSqlFactoryForTests = overrides.createSql
}

function getRuntimeSql() {
  return runtimeSqlFactoryForTests ? runtimeSqlFactoryForTests() : createSql()
}

/**
 * @param {string} line
 * @param {string} delimiter
 * @returns {string[]}
 */
export function splitCsvLine(line, delimiter) {
  const cols = []
  let current = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"'
        i += 1
      } else {
        inQuotes = !inQuotes
      }
      continue
    }
    if (!inQuotes && ch === delimiter) {
      cols.push(current)
      current = ''
      continue
    }
    current += ch
  }
  cols.push(current)
  return cols.map((c) => c.trim().replace(/^['"]|['"]$/g, ''))
}

/**
 * @param {string} headerLine
 * @returns {'\t' | ';' | ','}
 */
export function detectDelimiter(headerLine) {
  const line = String(headerLine ?? '')
  const tab = (line.match(/\t/g) || []).length
  const semi = (line.match(/;/g) || []).length
  const comma = (line.match(/,/g) || []).length
  if (tab >= semi && tab >= comma && tab > 0) return '\t'
  if (semi >= comma && semi > 0) return ';'
  if (comma > 0) return ','
  throw publicHttpError(
    'Séparateur CSV introuvable (attendu tabulation, point-virgule ou virgule)',
    400,
  )
}

/**
 * @param {string[]} headers
 */
export function mapRequiredHeaders(headers) {
  const normalized = headers.map((h) =>
    String(h ?? '')
      .replace(/^\uFEFF/, '')
      .trim()
      .toLowerCase(),
  )
  const ean = normalized.indexOf(HEADER_EAN)
  const designation = normalized.indexOf(HEADER_DESIGNATION)
  const laboratoire = normalized.indexOf(HEADER_LABORATOIRE)
  if (ean < 0 || designation < 0 || laboratoire < 0) {
    throw publicHttpError(
      'En-têtes obligatoires manquants (EAN, DESIGNATION, LABORATOIRE)',
      400,
    )
  }
  return { ean, designation, laboratoire }
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
export function normalizeLaboratoireLabel(value) {
  const trimmed = String(value ?? '').trim()
  return trimmed === '' ? null : trimmed
}

/**
 * Parse CSV catalogue (même format que importLabCatalogue).
 * Laboratoire vide autorisé (ne vide jamais la base à l’apply).
 *
 * @param {string} fileContent
 */
export function parseAdminParapharmaCsv(fileContent) {
  const lines = String(fileContent ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')

  /** @type {Array<{
   *   gtin: string,
   *   nomProduit: string,
   *   laboratoire: string | null,
   *   sourceLine: number,
   * }>} */
  const records = []
  /** @type {Map<string, number>} */
  const indexByGtin = new Map()
  /** @type {Array<{ line: number, reason: string, detail?: string }>} */
  const rejected = []
  /** @type {Array<{ gtin: string, previousLine: number, nextLine: number }>} */
  const intraCsvOverrides = []

  const stats = {
    linesRead: 0,
    skippedBlank: 0,
    skippedHeader: 0,
    importable: 0,
    rejected: 0,
    intraCsvOverrides: 0,
  }

  /** @type {'\t' | ';' | ',' | null} */
  let delimiter = null
  /** @type {{ ean: number, designation: number, laboratoire: number } | null} */
  let headerMap = null

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]
    if (!rawLine || !rawLine.trim()) {
      stats.skippedBlank += 1
      continue
    }
    const lineNo = i + 1

    if (!headerMap) {
      delimiter = detectDelimiter(rawLine)
      headerMap = mapRequiredHeaders(splitCsvLine(rawLine, delimiter))
      stats.skippedHeader += 1
      stats.linesRead += 1
      continue
    }

    stats.linesRead += 1
    const cols = splitCsvLine(rawLine, delimiter)
    const gtin = String(cols[headerMap.ean] ?? '').trim()
    const nomProduit = String(cols[headerMap.designation] ?? '').trim()
    const laboratoireRaw = String(cols[headerMap.laboratoire] ?? '').trim()

    if (!GTIN_PATTERN.test(gtin)) {
      stats.rejected += 1
      rejected.push({
        line: lineNo,
        reason: 'format_length',
        detail: `ean_len=${gtin.length}`,
      })
      continue
    }
    if (!hasValidGtinCheckDigit(gtin)) {
      stats.rejected += 1
      rejected.push({ line: lineNo, reason: 'check_digit' })
      continue
    }
    if (!nomProduit) {
      stats.rejected += 1
      rejected.push({ line: lineNo, reason: 'empty_designation' })
      continue
    }
    if (nomProduit.length > DESIGNATION_MAX_LENGTH) {
      stats.rejected += 1
      rejected.push({
        line: lineNo,
        reason: 'designation_too_long',
        detail: `len=${nomProduit.length}`,
      })
      continue
    }
    if (laboratoireRaw.length > LABORATOIRE_MAX_LENGTH) {
      stats.rejected += 1
      rejected.push({
        line: lineNo,
        reason: 'laboratoire_too_long',
        detail: `len=${laboratoireRaw.length}`,
      })
      continue
    }

    const row = {
      gtin,
      nomProduit,
      laboratoire: laboratoireRaw === '' ? null : laboratoireRaw,
      sourceLine: lineNo,
    }

    const prevIdx = indexByGtin.get(gtin)
    if (prevIdx != null) {
      const previous = records[prevIdx]
      intraCsvOverrides.push({
        gtin,
        previousLine: previous.sourceLine,
        nextLine: lineNo,
      })
      stats.intraCsvOverrides += 1
      records[prevIdx] = row
      continue
    }

    indexByGtin.set(gtin, records.length)
    records.push(row)
  }

  if (!headerMap) {
    throw publicHttpError('Fichier catalogue vide ou sans en-tête', 400)
  }

  stats.importable = records.length
  stats.rejected = rejected.length
  return {
    records,
    rejected,
    intraCsvOverrides,
    stats,
    delimiter,
  }
}

/**
 * Plan métier (sans toucher aux désignations existantes).
 *
 * @param {{
 *   records: Array<{ gtin: string, nomProduit: string, laboratoire: string | null }>,
 *   dbRefs: Map<string, { nom_produit: string, laboratoire: string | null }>,
 * }} input
 */
export function buildAdminParapharmaPlan(input) {
  /** @type {typeof input.records} */
  const toInsert = []
  /** @type {Array<{ gtin: string, fromLab: string | null, toLab: string, nomProduitDb: string }>} */
  const toFillLab = []
  /** @type {Array<{ gtin: string, fromLab: string, toLab: string, nomProduitDb: string }>} */
  const toReplaceLab = []
  /** @type {typeof input.records} */
  const unchanged = []

  for (const row of input.records) {
    const existing = input.dbRefs.get(row.gtin)
    if (!existing) {
      toInsert.push(row)
      continue
    }

    const dbLab = normalizeLaboratoireLabel(existing.laboratoire)
    const csvLab = row.laboratoire

    if (csvLab == null) {
      unchanged.push(row)
      continue
    }
    if (dbLab == null) {
      toFillLab.push({
        gtin: row.gtin,
        fromLab: null,
        toLab: csvLab,
        nomProduitDb: String(existing.nom_produit ?? ''),
      })
      continue
    }
    if (dbLab !== csvLab) {
      toReplaceLab.push({
        gtin: row.gtin,
        fromLab: dbLab,
        toLab: csvLab,
        nomProduitDb: String(existing.nom_produit ?? ''),
      })
      continue
    }
    unchanged.push(row)
  }

  const labsForSync = [
    ...toInsert.map((r) => r.laboratoire).filter(Boolean),
    ...toFillLab.map((r) => r.toLab),
    ...toReplaceLab.map((r) => r.toLab),
  ]

  return {
    toInsert,
    toFillLab,
    toReplaceLab,
    unchanged,
    labsForSync: buildUnclassifiedLaboratoireRows(labsForSync, 'parapharma_ref'),
    counts: {
      insert: toInsert.length,
      fillLab: toFillLab.length,
      replaceLab: toReplaceLab.length,
      unchanged: unchanged.length,
      labsToEnsure: 0,
    },
  }
}

/**
 * @param {Buffer | string} raw
 */
export function decodeAndValidateCsvInput(raw) {
  let buffer
  if (Buffer.isBuffer(raw)) {
    buffer = raw
  } else if (typeof raw === 'string') {
    buffer = Buffer.from(raw, 'utf8')
  } else {
    throw publicHttpError('Fichier CSV invalide', 400)
  }

  if (buffer.length === 0) {
    throw publicHttpError('Fichier CSV vide', 400)
  }
  if (buffer.length > MAX_ADMIN_PARAPHARMA_CSV_BYTES) {
    throw publicHttpError(
      `Fichier trop volumineux (max ${MAX_ADMIN_PARAPHARMA_CSV_BYTES} octets)`,
      413,
    )
  }

  return decodeImportBuffer(buffer)
}

/**
 * @param {string} pharmacyId
 * @param {string[]} gtins
 */
export async function fetchParapharmaSnapshot(pharmacyId, gtins) {
  if (!pharmacyId) {
    throw publicHttpError('Contexte pharmacie manquant', 400)
  }
  if (gtins.length === 0) {
    return new Map()
  }

  const [rows] = await withPharmacyImpl(pharmacyId, [
    sqlImpl`
      SELECT
        TRIM(p.gtin::text) AS gtin,
        p.nom_produit,
        p.laboratoire
      FROM parapharma_ref p
      WHERE TRIM(p.gtin::text) = ANY(${gtins}::text[])
    `,
  ])

  /** @type {Map<string, { nom_produit: string, laboratoire: string | null }>} */
  const map = new Map()
  for (const row of rows ?? []) {
    const gtin = String(row.gtin ?? '').trim()
    if (!gtin) continue
    map.set(gtin, {
      nom_produit: String(row.nom_produit ?? ''),
      laboratoire: normalizeLaboratoireLabel(row.laboratoire),
    })
  }
  return map
}

/**
 * @param {string} pharmacyId
 * @param {string[]} labNames
 */
export async function fetchExistingParapharmaLabNames(pharmacyId, labNames) {
  if (labNames.length === 0) return new Set()
  const [rows] = await withPharmacyImpl(pharmacyId, [
    sqlImpl`
      SELECT lr.nom_laboratoire
      FROM laboratoires_ref lr
      WHERE lr.table_source = 'parapharma_ref'
        AND lr.nom_laboratoire = ANY(${labNames}::text[])
    `,
  ])
  return new Set(
    (rows ?? [])
      .map((r) => String(r.nom_laboratoire ?? '').trim())
      .filter(Boolean),
  )
}

/**
 * @param {{
 *   pharmacyId: string,
 *   csvRaw: Buffer | string,
 * }} input
 */
export async function previewAdminParapharmaImport(input) {
  const text = decodeAndValidateCsvInput(input.csvRaw)
  const parsed = parseAdminParapharmaCsv(text)
  const gtins = parsed.records.map((r) => r.gtin)
  const dbRefs = await fetchParapharmaSnapshot(input.pharmacyId, gtins)
  const plan = buildAdminParapharmaPlan({ records: parsed.records, dbRefs })

  const candidateLabs = plan.labsForSync.map((r) => r.nom_laboratoire)
  const existingLabs = await fetchExistingParapharmaLabNames(
    input.pharmacyId,
    candidateLabs,
  )
  const labsToEnsure = plan.labsForSync.filter(
    (r) => !existingLabs.has(r.nom_laboratoire),
  )
  plan.counts.labsToEnsure = labsToEnsure.length

  return {
    ok: true,
    delimiter: parsed.delimiter,
    stats: parsed.stats,
    rejected: parsed.rejected.slice(0, 50),
    rejectedTotal: parsed.rejected.length,
    intraCsvOverrides: parsed.intraCsvOverrides.length,
    counts: plan.counts,
    samples: {
      insert: plan.toInsert.slice(0, 10).map((r) => ({
        gtin: r.gtin,
        nom_produit: r.nomProduit,
        laboratoire: r.laboratoire,
      })),
      fillLab: plan.toFillLab.slice(0, 10),
      replaceLab: plan.toReplaceLab.slice(0, 10),
      labsToEnsure: labsToEnsure.slice(0, 10).map((r) => r.nom_laboratoire),
    },
    plan,
  }
}

/**
 * @param {{
 *   pharmacyId: string,
 *   csvRaw: Buffer | string,
 * }} input
 */
/**
 * @param {Awaited<ReturnType<typeof previewAdminParapharmaImport>>} preview
 */
function publicPreview(preview) {
  return {
    ok: preview.ok,
    delimiter: preview.delimiter,
    stats: preview.stats,
    rejected: preview.rejected,
    rejectedTotal: preview.rejectedTotal,
    intraCsvOverrides: preview.intraCsvOverrides,
    counts: preview.counts,
    samples: preview.samples,
  }
}

export async function applyAdminParapharmaImport(input) {
  const preview = await previewAdminParapharmaImport(input)
  const plan = preview.plan

  const inserts = plan.toInsert.map((r) => ({
    gtin: r.gtin,
    nom_produit: r.nomProduit,
    laboratoire: r.laboratoire,
  }))
  const labUpdates = [
    ...plan.toFillLab.map((r) => ({
      gtin: r.gtin,
      laboratoire: r.toLab,
    })),
    ...plan.toReplaceLab.map((r) => ({
      gtin: r.gtin,
      laboratoire: r.toLab,
    })),
  ]
  const labNames = plan.labsForSync.map((r) => r.nom_laboratoire)

  const runtimeSql = getRuntimeSql()
  const payload = {
    inserts,
    lab_updates: labUpdates,
  }

  // Transaction unique : produits puis sync laboratoires (DEFINER).
  await runtimeSql.transaction([
    runtimeSql.query(
      `SELECT public.admin_parapharma_import_apply($1::jsonb) AS result`,
      [JSON.stringify(payload)],
    ),
    runtimeSql.query(
      `SELECT public.admin_laboratoires_ensure_parapharma_names($1::text[]) AS result`,
      [labNames],
    ),
  ])

  return {
    ...publicPreview(preview),
    applied: true,
  }
}

export { publicPreview }
