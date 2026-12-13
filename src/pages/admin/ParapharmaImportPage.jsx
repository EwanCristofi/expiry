import { useState } from 'react'
import { FileUp, Play, CheckCircle2 } from 'lucide-react'
import {
  applyParapharmaImport,
  previewParapharmaImport,
} from '../../services/adminParapharmaImportService.js'

const MAX_FILE_BYTES = 200 * 1024

/**
 * @param {File} file
 * @returns {Promise<string>}
 */
function readFileAsText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(new Error('Lecture du fichier impossible'))
    reader.readAsText(file)
  })
}

export default function ParapharmaImportPage() {
  const [fileName, setFileName] = useState('')
  const [csvText, setCsvText] = useState('')
  const [preview, setPreview] = useState(null)
  const [result, setResult] = useState(null)
  const [loading, setLoading] = useState(false)
  const [applying, setApplying] = useState(false)
  const [error, setError] = useState('')

  async function handleFileChange(event) {
    const file = event.target.files?.[0]
    setPreview(null)
    setResult(null)
    setError('')
    setCsvText('')
    setFileName('')
    if (!file) return
    if (file.size > MAX_FILE_BYTES) {
      setError(`Fichier trop volumineux (max ${MAX_FILE_BYTES} octets).`)
      return
    }
    try {
      const text = await readFileAsText(file)
      setFileName(file.name)
      setCsvText(text)
    } catch (err) {
      setError(err?.message || 'Lecture du fichier impossible')
    }
  }

  async function handlePreview() {
    if (!csvText) {
      setError('Sélectionnez un fichier CSV.')
      return
    }
    setLoading(true)
    setError('')
    setResult(null)
    try {
      const data = await previewParapharmaImport(csvText)
      setPreview(data)
    } catch (err) {
      setPreview(null)
      setError(err?.message || 'Simulation impossible')
    } finally {
      setLoading(false)
    }
  }

  async function handleApply() {
    if (!csvText || !preview) return
    setApplying(true)
    setError('')
    try {
      const data = await applyParapharmaImport(csvText)
      setResult(data)
      setPreview(data)
    } catch (err) {
      setError(err?.message || 'Application impossible')
    } finally {
      setApplying(false)
    }
  }

  const counts = preview?.counts

  return (
    <div className="mx-auto max-w-3xl space-y-6 px-4 py-8">
      <div>
        <h2 className="text-lg font-semibold text-teal-950">
          Import parapharmacie
        </h2>
        <p className="mt-1 text-sm text-slate-500">
          CSV → <code className="text-xs">parapharma_ref</code> uniquement.
          Colonnes : EAN, DESIGNATION, LABORATOIRE. Les désignations existantes
          ne sont jamais écrasées.
        </p>
      </div>

      {error ? (
        <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          {error}
        </div>
      ) : null}

      {result?.applied ? (
        <div className="flex items-start gap-2 rounded-xl border border-teal-200 bg-teal-50 px-4 py-3 text-sm text-teal-900">
          <CheckCircle2 className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span>Import appliqué avec succès.</span>
        </div>
      ) : null}

      <section className="space-y-4 rounded-2xl border border-slate-200/80 bg-white/95 p-4 shadow-sm">
        <label className="block space-y-2">
          <span className="text-sm font-medium text-slate-700">
            Fichier CSV
          </span>
          <input
            type="file"
            accept=".csv,text/csv,text/tab-separated-values,.tsv,text/plain"
            onChange={handleFileChange}
            className="block w-full text-sm text-slate-600 file:mr-3 file:rounded-lg file:border-0 file:bg-teal-800 file:px-3 file:py-2 file:text-sm file:font-semibold file:text-white hover:file:bg-teal-900"
          />
          {fileName ? (
            <p className="text-xs text-slate-500">
              {fileName} — {csvText.length.toLocaleString('fr-FR')} caractères
            </p>
          ) : null}
        </label>

        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={handlePreview}
            disabled={loading || !csvText}
            className="inline-flex items-center gap-2 rounded-lg bg-teal-800 px-3 py-2 text-sm font-semibold text-white transition hover:bg-teal-900 disabled:opacity-50"
          >
            <Play className="size-4" aria-hidden />
            {loading ? 'Simulation…' : 'Simuler l’import'}
          </button>
          <button
            type="button"
            onClick={handleApply}
            disabled={applying || !preview || result?.applied}
            className="inline-flex items-center gap-2 rounded-lg border border-teal-800 bg-white px-3 py-2 text-sm font-semibold text-teal-900 transition hover:bg-teal-50 disabled:opacity-50"
          >
            <FileUp className="size-4" aria-hidden />
            {applying ? 'Application…' : 'Appliquer l’import'}
          </button>
        </div>
      </section>

      {counts ? (
        <section className="rounded-2xl border border-slate-200/80 bg-white/95 p-4 shadow-sm">
          <h3 className="text-base font-semibold text-slate-900">
            {result?.applied ? 'Bilan final' : 'Bilan de simulation'}
          </h3>
          <dl className="mt-3 grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
            <div>
              <dt className="text-slate-500">Nouveaux produits</dt>
              <dd className="text-lg font-semibold text-slate-900">
                {counts.insert}
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">Labo complété</dt>
              <dd className="text-lg font-semibold text-slate-900">
                {counts.fillLab}
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">Labo remplacé</dt>
              <dd className="text-lg font-semibold text-slate-900">
                {counts.replaceLab}
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">Inchangés</dt>
              <dd className="text-lg font-semibold text-slate-900">
                {counts.unchanged}
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">Lignes rejetées</dt>
              <dd className="text-lg font-semibold text-slate-900">
                {preview.rejectedTotal}
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">Labs à créer (ref)</dt>
              <dd className="text-lg font-semibold text-slate-900">
                {counts.labsToEnsure}
              </dd>
            </div>
          </dl>

          {preview.rejected?.length > 0 ? (
            <div className="mt-4">
              <h4 className="text-sm font-medium text-slate-700">
                Rejets (aperçu)
              </h4>
              <ul className="mt-2 max-h-40 overflow-y-auto text-xs text-slate-600">
                {preview.rejected.map((row) => (
                  <li key={`${row.line}-${row.reason}`}>
                    Ligne {row.line} — {row.reason}
                    {row.detail ? ` (${row.detail})` : ''}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  )
}
