/**
 * Helpers F-07 — pagination UI des contrôles de péremption.
 * Alignés sur server/productLogic.js (EXPIRY_CHECKS_*).
 */

export const EXPIRY_CHECKS_PAGE_SIZE = 100
export const EXPIRY_CHECKS_MAX_OFFSET = 10_000

/** Nombre max de résultats consultables via offset + page. */
export function expiryChecksMaxAccessible(pageSize = EXPIRY_CHECKS_PAGE_SIZE) {
  return EXPIRY_CHECKS_MAX_OFFSET + pageSize
}

export const EXPIRY_CHECKS_RESULTS_CAPPED_MESSAGE =
  `Seuls les ${expiryChecksMaxAccessible()} premiers résultats sont consultables. Affinez par zone ou utilisez le filtre des produits contrôlés pour réduire la liste.`

/**
 * @param {{
 *   total: number,
 *   offset: number,
 *   pageSize?: number,
 *   maxOffset?: number,
 * }} options
 */
export function getExpiryChecksPaginationMeta({
  total,
  offset,
  pageSize = EXPIRY_CHECKS_PAGE_SIZE,
  maxOffset = EXPIRY_CHECKS_MAX_OFFSET,
}) {
  const safeTotal = Math.max(0, Number(total) || 0)
  const safeOffset = Math.max(0, Number(offset) || 0)
  const maxAccessible = maxOffset + pageSize
  const accessibleTotal = Math.min(safeTotal, maxAccessible)
  const truncated = safeTotal > accessibleTotal
  const pageCount =
    accessibleTotal === 0
      ? 1
      : Math.max(1, Math.ceil(accessibleTotal / pageSize))
  const pageIndex = Math.floor(safeOffset / pageSize) + 1
  const hasPrevPage = safeOffset > 0
  const hasNextPage =
    safeOffset + pageSize < safeTotal && safeOffset + pageSize <= maxOffset

  return {
    accessibleTotal,
    truncated,
    pageCount,
    pageIndex,
    hasPrevPage,
    hasNextPage,
    cappedMessage: truncated ? EXPIRY_CHECKS_RESULTS_CAPPED_MESSAGE : null,
  }
}

/**
 * Applique une page API : sync offset serveur + recul si page vide.
 * @param {{
 *   items?: Array<object>,
 *   total?: number,
 *   offset?: number,
 * }} page
 * @param {number} currentOffset
 * @param {number} [pageSize]
 */
export function applyExpiryChecksPageResult(
  page,
  currentOffset,
  pageSize = EXPIRY_CHECKS_PAGE_SIZE,
) {
  const items = page?.items ?? []
  const listTotal = Number(page?.total ?? 0)
  let nextOffset = Number(page?.offset)
  if (!Number.isFinite(nextOffset)) nextOffset = currentOffset

  if (listTotal > 0 && items.length === 0 && nextOffset > 0) {
    nextOffset = Math.max(0, nextOffset - pageSize)
  }

  return { items, listTotal, offset: nextOffset }
}

/**
 * Après un marquage vérifié : faut-il recharger la liste (refill) ?
 * @param {{ showVerified: boolean, nextVerified: boolean }} options
 */
export function shouldReloadListAfterVerify({ showVerified, nextVerified }) {
  // Produit quitte la liste quand contrôlés masqués + passage à vérifié.
  return !showVerified && nextVerified === true
}
