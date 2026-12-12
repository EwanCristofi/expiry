/**
 * Synchronisation des noms distincts catalogue → laboratoires_ref.
 * Jamais de classification automatique (nom_generique reste NULL à l’insert).
 */

import { parseLaboratoireTableSource } from './laboratoiresTableSource.js'

/**
 * @param {string} nomLaboratoire
 * @returns {string}
 */
export function normalizeCatalogLaboratoireName(nomLaboratoire) {
  return String(nomLaboratoire ?? '').trim()
}

/**
 * Construit les lignes à upsert (dédupliquées) sans nom_generique.
 * @param {Iterable<string>} names
 * @param {unknown} tableSourceRaw
 * @returns {Array<{ nom_laboratoire: string, table_source: 'medicaments_ref' | 'parapharma_ref' }>}
 */
export function buildUnclassifiedLaboratoireRows(names, tableSourceRaw) {
  const table_source = parseLaboratoireTableSource(tableSourceRaw)
  /** @type {Map<string, { nom_laboratoire: string, table_source: 'medicaments_ref' | 'parapharma_ref' }>} */
  const byKey = new Map()
  for (const raw of names) {
    const nom_laboratoire = normalizeCatalogLaboratoireName(raw)
    if (!nom_laboratoire) continue
    const key = `${table_source}\0${nom_laboratoire}`
    if (!byKey.has(key)) {
      byKey.set(key, { nom_laboratoire, table_source })
    }
  }
  return [...byKey.values()]
}

/**
 * SQL d’upsert paramétré (pas d’interpolation d’identifiant).
 * table_source est validé via allowlist avant appel.
 *
 * @param {{
 *   nom_laboratoire: string,
 *   table_source: 'medicaments_ref' | 'parapharma_ref',
 * }} row
 * @returns {{ text: string, params: string[] }}
 */
export function buildUpsertUnclassifiedLaboratoireSql(row) {
  const table_source = parseLaboratoireTableSource(row.table_source)
  const nom_laboratoire = normalizeCatalogLaboratoireName(row.nom_laboratoire)
  if (!nom_laboratoire) {
    throw new Error('nom_laboratoire vide')
  }
  return {
    text: `
      INSERT INTO public.laboratoires_ref (nom_laboratoire, table_source, nom_generique)
      VALUES ($1, $2, NULL)
      ON CONFLICT ON CONSTRAINT laboratoires_ref_source_nom_key DO NOTHING
    `,
    params: [nom_laboratoire, table_source],
  }
}
