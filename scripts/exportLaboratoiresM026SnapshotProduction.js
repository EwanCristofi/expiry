/**
 * Snapshot lecture seule M026/M027/M028 — Production Neon.
 *
 * Objectif : capturer avant M029 tout ce qui n’est pas reconstructible
 * depuis les catalogues (aliases manuels, refs, volumes, ACL).
 *
 * - DATABASE_URL_PRODUCTION exclusive
 * - transaction Neon HTTP `{ readOnly: true }`
 * - Écrit un rapport JSON local (aucune écriture SQL)
 *
 * Usage :
 *   DATABASE_URL_PRODUCTION='postgresql://…' \
 *     node scripts/exportLaboratoiresM026SnapshotProduction.js \
 *     [--write-report reports/laboratoires-m026-snapshot-production.json]
 */

import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { neon } from '@neondatabase/serverless'
import { withUtf8ClientEncoding } from '../server/encoding.js'
import { CliSafeError, logCliFailure } from './cliSafeError.js'
import {
  ALLOWED_PRODUCTION_DATABASE,
  ALLOWED_PRODUCTION_HOSTNAME,
  EXPECTED_SESSION_USER,
  REQUIRED_DATABASE_URL_ENV,
  assertAllowedProductionTarget,
  parseDatabaseTarget,
  requireDatabaseUrlProduction,
} from './migrateLaboratoiresDefinerProduction.js'

const SCRIPT = 'exportLaboratoiresM026SnapshotProduction'
export const DEFAULT_REPORT_PATH = path.join(
  'reports',
  'laboratoires-m026-snapshot-production.json',
)

const AUDIT_TRANSACTION_OPTIONS = Object.freeze({ readOnly: true })

/**
 * @param {{ query: Function }} sql
 */
export function buildSnapshotQueries(sql) {
  return [
    sql`
      SELECT
        current_database()::text AS database,
        session_user::text AS session_user,
        current_user::text AS current_user,
        current_setting('transaction_read_only', true) AS transaction_read_only
    `,
    sql`
      SELECT c.relname::text AS table_name
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind = 'r'
        AND c.relname IN (
          'laboratoires_ref',
          'laboratoires_aliases',
          'laboratoires_medicaments',
          'laboratoires_parapharma'
        )
      ORDER BY 1
    `,
    sql`
      SELECT
        to_regprocedure('public.admin_laboratoires_list(text,integer,integer)') IS NOT NULL AS m028_list,
        to_regprocedure('public.admin_laboratoire_get(uuid)') IS NOT NULL AS m028_get,
        to_regprocedure('public.admin_laboratoire_create(text)') IS NOT NULL AS m028_create,
        to_regprocedure('public.admin_laboratoire_alias_create(uuid,text)') IS NOT NULL AS m028_alias,
        to_regprocedure('public.admin_laboratoires_generiques_list(text,integer,integer)') IS NOT NULL AS m029_generiques,
        to_regprocedure('public.admin_laboratoire_set_generique(uuid,text)') IS NOT NULL AS m029_set
    `,
    sql`
      SELECT EXISTS (
        SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'expiry_laboratoires_owner'
      ) AS owner_role_present
    `,
    sql`
      SELECT
        (SELECT count(*)::bigint FROM public.medicaments_ref
          WHERE laboratoire IS NOT NULL AND length(btrim(laboratoire)) > 0) AS med_with_lab,
        (SELECT count(DISTINCT btrim(laboratoire))::bigint FROM public.medicaments_ref
          WHERE laboratoire IS NOT NULL AND length(btrim(laboratoire)) > 0) AS med_distinct_labs,
        (SELECT count(*)::bigint FROM public.parapharma_ref
          WHERE laboratoire IS NOT NULL AND length(btrim(laboratoire)) > 0) AS para_with_lab,
        (SELECT count(DISTINCT btrim(laboratoire))::bigint FROM public.parapharma_ref
          WHERE laboratoire IS NOT NULL AND length(btrim(laboratoire)) > 0) AS para_distinct_labs
    `,
  ]
}

/**
 * Requêtes conditionnelles — uniquement si les tables existent.
 * @param {{ query: Function }} sql
 * @param {Set<string>} present
 */
export function buildConditionalQueries(sql, present) {
  /** @type {unknown[]} */
  const queries = []
  if (present.has('laboratoires_ref')) {
    queries.push(sql`
      SELECT count(*)::bigint AS refs FROM public.laboratoires_ref
    `)
    queries.push(sql`
      SELECT
        id::text,
        nom_canonique::text AS nom_canonique,
        nom_normalise::text AS nom_normalise
      FROM public.laboratoires_ref
      ORDER BY lower(nom_canonique), id
    `)
  }
  if (present.has('laboratoires_aliases')) {
    queries.push(sql`
      SELECT count(*)::bigint AS aliases FROM public.laboratoires_aliases
    `)
    queries.push(sql`
      SELECT
        a.id::text,
        a.laboratoire_id::text,
        a.alias::text,
        a.alias_normalise::text,
        r.nom_canonique::text AS nom_canonique
      FROM public.laboratoires_aliases a
      LEFT JOIN public.laboratoires_ref r ON r.id = a.laboratoire_id
      ORDER BY lower(a.alias), a.id
    `)
  }
  if (present.has('laboratoires_medicaments')) {
    queries.push(sql`
      SELECT count(*)::bigint AS medicaments_links
      FROM public.laboratoires_medicaments
    `)
  }
  if (present.has('laboratoires_parapharma')) {
    queries.push(sql`
      SELECT count(*)::bigint AS parapharma_links
      FROM public.laboratoires_parapharma
    `)
  }
  return queries
}

/**
 * Convertit les aliases M026 en lignes CSV M029 (à fusionner avec le seed).
 * Un alias devient nom_laboratoire ; le générique = nom_canonique cible.
 * table_source reste à résoudre via catalogues (non déterministe ici).
 *
 * @param {Array<{ alias?: string, nom_canonique?: string }>} aliases
 * @returns {Array<{ nom_generique: string, nom_laboratoire: string }>}
 */
export function aliasesToGeneriquePairs(aliases) {
  /** @type {Map<string, string>} */
  const byLab = new Map()
  for (const row of aliases ?? []) {
    const nom_laboratoire = String(row.alias ?? '').trim()
    const nom_generique = String(row.nom_canonique ?? '').trim()
    if (!nom_laboratoire || !nom_generique) continue
    byLab.set(nom_laboratoire, nom_generique)
  }
  return [...byLab.entries()].map(([nom_laboratoire, nom_generique]) => ({
    nom_generique,
    nom_laboratoire,
  }))
}

/**
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   createClient?: (url: string) => { query: Function, transaction: Function },
 *   writeReportPath?: string | null,
 *   log?: (...args: unknown[]) => void,
 * }} [options]
 */
export async function runExportLaboratoiresM026SnapshotProduction(
  options = {},
) {
  const env = options.env ?? process.env
  const log = options.log ?? console.log
  const writeReportPath =
    options.writeReportPath === undefined
      ? DEFAULT_REPORT_PATH
      : options.writeReportPath

  const databaseUrl = requireDatabaseUrlProduction(env)
  const target = parseDatabaseTarget(databaseUrl)
  assertAllowedProductionTarget(target)

  log('📸 Snapshot lecture seule M026 — Production')
  log(`   Cible : host=${target.hostname} database=${target.database}`)
  log('   Mode : transaction Neon HTTP READ ONLY')

  const createClient =
    options.createClient ?? ((url) => neon(withUtf8ClientEncoding(url)))
  const sql = createClient(databaseUrl)

  let catalogResults
  try {
    catalogResults = await sql.transaction(
      buildSnapshotQueries(sql),
      AUDIT_TRANSACTION_OPTIONS,
    )
  } catch (err) {
    throw new CliSafeError(
      'Snapshot échoué — transaction catalogue lecture seule interrompue',
      { code: 'SNAPSHOT_CATALOG_FAILED', step: 'snapshot', cause: err },
    )
  }

  const identity = Array.isArray(catalogResults?.[0])
    ? catalogResults[0][0]
    : catalogResults?.[0]
  if (
    String(identity?.session_user ?? '') !== EXPECTED_SESSION_USER ||
    String(identity?.current_user ?? '') !== EXPECTED_SESSION_USER
  ) {
    throw new CliSafeError(
      `Identité refusée : session_user/current_user attendus ${EXPECTED_SESSION_USER}`,
      { code: 'SESSION_IDENTITY_MISMATCH', step: 'identity' },
    )
  }
  if (String(identity?.transaction_read_only ?? '') !== 'on') {
    throw new CliSafeError(
      'transaction_read_only ≠ on — refus de continuer le snapshot',
      { code: 'NOT_READ_ONLY', step: 'snapshot' },
    )
  }

  const presentRows = Array.isArray(catalogResults[1])
    ? catalogResults[1]
    : []
  const present = new Set(
    presentRows.map((r) => String(r.table_name ?? '')).filter(Boolean),
  )
  const functions = Array.isArray(catalogResults[2])
    ? catalogResults[2][0]
    : catalogResults[2]
  const ownerRole = Array.isArray(catalogResults[3])
    ? catalogResults[3][0]
    : catalogResults[3]
  const catalogStats = Array.isArray(catalogResults[4])
    ? catalogResults[4][0]
    : catalogResults[4]

  /** @type {Record<string, unknown>} */
  const counts = {}
  /** @type {Array<Record<string, unknown>>} */
  let refs = []
  /** @type {Array<Record<string, unknown>>} */
  let aliases = []

  const conditional = buildConditionalQueries(sql, present)
  if (conditional.length > 0) {
    let parts
    try {
      parts = await sql.transaction(conditional, AUDIT_TRANSACTION_OPTIONS)
    } catch (err) {
      throw new CliSafeError(
        'Snapshot échoué — transaction compteurs/détails lecture seule interrompue',
        { code: 'SNAPSHOT_DETAIL_FAILED', step: 'snapshot', cause: err },
      )
    }
    let i = 0
    if (present.has('laboratoires_ref')) {
      const c = Array.isArray(parts[i]) ? parts[i][0] : parts[i]
      counts.refs = Number(c?.refs ?? 0)
      i += 1
      refs = Array.isArray(parts[i]) ? parts[i] : []
      i += 1
    }
    if (present.has('laboratoires_aliases')) {
      const c = Array.isArray(parts[i]) ? parts[i][0] : parts[i]
      counts.aliases = Number(c?.aliases ?? 0)
      i += 1
      aliases = Array.isArray(parts[i]) ? parts[i] : []
      i += 1
    }
    if (present.has('laboratoires_medicaments')) {
      const c = Array.isArray(parts[i]) ? parts[i][0] : parts[i]
      counts.medicaments_links = Number(c?.medicaments_links ?? 0)
      i += 1
    }
    if (present.has('laboratoires_parapharma')) {
      const c = Array.isArray(parts[i]) ? parts[i][0] : parts[i]
      counts.parapharma_links = Number(c?.parapharma_links ?? 0)
    }
  }

  const aliasPairs = aliasesToGeneriquePairs(
    /** @type {any} */ (aliases),
  )

  const report = {
    report_version: 1,
    generated_at: new Date().toISOString(),
    mode: 'm026_snapshot_read_only_production',
    target: {
      hostname: target.hostname,
      database: target.database,
      username: target.username,
    },
    disclaimer:
      'Lecture seule. Les UUID Production ne doivent pas servir de référence pour un apply clone. Les liaisons CIP/GTIN sont reconstructibles depuis les catalogues ; les aliases manuels doivent être rejoués via CSV M029.',
    identity: {
      database: String(identity?.database ?? ''),
      session_user: String(identity?.session_user ?? ''),
      current_user: String(identity?.current_user ?? ''),
      transaction_read_only: String(identity?.transaction_read_only ?? ''),
    },
    tables_present: [...present].sort(),
    counts,
    catalog_stats: {
      med_with_lab: Number(catalogStats?.med_with_lab ?? 0),
      med_distinct_labs: Number(catalogStats?.med_distinct_labs ?? 0),
      para_with_lab: Number(catalogStats?.para_with_lab ?? 0),
      para_distinct_labs: Number(catalogStats?.para_distinct_labs ?? 0),
    },
    functions: {
      m028_list: Boolean(functions?.m028_list),
      m028_get: Boolean(functions?.m028_get),
      m028_create: Boolean(functions?.m028_create),
      m028_alias: Boolean(functions?.m028_alias),
      m029_generiques: Boolean(functions?.m029_generiques),
      m029_set: Boolean(functions?.m029_set),
    },
    owner_role_present: Boolean(ownerRole?.owner_role_present),
    refs,
    aliases,
    aliases_as_generique_pairs: aliasPairs,
    preservation_notes: {
      reconstructible_from_catalogues: [
        'laboratoires_medicaments',
        'laboratoires_parapharma',
        'laboratoires_ref rows without manual aliases (seed M029)',
      ],
      must_preserve_via_csv: [
        'laboratoires_aliases → nom_generique mappings',
        'explicit ABBVIE / 3M groups (data/laboratoires_ref_initial.csv)',
      ],
      do_not_reuse_uuids: true,
    },
  }

  log(`   Tables présentes : ${report.tables_present.join(', ') || '(aucune)'}`)
  log(`   Counts : ${JSON.stringify(counts)}`)
  log(`   Aliases manuels : ${aliasPairs.length}`)
  log(
    `   Fonctions M028 list=${report.functions.m028_list} ; M029=${report.functions.m029_generiques}`,
  )

  if (writeReportPath) {
    const out = path.resolve(writeReportPath)
    fs.mkdirSync(path.dirname(out), { recursive: true })
    fs.writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    log(`✓ Rapport écrit : ${out}`)
  }

  return { ok: true, target, report, writeReportPath }
}

async function main() {
  const args = process.argv.slice(2)
  let writeReportPath = DEFAULT_REPORT_PATH
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--write-report') {
      writeReportPath = args[i + 1] ?? DEFAULT_REPORT_PATH
      i += 1
    } else if (args[i] === '--no-report') {
      writeReportPath = null
    }
  }
  try {
    await runExportLaboratoiresM026SnapshotProduction({ writeReportPath })
  } catch (err) {
    logCliFailure(err, { script: SCRIPT })
    process.exit(1)
  }
}

const isMain =
  process.argv[1] != null &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href

if (isMain) {
  main()
}
