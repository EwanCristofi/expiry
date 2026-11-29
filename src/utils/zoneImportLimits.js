/** Aligné sur F-02 / server/productLogic.js — validation UX, pas un substitut serveur. */
export const BULK_ZONES_MAX_COUNT = 200
export const ZONE_NAME_MAX_LENGTH = 100

/** F-06 — Limites du fichier CSV côté client (mémoire / UX). */
export const ZONES_CSV_MAX_BYTES = 256 * 1024
export const ZONES_CSV_MAX_COLUMNS = 10
/** Longueur max d’une cellule CSV (= limite de nom de zone). */
export const ZONES_CSV_MAX_CELL_LENGTH = ZONE_NAME_MAX_LENGTH

export const ZONES_CSV_TOO_LARGE_MESSAGE = `Le fichier CSV dépasse la taille maximale autorisée (${ZONES_CSV_MAX_BYTES / 1024} Kio).`

/**
 * Contrôle un lot de zones avant envoi à l'API d'import groupé.
 * Ne tronque jamais : refuse l'ensemble si une limite est dépassée.
 *
 * @param {Array<{ nom_zone?: unknown }>} zones
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
export function validateZonesForImport(zones) {
  if (!Array.isArray(zones)) {
    return { ok: false, message: 'Le format des zones est invalide.' }
  }

  if (zones.length === 0) {
    return {
      ok: false,
      message: 'Aucune zone valide trouvée dans le fichier CSV.',
    }
  }

  if (zones.length > BULK_ZONES_MAX_COUNT) {
    return {
      ok: false,
      message: `L'import est limité à ${BULK_ZONES_MAX_COUNT} zones. Le fichier en contient ${zones.length}. Réduisez le fichier puis réessayez.`,
    }
  }

  const tooLong = []
  for (let i = 0; i < zones.length; i++) {
    const nom = zones[i]?.nom_zone
    if (typeof nom !== 'string') {
      return {
        ok: false,
        message: `Zone n°${i + 1} : le nom doit être une chaîne de caractères.`,
      }
    }
    const trimmed = nom.trim()
    if (!trimmed) {
      return {
        ok: false,
        message: `Zone n°${i + 1} : le nom de zone ne peut pas être vide.`,
      }
    }
    if (trimmed.length > ZONE_NAME_MAX_LENGTH) {
      tooLong.push({
        index: i + 1,
        length: trimmed.length,
        preview:
          trimmed.length > 40 ? `${trimmed.slice(0, 40)}…` : trimmed,
      })
    }
  }

  if (tooLong.length > 0) {
    const examples = tooLong
      .slice(0, 3)
      .map(
        (z) =>
          `« ${z.preview} » (${z.length} caractères, max ${ZONE_NAME_MAX_LENGTH})`,
      )
      .join(' ; ')
    const more =
      tooLong.length > 3
        ? ` et ${tooLong.length - 3} autre(s)`
        : ''
    return {
      ok: false,
      message: `Des noms dépassent ${ZONE_NAME_MAX_LENGTH} caractères : ${examples}${more}. Corrigez le fichier puis réessayez.`,
    }
  }

  return { ok: true }
}

/**
 * Contrôle `file.size` avant toute lecture du contenu.
 * @param {Pick<Blob, 'size'> | null | undefined} file
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
export function assertZonesCsvFileSize(file) {
  if (file == null || typeof file.size !== 'number' || !Number.isFinite(file.size)) {
    return { ok: false, message: 'Fichier CSV invalide.' }
  }
  if (file.size < 0) {
    return { ok: false, message: 'Fichier CSV invalide.' }
  }
  if (file.size > ZONES_CSV_MAX_BYTES) {
    return { ok: false, message: ZONES_CSV_TOO_LARGE_MESSAGE }
  }
  return { ok: true }
}

/**
 * Contrôle souple du type MIME / extension (indicatif, pas une frontière de sécu).
 * @param {{ type?: string, name?: string } | null | undefined} file
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
export function assertZonesCsvFileType(file) {
  if (file == null) {
    return { ok: false, message: 'Fichier CSV invalide.' }
  }
  const type = String(file.type || '').toLowerCase().trim()
  const name = String(file.name || '').toLowerCase()
  const looksCsvName = name.endsWith('.csv')

  if (
    type === 'text/csv' ||
    type === 'application/csv' ||
    type === 'text/plain' ||
    type === 'application/vnd.ms-excel'
  ) {
    return { ok: true }
  }

  // MIME absent : on s’appuie sur l’extension (navigateurs variables).
  if (!type && looksCsvName) {
    return { ok: true }
  }

  // MIME clairement non textuel.
  if (
    type &&
    !type.includes('csv') &&
    !type.includes('text') &&
    !type.includes('excel') &&
    !type.includes('sheet')
  ) {
    return {
      ok: false,
      message: 'Le fichier doit être un CSV (type texte).',
    }
  }

  if (looksCsvName || !type) {
    return { ok: true }
  }

  return {
    ok: false,
    message: 'Le fichier doit être un CSV (type texte).',
  }
}
