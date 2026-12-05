import { useCallback, useEffect, useRef, useState } from 'react'
import { useAuth } from '../../contexts/AuthContext.jsx'
import {
  bulkCreateZones,
  createZone,
  deleteZone,
  listZoneAssignees,
  listZones,
  renameZone,
  replaceZoneAssignees,
  resetAllZonesVerified,
} from '../../services/productService.js'
import { listTeamUsers } from '../../services/teamService.js'
import { prepareZonesCsvImport } from '../../utils/parseZonesCsv.js'
import {
  BULK_ZONES_MAX_COUNT,
  ZONE_NAME_MAX_LENGTH,
  ZONES_CSV_MAX_BYTES,
} from '../../utils/zoneImportLimits.js'
import { fetchAssigneesByZone } from './zonesAssigneesLoad.js'

/**
 * @param {{ onZonesChange?: (zones: Array<{ id: number, nom_zone: string, is_verified?: boolean }>) => void }} [props]
 */
export default function ZonesSettings({ onZonesChange }) {
  const { user } = useAuth()
  const isAdmin = String(user?.role || '').toLowerCase() === 'admin'
  const fileInputRef = useRef(null)
  const [zones, setZones] = useState([])
  const [loading, setLoading] = useState(true)
  const [newName, setNewName] = useState('')
  const [editingId, setEditingId] = useState(null)
  const [editingName, setEditingName] = useState('')
  const [busyId, setBusyId] = useState(null)
  const [error, setError] = useState('')
  const [importInfo, setImportInfo] = useState('')
  const [campaignInfo, setCampaignInfo] = useState('')
  /** @type {[{ id: string, nom: string, email: string, role: string }[], Function]} */
  const [teamUsers, setTeamUsers] = useState([])
  /** @type {[Record<string, string[]>, Function]} */
  const [assigneesByZone, setAssigneesByZone] = useState({})
  const [assigneesInfo, setAssigneesInfo] = useState('')
  const [assigneesLoadError, setAssigneesLoadError] = useState('')
  const [assigneesLoading, setAssigneesLoading] = useState(false)

  const loadAssignees = useCallback(async (zoneRows) => {
    if (!isAdmin || !zoneRows.length) {
      setAssigneesByZone({})
      setAssigneesLoadError('')
      setAssigneesLoading(false)
      return
    }
    setAssigneesLoading(true)
    setAssigneesLoadError('')
    try {
      const result = await fetchAssigneesByZone(zoneRows, listZoneAssignees)
      if (!result.ok) {
        setAssigneesByZone({})
        setAssigneesLoadError(result.error)
        return
      }
      setAssigneesByZone(result.assigneesByZone)
    } finally {
      setAssigneesLoading(false)
    }
  }, [isAdmin])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    ;(async () => {
      try {
        const rows = await listZones()
        if (cancelled) return
        setZones(rows)
        onZonesChange?.(rows)
        if (isAdmin) {
          const members = await listTeamUsers()
          if (cancelled) return
          setTeamUsers(members)
          await loadAssignees(rows)
        }
      } catch (err) {
        if (cancelled) return
        setError(err?.message || 'Impossible de charger les zones.')
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [onZonesChange, isAdmin, loadAssignees])

  async function refresh() {
    const rows = await listZones()
    setZones(rows)
    onZonesChange?.(rows)
    if (isAdmin) {
      await loadAssignees(rows)
    }
    return rows
  }

  async function handleAdd(event) {
    event.preventDefault()
    if (!isAdmin) return
    const nom = newName.trim()
    if (!nom || busyId) return
    if (nom.length > ZONE_NAME_MAX_LENGTH) {
      setError(
        `Le nom de zone ne peut pas dépasser ${ZONE_NAME_MAX_LENGTH} caractères`,
      )
      return
    }

    setBusyId('add')
    setError('')
    try {
      await createZone(nom)
      setNewName('')
      await refresh()
    } catch (err) {
      setError(err?.message || 'Échec de la création.')
    } finally {
      setBusyId(null)
    }
  }

  function startRename(zone) {
    if (!isAdmin) return
    setEditingId(zone.id)
    setEditingName(zone.nom_zone)
    setError('')
  }

  async function handleRename(event) {
    event.preventDefault()
    if (!isAdmin || !editingId || busyId) return
    const nom = editingName.trim()
    if (!nom) {
      setError('Le nom de zone est obligatoire')
      return
    }
    if (nom.length > ZONE_NAME_MAX_LENGTH) {
      setError(
        `Le nom de zone ne peut pas dépasser ${ZONE_NAME_MAX_LENGTH} caractères`,
      )
      return
    }

    setBusyId(editingId)
    setError('')
    try {
      await renameZone(editingId, nom)
      setEditingId(null)
      setEditingName('')
      await refresh()
    } catch (err) {
      setError(err?.message || 'Échec du renommage.')
    } finally {
      setBusyId(null)
    }
  }

  async function handleDelete(zone) {
    if (!isAdmin || busyId) return
    const ok = window.confirm(
      `Supprimer la zone « ${zone.nom_zone} » ? Cette action est définitive.`,
    )
    if (!ok) return

    setBusyId(zone.id)
    setError('')
    try {
      await deleteZone(zone.id)
      if (editingId === zone.id) {
        setEditingId(null)
        setEditingName('')
      }
      await refresh()
    } catch (err) {
      setError(err?.message || 'Échec de la suppression.')
    } finally {
      setBusyId(null)
    }
  }

  async function handleCsvFile(event) {
    if (!isAdmin) return
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || busyId) return

    setBusyId('import')
    setError('')
    setImportInfo('')
    try {
      const prepared = await prepareZonesCsvImport(file)
      if (!prepared.ok) {
        throw new Error(prepared.message)
      }

      const result = await bulkCreateZones(prepared.zones)
      await refresh()
      const parts = [`${result.inserted} zone(s) importée(s)`]
      if (result.skipped > 0) {
        parts.push(`${result.skipped} déjà existante(s) ignorée(s)`)
      }
      setImportInfo(parts.join(' · '))
    } catch (err) {
      setError(err?.message || 'Échec de l’import CSV.')
    } finally {
      setBusyId(null)
    }
  }

  async function handleResetCampaign() {
    if (busyId) return
    const verifiedCount = zones.filter((z) => z.is_verified).length
    if (verifiedCount === 0) {
      setCampaignInfo('Toutes les zones sont déjà à faire.')
      return
    }
    const ok = window.confirm(
      `Réinitialiser le statut de ${verifiedCount} zone(s) vérifiée(s) ?\nToutes repasseront à « à faire » pour une nouvelle campagne de contrôle.`,
    )
    if (!ok) return

    setBusyId('campaign')
    setError('')
    setCampaignInfo('')
    try {
      const result = await resetAllZonesVerified()
      await refresh()
      setCampaignInfo(
        result.updated > 0
          ? `Campagne réinitialisée — ${result.updated} zone(s) remise(s) à faire.`
          : 'Aucune zone à réinitialiser.',
      )
    } catch (err) {
      setError(err?.message || 'Échec de la réinitialisation.')
    } finally {
      setBusyId(null)
    }
  }

  /**
   * @param {number} zoneId
   * @param {string} userId
   * @param {boolean} checked
   */
  async function handleAssigneeToggle(zoneId, userId, checked) {
    if (!isAdmin || busyId) return
    const key = String(zoneId)
    const current = assigneesByZone[key] ?? []
    const next = checked
      ? [...current, userId]
      : current.filter((id) => id !== userId)

    setBusyId(`assignees-${zoneId}`)
    setError('')
    setAssigneesInfo('')
    try {
      const saved = await replaceZoneAssignees(zoneId, next)
      setAssigneesByZone((prev) => ({ ...prev, [key]: saved }))
      setAssigneesInfo(
        'Affectations enregistrées. Elles prennent effet à la prochaine connexion des utilisateurs concernés.',
      )
    } catch (err) {
      setError(err?.message || 'Échec de la mise à jour des affectations.')
    } finally {
      setBusyId(null)
    }
  }

  if (!isAdmin) {
    return (
      <section className="space-y-4">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">
            Zones de stockage
          </h2>
          <p className="mt-1 text-sm text-slate-500">
            La gestion des zones et des affectations est réservée aux
            administrateurs de la pharmacie.
          </p>
        </div>
        {loading ? (
          <p className="text-sm text-slate-500">Chargement…</p>
        ) : zones.length === 0 ? (
          <p className="rounded-lg bg-white px-3 py-3 text-sm text-slate-600 shadow-sm ring-1 ring-slate-200">
            Aucune zone accessible pour votre compte.
          </p>
        ) : (
          <ul className="divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200 bg-white">
            {zones.map((zone) => (
              <li key={zone.id} className="px-3 py-3 text-sm font-medium text-slate-900">
                {zone.nom_zone}
              </li>
            ))}
          </ul>
        )}
      </section>
    )
  }

  return (
    <section className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold text-slate-900">
          Zones de stockage
        </h2>
        <p className="mt-1 text-sm text-slate-500">
          Organisez les emplacements scannés et affectez-les aux utilisateurs.
          Une zone sans utilisateur coché reste accessible à toute la
          pharmacie.
        </p>
      </div>

      <form onSubmit={handleAdd} className="flex gap-2">
        <input
          type="text"
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          placeholder="Nouvelle zone (ex. Frigo)"
          maxLength={ZONE_NAME_MAX_LENGTH}
          className="min-w-0 flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 outline-none focus:border-teal-600 focus:ring-2 focus:ring-teal-600/20"
        />
        <button
          type="submit"
          disabled={!newName.trim() || Boolean(busyId)}
          className="shrink-0 rounded-lg bg-teal-700 px-3 py-2 text-sm font-semibold text-white hover:bg-teal-800 disabled:opacity-50"
        >
          Ajouter
        </button>
      </form>

      <div className="flex flex-wrap items-center gap-3">
        <input
          ref={fileInputRef}
          type="file"
          accept=".csv,text/csv"
          className="hidden"
          onChange={handleCsvFile}
        />
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={Boolean(busyId)}
          className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
        >
          {busyId === 'import' ? 'Import…' : 'Importer via CSV'}
        </button>
        <a
          href="/modele_zones.csv"
          download="modele_zones.csv"
          className="text-sm font-medium text-teal-700 hover:text-teal-800 hover:underline"
        >
          Télécharger le modèle CSV
        </a>
        <p className="basis-full text-xs text-slate-500">
          CSV : max {ZONES_CSV_MAX_BYTES / 1024} Kio, {BULK_ZONES_MAX_COUNT}{' '}
          zones, {ZONE_NAME_MAX_LENGTH} caractères par nom.
        </p>
      </div>

      {error ? (
        <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">
          {error}
        </p>
      ) : null}

      {importInfo ? (
        <p className="rounded-lg bg-teal-50 px-3 py-2 text-sm text-teal-800">
          {importInfo}
        </p>
      ) : null}

      {assigneesInfo ? (
        <p className="rounded-lg bg-teal-50 px-3 py-2 text-sm text-teal-800">
          {assigneesInfo}
        </p>
      ) : null}

      {assigneesLoadError ? (
        <div className="flex flex-wrap items-center gap-3 rounded-lg bg-red-50 px-3 py-2">
          <p className="min-w-0 flex-1 text-sm text-red-700">
            {assigneesLoadError}
          </p>
          <button
            type="button"
            onClick={() => loadAssignees(zones)}
            disabled={assigneesLoading || Boolean(busyId)}
            className="shrink-0 rounded-lg border border-red-200 bg-white px-2.5 py-1 text-xs font-medium text-red-800 hover:bg-red-50 disabled:opacity-50"
          >
            {assigneesLoading ? 'Chargement…' : 'Réessayer'}
          </button>
        </div>
      ) : null}

      {campaignInfo ? (
        <p className="rounded-lg bg-teal-50 px-3 py-2 text-sm text-teal-800">
          {campaignInfo}
        </p>
      ) : null}

      {loading ? (
        <p className="text-sm text-slate-500">Chargement…</p>
      ) : zones.length === 0 ? (
        <p className="rounded-lg bg-white px-3 py-3 text-sm text-slate-600 shadow-sm ring-1 ring-slate-200">
          Aucune zone pour l’instant. Ajoutez-en une ci-dessus.
        </p>
      ) : (
        <ul className="divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200 bg-white">
          {zones.map((zone) => {
            const zoneKey = String(zone.id)
            const selected = new Set(assigneesByZone[zoneKey] ?? [])
            const assigneesBusy = busyId === `assignees-${zone.id}`
            return (
              <li key={zone.id} className="px-3 py-3">
                {editingId === zone.id ? (
                  <form
                    onSubmit={handleRename}
                    className="flex flex-col gap-2 sm:flex-row sm:items-center"
                  >
                    <input
                      type="text"
                      value={editingName}
                      onChange={(e) => setEditingName(e.target.value)}
                      autoFocus
                      maxLength={ZONE_NAME_MAX_LENGTH}
                      className="min-w-0 flex-1 rounded-lg border border-slate-300 px-3 py-1.5 text-sm text-slate-900 outline-none focus:border-teal-600 focus:ring-2 focus:ring-teal-600/20"
                    />
                    <div className="flex gap-2">
                      <button
                        type="submit"
                        disabled={!editingName.trim() || busyId === zone.id}
                        className="rounded-lg bg-teal-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-50"
                      >
                        Enregistrer
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setEditingId(null)
                          setEditingName('')
                        }}
                        disabled={busyId === zone.id}
                        className="rounded-lg px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-50"
                      >
                        Annuler
                      </button>
                    </div>
                  </form>
                ) : (
                  <div className="flex items-center justify-between gap-3">
                    <span className="flex min-w-0 items-center gap-2 text-sm font-medium text-slate-900">
                      <span
                        className="shrink-0"
                        aria-label={
                          zone.is_verified ? 'Zone vérifiée' : 'Zone à faire'
                        }
                        title={zone.is_verified ? 'Vérifiée' : 'À faire'}
                      >
                        {zone.is_verified ? '🟢' : '⚪'}
                      </span>
                      <span className="truncate">{zone.nom_zone}</span>
                    </span>
                    <div className="flex gap-1">
                      <button
                        type="button"
                        onClick={() => startRename(zone)}
                        disabled={Boolean(busyId)}
                        className="rounded-lg px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-50"
                      >
                        Renommer
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDelete(zone)}
                        disabled={Boolean(busyId)}
                        className="rounded-lg px-2.5 py-1 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50"
                      >
                        Supprimer
                      </button>
                    </div>
                  </div>
                )}

                {!assigneesLoadError ? (
                  <div className="mt-3 rounded-lg bg-slate-50 px-3 py-2">
                    <p className="text-xs font-medium text-slate-700">
                      Utilisateurs affectés
                    </p>
                    {assigneesLoading && !(zoneKey in assigneesByZone) ? (
                      <p className="mt-2 text-xs text-slate-500">
                        Chargement des affectations…
                      </p>
                    ) : (
                      <>
                        <p className="mt-0.5 text-xs text-slate-500">
                          Aucune case cochée = zone partagée avec toute la
                          pharmacie. Modifications effectives à la prochaine
                          connexion.
                        </p>
                        {teamUsers.length === 0 ? (
                          <p className="mt-2 text-xs text-slate-500">
                            Aucun utilisateur dans l’équipe.
                          </p>
                        ) : (
                          <ul className="mt-2 space-y-1.5">
                            {teamUsers.map((member) => {
                              const id = String(member.id)
                              const checked = selected.has(id)
                              return (
                                <li key={id}>
                                  <label className="flex cursor-pointer items-center gap-2 text-sm text-slate-800">
                                    <input
                                      type="checkbox"
                                      checked={checked}
                                      disabled={
                                        assigneesBusy ||
                                        Boolean(busyId) ||
                                        !(zoneKey in assigneesByZone)
                                      }
                                      onChange={(e) =>
                                        handleAssigneeToggle(
                                          zone.id,
                                          id,
                                          e.target.checked,
                                        )
                                      }
                                      className="size-4 rounded border-slate-300 text-teal-700 focus:ring-teal-600/30"
                                    />
                                    <span className="min-w-0 truncate">
                                      {member.nom || member.email}
                                      {String(member.role || '').toLowerCase() ===
                                      'admin'
                                        ? ' (admin)'
                                        : ''}
                                    </span>
                                  </label>
                                </li>
                              )
                            })}
                          </ul>
                        )}
                      </>
                    )}
                  </div>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}

      {zones.length > 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <h3 className="text-sm font-semibold text-slate-900">
            Campagne de contrôle
          </h3>
          <p className="mt-1 text-xs text-slate-500">
            Remet toutes les zones à « à faire » pour démarrer un nouveau cycle
            (1 à 2 fois par an).
          </p>
          <button
            type="button"
            onClick={handleResetCampaign}
            disabled={Boolean(busyId)}
            className="mt-3 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            {busyId === 'campaign'
              ? 'Réinitialisation…'
              : 'Réinitialiser le statut des zones'}
          </button>
        </div>
      ) : null}
    </section>
  )
}
