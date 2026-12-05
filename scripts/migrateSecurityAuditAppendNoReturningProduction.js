import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { neon } from '@neondatabase/serverless'
import dotenv from 'dotenv'
import { CliSafeError, logCliFailure } from './cliSafeError.js'

export const CONFIRM_VALUE = 'SECURITY_AUDIT_APPEND_NO_RETURNING_PRODUCTION'
export const REQUIRED_CONFIRM_ENV = 'CONFIRM'
/** Hôte Neon Production autorisé — comparaison exacte uniquement (pas de suffixe / sous-chaîne). */
export const ALLOWED_PRODUCTION_HOSTNAME =
  'ep-crimson-unit-b9zox3wx-pooler.c-7.eu-central-1.aws.neon.tech'
/** Base Neon Production autorisée — comparaison exacte. */
export const ALLOWED_PRODUCTION_DATABASE = 'neondb'
const SCRIPT = 'migrateSecurityAuditAppendNoReturningProduction'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
/** Réutilise exactement le SQL M025 existant (pas de copie). */
export const DEFAULT_SQL_FILE = path.join(
  __dirname,
  '..',
  'sql',
  '025_security_audit_append_no_returning.sql',
)

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function requireDatabaseUrl(env = process.env) {
  const raw = env.DATABASE_URL
  if (raw == null || String(raw).trim() === '') {
    throw new CliSafeError(
      'DATABASE_URL manquante. Définissez-la (jamais via une variable VITE_*).',
      { code: 'MISSING_DATABASE_URL', step: 'config' },
    )
  }
  return String(raw).trim()
}

/**
 * @param {string} databaseUrl
 * @returns {{ hostname: string, database: string }}
 */
export function parseDatabaseTarget(databaseUrl) {
  let parsed
  try {
    parsed = new URL(String(databaseUrl ?? '').trim())
  } catch {
    throw new CliSafeError(
      'DATABASE_URL malformée : URL PostgreSQL absolue attendue (postgresql://…).',
      { code: 'INVALID_DATABASE_URL', step: 'config' },
    )
  }

  const protocol = parsed.protocol.toLowerCase()
  if (protocol !== 'postgres:' && protocol !== 'postgresql:') {
    throw new CliSafeError(
      'DATABASE_URL malformée : protocole postgres/postgresql attendu.',
      { code: 'INVALID_DATABASE_URL', step: 'config' },
    )
  }

  const hostname = String(parsed.hostname || '').trim()
  const database = String(parsed.pathname || '')
    .replace(/^\//, '')
    .split('/')[0]
    .trim()

  if (!hostname || !database) {
    throw new CliSafeError(
      'DATABASE_URL malformée : hostname et nom de base obligatoires.',
      { code: 'INVALID_DATABASE_URL', step: 'config' },
    )
  }

  return { hostname, database }
}

/**
 * Refuse toute cible dont l'hôte OU la base n'est pas exactement la Production Neon autorisée.
 * Aucun contournement par variable d'environnement.
 *
 * @param {{ hostname: string, database: string }} target
 */
export function assertAllowedProductionTarget(target) {
  const hostname = String(target?.hostname ?? '')
  const database = String(target?.database ?? '')
  if (
    hostname !== ALLOWED_PRODUCTION_HOSTNAME ||
    database !== ALLOWED_PRODUCTION_DATABASE
  ) {
    throw new CliSafeError(
      `Cible refusée : host=${hostname} database=${database} n’est pas le Neon Production autorisé (attendu host=${ALLOWED_PRODUCTION_HOSTNAME} database=${ALLOWED_PRODUCTION_DATABASE}). Aucune requête SQL n’a été envoyée.`,
      { code: 'TARGET_NOT_ALLOWED', step: 'target' },
    )
  }
}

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
 * @returns {string[]}
 */
export function splitSqlStatements(raw) {
  const withoutBlockComments = String(raw ?? '').replace(/\/\*[\s\S]*?\*\//g, '\n')
  const statements = []
  let current = ''
  /** @type {string | null} */
  let dollarTag = null
  let inSingleQuote = false

  const lines = withoutBlockComments.split('\n')
  for (const line of lines) {
    const trimmed = line.trim()
    if (dollarTag == null && !inSingleQuote && trimmed.startsWith('--')) {
      continue
    }

    current += `${line}\n`

    let idx = 0
    while (idx < line.length) {
      if (dollarTag != null) {
        const close = line.indexOf(dollarTag, idx)
        if (close === -1) break
        idx = close + dollarTag.length
        dollarTag = null
        continue
      }

      const ch = line[idx]

      if (inSingleQuote) {
        if (ch === "'") {
          if (line[idx + 1] === "'") {
            idx += 2
            continue
          }
          inSingleQuote = false
        }
        idx += 1
        continue
      }

      if (ch === "'") {
        inSingleQuote = true
        idx += 1
        continue
      }

      if (ch === '$') {
        const rest = line.slice(idx)
        const match = rest.match(/^\$[A-Za-z0-9_]*\$/)
        if (match) {
          dollarTag = match[0]
          idx += match[0].length
          continue
        }
      }

      if (ch === ';' && dollarTag == null && !inSingleQuote) {
        const stmt = current.trim()
        if (stmt && stmt !== ';') {
          statements.push(stmt.replace(/;\s*$/, '').trim())
        }
        current = ''
      }

      idx += 1
    }
  }

  const tail = current.trim()
  if (tail) {
    statements.push(tail.replace(/;\s*$/, '').trim())
  }

  return statements.filter(Boolean)
}

/**
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   sqlFile?: string,
 *   readSqlFile?: (filePath: string) => string,
 *   createClient?: (databaseUrl: string) => { query: Function, transaction: Function },
 *   log?: (...args: unknown[]) => void,
 *   error?: (...args: unknown[]) => void,
 * }} [options]
 */
export async function runSecurityAuditAppendNoReturningProductionMigration(
  options = {},
) {
  const env = options.env ?? process.env
  const log = options.log ?? console.log
  const sqlFile = options.sqlFile ?? DEFAULT_SQL_FILE
  const readSqlFile = options.readSqlFile ?? ((p) => fs.readFileSync(p, 'utf8'))

  const databaseUrl = requireDatabaseUrl(env)
  const target = parseDatabaseTarget(databaseUrl)
  assertAllowedProductionTarget(target)

  log('⏳ Migration security_audit_append_no_returning (F09-M025) — Production')
  log(`   Cible : host=${target.hostname} database=${target.database}`)
  log(
    '   Action : CREATE OR REPLACE security_audit_log_append (UUID pré-généré, sans RETURNING)',
  )
  log(
    '   Impact : conserve signature / DEFINER / owner / ACL ; aucune policy SELECT ; aucun GRANT table',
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
  log(
    '✅ Migration terminée — security_audit_log_append sans RETURNING (UUID pré-généré) — Production',
  )
  return { ok: true, target, statementCount: statements.length }
}

function loadEnvFiles() {
  dotenv.config({ path: '.env.local' })
  dotenv.config({ path: '.env' })
}

async function main() {
  loadEnvFiles()
  try {
    await runSecurityAuditAppendNoReturningProductionMigration()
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
