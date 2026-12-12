/**
 * M029 — Simplification laboratoires_ref — CLONE Neon test_labo UNIQUEMENT.
 *
 * - Variable exclusive : DATABASE_URL_CLONE
 * - Confirmation : CONFIRM=LABORATOIRES_REF_SIMPLE
 * - Transaction unique obligatoire (SET LOCAL ROLE + CREATE temporaire)
 * - Refuse Production
 *
 * Ne pas exécuter depuis ce dépôt sans demande explicite.
 */

import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { neon } from '@neondatabase/serverless'
import dotenv from 'dotenv'
import { CliSafeError, logCliFailure } from './cliSafeError.js'
import {
  ALLOWED_CLONE_DATABASE,
  ALLOWED_CLONE_HOSTNAME,
  FORBIDDEN_PRODUCTION_HOSTNAME,
  assertAllowedCloneTarget,
  parseDatabaseTarget,
  requireDatabaseUrlClone,
  splitSqlStatements,
} from './migrateLaboratoiresDefiner.js'

export const CONFIRM_VALUE = 'LABORATOIRES_REF_SIMPLE'
export const REQUIRED_CONFIRM_ENV = 'CONFIRM'
export const REQUIRED_DATABASE_URL_ENV = 'DATABASE_URL_CLONE'
export {
  ALLOWED_CLONE_DATABASE,
  ALLOWED_CLONE_HOSTNAME,
  FORBIDDEN_PRODUCTION_HOSTNAME,
  assertAllowedCloneTarget,
  parseDatabaseTarget,
  requireDatabaseUrlClone,
  splitSqlStatements,
}

const SCRIPT = 'migrateLaboratoiresRefSimple'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const DEFAULT_SQL_FILE = path.join(
  __dirname,
  '..',
  'sql',
  '029_laboratoires_ref_simple.sql',
)

/**
 * @param {NodeJS.ProcessEnv} [env]
 */
export function requireMigrationConfirm(env = process.env) {
  const value = env[REQUIRED_CONFIRM_ENV]
  if (value !== CONFIRM_VALUE) {
    throw new CliSafeError(
      `Confirmation refusée : définissez ${REQUIRED_CONFIRM_ENV}=${CONFIRM_VALUE} pour exécuter cette migration. Aucune requête SQL n’a été envoyée.`,
      { code: 'CONFIRM_REQUIRED', step: 'confirm' },
    )
  }
}

/**
 * @param {string} raw
 * @param {string} name
 */
export function extractFunctionSql(raw, name) {
  const re = new RegExp(
    String.raw`CREATE FUNCTION public\.${name}\s*\([\s\S]*?\$body\$;`,
    'm',
  )
  const match = String(raw ?? '').match(re)
  return match ? match[0] : null
}

/**
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   sqlFile?: string,
 *   readSqlFile?: (filePath: string) => string,
 *   createClient?: (databaseUrl: string) => { query: Function, transaction: Function },
 *   log?: (...args: unknown[]) => void,
 * }} [options]
 */
export async function runLaboratoiresRefSimpleMigration(options = {}) {
  const env = options.env ?? process.env
  const log = options.log ?? console.log
  const sqlFile = options.sqlFile ?? DEFAULT_SQL_FILE
  const readSqlFile = options.readSqlFile ?? ((p) => fs.readFileSync(p, 'utf8'))

  const databaseUrl = requireDatabaseUrlClone(env)
  const target = parseDatabaseTarget(databaseUrl)
  assertAllowedCloneTarget(target)

  log('⏳ Migration M029 laboratoires_ref_simple — CLONE test_labo')
  log(`   Cible : host=${target.hostname} database=${target.database}`)
  log(
    '   Action : drop aliases/liaisons M026 ; recreer laboratoires_ref ; seed catalogues ; DEFINER admin',
  )
  log('   Impact : pas de modification medicaments_ref / parapharma_ref / scans')
  log(
    '   Non-rejeu : après succès, un second run échoue (fonctions M029 déjà présentes)',
  )

  requireMigrationConfirm(env)
  log(`✓ Confirmation ${REQUIRED_CONFIRM_ENV}=${CONFIRM_VALUE} acceptée`)

  const raw = readSqlFile(sqlFile)
  const statements = splitSqlStatements(raw)
  if (statements.length === 0) {
    throw new CliSafeError(
      'Fichier SQL de migration vide ou sans instruction exécutable',
      { code: 'EMPTY_SQL', step: 'sql-file' },
    )
  }

  const createClient = options.createClient ?? ((url) => neon(url))
  const sql = createClient(databaseUrl)

  try {
    await sql.transaction(statements.map((statement) => sql.query(statement)))
  } catch (err) {
    throw new CliSafeError(
      'Migration échouée (transaction annulée si supportée par Neon HTTP)',
      {
        code: 'MIGRATION_TRANSACTION_FAILED',
        step: 'transaction',
        cause: err,
      },
    )
  }

  log(`✓ ${statements.length} instruction(s) exécutée(s)`)
  log('✅ Migration M029 CLONE test_labo terminée')
  return { ok: true, target, statementCount: statements.length }
}

function loadEnvFiles() {
  dotenv.config({ path: '.env.local' })
  dotenv.config({ path: '.env' })
}

async function main() {
  loadEnvFiles()
  try {
    await runLaboratoiresRefSimpleMigration()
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
