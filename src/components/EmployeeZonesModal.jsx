import { useEffect, useId, useState } from 'react'
import {
  listUserZones,
  replaceUserZones,
} from '../services/teamService.js'

const SHARED_CHECK_WARNING =
  'Cette zone deviendra réservée aux employés auxquels elle est affectée. Les autres employés perdront leur accès à leur prochaine connexion.'

/**
 * Modale admin : affectations explicites de zones pour un employé.
 *
 * @param {{
 *   open: boolean,
 *   member: { id: string, nom?: string, email?: string } | null,
 *   onClose: () => void,
 *   onSaved?: () => void,
 * }} props
 */
export default function EmployeeZonesModal({
  open,
  member,
  onClose,
  onSaved,
}) {
  const titleId = useId()
  const [zones, setZones] = useState(
    /** @type {Array<{ id: number, name: string, assigned: boolean, shared: boolean }>} */ ([]),
  )
  const [selected, setSelected] = useState(/** @type {Set<number>} */ (new Set()))
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [saveError, setSaveError] = useState('')
  const [info, setInfo] = useState('')

  useEffect(() => {
    if (!open || !member?.id) return undefined
    let cancelled = false
    setLoading(true)
    setLoadError('')
    setSaveError('')
    setInfo('')
    setZones([])
    setSelected(new Set())

    listUserZones(member.id)
      .then((rows) => {
        if (cancelled) return
        setZones(rows)
        setSelected(
          new Set(rows.filter((zone) => zone.assigned).map((zone) => zone.id)),
        )
      })
      .catch((err) => {
        if (!cancelled) {
          setLoadError(err?.message || 'Impossible de charger les zones.')
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [open, member?.id])

  if (!open || !member) return null

  const displayName = member.nom || member.email || 'Employé'
  const restrictingShared = zones.some(
    (zone) => zone.shared && selected.has(zone.id),
  )
  const canSubmit = !saving && !loading && !loadError

  function toggleZone(zoneId, checked) {
    setSelected((prev) => {
      const next = new Set(prev)
      if (checked) next.add(zoneId)
      else next.delete(zoneId)
      return next
    })
    setSaveError('')
    setInfo('')
  }

  async function handleSave(event) {
    event.preventDefault()
    if (!canSubmit) return
    setSaving(true)
    setSaveError('')
    setInfo('')
    try {
      const saved = await replaceUserZones(
        member.id,
        [...selected].sort((a, b) => a - b),
      )
      setZones(saved)
      setSelected(
        new Set(saved.filter((zone) => zone.assigned).map((zone) => zone.id)),
      )
      setInfo(
        'Affectations enregistrées. Elles prennent effet à la prochaine connexion des utilisateurs concernés.',
      )
      onSaved?.()
    } catch (err) {
      setSaveError(err?.message || 'Échec de la mise à jour des affectations.')
    } finally {
      setSaving(false)
    }
  }

  async function handleRetry() {
    if (!member?.id || loading || saving) return
    setLoading(true)
    setLoadError('')
    setSaveError('')
    setInfo('')
    try {
      const rows = await listUserZones(member.id)
      setZones(rows)
      setSelected(
        new Set(rows.filter((zone) => zone.assigned).map((zone) => zone.id)),
      )
    } catch (err) {
      setLoadError(err?.message || 'Impossible de charger les zones.')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-4 sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
    >
      <div className="flex max-h-[90dvh] w-full max-w-md flex-col overflow-hidden rounded-2xl bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
          <div className="min-w-0">
            <h2 id={titleId} className="text-base font-semibold text-slate-900">
              Gérer les zones
            </h2>
            <p className="mt-0.5 truncate text-xs text-slate-500">
              {displayName}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="rounded-lg px-3 py-1.5 text-sm font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-50"
          >
            Fermer
          </button>
        </div>

        <form onSubmit={handleSave} className="flex min-h-0 flex-1 flex-col">
          <div className="space-y-3 overflow-y-auto p-4">
            <p className="text-xs text-slate-500">
              Une case cochée crée une affectation explicite. Une zone partagée
              reste accessible même si sa case est décochée.
            </p>

            {loadError ? (
              <div className="flex flex-wrap items-center gap-3 rounded-lg bg-red-50 px-3 py-2">
                <p className="min-w-0 flex-1 text-sm text-red-700">{loadError}</p>
                <button
                  type="button"
                  onClick={handleRetry}
                  disabled={loading || saving}
                  className="shrink-0 rounded-lg border border-red-200 bg-white px-2.5 py-1 text-xs font-medium text-red-800 hover:bg-red-50 disabled:opacity-50"
                >
                  {loading ? 'Chargement…' : 'Réessayer'}
                </button>
              </div>
            ) : null}

            {saveError ? (
              <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">
                {saveError}
              </p>
            ) : null}

            {info ? (
              <p className="rounded-lg bg-teal-50 px-3 py-2 text-sm text-teal-800">
                {info}
              </p>
            ) : null}

            {restrictingShared && !loading && !loadError ? (
              <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
                {SHARED_CHECK_WARNING}
              </p>
            ) : null}

            {loading ? (
              <p className="text-sm text-slate-500">Chargement des zones…</p>
            ) : !loadError && zones.length === 0 ? (
              <p className="text-sm text-slate-500">
                Aucune zone dans cette pharmacie.
              </p>
            ) : !loadError ? (
              <ul className="space-y-2">
                {zones.map((zone) => {
                  const checked = selected.has(zone.id)
                  return (
                    <li key={zone.id}>
                      <label className="flex cursor-pointer items-start gap-2.5 rounded-lg px-1 py-1.5 hover:bg-slate-50">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={saving}
                          onChange={(e) =>
                            toggleZone(zone.id, e.target.checked)
                          }
                          className="mt-0.5 size-4 rounded border-slate-300 text-teal-700 focus:ring-teal-600/30"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block text-sm font-medium text-slate-900">
                            {zone.name}
                          </span>
                          {zone.shared ? (
                            <span className="mt-0.5 inline-flex rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] font-semibold tracking-wide text-slate-600">
                              Partagée — accessible à toute l’équipe
                            </span>
                          ) : null}
                        </span>
                      </label>
                    </li>
                  )
                })}
              </ul>
            ) : null}
          </div>

          <div className="flex shrink-0 justify-end gap-2 border-t border-slate-100 px-4 py-3">
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              className="rounded-lg px-3 py-2 text-sm font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-50"
            >
              Annuler
            </button>
            <button
              type="submit"
              disabled={!canSubmit}
              className="rounded-lg bg-teal-700 px-3 py-2 text-sm font-semibold text-white hover:bg-teal-800 disabled:opacity-50"
            >
              {saving ? 'Enregistrement…' : 'Valider'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
