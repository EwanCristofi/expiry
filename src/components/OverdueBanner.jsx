import { useEffect, useState } from 'react'
import { countOverdueUnverifiedScans } from '../services/productService.js'

/**
 * Bandeau d’alerte : produits non vérifiés dont la date de péremption
 * est aujourd’hui ou déjà passée.
 *
 * @param {{
 *   refreshKey?: number | string,
 *   onAction?: () => void,
 *   enabled?: boolean,
 * }} [props]
 */
export default function OverdueBanner({
  refreshKey = 0,
  onAction,
  enabled = true,
}) {
  const [count, setCount] = useState(0)

  useEffect(() => {
    if (!enabled) {
      setCount(0)
      return undefined
    }

    let cancelled = false
    countOverdueUnverifiedScans()
      .then((n) => {
        if (!cancelled) setCount(Number.isFinite(n) ? n : 0)
      })
      .catch(() => {
        if (!cancelled) setCount(0)
      })

    return () => {
      cancelled = true
    }
  }, [enabled, refreshKey])

  if (!enabled || count <= 0) return null

  const label =
    count === 1
      ? '1 produit à vérifier est en retard — risque de présence de produits périmés dans la pharmacie.'
      : `${count} produits à vérifier sont en retard — risque de présence de produits périmés dans la pharmacie.`

  const className =
    'w-full border-b border-red-200 bg-orange-500 px-4 py-2.5 text-center text-sm font-medium text-red-950 shadow-sm'

  if (typeof onAction === 'function') {
    return (
      <button
        type="button"
        onClick={onAction}
        className={`${className} cursor-pointer transition hover:bg-orange-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-700`}
        role="status"
        aria-live="polite"
      >
        {label} Ouvrir le contrôle.
      </button>
    )
  }

  return (
    <div className={className} role="status" aria-live="polite">
      {label}
    </div>
  )
}
