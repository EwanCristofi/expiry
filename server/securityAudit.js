/**
 * F-09 — Journal d’audit persistant (Neon `security_audit_logs`).
 *
 * Atomicité : les modules métier intègrent l’INSERT d’audit dans la même
 * instruction SQL (CTE) que la mutation, compatible Neon HTTP
 * (transactions non-interactives / statement atomique).
 *
 * Jamais de PII / secrets dans `metadata` : liste blanche stricte.
 */

import { createSql } from './db.js'
import { publicHttpError } from './httpError.js'

/** @typedef {(
 *   'team_member_created' |
 *   'team_member_updated' |
 *   'team_member_role_changed' |
 *   'team_member_password_changed' |
 *   'team_member_activated' |
 *   'team_member_deactivated' |
 *   'team_member_deleted' |
 *   'pharmacy_suspended' |
 *   'pharmacy_reactivated' |
 *   'password_reset_completed'
 * )} SecurityAuditAction */

/** @typedef {'success' | 'failure'} SecurityAuditResult */

export const SECURITY_AUDIT_ACTIONS = Object.freeze([
  'team_member_created',
  'team_member_updated',
  'team_member_role_changed',
  'team_member_password_changed',
  'team_member_activated',
  'team_member_deactivated',
  'team_member_deleted',
  'pharmacy_suspended',
  'pharmacy_reactivated',
  'password_reset_completed',
])

const ACTION_SET = new Set(SECURITY_AUDIT_ACTIONS)

export const SECURITY_AUDIT_RESULTS = Object.freeze(['success', 'failure'])

const RESULT_SET = new Set(SECURITY_AUDIT_RESULTS)

/** Clés metadata autorisées. */
export const SECURITY_AUDIT_METADATA_KEYS = Object.freeze([
  'changed_fields',
  'role',
])

/** Valeurs autorisées pour `changed_fields`. */
export const SECURITY_AUDIT_CHANGED_FIELDS = Object.freeze([
  'nom',
  'role',
  'password',
  'is_active',
])

const CHANGED_FIELD_SET = new Set(SECURITY_AUDIT_CHANGED_FIELDS)

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {string}
 */
export function requireAuditUuid(value, label) {
  const id = String(value ?? '').trim()
  if (!UUID_RE.test(id)) {
    throw publicHttpError(`${label} invalide`, 400)
  }
  return id.toLowerCase()
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {string | null}
 */
export function optionalAuditUuid(value, label) {
  if (value == null || value === '') return null
  return requireAuditUuid(value, label)
}

/**
 * @param {unknown} action
 * @returns {SecurityAuditAction}
 */
export function requireSecurityAuditAction(action) {
  const value = String(action ?? '').trim()
  if (!ACTION_SET.has(value)) {
    throw publicHttpError('Action d’audit non autorisée', 400)
  }
  return /** @type {SecurityAuditAction} */ (value)
}

/**
 * @param {unknown} result
 * @returns {SecurityAuditResult}
 */
export function requireSecurityAuditResult(result) {
  const value = String(result ?? '').trim()
  if (!RESULT_SET.has(value)) {
    throw publicHttpError('Résultat d’audit non autorisé', 400)
  }
  return /** @type {SecurityAuditResult} */ (value)
}

/**
 * Liste blanche metadata — refuse toute clé / valeur hors contrat.
 * @param {unknown} raw
 * @returns {Record<string, unknown>}
 */
export function sanitizeSecurityAuditMetadata(raw) {
  if (raw == null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw publicHttpError('Métadonnées d’audit invalides', 400)
  }

  /** @type {Record<string, unknown>} */
  const out = {}
  for (const [key, value] of Object.entries(
    /** @type {Record<string, unknown>} */ (raw),
  )) {
    if (!SECURITY_AUDIT_METADATA_KEYS.includes(/** @type {typeof SECURITY_AUDIT_METADATA_KEYS[number]} */ (key))) {
      throw publicHttpError('Métadonnées d’audit non autorisées', 400)
    }

    if (key === 'changed_fields') {
      if (!Array.isArray(value)) {
        throw publicHttpError('Métadonnées d’audit invalides', 400)
      }
      /** @type {string[]} */
      const fields = []
      for (const item of value) {
        const field = String(item ?? '').trim()
        if (!CHANGED_FIELD_SET.has(field)) {
          throw publicHttpError('Métadonnées d’audit non autorisées', 400)
        }
        if (!fields.includes(field)) fields.push(field)
      }
      out.changed_fields = fields
      continue
    }

    if (key === 'role') {
      const role = String(value ?? '')
        .trim()
        .toLowerCase()
      if (role !== 'admin' && role !== 'staff') {
        throw publicHttpError('Métadonnées d’audit non autorisées', 400)
      }
      out.role = role
      continue
    }
  }

  return out
}

/**
 * @typedef {{
 *   pharmacyId: string | null,
 *   actorUserId: string | null,
 *   action: SecurityAuditAction,
 *   targetUserId: string | null,
 *   result: SecurityAuditResult,
 *   metadataJson: string,
 * }} PreparedSecurityAuditEvent
 */

/**
 * Valide et normalise un événement avant insertion SQL.
 *
 * @param {{
 *   pharmacyId?: unknown,
 *   actorUserId?: unknown,
 *   action: unknown,
 *   targetUserId?: unknown,
 *   result?: unknown,
 *   metadata?: unknown,
 * }} input
 * @returns {PreparedSecurityAuditEvent}
 */
export function prepareSecurityAuditEvent(input) {
  const action = requireSecurityAuditAction(input?.action)
  const result = requireSecurityAuditResult(input?.result ?? 'success')
  const pharmacyId = optionalAuditUuid(input?.pharmacyId, 'pharmacy_id')
  const actorUserId = optionalAuditUuid(input?.actorUserId, 'actor_user_id')
  const targetUserId = optionalAuditUuid(input?.targetUserId, 'target_user_id')
  const metadata = sanitizeSecurityAuditMetadata(input?.metadata)
  return {
    pharmacyId,
    actorUserId,
    action,
    targetUserId,
    result,
    metadataJson: JSON.stringify(metadata),
  }
}

/** @type {null | (() => ReturnType<typeof createSql>)} */
let auditSqlFactoryForTests = null

/**
 * Injection SQL (tests uniquement).
 * @param {null | (() => ReturnType<typeof createSql>)} factory
 */
export function setSecurityAuditSqlFactoryForTests(factory) {
  auditSqlFactoryForTests = factory
}

function getAuditSql() {
  return auditSqlFactoryForTests ? auditSqlFactoryForTests() : createSql()
}

/**
 * Insertion autonome (hors CTE métier). Préférer les CTE atomiques
 * dans team/admin/auth lorsque la mutation et l’audit doivent coexister.
 *
 * @param {{
 *   pharmacyId?: unknown,
 *   actorUserId?: unknown,
 *   action: unknown,
 *   targetUserId?: unknown,
 *   result?: unknown,
 *   metadata?: unknown,
 * }} input
 */
export async function logSecurityAuditEvent(input) {
  const event = prepareSecurityAuditEvent(input)
  const sql = getAuditSql()
  await sql`
    INSERT INTO security_audit_logs (
      pharmacy_id,
      actor_user_id,
      action,
      target_user_id,
      result,
      metadata
    ) VALUES (
      ${event.pharmacyId}::uuid,
      ${event.actorUserId}::uuid,
      ${event.action},
      ${event.targetUserId}::uuid,
      ${event.result},
      ${event.metadataJson}::jsonb
    )
  `
  return event
}
