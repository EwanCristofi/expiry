/**
 * Moteur pur de rétention des sauvegardes PostgreSQL (Audit 11-E — étape A).
 * Aucun réseau, aucun env, aucun I/O — calcul déterministe uniquement.
 */

const MS_PER_DAY = 86_400_000

const BACKUP_NAME_RE =
  /^backup_expiry_([0-9]{4})-([0-9]{2})-([0-9]{2})_([0-9]{2})-([0-9]{2})\.sql\.gz$/

/**
 * Parse un nom de backup et valide la date/heure calendaire UTC.
 * @param {unknown} name
 * @returns {{ utcDate: string, instant: number } | null}
 */
export function parseBackupName(name) {
  if (typeof name !== 'string') return null
  const match = BACKUP_NAME_RE.exec(name)
  if (!match) return null

  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])

  if (month < 1 || month > 12) return null
  if (day < 1 || day > 31) return null
  if (hour > 23 || minute > 59) return null

  const instant = Date.UTC(year, month - 1, day, hour, minute, 0, 0)
  const d = new Date(instant)
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day ||
    d.getUTCHours() !== hour ||
    d.getUTCMinutes() !== minute
  ) {
    return null
  }

  return {
    utcDate: `${match[1]}-${match[2]}-${match[3]}`,
    instant,
  }
}

/**
 * Âge entier en jours UTC (floor). Négatif si `instant` est dans le futur vs `asOf`.
 * @param {number} instant
 * @param {number} asOf
 * @returns {number}
 */
export function ageDays(instant, asOf) {
  if (!Number.isFinite(instant) || !Number.isFinite(asOf)) {
    return Number.NaN
  }
  return Math.floor((asOf - instant) / MS_PER_DAY)
}

/**
 * Clé de semaine ISO-8601 : `YYYY-Www` (année ISO + semaine ISO).
 * @param {number} instant
 * @returns {string}
 */
export function isoWeekKey(instant) {
  const source = new Date(instant)
  // Jeudi de la semaine courante (UTC) → année ISO
  const d = new Date(
    Date.UTC(source.getUTCFullYear(), source.getUTCMonth(), source.getUTCDate()),
  )
  const dayNum = d.getUTCDay() || 7 // Mon=1 … Sun=7
  d.setUTCDate(d.getUTCDate() + 4 - dayNum)
  const isoYear = d.getUTCFullYear()
  const yearStart = new Date(Date.UTC(isoYear, 0, 1))
  const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / MS_PER_DAY + 1) / 7)
  return `${isoYear}-W${String(weekNo).padStart(2, '0')}`
}

/**
 * Clé mois calendaire UTC : `YYYY-MM`.
 * @param {number} instant
 * @returns {string}
 */
export function yearMonthKey(instant) {
  const d = new Date(instant)
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  return `${y}-${m}`
}

/**
 * @param {unknown} age
 * @returns {'keep_all'|'weekly'|'monthly'|'trash_candidate'|'invalid'}
 */
export function classifyAge(age) {
  if (typeof age !== 'number' || !Number.isFinite(age) || age < 0) {
    return 'invalid'
  }
  if (age <= 30) return 'keep_all'
  if (age <= 90) return 'weekly'
  if (age <= 365) return 'monthly'
  return 'trash_candidate'
}

/**
 * Plus récent gagne ; à timestamp égal, id lexicographiquement le plus petit.
 * @param {{ id: string, T: number } | null | undefined} a
 * @param {{ id: string, T: number } | null | undefined} b
 * @returns {{ id: string, T: number } | null}
 */
export function newer(a, b) {
  if (a == null) return b == null ? null : b
  if (b == null) return a
  if (a.T !== b.T) return a.T > b.T ? a : b
  return a.id < b.id ? a : b
}

/** @param {unknown} id */
function isNonEmptyStringId(id) {
  return typeof id === 'string' && id.length > 0
}

/**
 * @typedef {{ id: string, name: string }} BackupFileInput
 * @typedef {BackupFileInput & { instant: number, ageDays: number, utcDate: string }} BackupFileResolved
 * @typedef {{
 *   toKeep: BackupFileResolved[],
 *   toTrash: BackupFileResolved[],
 *   ignored: BackupFileInput[],
 * }} RetentionPlan
 */

/**
 * Calcule le plan de rétention. Ne mute jamais les objets d'entrée.
 * @param {BackupFileInput[]} files
 * @param {number} asOf Instant UTC de référence (ms)
 * @returns {RetentionPlan}
 */
export function computeRetentionPlan(files, asOf) {
  if (!Array.isArray(files)) {
    throw new TypeError('computeRetentionPlan: files must be an array')
  }
  if (!Number.isFinite(asOf)) {
    throw new TypeError('computeRetentionPlan: asOf must be a finite number')
  }

  /** @type {BackupFileInput[]} */
  const ignored = []
  /** @type {BackupFileResolved[]} */
  const eligible = []

  for (const file of files) {
    if (file == null || typeof file !== 'object') {
      ignored.push({ id: '', name: '' })
      continue
    }

    const rawId = file.id
    const name = typeof file.name === 'string' ? file.name : ''
    // id absent / vide / non-string : jamais éligible
    const id = isNonEmptyStringId(rawId) ? rawId : ''
    const snapshot = { id, name }

    if (!isNonEmptyStringId(rawId)) {
      ignored.push(snapshot)
      continue
    }

    const parsed = parseBackupName(name)
    if (!parsed) {
      ignored.push(snapshot)
      continue
    }

    const age = ageDays(parsed.instant, asOf)
    if (!Number.isFinite(age) || age < 0) {
      ignored.push(snapshot)
      continue
    }

    eligible.push({
      id,
      name,
      instant: parsed.instant,
      ageDays: age,
      utcDate: parsed.utcDate,
    })
  }

  /** @type {Set<string>} */
  const eligibleIds = new Set()
  for (const file of eligible) {
    if (eligibleIds.has(file.id)) {
      throw new Error(
        `computeRetentionPlan: identifiant éligible dupliqué: ${file.id}`,
      )
    }
    eligibleIds.add(file.id)
  }

  for (const entry of ignored) {
    if (isNonEmptyStringId(entry.id) && eligibleIds.has(entry.id)) {
      throw new Error(
        `computeRetentionPlan: identifiant présent à la fois en ignored et éligible: ${entry.id}`,
      )
    }
  }

  /** @type {Map<string, BackupFileResolved>} */
  const keepById = new Map()
  /** @type {Map<string, BackupFileResolved & { T: number }>} */
  const weeklyBest = new Map()
  /** @type {Map<string, BackupFileResolved & { T: number }>} */
  const monthlyBest = new Map()

  for (const file of eligible) {
    const bucket = classifyAge(file.ageDays)
    if (bucket === 'keep_all') {
      keepById.set(file.id, file)
      continue
    }

    const ranked = { ...file, T: file.instant }
    if (bucket === 'weekly') {
      const key = isoWeekKey(file.instant)
      const best = newer(weeklyBest.get(key), ranked)
      if (best) weeklyBest.set(key, best)
      continue
    }
    if (bucket === 'monthly') {
      const key = yearMonthKey(file.instant)
      const best = newer(monthlyBest.get(key), ranked)
      if (best) monthlyBest.set(key, best)
      continue
    }
    // trash_candidate: not kept here
  }

  for (const winner of weeklyBest.values()) {
    const { T: _T, ...rest } = winner
    keepById.set(rest.id, rest)
  }
  for (const winner of monthlyBest.values()) {
    const { T: _T, ...rest } = winner
    keepById.set(rest.id, rest)
  }

  const toKeep = [...keepById.values()]
  const keepIds = new Set(toKeep.map((f) => f.id))
  const toTrash = eligible.filter((f) => !keepIds.has(f.id))

  return { toKeep, toTrash, ignored }
}

/**
 * Vérifie les invariants de sécurité du plan.
 * @param {RetentionPlan} plan
 * @param {{ id: string, name?: string } | null | undefined} current
 */
export function assertSafetyInvariants(plan, current) {
  if (plan == null || typeof plan !== 'object') {
    throw new Error('assertSafetyInvariants: plan manquant')
  }
  const toKeep = Array.isArray(plan.toKeep) ? plan.toKeep : []
  const toTrash = Array.isArray(plan.toTrash) ? plan.toTrash : []
  const ignored = Array.isArray(plan.ignored) ? plan.ignored : []

  const keepIds = toKeep.map((f) => f?.id)
  const trashIds = toTrash.map((f) => f?.id)
  const ignoredIds = ignored.map((f) => f?.id)

  // toKeep / toTrash : ids non vides obligatoires, unicité stricte
  assertNoDuplicateIds('toKeep', keepIds, { allowEmpty: false })
  assertNoDuplicateIds('toTrash', trashIds, { allowEmpty: false })
  // ignored : ids vides autorisés (y compris plusieurs) ; unicité seulement si non vide
  assertNoDuplicateIds('ignored', ignoredIds, { allowEmpty: true })

  const keepSet = new Set(keepIds)
  const trashSet = new Set(trashIds)
  const ignoredSet = new Set(ignoredIds)

  for (const id of trashSet) {
    if (keepSet.has(id)) {
      throw new Error(
        `assertSafetyInvariants: id présent à la fois dans toKeep et toTrash: ${id}`,
      )
    }
    if (ignoredSet.has(id)) {
      throw new Error(
        `assertSafetyInvariants: fichier ignored présent dans toTrash: ${id}`,
      )
    }
  }

  for (const id of keepSet) {
    if (typeof id === 'string' && id !== '' && ignoredSet.has(id)) {
      throw new Error(
        `assertSafetyInvariants: id présent à la fois dans toKeep et ignored: ${id}`,
      )
    }
  }

  if (
    current == null ||
    typeof current !== 'object' ||
    !isNonEmptyStringId(current.id)
  ) {
    throw new Error('assertSafetyInvariants: current.id requis')
  }

  if (!keepSet.has(current.id)) {
    throw new Error(
      `assertSafetyInvariants: fichier courant absent de toKeep: ${current.id}`,
    )
  }
  if (trashSet.has(current.id)) {
    throw new Error(
      `assertSafetyInvariants: fichier courant présent dans toTrash: ${current.id}`,
    )
  }
}

/**
 * @param {string} label
 * @param {unknown[]} ids
 * @param {{ allowEmpty?: boolean }} [options]
 */
function assertNoDuplicateIds(label, ids, options = {}) {
  const allowEmpty = options.allowEmpty === true
  const seen = new Set()
  for (const id of ids) {
    if (typeof id !== 'string') {
      throw new Error(`assertSafetyInvariants: id non-string dans ${label}`)
    }
    if (id === '') {
      if (allowEmpty) continue
      throw new Error(`assertSafetyInvariants: id vide dans ${label}`)
    }
    if (seen.has(id)) {
      throw new Error(`assertSafetyInvariants: id dupliqué dans ${label}: ${id}`)
    }
    seen.add(id)
  }
}
