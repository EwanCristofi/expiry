import { useCallback, useEffect, useState } from 'react'
import { Plus, RefreshCw, Search } from 'lucide-react'
import {
  createLaboratoire,
  formatLaboratoireConflictMessage,
  listLaboratoires,
} from '../../services/adminLaboratoiresService.js'
import LaboratoireDetailPanel from './LaboratoireDetailPanel.jsx'

const PAGE_SIZE = 50

/**
 * @param {string | null | undefined} iso
 */
function formatDate(iso) {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleDateString('fr-FR', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  })
}

export default function LaboratoiresPage() {
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [items, setItems] = useState([])
  const [total, setTotal] = useState(0)
  const [offset, setOffset] = useState(0)
  const [query, setQuery] = useState('')
  const [submittedQuery, setSubmittedQuery] = useState('')
  const [createName, setCreateName] = useState('')
  const [createError, setCreateError] = useState('')
  const [creating, setCreating] = useState(false)
  const [selectedId, setSelectedId] = useState(null)
  const [toast, setToast] = useState(null)
  const [refreshKey, setRefreshKey] = useState(0)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const data = await listLaboratoires({
        q: submittedQuery || undefined,
        limit: PAGE_SIZE,
        offset,
      })
      setItems(Array.isArray(data.items) ? data.items : [])
      setTotal(Number(data.total ?? 0))
    } catch (err) {
      setError(err?.message || 'Impossible de charger les laboratoires')
      setItems([])
      setTotal(0)
    } finally {
      setLoading(false)
    }
  }, [offset, submittedQuery, refreshKey])

  useEffect(() => {
    load()
  }, [load])

  useEffect(() => {
    if (!toast) return undefined
    const id = window.setTimeout(() => setToast(null), 3000)
    return () => window.clearTimeout(id)
  }, [toast])

  function showToast(next) {
    setToast(next)
  }

  function handleSearch(event) {
    event.preventDefault()
    setOffset(0)
    setSubmittedQuery(query.trim())
  }

  async function handleCreate(event) {
    event.preventDefault()
    setCreateError('')
    const nom = createName.trim()
    if (!nom) {
      setCreateError('Le nom canonique est obligatoire')
      return
    }

    setCreating(true)
    try {
      const created = await createLaboratoire(nom)
      setCreateName('')
      setSelectedId(created.id)
      setSubmittedQuery('')
      setQuery('')
      setOffset(0)
      setRefreshKey((n) => n + 1)
      showToast({
        type: 'success',
        message: `Laboratoire « ${created.nom_canonique} » créé`,
      })
    } catch (err) {
      const message = formatLaboratoireConflictMessage(err)
      setCreateError(message)
      if (err?.status === 409 && err?.payload?.existing?.id) {
        setSelectedId(String(err.payload.existing.id))
      }
    } finally {
      setCreating(false)
    }
  }

  const hasPrev = offset > 0
  const hasNext = offset + PAGE_SIZE < total
  const pageLabel =
    total === 0
      ? '0 résultat'
      : `${offset + 1}–${Math.min(offset + PAGE_SIZE, total)} sur ${total}`

  return (
    <div className="relative mx-auto flex max-w-6xl gap-0 px-0 sm:px-4 sm:py-8">
      <main className="min-w-0 flex-1 space-y-6 px-4 py-8 sm:px-0 sm:py-0">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-teal-950">
              Laboratoires
            </h2>
            <p className="text-sm text-slate-500">
              Référentiel canonique et alias (lot 1)
            </p>
          </div>
          <button
            type="button"
            onClick={load}
            disabled={loading}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-60"
          >
            <RefreshCw
              className={`size-4 ${loading ? 'animate-spin' : ''}`}
              aria-hidden
            />
            Actualiser
          </button>
        </div>

        {error ? (
          <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
            {error}
          </div>
        ) : null}

        <section className="rounded-2xl border border-slate-200/80 bg-white/95 p-4 shadow-sm">
          <h3 className="text-sm font-semibold text-slate-900">
            Créer un laboratoire
          </h3>
          <form
            onSubmit={handleCreate}
            className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-start"
          >
            <label className="block min-w-0 flex-1 text-sm">
              <span className="sr-only">Nom canonique</span>
              <input
                type="text"
                value={createName}
                onChange={(e) => {
                  setCreateName(e.target.value)
                  setCreateError('')
                }}
                maxLength={100}
                placeholder="Nom canonique…"
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm outline-none ring-teal-700/20 focus:ring-2"
              />
            </label>
            <button
              type="submit"
              disabled={creating}
              className="inline-flex items-center justify-center gap-2 rounded-lg bg-teal-800 px-4 py-2 text-sm font-semibold text-white transition hover:bg-teal-900 disabled:opacity-60"
            >
              <Plus className="size-4" aria-hidden />
              {creating ? 'Création…' : 'Créer'}
            </button>
          </form>
          {createError ? (
            <p className="mt-2 text-sm text-red-700" role="alert">
              {createError}
            </p>
          ) : null}
        </section>

        <section className="rounded-2xl border border-slate-200/80 bg-white/95 shadow-sm">
          <div className="flex flex-col gap-3 border-b border-slate-100 px-4 py-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h3 className="text-base font-semibold text-slate-900">
                Liste
              </h3>
              <p className="text-sm text-slate-500">{pageLabel}</p>
            </div>
            <form
              onSubmit={handleSearch}
              className="flex w-full max-w-md gap-2"
            >
              <label className="relative block min-w-0 flex-1">
                <Search
                  className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-slate-400"
                  aria-hidden
                />
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Rechercher…"
                  className="w-full rounded-lg border border-slate-200 bg-white py-2 pr-3 pl-9 text-sm outline-none ring-teal-700/20 focus:ring-2"
                />
              </label>
              <button
                type="submit"
                className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-medium text-slate-700 transition hover:bg-slate-50"
              >
                Filtrer
              </button>
            </form>
          </div>

          <div className="overflow-x-auto">
            <table className="min-w-full text-left text-sm">
              <thead className="bg-slate-50 text-xs font-semibold tracking-wide text-slate-500 uppercase">
                <tr>
                  <th className="px-4 py-3">Nom canonique</th>
                  <th className="px-4 py-3">Normalisé</th>
                  <th className="px-4 py-3">Créé</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {loading && items.length === 0 ? (
                  <tr>
                    <td
                      colSpan={3}
                      className="px-4 py-10 text-center text-slate-500"
                    >
                      Chargement…
                    </td>
                  </tr>
                ) : null}
                {!loading && items.length === 0 ? (
                  <tr>
                    <td
                      colSpan={3}
                      className="px-4 py-10 text-center text-slate-500"
                    >
                      Aucun laboratoire
                      {submittedQuery ? ' pour cette recherche' : ''}.
                    </td>
                  </tr>
                ) : null}
                {items.map((lab) => {
                  const active = selectedId === lab.id
                  return (
                    <tr
                      key={lab.id}
                      className={`cursor-pointer hover:bg-slate-50/70 ${
                        active ? 'bg-teal-50/60' : ''
                      }`}
                      onClick={() => setSelectedId(lab.id)}
                    >
                      <td className="px-4 py-3 font-medium text-slate-900">
                        {lab.nom_canonique}
                      </td>
                      <td className="px-4 py-3 font-mono text-xs text-slate-600">
                        {lab.nom_normalise}
                      </td>
                      <td className="px-4 py-3 text-slate-600">
                        {formatDate(lab.created_at)}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>

          <div className="flex items-center justify-between gap-3 border-t border-slate-100 px-4 py-3">
            <button
              type="button"
              disabled={!hasPrev || loading}
              onClick={() => setOffset((o) => Math.max(0, o - PAGE_SIZE))}
              className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
            >
              Précédent
            </button>
            <button
              type="button"
              disabled={!hasNext || loading}
              onClick={() => setOffset((o) => o + PAGE_SIZE)}
              className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
            >
              Suivant
            </button>
          </div>
        </section>
      </main>

      {selectedId ? (
        <div className="fixed inset-y-0 right-0 z-40 flex w-full max-w-md sm:static sm:z-auto sm:max-w-none">
          <button
            type="button"
            className="flex-1 bg-slate-900/30 sm:hidden"
            aria-label="Fermer le panneau"
            onClick={() => setSelectedId(null)}
          />
          <LaboratoireDetailPanel
            laboratoireId={selectedId}
            onClose={() => setSelectedId(null)}
            onToast={showToast}
          />
        </div>
      ) : null}

      {toast ? (
        <div
          className={`fixed bottom-6 left-1/2 z-[60] max-w-sm -translate-x-1/2 rounded-xl px-4 py-3 text-sm font-medium shadow-lg ${
            toast.type === 'success'
              ? 'bg-teal-800 text-white'
              : 'bg-red-700 text-white'
          }`}
          role="status"
        >
          {toast.message}
        </div>
      ) : null}
    </div>
  )
}
