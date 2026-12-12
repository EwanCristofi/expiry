import { useCallback, useEffect, useState } from 'react'
import { RefreshCw, Search } from 'lucide-react'
import {
  listLaboratoires,
  listUnclassifiedLaboratoires,
  setLaboratoireGenerique,
} from '../../services/adminLaboratoiresService.js'
import LaboratoireDetailPanel from './LaboratoireDetailPanel.jsx'

const PAGE_SIZE = 50

export default function LaboratoiresPage() {
  const [tab, setTab] = useState(/** @type {'generiques' | 'unclassified'} */ ('generiques'))
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [items, setItems] = useState([])
  const [total, setTotal] = useState(0)
  const [offset, setOffset] = useState(0)
  const [query, setQuery] = useState('')
  const [submittedQuery, setSubmittedQuery] = useState('')
  const [selectedGenerique, setSelectedGenerique] = useState(null)
  const [assignDrafts, setAssignDrafts] = useState(/** @type {Record<string, string>} */ ({}))
  const [savingId, setSavingId] = useState(null)
  const [toast, setToast] = useState(null)
  const [refreshKey, setRefreshKey] = useState(0)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const loader =
        tab === 'generiques' ? listLaboratoires : listUnclassifiedLaboratoires
      const data = await loader({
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
  }, [offset, submittedQuery, refreshKey, tab])

  useEffect(() => {
    load()
  }, [load])

  useEffect(() => {
    if (!toast) return undefined
    const id = window.setTimeout(() => setToast(null), 3000)
    return () => window.clearTimeout(id)
  }, [toast])

  function handleSearch(event) {
    event.preventDefault()
    setOffset(0)
    setSubmittedQuery(query.trim())
  }

  function switchTab(next) {
    setTab(next)
    setOffset(0)
    setSubmittedQuery('')
    setQuery('')
    setSelectedGenerique(null)
    setAssignDrafts({})
  }

  async function handleAssign(rowId) {
    const nom = String(assignDrafts[rowId] ?? '').trim()
    if (!nom) {
      setToast({ type: 'error', message: 'Indiquez un nom générique' })
      return
    }
    setSavingId(rowId)
    try {
      await setLaboratoireGenerique(rowId, nom)
      setToast({
        type: 'success',
        message: `Classé sous « ${nom} »`,
      })
      setAssignDrafts((prev) => {
        const next = { ...prev }
        delete next[rowId]
        return next
      })
      setRefreshKey((n) => n + 1)
    } catch (err) {
      setToast({
        type: 'error',
        message: err?.message || 'Classification impossible',
      })
    } finally {
      setSavingId(null)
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
              Mapping nom générique ↔ noms catalogue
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

        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => switchTab('generiques')}
            className={`rounded-lg px-3 py-2 text-sm font-medium transition ${
              tab === 'generiques'
                ? 'bg-teal-800 text-white'
                : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
            }`}
          >
            Noms génériques
          </button>
          <button
            type="button"
            onClick={() => switchTab('unclassified')}
            className={`rounded-lg px-3 py-2 text-sm font-medium transition ${
              tab === 'unclassified'
                ? 'bg-teal-800 text-white'
                : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
            }`}
          >
            Non classés
          </button>
        </div>

        <section className="rounded-2xl border border-slate-200/80 bg-white/95 shadow-sm">
          <div className="flex flex-col gap-3 border-b border-slate-100 px-4 py-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h3 className="text-base font-semibold text-slate-900">
                {tab === 'generiques' ? 'Liste' : 'À classer'}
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
            {tab === 'generiques' ? (
              <table className="min-w-full text-left text-sm">
                <thead className="bg-slate-50 text-xs font-semibold tracking-wide text-slate-500 uppercase">
                  <tr>
                    <th className="px-4 py-3">Nom générique</th>
                    <th className="px-4 py-3">Noms catalogue</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {loading && items.length === 0 ? (
                    <tr>
                      <td
                        colSpan={2}
                        className="px-4 py-10 text-center text-slate-500"
                      >
                        Chargement…
                      </td>
                    </tr>
                  ) : null}
                  {!loading && items.length === 0 ? (
                    <tr>
                      <td
                        colSpan={2}
                        className="px-4 py-10 text-center text-slate-500"
                      >
                        Aucun nom générique
                        {submittedQuery ? ' pour cette recherche' : ''}.
                      </td>
                    </tr>
                  ) : null}
                  {items.map((lab) => {
                    const active = selectedGenerique === lab.nom_generique
                    return (
                      <tr
                        key={lab.nom_generique}
                        className={`cursor-pointer hover:bg-slate-50/70 ${
                          active ? 'bg-teal-50/60' : ''
                        }`}
                        onClick={() =>
                          setSelectedGenerique(lab.nom_generique)
                        }
                      >
                        <td className="px-4 py-3 font-medium text-slate-900">
                          {lab.nom_generique}
                        </td>
                        <td className="px-4 py-3 text-slate-600">
                          {lab.nb_noms}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            ) : (
              <table className="min-w-full text-left text-sm">
                <thead className="bg-slate-50 text-xs font-semibold tracking-wide text-slate-500 uppercase">
                  <tr>
                    <th className="px-4 py-3">Nom catalogue</th>
                    <th className="px-4 py-3">Source</th>
                    <th className="px-4 py-3">Classer sous</th>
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
                        Aucun laboratoire non classé
                        {submittedQuery ? ' pour cette recherche' : ''}.
                      </td>
                    </tr>
                  ) : null}
                  {items.map((row) => (
                    <tr key={row.id}>
                      <td className="px-4 py-3 font-medium text-slate-900">
                        {row.nom_laboratoire}
                      </td>
                      <td className="px-4 py-3 font-mono text-xs text-slate-600">
                        {row.table_source}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex max-w-sm gap-2">
                          <input
                            type="text"
                            value={assignDrafts[row.id] ?? ''}
                            onChange={(e) =>
                              setAssignDrafts((prev) => ({
                                ...prev,
                                [row.id]: e.target.value,
                              }))
                            }
                            maxLength={100}
                            placeholder="Nom générique…"
                            className="min-w-0 flex-1 rounded-lg border border-slate-200 px-2 py-1.5 text-sm outline-none ring-teal-700/20 focus:ring-2"
                          />
                          <button
                            type="button"
                            disabled={savingId === row.id}
                            onClick={() => handleAssign(row.id)}
                            className="rounded-lg bg-teal-800 px-3 py-1.5 text-sm font-semibold text-white transition hover:bg-teal-900 disabled:opacity-60"
                          >
                            {savingId === row.id ? '…' : 'OK'}
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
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

      {selectedGenerique ? (
        <div className="fixed inset-y-0 right-0 z-40 flex w-full max-w-md sm:static sm:z-auto sm:max-w-none">
          <button
            type="button"
            className="flex-1 bg-slate-900/30 sm:hidden"
            aria-label="Fermer le panneau"
            onClick={() => setSelectedGenerique(null)}
          />
          <LaboratoireDetailPanel
            nomGenerique={selectedGenerique}
            onClose={() => setSelectedGenerique(null)}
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
