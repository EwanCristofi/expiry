import { useEffect, useState } from 'react'
import { X } from 'lucide-react'
import {
  createLaboratoireAlias,
  formatLaboratoireConflictMessage,
  getLaboratoire,
} from '../../services/adminLaboratoiresService.js'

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
 * Panneau latéral : fiche laboratoire + alias.
 * @param {{
 *   laboratoireId: string | null,
 *   onClose: () => void,
 *   onToast: (toast: { type: 'success' | 'error', message: string }) => void,
 * }} props
 */
export default function LaboratoireDetailPanel({
  laboratoireId,
  onClose,
  onToast,
}) {
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [laboratoire, setLaboratoire] = useState(null)
  const [aliases, setAliases] = useState([])
  const [aliasInput, setAliasInput] = useState('')
  const [aliasError, setAliasError] = useState('')
  const [savingAlias, setSavingAlias] = useState(false)

  useEffect(() => {
    if (!laboratoireId) {
      setLaboratoire(null)
      setAliases([])
      setError('')
      setAliasInput('')
      setAliasError('')
      return undefined
    }

    let cancelled = false
    setLoading(true)
    setError('')
    setAliasError('')
    setAliasInput('')

    getLaboratoire(laboratoireId)
      .then((data) => {
        if (cancelled) return
        setLaboratoire(data.laboratoire)
        setAliases(Array.isArray(data.aliases) ? data.aliases : [])
      })
      .catch((err) => {
        if (cancelled) return
        setError(err?.message || 'Impossible de charger le laboratoire')
        setLaboratoire(null)
        setAliases([])
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [laboratoireId])

  if (!laboratoireId) return null

  async function handleAddAlias(event) {
    event.preventDefault()
    setAliasError('')
    const value = aliasInput.trim()
    if (!value) {
      setAliasError('L’alias est obligatoire')
      return
    }

    setSavingAlias(true)
    try {
      const created = await createLaboratoireAlias(laboratoireId, value)
      setAliases((prev) =>
        [...prev, created].sort((a, b) =>
          String(a.alias_normalise).localeCompare(
            String(b.alias_normalise),
            'fr',
          ),
        ),
      )
      setAliasInput('')
      onToast({ type: 'success', message: 'Alias ajouté' })
    } catch (err) {
      const message = formatLaboratoireConflictMessage(err)
      setAliasError(message)
      if (err?.status === 409) {
        onToast({ type: 'error', message })
      }
    } finally {
      setSavingAlias(false)
    }
  }

  return (
    <aside
      className="flex w-full flex-col border-l border-slate-200 bg-white shadow-xl sm:w-[380px]"
      aria-label="Fiche laboratoire"
    >
      <div className="flex items-start justify-between gap-3 border-b border-slate-100 px-4 py-4">
        <div className="min-w-0">
          <p className="text-xs font-semibold tracking-wide text-teal-700 uppercase">
            Fiche
          </p>
          <h2 className="truncate text-lg font-semibold text-slate-900">
            {loading ? 'Chargement…' : laboratoire?.nom_canonique || '—'}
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

      <div className="flex-1 space-y-6 overflow-y-auto px-4 py-4">
        {error ? (
          <div className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
            {error}
          </div>
        ) : null}

        {laboratoire ? (
          <dl className="space-y-2 text-sm">
            <div>
              <dt className="text-xs font-semibold tracking-wide text-slate-500 uppercase">
                Nom canonique
              </dt>
              <dd className="mt-0.5 font-medium text-slate-900">
                {laboratoire.nom_canonique}
              </dd>
            </div>
            <div>
              <dt className="text-xs font-semibold tracking-wide text-slate-500 uppercase">
                Nom normalisé
              </dt>
              <dd className="mt-0.5 font-mono text-xs text-slate-700">
                {laboratoire.nom_normalise}
              </dd>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <dt className="text-xs font-semibold tracking-wide text-slate-500 uppercase">
                  Créé
                </dt>
                <dd className="mt-0.5 text-slate-700">
                  {formatDateTime(laboratoire.created_at)}
                </dd>
              </div>
              <div>
                <dt className="text-xs font-semibold tracking-wide text-slate-500 uppercase">
                  Modifié
                </dt>
                <dd className="mt-0.5 text-slate-700">
                  {formatDateTime(laboratoire.updated_at)}
                </dd>
              </div>
            </div>
          </dl>
        ) : null}

        <section>
          <h3 className="text-sm font-semibold text-slate-900">
            Alias
            <span className="ml-2 text-xs font-normal text-slate-500">
              ({aliases.length})
            </span>
          </h3>
          <p className="mt-1 text-xs text-slate-500">
            Source proposée : manuel uniquement.
          </p>

          {loading ? (
            <p className="mt-3 text-sm text-slate-500">Chargement…</p>
          ) : null}

          {!loading && aliases.length === 0 ? (
            <p className="mt-3 rounded-lg border border-dashed border-slate-200 px-3 py-4 text-center text-sm text-slate-500">
              Aucun alias pour ce laboratoire.
            </p>
          ) : null}

          {aliases.length > 0 ? (
            <ul className="mt-3 divide-y divide-slate-100 rounded-xl border border-slate-200">
              {aliases.map((row) => (
                <li key={row.id} className="px-3 py-2.5 text-sm">
                  <div className="font-medium text-slate-900">{row.alias}</div>
                  <div className="mt-0.5 flex flex-wrap gap-x-2 text-xs text-slate-500">
                    <span className="font-mono">{row.alias_normalise}</span>
                    <span>· {row.source}</span>
                    <span>· {formatDateTime(row.created_at)}</span>
                  </div>
                </li>
              ))}
            </ul>
          ) : null}

          <form onSubmit={handleAddAlias} className="mt-4 space-y-2">
            <label className="block text-sm font-medium text-slate-700">
              Ajouter un alias
              <input
                type="text"
                value={aliasInput}
                onChange={(e) => {
                  setAliasInput(e.target.value)
                  setAliasError('')
                }}
                maxLength={100}
                placeholder="Ex. PFIZER FRANCE"
                className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm outline-none ring-teal-700/20 focus:ring-2"
              />
            </label>
            {aliasError ? (
              <p className="text-sm text-red-700" role="alert">
                {aliasError}
              </p>
            ) : null}
            <button
              type="submit"
              disabled={savingAlias || !laboratoire}
              className="w-full rounded-lg bg-teal-800 px-3 py-2 text-sm font-semibold text-white transition hover:bg-teal-900 disabled:opacity-60"
            >
              {savingAlias ? 'Ajout…' : 'Ajouter l’alias'}
            </button>
          </form>
        </section>
      </div>
    </aside>
  )
}
