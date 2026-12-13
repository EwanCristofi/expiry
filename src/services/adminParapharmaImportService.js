import { apiFetch } from './api.js'

/**
 * @param {string} csvText
 */
export async function previewParapharmaImport(csvText) {
  return apiFetch('/api/admin/parapharma-import/preview', {
    method: 'POST',
    json: { csvText },
  })
}

/**
 * @param {string} csvText
 */
export async function applyParapharmaImport(csvText) {
  return apiFetch('/api/admin/parapharma-import/apply', {
    method: 'POST',
    json: { csvText, confirm: true },
  })
}
