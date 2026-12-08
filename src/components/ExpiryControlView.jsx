import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDownAZ,
  ChevronDown,
  Eye,
  EyeOff,
  CalendarClock,
  ChevronLeft,
  ChevronRight,
  RotateCcw,
} from 'lucide-react'
import {
  listExpiryChecks,
  listExpiryCheckSummary,
  setScanVerified,
} from '../services/productService.js'
import {
  EXPIRY_CHECKS_PAGE_SIZE,
  applyExpiryChecksPageResult,
  getExpiryChecksPaginationMeta,
  shouldReloadListAfterVerify,
} from '../utils/expiryChecksPagination.js'

const MONTH_LABELS = [
  'Janvier',
  'Février',
  'Mars',
  'Avril',
  'Mai',
  'Juin',
  'Juillet',
  'Août',
  'Septembre',
  'Octobre',
  'Novembre',
  'Décembre',
]

const PAGE_SIZE = EXPIRY_CHECKS_PAGE_SIZE

function currentControlMonth(now = new Date()) {
  return { year: now.getFullYear(), month: now.getMonth() + 1 }
}

function formatExpiryDate(isoDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate ?? '')) return isoDate || '—'
  const [y, m, d] = isoDate.split('-')
  return `${d}/${m}/${y}`
}

/** Libellé zone + compteur pending (masqué si 0). */
function formatZonePendingLabel(name, pending) {
  const count = Number(pending) || 0
  return count > 0 ? `${name} (${count})` : name
}

/**
 * Contrôle terrain : mois → zone (agrégats serveur) → liste paginée.
 *
 * @param {{
 *   zones: Array<{ id: number, nom_zone: string }>,
 *   zonesLoading?: boolean,
 *   initialZoneId?: number | null,
 *   onError?: (message: string) => void,
 * }} props
 */
export default function ExpiryControlView({
  zones,
  zonesLoading = false,
  initialZoneId = null,
  onError,
}) {
  const nowMonth = useMemo(() => currentControlMonth(), [])
  const [year, setYear] = useState(nowMonth.year)
  const [month, setMonth] = useState(nowMonth.month)
  /** `null` = toutes les zones ; sinon id de zone. */
  const [zoneId, setZoneId] = useState(null)
  const [showVerified, setShowVerified] = useState(false)
  const [sort, setSort] = useState('date')
  const [items, setItems] = useState([])
  const [listTotal, setListTotal] = useState(0)
  const [offset, setOffset] = useState(0)
  const [summary, setSummary] = useState({
    zones: [],
    total: 0,
    pending: 0,
  })
  const [loadingSummary, setLoadingSummary] = useState(false)
  const [loadingList, setLoadingList] = useState(false)
  const [pendingIds, setPendingIds] = useState(() => new Set())
  const [zoneReady, setZoneReady] = useState(false)
  const [zoneMenuOpen, setZoneMenuOpen] = useState(false)
  const didApplyInitialZone = useRef(false)
  const zoneSelectRef = useRef(null)

  useEffect(() => {
    if (zonesLoading) return
    setZoneReady(true)
  }, [zonesLoading])

  function goToMonth(nextMonth, nextYear) {
    setMonth(nextMonth)
    setYear(nextYear)
    setSort('date')
    setOffset(0)
    setZoneId(null)
    setZoneMenuOpen(false)
    didApplyInitialZone.current = false
  }

  useEffect(() => {
    if (!zoneMenuOpen) return
    function handlePointerDown(event) {
      if (!zoneSelectRef.current?.contains(event.target)) {
        setZoneMenuOpen(false)
      }
    }
    function handleKeyDown(event) {
      if (event.key === 'Escape') setZoneMenuOpen(false)
    }
    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [zoneMenuOpen])

  const loadSummary = useCallback(async () => {
    if (!zoneReady || zonesLoading) return
    if (!zones.length) {
      setSummary({ zones: [], total: 0, pending: 0 })
      return
    }

    setLoadingSummary(true)
    try {
      const data = await listExpiryCheckSummary({ year, month })
      setSummary({
        zones: data.zones ?? [],
        total: Number(data.total ?? 0),
        pending: Number(data.pending ?? 0),
      })
    } catch (err) {
      setSummary({ zones: [], total: 0, pending: 0 })
      onError?.(err?.message || 'Impossible de charger le résumé des zones.')
    } finally {
      setLoadingSummary(false)
    }
  }, [year, month, zoneReady, zonesLoading, zones.length, onError])

  const loadItems = useCallback(async () => {
    if (!zoneReady || zonesLoading) return
    if (!zones.length) {
      setItems([])
      setListTotal(0)
      return
    }

    setLoadingList(true)
    try {
      const page = await listExpiryChecks({
        year,
        month,
        zoneId,
        status: showVerified ? 'all' : 'unverified',
        sort,
        limit: PAGE_SIZE,
        offset,
      })
      const applied = applyExpiryChecksPageResult(page, offset, PAGE_SIZE)
      setItems(applied.items)
      setListTotal(applied.listTotal)
      // Resync offset serveur (+ recul si page vide).
      if (applied.offset !== offset) {
        setOffset(applied.offset)
      }
    } catch (err) {
      setItems([])
      setListTotal(0)
      onError?.(err?.message || 'Impossible de charger les produits.')
    } finally {
      setLoadingList(false)
    }
  }, [
    year,
    month,
    zoneId,
    showVerified,
    sort,
    offset,
    zoneReady,
    zonesLoading,
    zones.length,
    onError,
  ])

  useEffect(() => {
    loadSummary()
  }, [loadSummary])

  useEffect(() => {
    loadItems()
  }, [loadItems])

  const zonesWithProducts = summary.zones

  const totalForMonth = summary.total

  // Appliquer une fois la zone active du scan, si elle a des produits ce mois.
  useEffect(() => {
    if (!zoneReady || loadingSummary || didApplyInitialZone.current) return
    didApplyInitialZone.current = true
    if (
      initialZoneId &&
      zonesWithProducts.some((z) => z.id === initialZoneId)
    ) {
      setZoneId(initialZoneId)
      setOffset(0)
    }
  }, [zoneReady, loadingSummary, zonesWithProducts, initialZoneId])

  // Si la zone choisie n’a plus de produit ce mois-là, revenir à « Toutes ».
  useEffect(() => {
    if (!zoneReady || loadingSummary) return
    setZoneId((prev) => {
      if (prev == null) return null
      if (zonesWithProducts.some((z) => z.id === prev)) return prev
      return null
    })
  }, [zonesWithProducts, zoneReady, loadingSummary])

  const pendingCount = useMemo(() => {
    if (zoneId == null) return summary.pending
    const zone = zonesWithProducts.find((z) => z.id === zoneId)
    return zone?.pending ?? 0
  }, [zoneId, summary.pending, zonesWithProducts])

  const yearOptions = useMemo(() => {
    const years = new Set(
      Array.from({ length: 8 }, (_, i) => nowMonth.year - 1 + i),
    )
    years.add(year)
    return [...years].sort((a, b) => a - b)
  }, [nowMonth.year, year])

  const paginationMeta = useMemo(
    () =>
      getExpiryChecksPaginationMeta({
        total: listTotal,
        offset,
        pageSize: PAGE_SIZE,
      }),
    [listTotal, offset],
  )
  const {
    accessibleTotal,
    truncated: listTruncated,
    pageCount,
    pageIndex,
    hasPrevPage,
    hasNextPage,
    cappedMessage,
  } = paginationMeta
  const rangeStart = accessibleTotal === 0 ? 0 : offset + 1
  const rangeEnd = Math.min(offset + items.length, accessibleTotal)

  async function handleToggle(item) {
    if (pendingIds.has(item.id)) return

    const nextVerified = !item.is_verified
    const reloadList = shouldReloadListAfterVerify({
      showVerified,
      nextVerified,
    })
    setPendingIds((prev) => new Set(prev).add(item.id))

    // Mise à jour optimiste locale.
    if (reloadList) {
      setItems((prev) => prev.filter((row) => row.id !== item.id))
      setListTotal((prev) => Math.max(0, prev - 1))
    } else {
      setItems((prev) =>
        prev.map((row) =>
          row.id === item.id ? { ...row, is_verified: nextVerified } : row,
        ),
      )
    }

    // Compteurs de zone : ajustement optimiste.
    setSummary((prev) => {
      const delta = nextVerified ? -1 : 1
      const zones = prev.zones.map((z) => {
        if (z.id !== item.zone_id) return z
        return {
          ...z,
          pending: Math.max(0, z.pending + delta),
        }
      })
      return {
        zones,
        total: prev.total,
        pending: Math.max(0, prev.pending + delta),
      }
    })

    try {
      await setScanVerified(item.id, nextVerified)
      // Refill page + agrégats si le produit a quitté la liste ; sinon résumé seul.
      if (reloadList) {
        await Promise.all([loadItems(), loadSummary()])
      } else {
        void loadSummary()
      }
    } catch (err) {
      onError?.(err?.message || 'Échec de la mise à jour.')
      // Recharger page + résumé pour annuler l'optimiste.
      await Promise.all([loadItems(), loadSummary()])
    } finally {
      setPendingIds((prev) => {
        const next = new Set(prev)
        next.delete(item.id)
        return next
      })
    }
  }

  const showZoneOnRows = zoneId == null
  const hasProductsThisMonth = totalForMonth > 0
  const loading = loadingSummary || loadingList

  const selectedZone = useMemo(() => {
    if (zoneId == null) return null
    return zonesWithProducts.find((z) => z.id === zoneId) ?? null
  }, [zoneId, zonesWithProducts])

  const zoneTriggerPending =
    selectedZone == null ? summary.pending : selectedZone.pending
  const zoneTriggerLabel = !hasProductsThisMonth
    ? 'Aucune zone pour ce mois'
    : selectedZone == null
      ? formatZonePendingLabel('Toutes les zones', summary.pending)
      : formatZonePendingLabel(selectedZone.nom_zone, selectedZone.pending)
  const zoneSelectDisabled = zonesLoading || !hasProductsThisMonth

  function selectControlZone(nextZoneId) {
    setZoneId(nextZoneId)
    setOffset(0)
    setZoneMenuOpen(false)
  }

  return (
    <div className="flex w-full max-w-3xl flex-col gap-3">
      <section className="rounded-xl border border-slate-200 bg-white p-3 shadow-sm sm:p-4">
        {/* Ligne 1 — en-tête */}
        <div className="flex items-center justify-between gap-3">
          <h2 className="min-w-0 truncate text-base font-semibold text-teal-900 sm:text-lg">
            Contrôle des péremptions
          </h2>
          <span
            className="shrink-0 rounded-full bg-teal-700 px-2.5 py-1 text-xs font-semibold tabular-nums text-white"
            aria-label={`${pendingCount} à faire`}
          >
            {pendingCount} à faire
          </span>
        </div>

        {/* Ligne 2 — mois / année */}
        <div className="mt-3 flex items-center gap-1">
          <button
            type="button"
            onClick={() => {
              if (month === 1) goToMonth(12, year - 1)
              else goToMonth(month - 1, year)
            }}
            className="flex size-10 shrink-0 items-center justify-center rounded-lg text-lg font-medium text-slate-600 hover:bg-slate-100 active:bg-slate-200"
            aria-label="Mois précédent"
          >
            ‹
          </button>
          <select
            value={month}
            onChange={(e) => goToMonth(Number(e.target.value), year)}
            className="min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-2 py-2.5 text-sm font-medium text-slate-900 outline-none focus:border-teal-600 focus:ring-2 focus:ring-teal-600/20"
            aria-label="Mois"
          >
            {MONTH_LABELS.map((label, index) => (
              <option key={label} value={index + 1}>
                {label}
              </option>
            ))}
          </select>
          <select
            value={year}
            onChange={(e) => goToMonth(month, Number(e.target.value))}
            className="w-[5.75rem] shrink-0 rounded-lg border border-slate-300 bg-white px-2 py-2.5 text-sm font-medium tabular-nums text-slate-900 outline-none focus:border-teal-600 focus:ring-2 focus:ring-teal-600/20"
            aria-label="Année"
          >
            {yearOptions.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => {
              if (month === 12) goToMonth(1, year + 1)
              else goToMonth(month + 1, year)
            }}
            className="flex size-10 shrink-0 items-center justify-center rounded-lg text-lg font-medium text-slate-600 hover:bg-slate-100 active:bg-slate-200"
            aria-label="Mois suivant"
          >
            ›
          </button>
        </div>

        {/* Ligne 3 — zones (agrégats serveur du mois) */}
        <div className="relative mt-2" ref={zoneSelectRef}>
          <span className="sr-only" id="control-zone-select-label">
            Zone
          </span>
          <button
            type="button"
            id="control-zone-select"
            aria-labelledby="control-zone-select-label"
            aria-haspopup="listbox"
            aria-expanded={zoneMenuOpen}
            disabled={zoneSelectDisabled}
            onClick={() => setZoneMenuOpen((open) => !open)}
            className={`flex w-full items-center justify-between gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-left text-sm outline-none focus:border-teal-600 focus:ring-2 focus:ring-teal-600/20 disabled:bg-slate-50 disabled:text-slate-400 ${
              zoneTriggerPending > 0
                ? 'font-bold text-slate-900'
                : 'font-medium text-slate-900'
            }`}
          >
            <span className="min-w-0 truncate">{zoneTriggerLabel}</span>
            <ChevronDown
              className={`size-4 shrink-0 text-slate-500 transition ${
                zoneMenuOpen ? 'rotate-180' : ''
              }`}
              aria-hidden
            />
          </button>
          {zoneMenuOpen && hasProductsThisMonth ? (
            <ul
              role="listbox"
              aria-labelledby="control-zone-select-label"
              className="absolute z-20 mt-1 max-h-64 w-full overflow-auto rounded-lg border border-slate-200 bg-white py-1 shadow-lg"
            >
              <li role="presentation">
                <button
                  type="button"
                  role="option"
                  aria-selected={zoneId == null}
                  onClick={() => selectControlZone(null)}
                  className={`flex w-full px-3 py-2 text-left text-sm hover:bg-slate-50 ${
                    summary.pending > 0
                      ? 'font-bold text-slate-900'
                      : 'font-medium text-slate-700'
                  } ${zoneId == null ? 'bg-teal-50' : ''}`}
                >
                  {formatZonePendingLabel('Toutes les zones', summary.pending)}
                </button>
              </li>
              {zonesWithProducts.map((zone) => {
                const pending = Number(zone.pending) || 0
                const selected = zoneId === zone.id
                return (
                  <li key={zone.id} role="presentation">
                    <button
                      type="button"
                      role="option"
                      aria-selected={selected}
                      onClick={() => selectControlZone(zone.id)}
                      className={`flex w-full px-3 py-2 text-left text-sm hover:bg-slate-50 ${
                        pending > 0
                          ? 'font-bold text-slate-900'
                          : 'font-medium text-slate-700'
                      } ${selected ? 'bg-teal-50' : ''}`}
                    >
                      {formatZonePendingLabel(zone.nom_zone, pending)}
                    </button>
                  </li>
                )
              })}
            </ul>
          ) : null}
        </div>
      </section>

      <section className="rounded-xl border border-slate-200 bg-white shadow-sm">
        {/* Barre d’actions discrète */}
        <div className="flex items-center justify-between gap-2 border-b border-slate-100 px-3 py-2">
          <button
            type="button"
            onClick={() => {
              setShowVerified((v) => !v)
              setOffset(0)
            }}
            aria-pressed={showVerified}
            className={`inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition ${
              showVerified
                ? 'bg-slate-100 text-slate-800'
                : 'text-slate-500 hover:bg-slate-50 hover:text-slate-700'
            }`}
            title={
              showVerified
                ? 'Masquer les produits contrôlés'
                : 'Afficher les produits contrôlés'
            }
          >
            {showVerified ? (
              <Eye className="size-3.5" aria-hidden />
            ) : (
              <EyeOff className="size-3.5" aria-hidden />
            )}
            {showVerified ? 'Contrôlés visibles' : 'Contrôlés masqués'}
          </button>

          <button
            type="button"
            onClick={() => {
              setSort((s) => (s === 'date' ? 'name' : 'date'))
              setOffset(0)
            }}
            className="inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium text-slate-500 transition hover:bg-slate-50 hover:text-slate-700"
            title="Changer le tri"
          >
            {sort === 'date' ? (
              <CalendarClock className="size-3.5" aria-hidden />
            ) : (
              <ArrowDownAZ className="size-3.5" aria-hidden />
            )}
            {sort === 'date' ? 'Tri : Date de saisie' : 'Tri : A → Z'}
          </button>
        </div>

        {zonesLoading || !zoneReady || loading ? (
          <p className="px-4 py-8 text-center text-sm text-slate-500">
            Chargement…
          </p>
        ) : !zones.length ? (
          <p className="px-4 py-8 text-center text-sm text-amber-800">
            Créez une zone dans Paramètres pour démarrer un contrôle.
          </p>
        ) : !hasProductsThisMonth ? (
          <div className="px-4 py-10 text-center">
            <p className="text-base font-medium text-teal-800">
              Aucun produit ce mois-ci
            </p>
            <p className="mt-1 text-sm text-slate-500">
              Aucun scan enregistré pour {MONTH_LABELS[month - 1]} {year}.
            </p>
          </div>
        ) : listTotal === 0 ? (
          <div className="px-4 py-10 text-center">
            <p className="text-base font-medium text-teal-800">
              Rien à contrôler
            </p>
            <p className="mt-1 text-sm text-slate-500">
              Tous les produits de cette sélection sont déjà contrôlés.
            </p>
          </div>
        ) : (
          <>
            <ul className="divide-y divide-slate-100">
              {items.map((item) => {
                const pending = pendingIds.has(item.id)
                const verified = item.is_verified
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      disabled={pending}
                      onClick={() => handleToggle(item)}
                      className={`flex w-full items-center gap-3 px-4 py-4 text-left transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-teal-700 disabled:opacity-60 active:bg-teal-50 sm:gap-4 sm:px-5 ${
                        verified
                          ? 'bg-slate-50 hover:bg-slate-100'
                          : 'bg-white hover:bg-orange-50/60'
                      }`}
                      aria-label={
                        verified
                          ? `Dé-flaguer ${item.nom_produit}`
                          : `Marquer ${item.nom_produit} comme vérifié`
                      }
                    >
                      <span
                        className={`flex size-11 shrink-0 items-center justify-center rounded-full border-2 transition ${
                          verified
                            ? 'border-slate-300 bg-slate-200 text-slate-500'
                            : 'border-orange-600 bg-orange-50 text-orange-700'
                        }`}
                        aria-hidden
                      >
                        {verified ? (
                          <RotateCcw className="size-4" />
                        ) : (
                          <svg
                            className="size-7"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth={3.5}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <path d="M12 5v9" />
                            <circle cx="12" cy="18.5" r="1.75" fill="currentColor" stroke="none" />
                          </svg>
                        )}
                      </span>

                      <span className="min-w-0 flex-1">
                        <span
                          className={`block text-[15px] font-semibold leading-snug sm:text-base ${
                            verified
                              ? 'text-slate-400 line-through'
                              : 'text-slate-900'
                          }`}
                        >
                          {item.nom_produit}
                        </span>
                        <span
                          className={`mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs sm:text-sm ${
                            verified ? 'text-slate-400' : 'text-slate-500'
                          }`}
                        >
                          {showZoneOnRows && item.nom_zone ? (
                            <>
                              <span className="font-medium text-teal-800/80">
                                {item.nom_zone}
                              </span>
                              <span aria-hidden>·</span>
                            </>
                          ) : null}
                          <span className="font-mono tracking-tight">
                            {item.code_gtin}
                          </span>
                          <span aria-hidden>·</span>
                          <span className="font-medium tabular-nums text-slate-700">
                            {formatExpiryDate(item.date_peremption)}
                          </span>
                          {item.quantite > 1 ? (
                            <>
                              <span aria-hidden>·</span>
                              <span>×{item.quantite}</span>
                            </>
                          ) : null}
                        </span>
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>

            {listTruncated && cappedMessage ? (
              <p
                className="border-t border-amber-100 bg-amber-50 px-3 py-2 text-xs text-amber-900"
                role="status"
              >
                {cappedMessage}
                {listTotal > accessibleTotal
                  ? ` (${accessibleTotal} consultables sur ${listTotal}).`
                  : ''}
              </p>
            ) : null}

            {accessibleTotal > PAGE_SIZE || pageCount > 1 ? (
              <div className="flex items-center justify-between gap-2 border-t border-slate-100 px-3 py-2.5">
                <p className="text-xs tabular-nums text-slate-500">
                  {rangeStart}–{rangeEnd} sur {accessibleTotal}
                  {listTruncated ? ` (${listTotal} au total)` : ''}
                  <span className="sr-only">
                    {' '}
                    (page {pageIndex} sur {pageCount})
                  </span>
                </p>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    disabled={!hasPrevPage || loadingList}
                    onClick={() =>
                      setOffset((prev) => Math.max(0, prev - PAGE_SIZE))
                    }
                    className="inline-flex items-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium text-slate-600 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40"
                    aria-label="Page précédente"
                  >
                    <ChevronLeft className="size-3.5" aria-hidden />
                    Préc.
                  </button>
                  <span className="px-1 text-xs tabular-nums text-slate-500">
                    {pageIndex}/{pageCount}
                  </span>
                  <button
                    type="button"
                    disabled={!hasNextPage || loadingList}
                    onClick={() => setOffset((prev) => prev + PAGE_SIZE)}
                    className="inline-flex items-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium text-slate-600 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40"
                    aria-label="Page suivante"
                  >
                    Suiv.
                    <ChevronRight className="size-3.5" aria-hidden />
                  </button>
                </div>
              </div>
            ) : (
              <p className="border-t border-slate-100 px-3 py-2 text-center text-xs tabular-nums text-slate-400">
                {listTotal} produit{listTotal === 1 ? '' : 's'}
              </p>
            )}
          </>
        )}
      </section>
    </div>
  )
}
