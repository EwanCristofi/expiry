import {
  BULK_ZONES_MAX_COUNT,
  ZONE_NAME_MAX_LENGTH,
  ZONES_CSV_MAX_CELL_LENGTH,
  ZONES_CSV_MAX_COLUMNS,
  assertZonesCsvFileSize,
  assertZonesCsvFileType,
  validateZonesForImport,
} from './zoneImportLimits.js'

const HEADER_NAMES = new Set([
  'nom_zone',
  'nom',
  'zone',
  'zone_geographique',
  'zones',
])

/**
 * @typedef {{ zones: Array<{ nom_zone: string }>, errors: string[] }} ParseZonesCsvResult
 */

/**
 * Détecte `,` ou `;` sur le premier enregistrement (heuristique hors guillemets).
 * @param {string} text
 * @returns {',' | ';'}
 */
export function detectCsvDelimiter(text) {
  let inQuotes = false
  let commas = 0
  let semis = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '"') {
      if (inQuotes && text[i + 1] === '"') {
        i += 1
        continue
      }
      inQuotes = !inQuotes
      continue
    }
    if (inQuotes) continue
    if (ch === '\n' || ch === '\r') break
    if (ch === ',') commas += 1
    else if (ch === ';') semis += 1
  }
  return semis > commas ? ';' : ','
}

/**
 * Parse RFC 4180-like (guillemets, `""`, newlines dans cellules, `,` ou `;`).
 * Applique les plafonds colonnes / cellules pendant le parcours (fail-fast).
 *
 * @param {string} text
 * @param {{ delimiter?: ',' | ';' }} [options]
 * @returns {{ rows: string[][] } | { error: string }}
 */
export function parseCsvRecords(text, options = {}) {
  const delimiter = options.delimiter ?? detectCsvDelimiter(text)
  /** @type {string[][]} */
  const rows = []
  /** @type {string[]} */
  let row = []
  let cell = ''
  let inQuotes = false
  let rowIndex = 1 // 1-based for messages
  let i = 0

  const pushCell = () => {
    if (cell.length > ZONES_CSV_MAX_CELL_LENGTH) {
      return `Ligne ${rowIndex} : une cellule dépasse ${ZONES_CSV_MAX_CELL_LENGTH} caractères (${cell.length})`
    }
    if (row.length >= ZONES_CSV_MAX_COLUMNS) {
      return `Ligne ${rowIndex} : trop de colonnes (maximum ${ZONES_CSV_MAX_COLUMNS})`
    }
    row.push(cell)
    cell = ''
    return null
  }

  const pushRow = () => {
    const err = pushCell()
    if (err) return err
    // Ligne réellement vide (aucune cellule non vide) → ignorer.
    const hasContent = row.some((c) => c.trim() !== '')
    if (hasContent) {
      if (row.length > ZONES_CSV_MAX_COLUMNS) {
        return `Ligne ${rowIndex} : trop de colonnes (maximum ${ZONES_CSV_MAX_COLUMNS})`
      }
      rows.push(row)
    }
    row = []
    rowIndex += 1
    return null
  }

  while (i < text.length) {
    const ch = text[i]

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"'
          i += 2
          if (cell.length > ZONES_CSV_MAX_CELL_LENGTH) {
            return {
              error: `Ligne ${rowIndex} : une cellule dépasse ${ZONES_CSV_MAX_CELL_LENGTH} caractères (${cell.length})`,
            }
          }
          continue
        }
        inQuotes = false
        i += 1
        continue
      }
      cell += ch
      i += 1
      if (cell.length > ZONES_CSV_MAX_CELL_LENGTH) {
        return {
          error: `Ligne ${rowIndex} : une cellule dépasse ${ZONES_CSV_MAX_CELL_LENGTH} caractères (${cell.length})`,
        }
      }
      continue
    }

    if (ch === '"') {
      // Guillemet ouvrant uniquement en début de cellule.
      if (cell.length > 0) {
        return {
          error: `Ligne ${rowIndex} : guillemets mal placés dans le CSV`,
        }
      }
      inQuotes = true
      i += 1
      continue
    }

    if (ch === delimiter) {
      const err = pushCell()
      if (err) return { error: err }
      i += 1
      continue
    }

    if (ch === '\n') {
      const err = pushRow()
      if (err) return { error: err }
      i += 1
      continue
    }

    if (ch === '\r') {
      const err = pushRow()
      if (err) return { error: err }
      if (text[i + 1] === '\n') i += 2
      else i += 1
      continue
    }

    cell += ch
    i += 1
    if (cell.length > ZONES_CSV_MAX_CELL_LENGTH) {
      return {
        error: `Ligne ${rowIndex} : une cellule dépasse ${ZONES_CSV_MAX_CELL_LENGTH} caractères (${cell.length})`,
      }
    }
  }

  if (inQuotes) {
    return { error: `Ligne ${rowIndex} : guillemets non fermés` }
  }

  // Dernière ligne sans newline final.
  if (cell.length > 0 || row.length > 0) {
    const err = pushRow()
    if (err) return { error: err }
  }

  return { rows }
}

/**
 * Parse un CSV de zones (1ʳᵉ colonne = `nom_zone`).
 * Aucun import partiel : en cas d’erreur, `zones` est vide.
 *
 * @param {string} fileContent
 * @returns {ParseZonesCsvResult}
 */
export function parseZonesCsv(fileContent) {
  if (typeof fileContent !== 'string') {
    return {
      zones: [],
      errors: ['Le contenu CSV doit être une chaîne de caractères'],
    }
  }

  const text = fileContent.replace(/^\uFEFF/, '')
  const parsed = parseCsvRecords(text)
  if ('error' in parsed) {
    return { zones: [], errors: [parsed.error] }
  }

  const zones = []
  const seen = new Set()
  let dataRows = 0
  let headerSkipped = false

  for (let r = 0; r < parsed.rows.length; r++) {
    const cols = parsed.rows[r]
    const firstCol = String(cols[0] ?? '').trim()

    if (!firstCol) {
      return {
        zones: [],
        errors: [`Ligne ${r + 1} : nom_zone vide`],
      }
    }

    if (!headerSkipped && r === 0 && HEADER_NAMES.has(firstCol.toLowerCase())) {
      headerSkipped = true
      continue
    }

    dataRows += 1
    if (dataRows > BULK_ZONES_MAX_COUNT) {
      return {
        zones: [],
        errors: [
          `L'import est limité à ${BULK_ZONES_MAX_COUNT} zones. Le fichier dépasse cette limite.`,
        ],
      }
    }

    if (firstCol.length > ZONE_NAME_MAX_LENGTH) {
      const preview =
        firstCol.length > 40 ? `${firstCol.slice(0, 40)}…` : firstCol
      return {
        zones: [],
        errors: [
          `Ligne ${r + 1} : « ${preview} » dépasse ${ZONE_NAME_MAX_LENGTH} caractères (${firstCol.length})`,
        ],
      }
    }

    const key = firstCol.toLocaleLowerCase('fr')
    if (seen.has(key)) continue
    seen.add(key)
    zones.push({ nom_zone: firstCol })
  }

  return { zones, errors: [] }
}

/**
 * Pipeline F-06 : contrôles fichier → lecture → parse → préflight API.
 * La taille est vérifiée **avant** `file.text()`.
 *
 * @param {{
 *   size: number,
 *   type?: string,
 *   name?: string,
 *   text: () => Promise<string>,
 * }} file
 * @returns {Promise<
 *   | { ok: true, zones: Array<{ nom_zone: string }> }
 *   | { ok: false, message: string, zones: [] }
 * >}
 */
export async function prepareZonesCsvImport(file) {
  const sizeCheck = assertZonesCsvFileSize(file)
  if (!sizeCheck.ok) {
    return { ok: false, message: sizeCheck.message, zones: [] }
  }

  const typeCheck = assertZonesCsvFileType(file)
  if (!typeCheck.ok) {
    return { ok: false, message: typeCheck.message, zones: [] }
  }

  if (typeof file.text !== 'function') {
    return { ok: false, message: 'Fichier CSV invalide.', zones: [] }
  }

  const text = await file.text()
  const { zones, errors } = parseZonesCsv(text)
  if (errors.length) {
    return { ok: false, message: errors[0], zones: [] }
  }

  const preflight = validateZonesForImport(zones)
  if (!preflight.ok) {
    return { ok: false, message: preflight.message, zones: [] }
  }

  return { ok: true, zones }
}
