/**
 * M029 — Simplification laboratoires_ref — Production Neon UNIQUEMENT.
 *
 * - Variable exclusive : DATABASE_URL_PRODUCTION (jamais DATABASE_URL / CLONE / VITE_*)
 * - Confirmation : CONFIRM=LABORATOIRES_REF_SIMPLE_PRODUCTION
 * - SQL exclusif : sql/029_laboratoires_ref_simple.sql
 * - Une transaction HTTP : garde d’identité + instructions M029
 * - Pas de dotenv : l’URL doit être exportée explicitement
 *
 * Ne pas exécuter sans demande explicite. Aucune écriture depuis ce dépôt
 * tant que CONFIRM n’est pas fourni.
 */

import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { neon } from '@neondatabase/serverless'
import { CliSafeError, logCliFailure } from './cliSafeError.js'
import {
  ALLOWED_PRODUCTION_DATABASE,
  ALLOWED_PRODUCTION_HOSTNAME,
  EXPECTED_SESSION_USER,
  FORBIDDEN_CLONE_HOSTNAME,
  IDENTITY_GUARD_SQL,
  REQUIRED_DATABASE_URL_ENV,
  assertAllowedProductionTarget,
  buildGuardedMigrationQueries,
  parseDatabaseTarget,
  requireDatabaseUrlProduction,
  splitSqlStatements,
} from './migrateLaboratoiresDefinerProduction.js'

export const CONFIRM_VALUE = 'LABORATOIRES_REF_SIMPLE_PRODUCTION'
export const REQUIRED_CONFIRM_ENV = 'CONFIRM'
export {
  ALLOWED_PRODUCTION_DATABASE,
  ALLOWED_PRODUCTION_HOSTNAME,
  EXPECTED_SESSION_USER,
  FORBIDDEN_CLONE_HOSTNAME,
  IDENTITY_GUARD_SQL,
  REQUIRED_DATABASE_URL_ENV,
  assertAllowedProductionTarget,
  parseDatabaseTarget,
  requireDatabaseUrlProduction,
  splitSqlStatements,
}

const SCRIPT = 'migrateLaboratoiresRefSimpleProduction'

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
      `Confirmation refusée : définissez ${REQUIRED_CONFIRM_ENV}=${CONFIRM_VALUE} pour exécuter cette migration Production. Aucune requête SQL n’a été envoyée.`,
      { code: 'CONFIRM_REQUIRED', step: 'confirm' },
    )
  }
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
export async function runLaboratoiresRefSimpleProductionMigration(
  options = {},
) {
  const env = options.env ?? process.env
  const log = options.log ?? console.log
  const sqlFile = options.sqlFile ?? DEFAULT_SQL_FILE
  const readSqlFile = options.readSqlFile ?? ((p) => fs.readFileSync(p, 'utf8'))

  const databaseUrl = requireDatabaseUrlProduction(env)
  const target = parseDatabaseTarget(databaseUrl)
  assertAllowedProductionTarget(target)
  requireMigrationConfirm(env)

  const resolvedSql = path.resolve(sqlFile)
  const allowedSql = path.resolve(DEFAULT_SQL_FILE)
  if (resolvedSql !== allowedSql) {
    throw new CliSafeError(
      `Fichier SQL refusé : ce runner Production n’exécute que ${allowedSql} (reçu ${resolvedSql}). Aucune requête SQL n’a été envoyée.`,
      { code: 'SQL_FILE_NOT_ALLOWED', step: 'sql-file' },
    )
  }

  log('⏳ Migration M029 laboratoires_ref_simple — Production')
  log(
    `   Cible : host=${target.hostname} database=${target.database} user=${target.username}`,
  )
  log(
    '   Action : drop aliases/liaisons M026 ; recreer laboratoires_ref ; seed catalogues ; DEFINER admin M029',
  )
  log(
    '   Impact : pas de modification medicaments_ref / parapharma_ref / scans',
  )
  log(
    '   Non-rejeu : après succès, un second run échoue (fonctions M029 déjà présentes)',
  )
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
  const queries = buildGuardedMigrationQueries(sql, statements)
  log(
    `✓ Garde d’identité SQL (${EXPECTED_SESSION_USER}/${EXPECTED_SESSION_USER}/${ALLOWED_PRODUCTION_DATABASE}) prependée au lot M029`,
  )

  try {
    await sql.transaction(queries)
  } catch (err) {
    if (err instanceof CliSafeError) throw err
    const causeMsg = String(/** @type {any} */ (err)?.message ?? '')
    if (/SESSION_IDENTITY_MISMATCH/i.test(causeMsg)) {
      throw new CliSafeError(
        'Identité session refusée — transaction annulée, Migration M029 non appliquée.',
        {
          code: 'SESSION_IDENTITY_MISMATCH',
          step: 'identity',
          cause: err,
        },
      )
    }
    throw new CliSafeError(
      'Migration Production échouée (transaction annulée si supportée par Neon HTTP)',
      {
        code: 'MIGRATION_TRANSACTION_FAILED',
        step: 'transaction',
        cause: err,
      },
    )
  }

  log(
    `✓ ${statements.length} instruction(s) M029 exécutée(s) (1 transaction HTTP avec garde)`,
  )
  log('✅ Migration M029 Production terminée')
  return { ok: true, target, statementCount: statements.length }
}

async function main() {
  try {
    await runLaboratoiresRefSimpleProductionMigration()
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
