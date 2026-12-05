import { apiFetch } from './api.js'

/**
 * Résout le nom d'un produit (Médicament OU Parapharmacie — un seul résultat).
 * @param {string} rawCode
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<{ nomProduit: string, typeProduit: 'medicament' | 'parapharma' } | null>}
 */
export async function resolveProductName(rawCode, options = {}) {
  if (!rawCode) return null
  const data = await apiFetch(
    `/api/products/resolve?code=${encodeURIComponent(String(rawCode).trim())}`,
    { signal: options.signal },
  )
  return data.product ?? null
}

/**
 * Liste les zones de stockage, triées par nom.
 * @returns {Promise<Array<{ id: number, nom_zone: string, is_verified: boolean }>>}
 */
export async function listZones() {
  const data = await apiFetch('/api/zones')
  return data.zones ?? []
}

/**
 * Crée une zone de stockage.
 * @param {string} nomZone
 * @returns {Promise<{ id: number, nom_zone: string, is_verified: boolean }>}
 */
export async function createZone(nomZone) {
  const data = await apiFetch('/api/zones', {
    method: 'POST',
    json: { nom_zone: nomZone },
  })
  return data.zone
}

/**
 * Importe plusieurs zones de stockage en une requête.
 * @param {Array<{ nom_zone: string }>} zones
 * @returns {Promise<{ zones: Array<{ id: number, nom_zone: string, is_verified: boolean }>, inserted: number, skipped: number }>}
 */
export async function bulkCreateZones(zones) {
  return apiFetch('/api/zones/bulk', {
    method: 'POST',
    json: { zones },
  })
}

/**
 * Renomme une zone de stockage.
 * @param {number} id
 * @param {string} nomZone
 * @returns {Promise<{ id: number, nom_zone: string, is_verified: boolean }>}
 */
export async function renameZone(id, nomZone) {
  const data = await apiFetch(`/api/zones/${id}`, {
    method: 'PATCH',
    json: { nom_zone: nomZone },
  })
  return data.zone
}

/**
 * Marque ou dé-marque une zone comme vérifiée.
 * @param {number} id
 * @param {boolean} isVerified
 * @returns {Promise<{ id: number, nom_zone: string, is_verified: boolean }>}
 */
export async function setZoneVerified(id, isVerified) {
  const data = await apiFetch(`/api/zones/${id}/verified`, {
    method: 'PATCH',
    json: { is_verified: Boolean(isVerified) },
  })
  return data.zone
}

/**
 * Remet toutes les zones à « à faire » (nouvelle campagne de contrôle).
 * @returns {Promise<{ updated: number }>}
 */
export async function resetAllZonesVerified() {
  return apiFetch('/api/zones/reset-verification', { method: 'POST' })
}

/**
 * Supprime une zone de stockage.
 * @param {number} id
 */
export async function deleteZone(id) {
  await apiFetch(`/api/zones/${id}`, { method: 'DELETE' })
}

/**
 * Utilisateurs affectés à une zone (admin).
 * @param {number} zoneId
 * @returns {Promise<string[]>}
 */
export async function listZoneAssignees(zoneId) {
  const data = await apiFetch(`/api/zones/${zoneId}/assignees`)
  return Array.isArray(data.user_ids) ? data.user_ids : []
}

/**
 * Remplace les affectations d’une zone (admin). Tableau vide = zone partagée.
 * @param {number} zoneId
 * @param {string[]} userIds
 * @returns {Promise<string[]>}
 */
export async function replaceZoneAssignees(zoneId, userIds) {
  const data = await apiFetch(`/api/zones/${zoneId}/assignees`, {
    method: 'PUT',
    json: { user_ids: userIds },
  })
  return Array.isArray(data.user_ids) ? data.user_ids : []
}

/**
 * Recherche globale dans le stock (nom, CIP, zone, laboratoire).
 * @param {{
 *   q?: string,
 *   zoneId?: number | null,
 *   laboratoire?: string,
 *   limit?: number,
 *   signal?: AbortSignal,
 * }} options
 */
export async function searchScans({
  q = '',
  zoneId = null,
  laboratoire = '',
  limit = 100,
  signal,
} = {}) {
  const params = new URLSearchParams()
  if (q) params.set('q', q)
  if (zoneId != null) params.set('zoneId', String(zoneId))
  if (laboratoire) params.set('laboratoire', laboratoire)
  if (limit) params.set('limit', String(limit))

  const data = await apiFetch(`/api/scans/search?${params}`, { signal })
  return data.items ?? []
}

/**
 * Laboratoires distincts du stock de la pharmacie.
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<string[]>}
 */
export async function listLaboratoires(options = {}) {
  const data = await apiFetch('/api/laboratoires', { signal: options.signal })
  return data.laboratoires ?? []
}

/**
 * Agrégats par zone pour un mois de péremption (totaux complets du mois).
 * @param {{ year: number, month: number }} options
 * @returns {Promise<{
 *   zones: Array<{ id: number, nom_zone: string, total: number, pending: number }>,
 *   total: number,
 *   pending: number,
 * }>}
 */
export async function listExpiryCheckSummary({ year, month }) {
  const params = new URLSearchParams({
    year: String(year),
    month: String(month),
  })
  return apiFetch(`/api/expiry-checks/summary?${params}`)
}

/**
 * Liste paginée des scans à contrôler pour un mois / une zone.
 * @returns {Promise<{
 *   items: Array<object>,
 *   total: number,
 *   limit: number,
 *   offset: number,
 * }>}
 */
export async function listExpiryChecks({
  year,
  month,
  zoneId = null,
  status = 'unverified',
  sort = 'date',
  limit = 100,
  offset = 0,
}) {
  const params = new URLSearchParams({
    year: String(year),
    month: String(month),
    status,
    sort,
    limit: String(limit),
    offset: String(offset),
  })
  if (zoneId != null) params.set('zoneId', String(zoneId))

  const data = await apiFetch(`/api/expiry-checks?${params}`)
  return {
    items: data.items ?? [],
    total: Number(data.total ?? 0),
    limit: Number(data.limit ?? limit),
    offset: Number(data.offset ?? offset),
  }
}

/**
 * Marque ou dé-marque un scan comme vérifié.
 * @param {string} scanId
 * @param {boolean} isVerified
 */
export async function setScanVerified(scanId, isVerified) {
  return apiFetch(`/api/scans/${encodeURIComponent(scanId)}/verified`, {
    method: 'PATCH',
    json: { is_verified: Boolean(isVerified) },
  })
}

/**
 * Enregistre le scan d'un produit dans une zone géographique.
 * @returns {Promise<{
 *   id: string,
 *   nom_produit: string,
 *   date_peremption: string,
 *   quantite: number,
 *   parapharma_ref_status?: 'created' | 'already_exists' | 'quota_exceeded' | null,
 * }>}
 */
export async function saveScan({
  gtin,
  nomProduit,
  datePeremption,
  zoneId,
  typeProduit = 'inconnu',
  nomManuel = false,
}) {
  const data = await apiFetch('/api/scans', {
    method: 'POST',
    json: {
      gtin,
      nomProduit,
      datePeremption,
      zoneId,
      typeProduit,
      nomManuel,
    },
  })
  return data.scan
}

/**
 * Supprime un scan par identifiant (pharmacie de la session).
 * @param {string} scanId
 */
export async function deleteScan(scanId) {
  return apiFetch(`/api/scans/${encodeURIComponent(scanId)}`, {
    method: 'DELETE',
  })
}
