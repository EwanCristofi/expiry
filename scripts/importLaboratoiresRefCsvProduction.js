/**
 * Import CSV initial → laboratoires_ref (M029) — Production UNIQUEMENT.
 *
 * Colonnes : nom_generique, nom_laboratoire, table_source
 * Dry-run par défaut ; --apply écrit.
 *
 * - DATABASE_URL_PRODUCTION exclusive
 * - CONFIRM=LABORATOIRES_REF_CSV_PRODUCTION (apply uniquement)
 * - Pas de dotenv
 */

import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { neon } from '@neondatabase/serverless'
import { decodeImportBuffer } from '../server/encoding.js'
import { CliSafeError, logCliFailure } from './cliSafeError.js'
import {
  buildUpsertLaboratoireRefSql,
  parseCsvRows,
  parseLaboratoiresRefCsv,
} from './importLaboratoiresRefCsv.js'
import {
  ALLOWED_PRODUCTION_DATABASE,
  ALLOWED_PRODUCTION_HOSTNAME,
  EXPECTED_SESSION_USER,
  FORBIDDEN_CLONE_HOSTNAME,
  REQUIRED_DATABASE_URL_ENV,
  assertAllowedProductionTarget,
  parseDatabaseTarget,
  requireDatabaseUrlProduction,
} from './migrateLaboratoiresDefinerProduction.js'

const SCRIPT = 'importLaboratoiresRefCsvProduction'
export const CONFIRM_VALUE = 'LABORATOIRES_REF_CSV_PRODUCTION'
export const REQUIRED_CONFIRM_ENV = 'CONFIRM'
export {
  ALLOWED_PRODUCTION_DATABASE,
  ALLOWED_PRODUCTION_HOSTNAME,
  EXPECTED_SESSION_USER,
  FORBIDDEN_CLONE_HOSTNAME,
  REQUIRED_DATABASE_URL_ENV,
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 */
export function requireImportConfirm(env = process.env) {
  if (env[REQUIRED_CONFIRM_ENV] !== CONFIRM_VALUE) {
    throw new CliSafeError(
      `Confirmation refusée : ${REQUIRED_CONFIRM_ENV}=${CONFIRM_VALUE}`,
      { code: 'CONFIRM_REQUIRED', step: 'confirm' },
    )
  }
}

/**
 * @param {{
 *   csvPath: string,
 *   apply?: boolean,
 *   env?: NodeJS.ProcessEnv,
 *   createClient?: (url: string) => { query: Function, transaction: Function },
 *   readFile?: (p: string) => Buffer,
 *   log?: (...args: unknown[]) => void,
 * }} options
 */
export async function runImportLaboratoiresRefCsvProduction(options) {
  const env = options.env ?? process.env
  const log = options.log ?? console.log
  const apply = options.apply === true
  const readFile = options.readFile ?? ((p) => fs.readFileSync(p))

  const databaseUrl = requireDatabaseUrlProduction(env)
  const target = parseDatabaseTarget(databaseUrl)
  assertAllowedProductionTarget(target)

  const buf = readFile(options.csvPath)
  const text = decodeImportBuffer(buf)
  const { records, rejected } = parseLaboratoiresRefCsv(parseCsvRows(text))

  log(
    `⏳ Import laboratoires_ref CSV Production — ${apply ? 'APPLY' : 'dry-run'}`,
  )
  log(
    `   Cible : host=${target.hostname} database=${target.database} user=${target.username}`,
  )
  log(`   Lignes valides : ${records.length} ; rejetées : ${rejected.length}`)
  if (rejected.length > 0) {
    for (const row of rejected.slice(0, 20)) {
      log(`   · rejet L${row.line}: ${row.reason}`)
    }
  }

  if (!apply) {
    return {
      ok: true,
      apply: false,
      target,
      records,
      rejected,
      upserted: 0,
    }
  }

  requireImportConfirm(env)
  const createClient = options.createClient ?? ((url) => neon(url))
  const sql = createClient(databaseUrl)
  const queries = records.map((row) => {
    const built = buildUpsertLaboratoireRefSql(row)
    return sql.query(built.text, built.params)
  })

  if (queries.length > 0) {
    await sql.transaction(queries)
  }

  log(`✓ ${records.length} upsert(s)`)
  return {
    ok: true,
    apply: true,
    target,
    records,
    rejected,
    upserted: records.length,
  }
}

async function main() {
  const args = process.argv.slice(2)
  const apply = args.includes('--apply')
  const csvArg = args.find((a) => !a.startsWith('--'))
  if (!csvArg) {
    throw new CliSafeError(
      'Usage : node scripts/importLaboratoiresRefCsvProduction.js <file.csv> [--apply]',
      { code: 'USAGE', step: 'args' },
    )
  }
  const csvPath = path.resolve(csvArg)
  try {
    await runImportLaboratoiresRefCsvProduction({ csvPath, apply })
  } catch (err) {
    logCliFailure(err, { script: SCRIPT })
    process.exit(1)
  }
}

const isMain =
  process.argv[1] != null &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href

if (isMain) {
  main().catch((err) => {
    logCliFailure(err, { script: SCRIPT })
    process.exit(1)
  })
}
