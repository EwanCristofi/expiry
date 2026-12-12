/**
 * Allowlist strict pour laboratoires_ref.table_source.
 * Ne jamais interpoler une valeur libre dans un identifiant SQL.
 */

export const LABORATOIRE_TABLE_SOURCES = Object.freeze([
  'medicaments_ref',
  'parapharma_ref',
])

const TABLE_SOURCE_SET = new Set(LABORATOIRE_TABLE_SOURCES)

/**
 * @param {unknown} raw
 * @returns {'medicaments_ref' | 'parapharma_ref'}
 */
export function parseLaboratoireTableSource(raw) {
  if (typeof raw !== 'string') {
    throw new Error('table_source invalide')
  }
  const value = raw.trim()
  if (!TABLE_SOURCE_SET.has(value)) {
    throw new Error(
      `table_source invalide (attendu: ${LABORATOIRE_TABLE_SOURCES.join(' | ')})`,
    )
  }
  return /** @type {'medicaments_ref' | 'parapharma_ref'} */ (value)
}

/**
 * @param {unknown} raw
 * @returns {boolean}
 */
export function isLaboratoireTableSource(raw) {
  return typeof raw === 'string' && TABLE_SOURCE_SET.has(raw.trim())
}
