import { apiFetch } from './api.js'

export async function listTeamUsers() {
  const data = await apiFetch('/api/team/users')
  return data.users ?? []
}

/**
 * @param {{ email: string, nom: string, role: string, password?: string }} input
 */
export async function createTeamUser(input) {
  return apiFetch('/api/team/users', {
    method: 'POST',
    json: {
      email: input.email,
      nom: input.nom,
      role: input.role,
      password: input.password || undefined,
    },
  })
}

/**
 * @param {string} id
 * @param {{ nom?: string, role?: string, password?: string, is_active?: boolean }} input
 */
export async function updateTeamUser(id, input) {
  const data = await apiFetch(`/api/team/users/${id}`, {
    method: 'PATCH',
    json: input,
  })
  return data.user
}

/**
 * @param {string} id
 * @param {boolean} isActive
 */
export async function setTeamUserActive(id, isActive) {
  return updateTeamUser(id, { is_active: isActive })
}

/**
 * @param {string} id
 */
export async function deleteTeamUser(id) {
  await apiFetch(`/api/team/users/${id}`, { method: 'DELETE' })
}

/**
 * Zones de la pharmacie + affectation explicite / état partagé pour un employé.
 * @param {string} userId
 * @returns {Promise<Array<{ id: number, name: string, assigned: boolean, shared: boolean }>>}
 */
export async function listUserZones(userId) {
  const data = await apiFetch(`/api/team/users/${userId}/zones`)
  return Array.isArray(data.zones) ? data.zones : []
}

/**
 * Remplace les affectations explicites d’un employé.
 * @param {string} userId
 * @param {number[]} zoneIds
 * @returns {Promise<Array<{ id: number, name: string, assigned: boolean, shared: boolean }>>}
 */
export async function replaceUserZones(userId, zoneIds) {
  const data = await apiFetch(`/api/team/users/${userId}/zones`, {
    method: 'PUT',
    json: { zone_ids: zoneIds },
  })
  return Array.isArray(data.zones) ? data.zones : []
}
