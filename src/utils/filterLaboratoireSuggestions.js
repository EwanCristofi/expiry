/** Nombre max de suggestions affichées sous le champ Laboratoire. */
export const LABORATOIRE_SUGGESTIONS_LIMIT = 10

/**
 * Normalise pour une recherche insensible à la casse et aux accents.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeLaboratoireSearchKey(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
}

/**
 * Filtre les noms génériques pour l’autocomplétion Laboratoire.
 * Correspondance partielle, tri alphabétique (locale fr), plafond d’affichage.
 *
 * @param {string[]} names
 * @param {string} query
 * @param {{ limit?: number }} [options]
 * @returns {string[]}
 */
export function filterLaboratoireSuggestions(
  names,
  query,
  { limit = LABORATOIRE_SUGGESTIONS_LIMIT } = {},
) {
  const needle = normalizeLaboratoireSearchKey(query)
  if (!needle) return []

  const safeLimit = Math.min(Math.max(Number(limit) || LABORATOIRE_SUGGESTIONS_LIMIT, 1), 50)
  const matched = []

  for (const name of names) {
    const label = String(name ?? '').trim()
    if (!label) continue
    if (normalizeLaboratoireSearchKey(label).includes(needle)) {
      matched.push(label)
    }
  }

  matched.sort((a, b) => a.localeCompare(b, 'fr', { sensitivity: 'base' }))
  return matched.slice(0, safeLimit)
}
