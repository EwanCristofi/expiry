/**
 * Test runtime M025 — Staging uniquement.
 *
 * Vérifie que expiry_runtime peut appeler public.security_audit_log_append
 * sous RLS FORCE, que l’UUID retourné est non nul/valide, puis force un abort
 * transactionnel (aucune ligne persistante).
 *
 * Usage (après validation explicite) :
 *   node scripts/testSecurityAuditAppendRuntimeStaging.js
 *
 * - Ne jamais afficher DATABASE_URL / mot de passe / secret.
 * - Refuse toute cible hors Staging exact.
 * - Ne pas exécuter de migration.
 */

import dotenv from 'dotenv'
import { neon } from '@neondatabase/serverless'
import {
  ALLOWED_STAGING_HOSTNAME,
  assertAllowedStagingTarget,
  parseDatabaseTarget,
  requireDatabaseUrl,
} from './migrateSecurityAuditAppendNoReturning.js'
import { ALLOWED_PRODUCTION_HOSTNAME } from './migrateSecurityAuditAppendNoReturningProduction.js'

const SCRIPT = 'testSecurityAuditAppendRuntimeStaging'
const ROLLBACK_SENTINEL = 'M025_RUNTIME_TEST_ROLLBACK'
const NULL_UUID_SENTINEL = 'M025_RUNTIME_TEST_NULL_UUID'
const INVALID_UUID_SENTINEL = 'M025_RUNTIME_TEST_INVALID_UUID'
const ALLOWED_STAGING_DATABASE = 'neondb'
const APPEND_ID_GUC = 'app.m025_test_append_id'

function loadEnvFiles() {
  dotenv.config({ path: '.env.local' })
  dotenv.config({ path: '.env' })
}

/**
 * @param {unknown} err
 * @returns {string}
 */
function safeErrorMessage(err) {
  const raw = String(err?.message ?? err ?? '')
  return raw
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi, '[REDACTED_URL]')
    .replace(/\b[^:\s/@]+:[^@\s/]+@[^\s'"]+/g, '[REDACTED_USERINFO_HOST]')
    .replace(/\bnpg_[A-Za-z0-9]+/g, '[REDACTED_TOKEN]')
    .slice(0, 300)
}

async function main() {
  loadEnvFiles()

  const databaseUrl = requireDatabaseUrl(process.env)
  const target = parseDatabaseTarget(databaseUrl)
  assertAllowedStagingTarget(target)

  if (
    target.hostname !== ALLOWED_STAGING_HOSTNAME ||
    target.database !== ALLOWED_STAGING_DATABASE ||
    target.hostname === ALLOWED_PRODUCTION_HOSTNAME
  ) {
    throw new Error(
      `Cible refusée : host=${target.hostname} database=${target.database} (attendu host=${ALLOWED_STAGING_HOSTNAME} database=${ALLOWED_STAGING_DATABASE}). Aucune requête SQL d’écriture n’a été envoyée.`,
    )
  }

  const sql = neon(databaseUrl)

  console.log(
    JSON.stringify({
      script: SCRIPT,
      target: {
        hostname: target.hostname,
        database: target.database,
      },
      mode: 'transaction_http_abort_after_append',
    }),
  )

  // Préflight : capacité SET ROLE via l’API catalogue officielle.
  const [canSet] = await sql`
    SELECT pg_catalog.pg_has_role(
      session_user,
      'expiry_runtime',
      'SET'
    ) AS ok
  `
  if (!canSet?.ok) {
    throw new Error(
      'SET ROLE expiry_runtime impossible pour session_user (pg_has_role SET = false) — arrêt',
    )
  }

  // Lire les identifiants avant tout changement de rôle.
  const [pharmacy] = await sql`
    SELECT id::text AS id FROM public.pharmacies LIMIT 1
  `
  if (!pharmacy?.id) {
    throw new Error('Aucune pharmacie disponible — arrêt')
  }
  const [actor] = await sql`
    SELECT id::text AS id FROM public.users LIMIT 1
  `
  const actorId = actor?.id ?? null

  console.log(
    JSON.stringify({
      script: SCRIPT,
      preflight: 'ok',
      pharmacyIdPresent: true,
      actorIdPresent: actorId != null,
    }),
  )

  try {
    // 1) SET ROLE  2) append → GUC transaction-local  3) valider UUID puis sentinel.
    // Le succès exige M025_RUNTIME_TEST_ROLLBACK (UUID non nul déjà vérifié en SQL).
    await sql.transaction([
      sql.query('SET LOCAL ROLE expiry_runtime'),
      sql`
        SELECT pg_catalog.set_config(
          ${APPEND_ID_GUC},
          public.security_audit_log_append(
            ${pharmacy.id}::uuid,
            ${actorId}::uuid,
            ${'team_member_updated'},
            ${actorId}::uuid,
            ${'success'},
            ${JSON.stringify({ changed_fields: ['nom'] })}::jsonb
          )::text,
          true
        )
      `,
      sql.query(`
DO $m025_runtime_check$
DECLARE
  v_raw text;
  v_id uuid;
BEGIN
  v_raw := pg_catalog.current_setting('${APPEND_ID_GUC}', true);
  IF v_raw IS NULL OR btrim(v_raw) = '' THEN
    RAISE EXCEPTION '${NULL_UUID_SENTINEL}';
  END IF;
  BEGIN
    v_id := v_raw::uuid;
  EXCEPTION
    WHEN invalid_text_representation THEN
      RAISE EXCEPTION '${INVALID_UUID_SENTINEL}';
  END;
  IF v_id IS NULL THEN
    RAISE EXCEPTION '${NULL_UUID_SENTINEL}';
  END IF;
  RAISE EXCEPTION '${ROLLBACK_SENTINEL}';
END;
$m025_runtime_check$;
`),
    ])
    throw new Error('ÉCHEC SÛRETÉ : transaction commitée sans abort')
  } catch (err) {
    const msg = safeErrorMessage(err)
    if (msg.includes(NULL_UUID_SENTINEL) || msg.includes(INVALID_UUID_SENTINEL)) {
      console.error(
        JSON.stringify({
          script: SCRIPT,
          ok: false,
          phase: 'uuid_check',
          error: msg,
        }),
      )
      process.exitCode = 1
      return
    }
    if (!msg.includes(ROLLBACK_SENTINEL)) {
      console.error(
        JSON.stringify({
          script: SCRIPT,
          ok: false,
          phase: 'append_or_setup',
          error: msg,
        }),
      )
      process.exitCode = 1
      return
    }

    console.log(
      JSON.stringify({
        script: SCRIPT,
        ok: true,
        proved:
          'expiry_runtime EXECUTE + append DEFINER sous RLS FORCE ; UUID non nul vérifié avant rollback',
        persisted: false,
        reason: 'abort volontaire après UUID valide',
      }),
    )
  }
}

main().catch((err) => {
  console.error(
    JSON.stringify({
      script: SCRIPT,
      ok: false,
      phase: 'fatal',
      error: safeErrorMessage(err),
    }),
  )
  process.exitCode = 1
})
