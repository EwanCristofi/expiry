import { apiFetch } from './api.js'

/**
 * @param {{ q?: string, limit?: number, offset?: number }} [params]
 */
export async function listLaboratoires(params = {}) {
  const search = new URLSearchParams()
  if (params.q) search.set('q', params.q)
  if (params.limit != null) search.set('limit', String(params.limit))
  if (params.offset != null) search.set('offset', String(params.offset))
  const qs = search.toString()
  return apiFetch(`/api/admin/laboratoires${qs ? `?${qs}` : ''}`)
}

/**
 * @param {{ q?: string, limit?: number, offset?: number }} [params]
 */
export async function listUnclassifiedLaboratoires(params = {}) {
  const search = new URLSearchParams()
  if (params.q) search.set('q', params.q)
  if (params.limit != null) search.set('limit', String(params.limit))
  if (params.offset != null) search.set('offset', String(params.offset))
  const qs = search.toString()
  return apiFetch(
    `/api/admin/laboratoires/unclassified${qs ? `?${qs}` : ''}`,
  )
}

/**
 * @param {string} nomGenerique
 */
export async function getLaboratoireGenerique(nomGenerique) {
  const search = new URLSearchParams()
  search.set('nom', nomGenerique)
  return apiFetch(`/api/admin/laboratoires/generique?${search}`)
}

/**
 * @param {string} id
 * @param {string | null} nomGenerique
 */
export async function setLaboratoireGenerique(id, nomGenerique) {
  const data = await apiFetch(
    `/api/admin/laboratoires/rows/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      json: { nom_generique: nomGenerique },
    },
  )
  return data.row
}
