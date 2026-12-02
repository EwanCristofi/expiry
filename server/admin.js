import { createSql } from './db.js'
import {
  HttpError,
  internalHttpError,
  logServerError,
  publicHttpError,
} from './httpError.js'
import { requireAuditUuid } from './securityAudit.js'

/** @typedef {'TRIAL' | 'ACTIVE' | 'SUSPENDED'} PharmacyStatus */

const STATUS_SET = new Set(['TRIAL', 'ACTIVE', 'SUSPENDED'])

/** Nombre de tentatives si PostgreSQL signale un deadlock (40P01). */
const STATUS_UPDATE_MAX_ATTEMPTS = 3

/** @type {null | (() => ReturnType<typeof createSql>)} */
let adminSqlFactoryForTests = null

/**
 * Injection du client SQL (tests uniquement). Passer `null` pour restaurer Neon.
 * @param {null | (() => ReturnType<typeof createSql>)} factory
 */
export function setAdminSqlFactoryForTests(factory) {
  adminSqlFactoryForTests = factory
}

function getSql() {
  return adminSqlFactoryForTests ? adminSqlFactoryForTests() : createSql()
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
function isDeadlockError(err) {
  const code = err?.code ?? err?.cause?.code
  if (code === '40P01') return true
  const message = String(err?.message || err?.cause?.message || '')
  return /deadlock detected/i.test(message)
}

/**
 * Normalise un statut pharmacie stocké en base (lecture / projection).
 * Les valeurs inconnues deviennent `ACTIVE` — **ne pas** utiliser pour les écritures.
 * @param {unknown} value
 * @returns {PharmacyStatus}
 */
export function normalizePharmacyStatus(value) {
  const upper = String(value || '').trim().toUpperCase()
  if (STATUS_SET.has(upper)) return /** @type {PharmacyStatus} */ (upper)
  return 'ACTIVE'
}

/**
 * FAIL-01 — Statut accepté en écriture admin uniquement.
 * Chaînes exactes `ACTIVE` | `SUSPENDED` ; aucune coercion vers `ACTIVE`.
 *
 * @param {unknown} value
 * @returns {'ACTIVE' | 'SUSPENDED'}
 */
export function parsePharmacyWriteStatus(value) {
  if (value === 'ACTIVE' || value === 'SUSPENDED') {
    return value
  }
  throw publicHttpError('Statut invalide (ACTIVE ou SUSPENDED)', 400)
}

/**
 * @param {PharmacyStatus} status
 */
export function pharmacyStatusLabel(status) {
  switch (normalizePharmacyStatus(status)) {
    case 'TRIAL':
      return 'Essai'
    case 'SUSPENDED':
      return 'Suspendu'
    default:
      return 'Actif'
  }
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function toIsoOrNull(value) {
  if (value == null || value === '') return null
  const d = new Date(/** @type {string | number | Date} */ (value))
  if (Number.isNaN(d.getTime())) return null
  return d.toISOString()
}

/**
 * Projette le JSONB `admin_dashboard_snapshot` (M019) vers le contrat API Admin.
 * Authz : uniquement Hono (`requireAuth` + `requirePlatformAdmin`).
 */
export async function getAdminDashboard() {
  const sql = getSql()
  const rows = await sql`
    SELECT public.admin_dashboard_snapshot() AS snapshot
  `
  const snapshot = rows[0]?.snapshot
  const root =
    snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)
      ? /** @type {Record<string, unknown>} */ (snapshot)
      : {}

  const kpiRaw =
    root.kpis && typeof root.kpis === 'object' && !Array.isArray(root.kpis)
      ? /** @type {Record<string, unknown>} */ (root.kpis)
      : {}
  const healthRaw =
    root.health && typeof root.health === 'object' && !Array.isArray(root.health)
      ? /** @type {Record<string, unknown>} */ (root.health)
      : {}
  const tableCountsRaw =
    healthRaw.table_counts &&
    typeof healthRaw.table_counts === 'object' &&
    !Array.isArray(healthRaw.table_counts)
      ? /** @type {Record<string, unknown>} */ (healthRaw.table_counts)
      : {}
  const pharmacyRows = Array.isArray(root.pharmacies) ? root.pharmacies : []

  return {
    kpis: {
      pharmacies_active_7d: Number(kpiRaw.pharmacies_active_7d ?? 0),
      pharmacies_total: Number(kpiRaw.pharmacies_total ?? 0),
      scans_7d: Number(kpiRaw.scans_7d ?? 0),
      active_lines: Number(kpiRaw.active_lines ?? 0),
      active_lines_avg_per_pharmacy: Number(
        kpiRaw.active_lines_avg_per_pharmacy ?? 0,
      ),
      manual_entries: Number(kpiRaw.manual_entries ?? 0),
      scans_total: Number(kpiRaw.scans_total ?? 0),
      manual_rate_pct:
        kpiRaw.manual_rate_pct == null ? null : Number(kpiRaw.manual_rate_pct),
    },
    pharmacies: pharmacyRows.map((entry) => {
      const row =
        entry && typeof entry === 'object' && !Array.isArray(entry)
          ? /** @type {Record<string, unknown>} */ (entry)
          : {}
      const status = normalizePharmacyStatus(row.status)
      return {
        id: String(row.id ?? ''),
        nom: row.nom,
        code_client: row.code_client,
        contact_email: row.contact_email ? String(row.contact_email) : null,
        status,
        status_label: pharmacyStatusLabel(status),
        created_at: toIsoOrNull(row.created_at),
        trial_ends_at: toIsoOrNull(row.trial_ends_at),
        last_activity_at: toIsoOrNull(row.last_activity_at),
        scans_7d: Number(row.scans_7d ?? 0),
        scans_30d: Number(row.scans_30d ?? 0),
        active_lines: Number(row.active_lines ?? 0),
        due_90d: Number(row.due_90d ?? 0),
      }
    }),
    health: {
      oldest_expiry_date: healthRaw.oldest_expiry_date
        ? String(healthRaw.oldest_expiry_date)
        : null,
      oldest_scan_at: toIsoOrNull(healthRaw.oldest_scan_at),
      table_counts: {
        pharmacies: Number(tableCountsRaw.pharmacies ?? 0),
        users: Number(tableCountsRaw.users ?? 0),
        zones_stockage: Number(tableCountsRaw.zones_stockage ?? 0),
        scans: Number(tableCountsRaw.scans ?? 0),
      },
    },
  }
}

/**
 * Mappe une ligne pharmacies → payload API admin.
 * @param {{
 *   id: unknown,
 *   nom: unknown,
 *   code_client: unknown,
 *   status: unknown,
 *   created_at: unknown,
 *   trial_ends_at: unknown,
 * }} row
 */
function mapPharmacyRow(row) {
  const normalized = normalizePharmacyStatus(row.status)
  return {
    id: String(row.id),
    nom: row.nom,
    code_client: row.code_client,
    status: normalized,
    status_label: pharmacyStatusLabel(normalized),
    created_at: row.created_at
      ? new Date(/** @type {string | number | Date} */ (row.created_at)).toISOString()
      : null,
    trial_ends_at: row.trial_ends_at
      ? new Date(
          /** @type {string | number | Date} */ (row.trial_ends_at),
        ).toISOString()
      : null,
  }
}

/**
 * Extrait le token `expiry:*` d’une erreur PostgreSQL DEFINER.
 * @param {unknown} err
 * @returns {string | null}
 */
function expiryToken(err) {
  const message = String(
    /** @type {{ message?: unknown, detail?: unknown }} */ (err)?.message ??
      /** @type {{ detail?: unknown }} */ (err)?.detail ??
      '',
  )
  const match = message.match(/expiry:[a-z0-9_]+/i)
  return match ? match[0].toLowerCase() : null
}

/**
 * Traduit SQLSTATE / tokens M017 `pharmacy_set_status` → HttpError métier.
 * @param {unknown} err
 * @returns {HttpError | null}
 */
function mapAdminDefinerError(err) {
  if (err instanceof HttpError) return err
  const code = String(/** @type {{ code?: unknown }} */ (err)?.code ?? '')
  const token = expiryToken(err)

  if (code === 'P0404' || token === 'expiry:not_found') {
    return publicHttpError('Pharmacie introuvable', 404)
  }
  if (code === '22023' || token === 'expiry:bad_param') {
    return publicHttpError('Paramètres invalides', 400)
  }
  return null
}

/**
 * Appel unique à `public.pharmacy_set_status` (M017 SECURITY DEFINER) :
 * lock pharmacie, UPDATE conditionnel, bump `session_version` si transition
 * réelle vers SUSPENDED, audit append — le tout atomique côté SQL.
 * Idempotence : statut déjà égal → représentation courante, sans audit ni bump.
 *
 * Projection API : champs `pharmacy_public` utiles uniquement (pas de `siret`).
 *
 * @param {string} pharmacyId
 * @param {'ACTIVE' | 'SUSPENDED'} status
 * @param {string} actorUserId
 */
async function updatePharmacyStatusAtomic(pharmacyId, status, actorUserId) {
  const sql = getSql()
  const rows = await sql`
    SELECT id, nom, code_client, status, trial_ends_at, created_at
    FROM public.pharmacy_set_status(
      ${pharmacyId}::uuid,
      ${actorUserId}::uuid,
      ${status}::text
    )
  `
  return rows[0] ?? null
}

/**
 * Bascule le statut d’une pharmacie (ACTIVE ↔ SUSPENDED).
 * Un compte en TRIAL peut aussi être activé ou suspendu.
 * Transition réelle vers SUSPENDED → révocation atomique des JWT
 * (`session_version + 1` pour tous les users de la pharmacie) via M017.
 *
 * @param {string} pharmacyId
 * @param {'ACTIVE' | 'SUSPENDED'} nextStatus
 * @param {string} actorUserId administrateur plateforme authentifié (serveur)
 */
export async function updatePharmacyStatus(pharmacyId, nextStatus, actorUserId) {
  const id = String(pharmacyId || '').trim()
  if (!id) throw publicHttpError('Identifiant pharmacie manquant', 400)
  const actor = requireAuditUuid(actorUserId, 'actor_user_id')
  // Avant toute écriture SQL : refuse TRIAL, casse différente, null, nombres, etc.
  const status = parsePharmacyWriteStatus(nextStatus)

  let lastErr
  for (let attempt = 1; attempt <= STATUS_UPDATE_MAX_ATTEMPTS; attempt += 1) {
    try {
      const row = await updatePharmacyStatusAtomic(id, status, actor)
      if (!row) throw publicHttpError('Pharmacie introuvable', 404)
      return mapPharmacyRow(row)
    } catch (err) {
      lastErr = err
      if (err instanceof HttpError) throw err
      const mapped = mapAdminDefinerError(err)
      if (mapped) throw mapped
      if (attempt < STATUS_UPDATE_MAX_ATTEMPTS && isDeadlockError(err)) {
        continue
      }
      logServerError('admin/updatePharmacyStatus', err)
      throw internalHttpError(err)
    }
  }

  logServerError('admin/updatePharmacyStatus', lastErr)
  throw internalHttpError(lastErr)
}
