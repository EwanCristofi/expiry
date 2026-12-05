/**
 * Chargement des affectations zone ↔ utilisateurs (UI admin).
 * Échec → erreur explicite ; jamais de tableau vide silencieux
 * (qui ferait passer la zone pour « partagée »).
 */

/**
 * @param {Array<{ id: number }>} zoneRows
 * @param {(zoneId: number) => Promise<string[]>} listFn
 * @returns {Promise<
 *   | { ok: true, assigneesByZone: Record<string, string[]> }
 *   | { ok: false, error: string }
 * >}
 */
export async function fetchAssigneesByZone(zoneRows, listFn) {
  if (!Array.isArray(zoneRows) || zoneRows.length === 0) {
    return { ok: true, assigneesByZone: {} }
  }

  try {
    /** @type {Record<string, string[]>} */
    const next = {}
    await Promise.all(
      zoneRows.map(async (zone) => {
        next[String(zone.id)] = await listFn(zone.id)
      }),
    )
    return { ok: true, assigneesByZone: next }
  } catch (err) {
    const message =
      err && typeof err === 'object' && 'message' in err
        ? String(/** @type {{ message?: unknown }} */ (err).message || '')
        : ''
    return {
      ok: false,
      error: message || 'Impossible de charger les affectations.',
    }
  }
}
