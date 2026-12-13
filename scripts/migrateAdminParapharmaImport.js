/**
 * M030 — DEFINER import admin parapharmacie.
 * Ne pas exécuter sans demande explicite. Aucune écriture depuis le développement.
 *
 * CONFIRM=ADMIN_PARAPHARMA_IMPORT
 * DATABASE_URL (owner migrator) — hors scope de cet agent.
 */

import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { neon } from '@neondatabase/serverless'
import dotenv from 'dotenv'
import { CliSafeError, logCliFailure } from './cliSafeError.js'
import { splitSqlStatements } from './migrateLaboratoiresDefiner.js'

export const CONFIRM_VALUE = 'ADMIN_PARAPHARMA_IMPORT'
export const REQUIRED_CONFIRM_ENV = 'CONFIRM'

const SCRIPT = 'migrateAdminParapharmaImport'
const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const DEFAULT_SQL_FILE = path.join(
  __dirname,
  '..',
  'sql',
  '030_admin_parapharma_import.sql',
)

/**
 * @param {NodeJS.ProcessEnv} [env]
 */
export function requireMigrationConfirm(env = process.env) {
  if (env[REQUIRED_CONFIRM_ENV] !== CONFIRM_VALUE) {
    throw new CliSafeError(
      `Confirmation refusée : ${REQUIRED_CONFIRM_ENV}=${CONFIRM_VALUE}`,
      { code: 'CONFIRM_REQUIRED', step: 'confirm' },
    )
  }
}

/**
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   sqlFile?: string,
 *   createClient?: (url: string) => { query: Function, transaction: Function },
 *   log?: (...args: unknown[]) => void,
 * }} [options]
 */
export async function runAdminParapharmaImportMigration(options = {}) {
  const env = options.env ?? process.env
  const log = options.log ?? console.log
  const sqlFile = options.sqlFile ?? DEFAULT_SQL_FILE

  requireMigrationConfirm(env)

  const databaseUrl = String(env.DATABASE_URL ?? '').trim()
  if (!databaseUrl) {
    throw new CliSafeError('DATABASE_URL manquante', {
      code: 'MISSING_DATABASE_URL',
      step: 'config',
    })
  }

  const raw = fs.readFileSync(sqlFile, 'utf8')
  const statements = splitSqlStatements(raw)
  if (statements.length === 0) {
    throw new CliSafeError('SQL vide', { code: 'EMPTY_SQL', step: 'sql-file' })
  }

  log('⏳ Migration M030 admin parapharma import DEFINER')
  const createClient = options.createClient ?? ((url) => neon(url))
  const sql = createClient(databaseUrl)
  await sql.transaction(statements.map((s) => sql.query(s)))
  log('✅ M030 terminée')
  return { ok: true, statementCount: statements.length }
}

function loadEnvFiles() {
  dotenv.config({ path: '.env.local' })
  dotenv.config({ path: '.env' })
}

async function main() {
  loadEnvFiles()
  try {
    await runAdminParapharmaImportMigration()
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
