/**
 * Import générique catalogue laboratoire → parapharma_ref (M029).
 *
 * Upsert des noms laboratoire distincts dans laboratoires_ref (table_source
 * parapharma_ref, nom_generique NULL) — jamais de classification automatique.
 *
 * Modes :
 * - dry-run (défaut) : SELECT uniquement + rapport JSON
 * - --apply : transaction unique (exige --from-report + CONFIRM=LAB_CATALOGUE_IMPORT)
 *
 * Cible exclusive : clone Neon test_labo via DATABASE_URL_CLONE.
 * Ne lit jamais DATABASE_URL ni VITE_NEON_DATABASE_URL.
 * Ne touche pas à scans, parapharma_ref_creations, medicaments_ref.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { neon } from '@neondatabase/serverless'
import dotenv from 'dotenv'
import {
  decodeImportBuffer,
  withUtf8ClientEncoding,
} from '../server/encoding.js'
import {
  GTIN_PATTERN,
  hasValidGtinCheckDigit,
} from '../server/gtinCheckDigit.js'
import {
  buildUnclassifiedLaboratoireRows,
  buildUpsertUnclassifiedLaboratoireSql,
} from '../server/laboratoiresRefSync.js'
import { parseLaboratoireTableSource } from '../server/laboratoiresTableSource.js'
import { CliSafeError, logCliFailure } from './cliSafeError.js'

const SCRIPT = 'importLabCatalogue'

export const REPORT_VERSION = 1
export const CONFIRM_VALUE = 'LAB_CATALOGUE_IMPORT'
export const REQUIRED_CONFIRM_ENV = 'CONFIRM'
export const REQUIRED_DATABASE_URL_ENV = 'DATABASE_URL_CLONE'

/** Hôte Neon clone test_labo autorisé — comparaison exacte uniquement. */
export const ALLOWED_CLONE_HOSTNAME =
  'ep-billowing-tree-b9rg951n-pooler.c-7.eu-central-1.aws.neon.tech'
/** Base Neon clone autorisée. */
export const ALLOWED_CLONE_DATABASE = 'neondb'
/** Hôte Production explicitement interdit. */
export const FORBIDDEN_PRODUCTION_HOSTNAME =
  'ep-crimson-unit-b9zox3wx-pooler.c-7.eu-central-1.aws.neon.tech'

/** Namespace advisory lock dédié à cet import catalogue labo. */
export const ADVISORY_LOCK_NS = 87201411

export const APPLY_TRANSACTION_OPTIONS = Object.freeze({
  isolationLevel: 'Serializable',
})

export const DESIGNATION_MAX_LENGTH = 255
export const LABORATOIRE_MAX_LENGTH = 100
/** table_source allowlist pour laboratoires_ref lors de cet import. */
export const LAB_CATALOGUE_LABORATOIRES_TABLE_SOURCE = parseLaboratoireTableSource(
  'parapharma_ref',
)

export const DEFAULT_REPORT_PATH = path.join(
  process.cwd(),
  'reports',
  'lab-import-preview.json',
)

const WRITE_SQL_RE =
  /\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|CREATE|GRANT|REVOKE|COPY)\b/i

const HEADER_EAN = 'ean'
const HEADER_DESIGNATION = 'designation'
const HEADER_LABORATOIRE = 'laboratoire'

// ---------------------------------------------------------------------------
// Clone guards (alignés M027/M028)
// ---------------------------------------------------------------------------

/**
 * Lit exclusivement DATABASE_URL_CLONE. Ne lit jamais DATABASE_URL ni VITE_*.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function requireDatabaseUrlClone(env = process.env) {
  const raw = env[REQUIRED_DATABASE_URL_ENV]
  if (raw == null || String(raw).trim() === '') {
    throw new CliSafeError(
      `${REQUIRED_DATABASE_URL_ENV} manquante. Définissez-la pour le clone test_labo (jamais via DATABASE_URL ni une variable VITE_*).`,
      { code: 'MISSING_DATABASE_URL_CLONE', step: 'config' },
    )
  }
  return String(raw).trim()
}

/**
 * @param {string} databaseUrl
 * @returns {{ hostname: string, database: string }}
 */
export function parseDatabaseTarget(databaseUrl) {
  let parsed
  try {
    parsed = new URL(String(databaseUrl ?? '').trim())
  } catch {
    throw new CliSafeError(
      `${REQUIRED_DATABASE_URL_ENV} malformée : URL PostgreSQL absolue attendue (postgresql://…).`,
      { code: 'INVALID_DATABASE_URL', step: 'config' },
    )
  }

  const protocol = parsed.protocol.toLowerCase()
  if (protocol !== 'postgres:' && protocol !== 'postgresql:') {
    throw new CliSafeError(
      `${REQUIRED_DATABASE_URL_ENV} malformée : protocole postgres/postgresql attendu.`,
      { code: 'INVALID_DATABASE_URL', step: 'config' },
    )
  }

  const hostname = String(parsed.hostname || '').trim()
  const database = String(parsed.pathname || '')
    .replace(/^\//, '')
    .split('/')[0]
    .trim()

  if (!hostname || !database) {
    throw new CliSafeError(
      `${REQUIRED_DATABASE_URL_ENV} malformée : hostname et nom de base obligatoires.`,
      { code: 'INVALID_DATABASE_URL', step: 'config' },
    )
  }

  return { hostname, database }
}

/**
 * @param {{ hostname: string, database: string }} target
 */
export function assertAllowedCloneTarget(target) {
  const hostname = String(target?.hostname ?? '')
  const database = String(target?.database ?? '')

  if (hostname === FORBIDDEN_PRODUCTION_HOSTNAME) {
    throw new CliSafeError(
      `Cible refusée : host Production interdit (${FORBIDDEN_PRODUCTION_HOSTNAME}). Cet importeur n’accepte que le CLONE test_labo (host=${ALLOWED_CLONE_HOSTNAME} database=${ALLOWED_CLONE_DATABASE}). Aucune requête SQL n’a été envoyée.`,
      { code: 'TARGET_NOT_ALLOWED', step: 'target' },
    )
  }

  if (
    hostname !== ALLOWED_CLONE_HOSTNAME ||
    database !== ALLOWED_CLONE_DATABASE
  ) {
    throw new CliSafeError(
      `Cible refusée : host=${hostname} database=${database} n’est pas le CLONE test_labo autorisé (attendu host=${ALLOWED_CLONE_HOSTNAME} database=${ALLOWED_CLONE_DATABASE}). Aucune requête SQL n’a été envoyée.`,
      { code: 'TARGET_NOT_ALLOWED', step: 'target' },
    )
  }
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 */
export function requireApplyConfirm(env = process.env) {
  const value = env[REQUIRED_CONFIRM_ENV]
  if (value !== CONFIRM_VALUE) {
    throw new CliSafeError(
      `Confirmation refusée : définissez ${REQUIRED_CONFIRM_ENV}=${CONFIRM_VALUE} pour --apply. Aucune requête SQL n’a été envoyée.`,
      { code: 'CONFIRM_REQUIRED', step: 'confirm' },
    )
  }
}

/**
 * @param {string} text
 */
export function assertReadOnlySql(text) {
  const stripped = String(text)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
  if (WRITE_SQL_RE.test(stripped)) {
    throw new CliSafeError('Requête d’écriture interdite en dry-run', {
      code: 'DRY_RUN_WRITE_ATTEMPT',
      step: 'dry-run',
    })
  }
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/**
 * @param {string} value
 */
export function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex')
}

/**
 * @param {Buffer | Uint8Array} buffer
 */
export function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(Buffer.from(buffer)).digest('hex')
}

/**
 * @param {Iterable<string>} values
 */
export function fingerprintSortedStrings(values) {
  const sorted = [...values]
    .map(String)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return sha256Hex(sorted.join('\n'))
}

/**
 * Normalisation M026 : lower(btrim(value)).
 * @param {string} value
 */
export function normalizeLaboratoireKey(value) {
  return String(value).trim().toLowerCase()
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
  throw new CliSafeError(
    'Séparateur CSV introuvable (attendu tabulation, point-virgule ou virgule)',
    { code: 'CSV_DELIMITER_UNKNOWN', step: 'parse' },
  )
}

/**
 * @param {string[]} headers
 * @returns {{ ean: number, designation: number, laboratoire: number }}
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
    throw new CliSafeError(
      'En-têtes obligatoires manquants (EAN, DESIGNATION, LABORATOIRE)',
      { code: 'CSV_HEADERS_MISSING', step: 'parse' },
    )
  }
  return { ean, designation, laboratoire }
}

/**
 * Parse catalogue labo (TSV/CSV) sans accès DB.
 * Doublons EAN : last-wins + traçabilité.
 *
 * @param {string} fileContent
 */
export function parseLabCatalogue(fileContent) {
  const lines = String(fileContent ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')

  /** @type {Array<{
   *   gtin: string,
   *   nomProduit: string,
   *   laboratoire: string,
   *   labKey: string,
   *   sourceLine: number,
   * }>} */
  const records = []
  /** @type {Map<string, number>} */
  const indexByGtin = new Map()
  /** @type {Array<{
   *   gtin: string,
   *   previous: { nomProduit: string, laboratoire: string, sourceLine: number },
   *   next: { nomProduit: string, laboratoire: string, sourceLine: number },
   * }>} */
  const intraCsvOverrides = []
  /** @type {Array<{ line: number, reason: string, detail?: string }>} */
  const rejected = []

  const stats = {
    linesRead: 0,
    skippedBlank: 0,
    skippedHeader: 0,
    importable: 0,
    rejected: 0,
    rejectedFormatLength: 0,
    rejectedCheckDigit: 0,
    rejectedEmptyDesignation: 0,
    rejectedDesignationTooLong: 0,
    rejectedEmptyLaboratoire: 0,
    rejectedLaboratoireTooLong: 0,
    intraCsvOverrides: 0,
  }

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
      const cols = splitCsvLine(rawLine, delimiter)
      headerMap = mapRequiredHeaders(cols)
      stats.skippedHeader += 1
      stats.linesRead += 1
      continue
    }

    stats.linesRead += 1
    const cols = splitCsvLine(rawLine, /** @type {string} */ (delimiter))
    const gtin = String(cols[headerMap.ean] ?? '').trim()
    const nomProduit = String(cols[headerMap.designation] ?? '').trim()
    const laboratoireRaw = String(cols[headerMap.laboratoire] ?? '').trim()

    if (!GTIN_PATTERN.test(gtin)) {
      stats.rejected += 1
      stats.rejectedFormatLength += 1
      rejected.push({
        line: lineNo,
        reason: 'format_length',
        detail: `ean_len=${gtin.length}`,
      })
      continue
    }
    if (!hasValidGtinCheckDigit(gtin)) {
      stats.rejected += 1
      stats.rejectedCheckDigit += 1
      rejected.push({ line: lineNo, reason: 'check_digit' })
      continue
    }
    if (!nomProduit) {
      stats.rejected += 1
      stats.rejectedEmptyDesignation += 1
      rejected.push({ line: lineNo, reason: 'empty_designation' })
      continue
    }
    if (nomProduit.length > DESIGNATION_MAX_LENGTH) {
      stats.rejected += 1
      stats.rejectedDesignationTooLong += 1
      rejected.push({
        line: lineNo,
        reason: 'designation_too_long',
        detail: `len=${nomProduit.length}`,
      })
      continue
    }
    if (!laboratoireRaw) {
      stats.rejected += 1
      stats.rejectedEmptyLaboratoire += 1
      rejected.push({ line: lineNo, reason: 'empty_laboratoire' })
      continue
    }
    if (laboratoireRaw.length > LABORATOIRE_MAX_LENGTH) {
      stats.rejected += 1
      stats.rejectedLaboratoireTooLong += 1
      rejected.push({
        line: lineNo,
        reason: 'laboratoire_too_long',
        detail: `len=${laboratoireRaw.length}`,
      })
      continue
    }

    const labKey = normalizeLaboratoireKey(laboratoireRaw)
    const row = {
      gtin,
      nomProduit,
      laboratoire: laboratoireRaw,
      labKey,
      sourceLine: lineNo,
    }

    const prevIdx = indexByGtin.get(gtin)
    if (prevIdx != null) {
      const previous = records[prevIdx]
      intraCsvOverrides.push({
        gtin,
        previous: {
          nomProduit: previous.nomProduit,
          laboratoire: previous.laboratoire,
          sourceLine: previous.sourceLine,
        },
        next: {
          nomProduit: row.nomProduit,
          laboratoire: row.laboratoire,
          sourceLine: row.sourceLine,
        },
      })
      stats.intraCsvOverrides += 1
      records[prevIdx] = row
      continue
    }

    indexByGtin.set(gtin, records.length)
    records.push(row)
  }

  if (!headerMap) {
    throw new CliSafeError('Fichier catalogue vide ou sans en-tête', {
      code: 'CSV_EMPTY',
      step: 'parse',
    })
  }

  stats.importable = records.length
  return {
    records,
    stats,
    rejected,
    intraCsvOverrides,
    delimiter: /** @type {'\t' | ';' | ','} */ (delimiter),
  }
}

/**
 * @param {ReturnType<typeof parseLabCatalogue>['stats']} stats
 */
export function formatParseSummary(stats) {
  return [
    `lignes lues: ${stats.linesRead}`,
    `importables: ${stats.importable}`,
    `rejetées: ${stats.rejected}`,
    `  format/longueur: ${stats.rejectedFormatLength}`,
    `  clé Mod-10: ${stats.rejectedCheckDigit}`,
    `  désignation vide: ${stats.rejectedEmptyDesignation}`,
    `  désignation > ${DESIGNATION_MAX_LENGTH}: ${stats.rejectedDesignationTooLong}`,
    `  laboratoire vide: ${stats.rejectedEmptyLaboratoire}`,
    `  laboratoire > ${LABORATOIRE_MAX_LENGTH}: ${stats.rejectedLaboratoireTooLong}`,
    `overrides intra-CSV (last-wins): ${stats.intraCsvOverrides}`,
    `en-têtes ignorés: ${stats.skippedHeader}`,
  ].join('\n')
}

// ---------------------------------------------------------------------------
// Plan produit + laboratoires
// ---------------------------------------------------------------------------

/**
 * @param {{
 *   records: Array<{ gtin: string, nomProduit: string, laboratoire: string, labKey: string }>,
 *   dbRefs: Map<string, { nom_produit: string, laboratoire: string | null }> | Record<string, { nom_produit: string, laboratoire: string | null }>,
 * }} input
 */
export function buildProductPlan(input) {
  const dbRefs =
    input.dbRefs instanceof Map
      ? input.dbRefs
      : new Map(Object.entries(input.dbRefs ?? {}))

  /** @type {Array<{ gtin: string, nomProduit: string, laboratoire: string, labKey: string }>} */
  const toCreate = []
  /** @type {Array<{
   *   gtin: string,
   *   from: { nom_produit: string, laboratoire: string | null },
   *   to: { nomProduit: string, laboratoire: string, labKey: string },
   * }>} */
  const toUpdate = []
  /** @type {Array<{ gtin: string, nomProduit: string, laboratoire: string, labKey: string }>} */
  const unchanged = []

  for (const row of input.records) {
    const existing = dbRefs.get(row.gtin)
    if (!existing) {
      toCreate.push(row)
      continue
    }
    const dbLab = normalizeLaboratoireLabel(existing.laboratoire)
    if (
      String(existing.nom_produit ?? '') === row.nomProduit &&
      dbLab === row.laboratoire
    ) {
      unchanged.push(row)
    } else {
      toUpdate.push({
        gtin: row.gtin,
        from: {
          nom_produit: String(existing.nom_produit ?? ''),
          laboratoire: dbLab,
        },
        to: {
          nomProduit: row.nomProduit,
          laboratoire: row.laboratoire,
          labKey: row.labKey,
        },
      })
    }
  }

  return {
    toCreate,
    toUpdate,
    unchanged,
    counts: {
      create: toCreate.length,
      update: toUpdate.length,
      unchanged: unchanged.length,
    },
    fingerprints: {
      createGtinsSha256: fingerprintSortedStrings(toCreate.map((r) => r.gtin)),
      updateGtinsSha256: fingerprintSortedStrings(toUpdate.map((r) => r.gtin)),
      unchangedGtinsSha256: fingerprintSortedStrings(
        unchanged.map((r) => r.gtin),
      ),
    },
  }
}

/**
 * Plan laboratoires M029 : noms distincts absents de laboratoires_ref (parapharma_ref).
 * @param {{
 *   records: Array<{ laboratoire: string }>,
 *   existingLabNames: Set<string> | Iterable<string>,
 * }} input
 */
export function buildLaboratoirePlan(input) {
  const existing =
    input.existingLabNames instanceof Set
      ? input.existingLabNames
      : new Set(input.existingLabNames ?? [])

  /** @type {string[]} */
  const distinctNames = []
  const seen = new Set()
  for (const row of input.records) {
    const nom = String(row.laboratoire ?? '').trim()
    if (!nom || seen.has(nom)) continue
    seen.add(nom)
    distinctNames.push(nom)
  }

  const labsToUpsert = distinctNames.filter((nom) => !existing.has(nom))

  return {
    labsToUpsert,
    counts: {
      distinct: distinctNames.length,
      toUpsert: labsToUpsert.length,
      alreadyPresent: distinctNames.length - labsToUpsert.length,
    },
    fingerprints: {
      labsToUpsertSha256: fingerprintSortedStrings(labsToUpsert),
    },
  }
}

/**
 * @param {object} report
 */
export function assertReportShape(report) {
  if (!report || typeof report !== 'object') {
    throw new CliSafeError('Rapport invalide', {
      code: 'INVALID_REPORT',
      step: 'report',
    })
  }
  if (Number(/** @type {any} */ (report).version) !== REPORT_VERSION) {
    throw new CliSafeError('Version de rapport incompatible', {
      code: 'REPORT_VERSION_MISMATCH',
      step: 'report',
    })
  }
  if (!/** @type {any} */ (report).csvSha256) {
    throw new CliSafeError('Rapport sans csvSha256', {
      code: 'INVALID_REPORT',
      step: 'report',
    })
  }
}

/**
 * @param {object} report
 * @param {{
 *   csvSha256: string,
 *   databaseTarget: { hostname: string, database: string },
 *   productPlan: ReturnType<typeof buildProductPlan>,
 *   labPlan: ReturnType<typeof buildLaboratoirePlan>,
 * }} current
 */
export function assertReportMatchesCurrent(report, current) {
  assertReportShape(report)
  const r = /** @type {any} */ (report)
  if (r.csvSha256 !== current.csvSha256) {
    throw new CliSafeError(
      'Le CSV a changé depuis la prévisualisation (csvSha256 mismatch)',
      { code: 'CSV_SHA_MISMATCH', step: 'report' },
    )
  }
  const target = r.databaseTarget ?? {}
  if (
    String(target.hostname) !== current.databaseTarget.hostname ||
    String(target.database) !== current.databaseTarget.database
  ) {
    throw new CliSafeError(
      'Cible DB du rapport différente de la cible courante',
      { code: 'TARGET_MISMATCH', step: 'report' },
    )
  }
  const fp = r.fingerprints ?? {}
  const pfp = current.productPlan.fingerprints
  const lfp = current.labPlan.fingerprints
  if (
    fp.createGtinsSha256 !== pfp.createGtinsSha256 ||
    fp.updateGtinsSha256 !== pfp.updateGtinsSha256 ||
    fp.unchangedGtinsSha256 !== pfp.unchangedGtinsSha256 ||
    fp.labsToUpsertSha256 !== lfp.labsToUpsertSha256
  ) {
    throw new CliSafeError(
      'Le plan recalculé ne correspond pas au rapport (drift base/CSV)',
      { code: 'PLAN_DRIFT', step: 'report' },
    )
  }
}

// ---------------------------------------------------------------------------
// DB snapshot (SELECT only)
// ---------------------------------------------------------------------------

/**
 * @param {unknown} result
 * @returns {any[]}
 */
function rowsOf(result) {
  if (Array.isArray(result)) return result
  if (
    result &&
    typeof result === 'object' &&
    Array.isArray(/** @type {any} */ (result).rows)
  ) {
    return /** @type {any} */ (result).rows
  }
  return []
}

/**
 * @param {{
 *   query: (text: string, params?: unknown[]) => Promise<any>,
 * }} sql
 * @param {{
 *   gtins: string[],
 *   labNames: string[],
 *   readOnly?: boolean,
 * }} options
 */
export async function fetchLabImportSnapshot(sql, options) {
  const readOnly = options.readOnly !== false
  const gtins = options.gtins.map(String)
  const labNames = [
    ...new Set(
      options.labNames.map((n) => String(n).trim()).filter((n) => n !== ''),
    ),
  ]

  const q = async (text, params = []) => {
    if (readOnly) assertReadOnlySql(text)
    return sql.query(text, params)
  }

  const refsResult = await q(
    `SELECT gtin, nom_produit, laboratoire
     FROM public.parapharma_ref
     WHERE gtin = ANY($1::text[])`,
    [gtins],
  )
  /** @type {Map<string, { nom_produit: string, laboratoire: string | null }>} */
  const dbRefs = new Map()
  for (const r of rowsOf(refsResult)) {
    dbRefs.set(String(r.gtin), {
      nom_produit: String(r.nom_produit ?? ''),
      laboratoire: normalizeLaboratoireLabel(r.laboratoire),
    })
  }

  const tableSource = LAB_CATALOGUE_LABORATOIRES_TABLE_SOURCE
  const labsResult =
    labNames.length > 0
      ? await q(
          `SELECT nom_laboratoire
           FROM public.laboratoires_ref
           WHERE table_source = $1
             AND nom_laboratoire = ANY($2::text[])`,
          [tableSource, labNames],
        )
      : []

  /** @type {Set<string>} */
  const existingLabNames = new Set()
  for (const r of rowsOf(labsResult)) {
    existingLabNames.add(String(r.nom_laboratoire))
  }

  return { dbRefs, existingLabNames }
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

/**
 * @param {{
 *   mode: 'preview' | 'apply',
 *   csvSha256: string,
 *   csvPath: string | null,
 *   databaseTarget: { hostname: string, database: string },
 *   parsed: ReturnType<typeof parseLabCatalogue>,
 *   productPlan: ReturnType<typeof buildProductPlan>,
 *   labPlan: ReturnType<typeof buildLaboratoirePlan>,
 * }} input
 */
export function buildReport(input) {
  const { parsed, productPlan, labPlan } = input
  return {
    version: REPORT_VERSION,
    mode: input.mode,
    script: SCRIPT,
    createdAt: new Date().toISOString(),
    csvSha256: input.csvSha256,
    csvPath: input.csvPath,
    databaseTarget: {
      hostname: input.databaseTarget.hostname,
      database: input.databaseTarget.database,
    },
    delimiter:
      parsed.delimiter === '\t'
        ? 'tab'
        : parsed.delimiter === ';'
          ? 'semicolon'
          : 'comma',
    parse: { ...parsed.stats },
    rejected: parsed.rejected,
    intraCsvOverrides: parsed.intraCsvOverrides,
    products: {
      toCreate: productPlan.toCreate.map((r) => ({
        gtin: r.gtin,
        nom_produit: r.nomProduit,
        laboratoire: r.laboratoire,
      })),
      toUpdate: productPlan.toUpdate.map((u) => ({
        gtin: u.gtin,
        from: u.from,
        to: {
          nom_produit: u.to.nomProduit,
          laboratoire: u.to.laboratoire,
        },
      })),
      unchanged: productPlan.unchanged.map((r) => r.gtin),
      counts: productPlan.counts,
    },
    laboratoires: {
      table_source: LAB_CATALOGUE_LABORATOIRES_TABLE_SOURCE,
      labsToUpsert: [...labPlan.labsToUpsert],
      counts: labPlan.counts,
    },
    fingerprints: {
      ...productPlan.fingerprints,
      ...labPlan.fingerprints,
    },
  }
}

/**
 * @param {ReturnType<typeof buildReport>} report
 */
export function formatPreviewSummary(report) {
  return [
    '=== PREVIEW importLabCatalogue (dry-run) ===',
    `csvSha256: ${report.csvSha256}`,
    `cible: ${report.databaseTarget.hostname}/${report.databaseTarget.database}`,
    formatParseSummary(report.parse),
    `produits create=${report.products.counts.create} update=${report.products.counts.update} unchanged=${report.products.counts.unchanged}`,
    `laboratoires distinct=${report.laboratoires.counts.distinct} toUpsert=${report.laboratoires.counts.toUpsert} alreadyPresent=${report.laboratoires.counts.alreadyPresent}`,
    'Aucune écriture effectuée.',
  ].join('\n')
}

// ---------------------------------------------------------------------------
// Apply transaction
// ---------------------------------------------------------------------------

/**
 * @param {{
 *   sql: {
 *     query: (text: string, params?: unknown[]) => any,
 *   },
 *   records: Array<{ gtin: string, nomProduit: string, laboratoire: string, labKey?: string }>,
 *   expected: {
 *     createCount: number,
 *     updateCount: number,
 *   },
 *   batchSize?: number,
 * }} input
 */
export function buildApplyTransactionQueries(input) {
  const batchSize = input.batchSize ?? 500
  const sql = input.sql
  /** @type {any[]} */
  const queries = []

  queries.push(
    sql.query(`SELECT pg_advisory_xact_lock($1, $2)`, [ADVISORY_LOCK_NS, 1]),
  )
  queries.push(
    sql.query(
      `LOCK TABLE public.parapharma_ref IN SHARE ROW EXCLUSIVE MODE`,
    ),
  )
  queries.push(
    sql.query(
      `LOCK TABLE public.laboratoires_ref IN SHARE ROW EXCLUSIVE MODE`,
    ),
  )

  queries.push(
    sql.query(`
      CREATE TEMP TABLE lab_cat_stage (
        gtin text PRIMARY KEY,
        nom_produit text NOT NULL,
        laboratoire text NOT NULL
      ) ON COMMIT DROP
    `),
  )

  for (let i = 0; i < input.records.length; i += batchSize) {
    const batch = input.records.slice(i, i + batchSize)
    queries.push(
      sql.query(
        `
        INSERT INTO lab_cat_stage (gtin, nom_produit, laboratoire)
        SELECT * FROM UNNEST($1::text[], $2::text[], $3::text[])
        AS t(gtin, nom_produit, laboratoire)
      `,
        [
          batch.map((r) => r.gtin),
          batch.map((r) => r.nomProduit),
          batch.map((r) => r.laboratoire),
        ],
      ),
    )
  }

  // Gardes intra-TX : longueurs + ensembles create/update cohérents avec le rapport.
  const expectedCreateCount = input.expected.createCount
  const expectedUpdateCount = input.expected.updateCount
  queries.push(
    sql.query(`
      DO $plan$
      DECLARE
        v_create int;
        v_update int;
      BEGIN
        IF EXISTS (
          SELECT 1 FROM lab_cat_stage s
          WHERE length(s.nom_produit) = 0
             OR length(s.laboratoire) = 0
             OR length(s.nom_produit) > ${DESIGNATION_MAX_LENGTH}
             OR length(s.laboratoire) > ${LABORATOIRE_MAX_LENGTH}
        ) THEN
          RAISE EXCEPTION 'importLabCatalogue: staged row violates length rules';
        END IF;

        SELECT COUNT(*)::int INTO v_create
        FROM lab_cat_stage s
        WHERE NOT EXISTS (
          SELECT 1 FROM public.parapharma_ref p WHERE p.gtin = s.gtin
        );

        SELECT COUNT(*)::int INTO v_update
        FROM lab_cat_stage s
        JOIN public.parapharma_ref p ON p.gtin = s.gtin
        WHERE p.nom_produit IS DISTINCT FROM s.nom_produit
           OR COALESCE(p.laboratoire, '') IS DISTINCT FROM s.laboratoire;

        IF v_create IS DISTINCT FROM ${Number(expectedCreateCount)} THEN
          RAISE EXCEPTION 'importLabCatalogue: create count drift';
        END IF;
        IF v_update IS DISTINCT FROM ${Number(expectedUpdateCount)} THEN
          RAISE EXCEPTION 'importLabCatalogue: update count drift';
        END IF;
      END
      $plan$;
    `),
  )

  queries.push(
    sql.query(`
      INSERT INTO public.parapharma_ref (gtin, nom_produit, laboratoire)
      SELECT s.gtin, s.nom_produit, s.laboratoire
      FROM lab_cat_stage s
      ON CONFLICT (gtin) DO UPDATE SET
        nom_produit = EXCLUDED.nom_produit,
        laboratoire = EXCLUDED.laboratoire
    `),
  )

  const labRows = buildUnclassifiedLaboratoireRows(
    input.records.map((r) => r.laboratoire),
    LAB_CATALOGUE_LABORATOIRES_TABLE_SOURCE,
  )
  for (const row of labRows) {
    const { text, params } = buildUpsertUnclassifiedLaboratoireSql(row)
    queries.push(sql.query(text, params))
  }

  queries.push(
    sql.query(`
      DO $post$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM lab_cat_stage s
          WHERE NOT EXISTS (
            SELECT 1 FROM public.parapharma_ref p WHERE p.gtin = s.gtin
          )
        ) THEN
          RAISE EXCEPTION 'importLabCatalogue: staged gtin missing after upsert';
        END IF;
      END
      $post$;
    `),
  )

  return queries
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

/**
 * @param {{
 *   csvPath?: string,
 *   csvBuffer?: Buffer,
 *   sql: { query: (text: string, params?: unknown[]) => Promise<any> },
 *   databaseUrl?: string,
 *   databaseTarget?: { hostname: string, database: string },
 *   writeReportPath?: string | null,
 *   log?: (...args: unknown[]) => void,
 * }} options
 */
export async function runDryRun(options) {
  const log = options.log ?? console.log

  /** @type {{ hostname: string, database: string }} */
  let databaseTarget
  if (options.databaseTarget) {
    databaseTarget = options.databaseTarget
    if (options.enforceClone === true) {
      assertAllowedCloneTarget(databaseTarget)
    }
  } else {
    const url = options.databaseUrl ?? requireDatabaseUrlClone()
    databaseTarget = parseDatabaseTarget(url)
    assertAllowedCloneTarget(databaseTarget)
  }

  const csvPath = options.csvPath ?? null
  const csvBuffer =
    options.csvBuffer ??
    (() => {
      if (!csvPath || !fs.existsSync(csvPath)) {
        throw new CliSafeError('Fichier catalogue introuvable', {
          code: 'MISSING_INPUT_FILE',
          step: 'config',
        })
      }
      return fs.readFileSync(csvPath)
    })()

  const csvSha256 = sha256Buffer(csvBuffer)
  const fileContent = decodeImportBuffer(csvBuffer)
  const parsed = parseLabCatalogue(fileContent)

  log('📊 Parsing catalogue')
  log(formatParseSummary(parsed.stats))

  const gtins = parsed.records.map((r) => r.gtin)
  const labNames = [...new Set(parsed.records.map((r) => r.laboratoire))]

  const snapshot = await fetchLabImportSnapshot(options.sql, {
    gtins,
    labNames,
    readOnly: true,
  })

  const productPlan = buildProductPlan({
    records: parsed.records,
    dbRefs: snapshot.dbRefs,
  })
  const labPlan = buildLaboratoirePlan({
    records: parsed.records,
    existingLabNames: snapshot.existingLabNames,
  })

  const report = buildReport({
    mode: 'preview',
    csvSha256,
    csvPath,
    databaseTarget,
    parsed,
    productPlan,
    labPlan,
  })

  const writeReportPath = options.writeReportPath
  if (writeReportPath) {
    fs.mkdirSync(path.dirname(path.resolve(writeReportPath)), {
      recursive: true,
    })
    fs.writeFileSync(
      path.resolve(writeReportPath),
      `${JSON.stringify(report, null, 2)}\n`,
      'utf8',
    )
    log(`📝 Rapport écrit : ${writeReportPath}`)
  }

  const summary = formatPreviewSummary(report)
  log(summary)
  return { report, parsed, productPlan, labPlan, summary }
}

/**
 * @param {{
 *   csvPath?: string,
 *   csvBuffer?: Buffer,
 *   sql: {
 *     query: (text: string, params?: unknown[]) => any,
 *     transaction: (queries: any[], opts?: object) => Promise<any>,
 *   },
 *   databaseUrl?: string,
 *   databaseTarget?: { hostname: string, database: string },
 *   reportPath?: string,
 *   report?: object,
 *   env?: NodeJS.ProcessEnv,
 *   writeFinalReportPath?: string | null,
 *   log?: (...args: unknown[]) => void,
 *   enforceClone?: boolean,
 * }} options
 */
export async function runApply(options) {
  const log = options.log ?? console.log
  const env = options.env ?? process.env

  requireApplyConfirm(env)

  /** @type {{ hostname: string, database: string }} */
  let databaseTarget
  if (options.databaseTarget) {
    databaseTarget = options.databaseTarget
    if (options.enforceClone === true) {
      assertAllowedCloneTarget(databaseTarget)
    }
  } else {
    const url = options.databaseUrl ?? requireDatabaseUrlClone(env)
    databaseTarget = parseDatabaseTarget(url)
    assertAllowedCloneTarget(databaseTarget)
  }

  const report =
    options.report ??
    (() => {
      if (!options.reportPath) {
        throw new CliSafeError(
          '--apply exige --from-report=<fichier>',
          { code: 'MISSING_REPORT', step: 'config' },
        )
      }
      const p = path.resolve(options.reportPath)
      if (!fs.existsSync(p)) {
        throw new CliSafeError('Rapport de prévisualisation introuvable', {
          code: 'MISSING_REPORT_FILE',
          step: 'report',
        })
      }
      return JSON.parse(fs.readFileSync(p, 'utf8'))
    })()

  assertReportShape(report)

  const csvPath = options.csvPath ?? /** @type {any} */ (report).csvPath ?? null
  const csvBuffer =
    options.csvBuffer ??
    (() => {
      if (!csvPath || !fs.existsSync(csvPath)) {
        throw new CliSafeError('Fichier catalogue introuvable pour --apply', {
          code: 'MISSING_INPUT_FILE',
          step: 'config',
        })
      }
      return fs.readFileSync(csvPath)
    })()

  const csvSha256 = sha256Buffer(csvBuffer)
  const fileContent = decodeImportBuffer(csvBuffer)
  const parsed = parseLabCatalogue(fileContent)

  const gtins = parsed.records.map((r) => r.gtin)
  const labNames = [...new Set(parsed.records.map((r) => r.laboratoire))]

  const snapshot = await fetchLabImportSnapshot(options.sql, {
    gtins,
    labNames,
    readOnly: true,
  })

  const productPlan = buildProductPlan({
    records: parsed.records,
    dbRefs: snapshot.dbRefs,
  })
  const labPlan = buildLaboratoirePlan({
    records: parsed.records,
    existingLabNames: snapshot.existingLabNames,
  })

  assertReportMatchesCurrent(report, {
    csvSha256,
    databaseTarget,
    productPlan,
    labPlan,
  })

  log('⏳ Apply transactionnel importLabCatalogue…')
  log(
    `   create=${productPlan.counts.create} update=${productPlan.counts.update} unchanged=${productPlan.counts.unchanged}`,
  )
  log(
    `   labs distinct=${labPlan.counts.distinct} toUpsert=${labPlan.counts.toUpsert}`,
  )

  const queries = buildApplyTransactionQueries({
    sql: options.sql,
    records: parsed.records,
    expected: {
      createCount: productPlan.counts.create,
      updateCount: productPlan.counts.update,
    },
  })

  try {
    await options.sql.transaction(queries, APPLY_TRANSACTION_OPTIONS)
  } catch (err) {
    throw new CliSafeError(
      'Apply échoué — transaction annulée (rollback Neon HTTP)',
      {
        code: 'APPLY_TRANSACTION_FAILED',
        step: 'apply',
        cause: err,
      },
    )
  }

  const finalReport = buildReport({
    mode: 'apply',
    csvSha256,
    csvPath,
    databaseTarget,
    parsed,
    productPlan,
    labPlan,
  })

  if (options.writeFinalReportPath) {
    fs.mkdirSync(path.dirname(path.resolve(options.writeFinalReportPath)), {
      recursive: true,
    })
    fs.writeFileSync(
      path.resolve(options.writeFinalReportPath),
      `${JSON.stringify(finalReport, null, 2)}\n`,
      'utf8',
    )
    log(`📝 Rapport final : ${options.writeFinalReportPath}`)
  }

  log('✅ Apply terminé')
  return {
    report: finalReport,
    parsed,
    productPlan,
    labPlan,
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

/**
 * @param {string[]} argv
 */
export function parseCliArgs(argv) {
  const args = [...argv]
  /** @type {{
   *   apply: boolean,
   *   csvPath: string | null,
   *   reportPath: string | null,
   *   writeReportPath: string | null,
   *   writeFinalReportPath: string | null,
   * }} */
  const out = {
    apply: false,
    csvPath: null,
    reportPath: null,
    writeReportPath: null,
    writeFinalReportPath: null,
  }
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]
    if (a === '--apply') out.apply = true
    else if (a === '--csv') out.csvPath = args[++i] ?? null
    else if (a.startsWith('--csv=')) out.csvPath = a.slice('--csv='.length)
    else if (a === '--from-report') out.reportPath = args[++i] ?? null
    else if (a.startsWith('--from-report=')) {
      out.reportPath = a.slice('--from-report='.length)
    } else if (a === '--write-report') out.writeReportPath = args[++i] ?? null
    else if (a.startsWith('--write-report=')) {
      out.writeReportPath = a.slice('--write-report='.length)
    } else if (a === '--write-final-report') {
      out.writeFinalReportPath = args[++i] ?? null
    } else if (a.startsWith('--write-final-report=')) {
      out.writeFinalReportPath = a.slice('--write-final-report='.length)
    }
  }
  return out
}

function isExecutedAsMain() {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return path.resolve(entry) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
}

async function main() {
  dotenv.config({ path: '.env.local' })
  dotenv.config({ path: '.env' })

  const cli = parseCliArgs(process.argv.slice(2))
  const dbUrl = requireDatabaseUrlClone()
  const target = parseDatabaseTarget(dbUrl)
  assertAllowedCloneTarget(target)

  if (!cli.csvPath) {
    throw new CliSafeError('--csv=<fichier> obligatoire', {
      code: 'MISSING_CSV',
      step: 'config',
    })
  }

  const sql = neon(withUtf8ClientEncoding(dbUrl))

  if (cli.apply) {
    if (!cli.reportPath) {
      throw new CliSafeError('--apply exige --from-report=<fichier>', {
        code: 'MISSING_REPORT',
        step: 'config',
      })
    }
    await runApply({
      csvPath: cli.csvPath,
      sql,
      databaseUrl: dbUrl,
      reportPath: cli.reportPath,
      writeFinalReportPath:
        cli.writeFinalReportPath ??
        path.join(process.cwd(), 'reports', 'lab-import-apply.json'),
    })
    return
  }

  await runDryRun({
    csvPath: cli.csvPath,
    sql,
    databaseUrl: dbUrl,
    writeReportPath: cli.writeReportPath ?? DEFAULT_REPORT_PATH,
  })
}

if (isExecutedAsMain()) {
  main()
    .then(() => {
      process.exitCode = 0
    })
    .catch((err) => {
      logCliFailure(err, { script: SCRIPT, step: 'main' })
      process.exit(1)
    })
}
