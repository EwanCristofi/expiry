/**
 * Chiffre de contrôle GS1 Mod-10 partagé (scans runtime + import CLI).
 * Les GTIN restent des chaînes (préservation des zéros initiaux).
 */

/** Longueurs GTIN acceptées par saveScan / import parapharma. */
export const GTIN_PATTERN = /^(?:\d{8}|\d{12}|\d{13}|\d{14})$/

/**
 * FAIL-04 — Chiffre de contrôle GS1 Mod-10 (GTIN-8/12/13/14).
 * Poids 3,1,3,1… depuis le chiffre immédiatement à gauche du check, vers la gauche.
 * @param {string} digits chaîne déjà conforme à {@link GTIN_PATTERN}
 * @returns {boolean}
 */
export function hasValidGtinCheckDigit(digits) {
  let sum = 0
  const bodyLen = digits.length - 1
  for (let i = 0; i < bodyLen; i += 1) {
    const digit = digits.charCodeAt(bodyLen - 1 - i) - 48
    const weight = i % 2 === 0 ? 3 : 1
    sum += digit * weight
  }
  const expected = (10 - (sum % 10)) % 10
  const actual = digits.charCodeAt(digits.length - 1) - 48
  return expected === actual
}
