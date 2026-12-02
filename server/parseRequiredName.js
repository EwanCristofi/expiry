import { publicHttpError } from './httpError.js'

/** PARTIAL-02 — Plafond commun noms pharmacie / membre (aligné zones). */
export const NAME_MAX_LENGTH = 100

/**
 * Nom obligatoire : string uniquement, trim, non vide, ≤ {@link NAME_MAX_LENGTH}.
 * Aucune coercition `String()`, aucune troncature.
 *
 * @param {unknown} raw
 * @param {{
 *   throwError?: (message: string) => never,
 *   typeMessage?: string,
 *   emptyMessage?: string,
 *   tooLongMessage?: string,
 * }} [options]
 * @returns {string}
 */
export function parseRequiredName(raw, options = {}) {
  const throwError =
    options.throwError ??
    ((message) => {
      throw publicHttpError(message, 400)
    })
  const typeMessage =
    options.typeMessage ?? 'Le nom doit être une chaîne de caractères'
  const emptyMessage = options.emptyMessage ?? 'Le nom est obligatoire'
  const tooLongMessage =
    options.tooLongMessage ??
    `Le nom ne peut pas dépasser ${NAME_MAX_LENGTH} caractères`

  if (typeof raw !== 'string') {
    throwError(typeMessage)
  }
  const nom = /** @type {string} */ (raw).trim()
  if (!nom) {
    throwError(emptyMessage)
  }
  if (nom.length > NAME_MAX_LENGTH) {
    throwError(tooLongMessage)
  }
  return nom
}
