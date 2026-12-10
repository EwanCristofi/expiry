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
 * @param {string} nomCanonique
 */
export async function createLaboratoire(nomCanonique) {
  const data = await apiFetch('/api/admin/laboratoires', {
    method: 'POST',
    json: { nom_canonique: nomCanonique },
  })
  return data.laboratoire
}

/**
 * @param {string} id
 */
export async function getLaboratoire(id) {
  return apiFetch(`/api/admin/laboratoires/${encodeURIComponent(id)}`)
}

/**
 * @param {string} laboratoireId
 * @param {string} alias
 */
export async function createLaboratoireAlias(laboratoireId, alias) {
  const data = await apiFetch(
    `/api/admin/laboratoires/${encodeURIComponent(laboratoireId)}/aliases`,
    {
      method: 'POST',
      json: { alias },
    },
  )
  return data.alias
}

/**
 * Message utilisateur pour une collision 409.
 * @param {unknown} err
 * @returns {string}
 */
export function formatLaboratoireConflictMessage(err) {
  const status = /** @type {{ status?: unknown }} */ (err)?.status
  const payload = /** @type {{ payload?: Record<string, unknown> }} */ (err)
    ?.payload
  const code = payload?.code
  const existing = payload?.existing

  if (status === 409 && code === 'LABORATOIRE_NOM_CONFLICT') {
    const nom =
      existing && typeof existing === 'object'
        ? /** @type {{ nom_canonique?: unknown }} */ (existing).nom_canonique
        : null
    return nom
      ? `Ce nom est déjà utilisé par « ${nom} ».`
      : 'Un laboratoire avec ce nom existe déjà.'
  }

  if (status === 409 && code === 'LABORATOIRE_ALIAS_CONFLICT') {
    const nom =
      existing && typeof existing === 'object'
        ? /** @type {{ nom_canonique?: unknown }} */ (existing).nom_canonique
        : null
    return nom
      ? `Cet alias est déjà associé à « ${nom} ».`
      : 'Cet alias est déjà associé à un laboratoire.'
  }

  return (
    /** @type {{ message?: string }} */ (err)?.message ||
    'Une erreur est survenue'
  )
}
