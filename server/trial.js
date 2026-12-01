import { createSql } from './db.js'

/** @type {null | (() => ReturnType<typeof createSql>)} */
let trialSqlFactoryForTests = null

/**
 * Injection SQL trial (tests uniquement). Passer `null` pour restaurer Neon.
 * @param {null | (() => ReturnType<typeof createSql>)} factory
 */
export function setTrialSqlFactoryForTests(factory) {
  trialSqlFactoryForTests = factory
}

function getTrialSql() {
  return trialSqlFactoryForTests ? trialSqlFactoryForTests() : createSql()
}

/**
 * @param {string} pharmacyId
 * @returns {Promise<{
 *   id: string,
 *   status: string,
 *   trial_ends_at: string | null,
 *   trialExpired: boolean,
 *   suspended: boolean,
 *   accessBlocked: boolean,
 * } | null>}
 */
async function defaultGetPharmacyTrial(pharmacyId) {
  // M017 : public.trial_get_pharmacy — lecture pharmacies via SECURITY DEFINER.
  const sql = getTrialSql()
  const rows = await sql`
    SELECT id, status, trial_ends_at
    FROM public.trial_get_pharmacy(${pharmacyId}::uuid)
  `
  const row = rows[0]
  if (!row) return null

  const status = String(row.status || '')
  const trialEndsAt = row.trial_ends_at
    ? new Date(row.trial_ends_at).toISOString()
    : null
  const trialExpired =
    status === 'TRIAL' &&
    Boolean(trialEndsAt) &&
    new Date(trialEndsAt).getTime() <= Date.now()
  const suspended = status === 'SUSPENDED'

  return {
    id: String(row.id),
    status,
    trial_ends_at: trialEndsAt,
    trialExpired,
    suspended,
    accessBlocked: suspended || trialExpired,
  }
}

/** @type {null | typeof defaultGetPharmacyTrial} */
let pharmacyTrialFinderOverride = null

/**
 * Injection trial (tests uniquement). Passer `null` pour restaurer Neon.
 * @param {null | typeof defaultGetPharmacyTrial} fn
 */
export function setPharmacyTrialFinderForTests(fn) {
  pharmacyTrialFinderOverride = fn
}

/**
 * @param {string} pharmacyId
 * @returns {Promise<{
 *   id: string,
 *   status: string,
 *   trial_ends_at: string | null,
 *   trialExpired: boolean,
 *   suspended: boolean,
 *   accessBlocked: boolean,
 * } | null>}
 */
export async function getPharmacyTrial(pharmacyId) {
  const finder = pharmacyTrialFinderOverride ?? defaultGetPharmacyTrial
  return finder(pharmacyId)
}

/**
 * Jours restants d’essai (0 si expiré / absent).
 * @param {string | null | undefined} trialEndsAt
 */
export function remainingTrialDays(trialEndsAt) {
  if (!trialEndsAt) return 0
  const ms = new Date(trialEndsAt).getTime() - Date.now()
  if (!Number.isFinite(ms)) return 0
  return Math.max(0, Math.ceil(ms / (24 * 60 * 60 * 1000)))
}
