import { useEffect, useState } from 'react'
import { X } from 'lucide-react'
import { getLaboratoireGenerique } from '../../services/adminLaboratoiresService.js'

/**
 * @param {string | null | undefined} iso
 */
function formatDateTime(iso) {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleString('fr-FR', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

/**
 * Panneau latéral : noms catalogue rattachés à un nom générique.
 * @param {{
 *   nomGenerique: string | null,
 *   onClose: () => void,
 * }} props
 */
export default function LaboratoireDetailPanel({ nomGenerique, onClose }) {
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [rows, setRows] = useState([])

  useEffect(() => {
    if (!nomGenerique) {
      setRows([])
      setError('')
      return undefined
    }

    let cancelled = false
    setLoading(true)
    setError('')

    getLaboratoireGenerique(nomGenerique)
      .then((data) => {
        if (cancelled) return
        setRows(Array.isArray(data.rows) ? data.rows : [])
      })
      .catch((err) => {
        if (cancelled) return
        setError(err?.message || 'Impossible de charger le laboratoire')
        setRows([])
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [nomGenerique])

  if (!nomGenerique) return null

  return (
    <aside
      className="flex w-full flex-col border-l border-slate-200 bg-white shadow-xl sm:w-[380px]"
      aria-label="Fiche laboratoire"
    >
      <div className="flex items-start justify-between gap-3 border-b border-slate-100 px-4 py-4">
        <div className="min-w-0">
          <p className="text-xs font-semibold tracking-wide text-teal-700 uppercase">
            Nom générique
          </p>
          <h2 className="truncate text-lg font-semibold text-slate-900">
            {loading ? 'Chargement…' : nomGenerique}
          </h2>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="inline-flex size-9 items-center justify-center rounded-lg border border-slate-200 text-slate-600 transition hover:bg-slate-50"
          aria-label="Fermer"
        >
          <X className="size-4" aria-hidden />
        </button>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto px-4 py-4">
        {error ? (
          <div className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
            {error}
          </div>
        ) : null}

        <section>
          <h3 className="text-sm font-semibold text-slate-900">
            Noms catalogue
            <span className="ml-2 text-xs font-normal text-slate-500">
              ({rows.length})
            </span>
          </h3>
          <p className="mt-1 text-xs text-slate-500">
            Correspondances exactes dans medicaments_ref / parapharma_ref.
          </p>

          {loading ? (
            <p className="mt-3 text-sm text-slate-500">Chargement…</p>
          ) : null}

          {!loading && rows.length === 0 ? (
            <p className="mt-3 rounded-lg border border-dashed border-slate-200 px-3 py-4 text-center text-sm text-slate-500">
              Aucun nom associé.
            </p>
          ) : null}

          {rows.length > 0 ? (
            <ul className="mt-3 divide-y divide-slate-100 rounded-xl border border-slate-200">
              {rows.map((row) => (
                <li key={row.id} className="px-3 py-2.5 text-sm">
                  <div className="font-medium text-slate-900">
                    {row.nom_laboratoire}
                  </div>
                  <div className="mt-0.5 flex flex-wrap gap-x-2 text-xs text-slate-500">
                    <span className="font-mono">{row.table_source}</span>
                    <span>· {formatDateTime(row.updated_at)}</span>
                  </div>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      </div>
    </aside>
  )
}
