import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { neon } from '@neondatabase/serverless'
import dotenv from 'dotenv'
import { CliSafeError, logCliFailure } from './cliSafeError.js'

export const CONFIRM_VALUE = 'LABORATOIRES_OWNER'
export const REQUIRED_CONFIRM_ENV = 'CONFIRM'
/** Variable d’environnement exclusive pour la cible clone — jamais DATABASE_URL. */
export const REQUIRED_DATABASE_URL_ENV = 'DATABASE_URL_CLONE'
/** Hôte Neon clone test_labo autorisé — comparaison exacte uniquement. */
export const ALLOWED_CLONE_HOSTNAME =
  'ep-billowing-tree-b9rg951n-pooler.c-7.eu-central-1.aws.neon.tech'
/** Base Neon clone autorisée — comparaison exacte. */
export const ALLOWED_CLONE_DATABASE = 'neondb'
/** Hôte Production explicitement interdit (jamais accepté par ce runner). */
export const FORBIDDEN_PRODUCTION_HOSTNAME =
  'ep-crimson-unit-b9zox3wx-pooler.c-7.eu-central-1.aws.neon.tech'
const SCRIPT = 'migrateLaboratoiresOwner'

/**
 * M027 n’est PAS rejouable après succès (ACL préexistantes → abort fail-closed).
 * Membership alignée M014/M016/M018 : A (SET TRUE/INHERIT FALSE/ADMIN FALSE,
 * grantor=session_user) obligatoire ; B bootstrap (SET FALSE/INHERIT FALSE/
 * ADMIN TRUE, grantor=cloud_admin) toléré (Neon/PG16+) ; jamais de REVOKE
 * du grant cloud_admin.
 * Runner : CLONE test_labo uniquement (DATABASE_URL_CLONE) — Production refusée.
 * État partiel ou divergente → refus, aucune réparation automatique générique.
 * Toute reprise exige un audit manuel de l’état réel avant intervention.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const DEFAULT_SQL_FILE = path.join(
  __dirname,
  '..',
  'sql',
  '027_laboratoires_owner.sql',
)

/**
 * Lit exclusivement DATABASE_URL_CLONE. Ne lit jamais DATABASE_URL.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function requireDatabaseUrlClone(env = process.env) {
  const raw = env[REQUIRED_DATABASE_URL_ENV]
  if (raw == null || String(raw).trim() === '') {
    throw new CliSafeError(
      `${REQUIRED_DATABASE_URL_ENV} manquante. Définissez-la pour le clone test_labo (jamais via DATABASE_URL ni une variable VITE_*).`,
      { code: 'MISSING_DATABASE_URL_CLONE', step: 'config' },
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
      `${REQUIRED_DATABASE_URL_ENV} malformée : URL PostgreSQL absolue attendue (postgresql://…).`,
      { code: 'INVALID_DATABASE_URL', step: 'config' },
    )
  }

  const protocol = parsed.protocol.toLowerCase()
  if (protocol !== 'postgres:' && protocol !== 'postgresql:') {
    throw new CliSafeError(
      `${REQUIRED_DATABASE_URL_ENV} malformée : protocole postgres/postgresql attendu.`,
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
      `${REQUIRED_DATABASE_URL_ENV} malformée : hostname et nom de base obligatoires.`,
      { code: 'INVALID_DATABASE_URL', step: 'config' },
    )
  }

  return { hostname, database }
}

/**
 * Refuse toute cible dont l'hôte OU la base n'est pas exactement le clone Neon test_labo.
 * Refuse explicitement le hostname Production.
 * @param {{ hostname: string, database: string }} target
 */
export function assertAllowedCloneTarget(target) {
  const hostname = String(target?.hostname ?? '')
  const database = String(target?.database ?? '')

  if (hostname === FORBIDDEN_PRODUCTION_HOSTNAME) {
    throw new CliSafeError(
      `Cible refusée : host Production interdit (${FORBIDDEN_PRODUCTION_HOSTNAME}). Ce runner M027 n’accepte que le CLONE test_labo (host=${ALLOWED_CLONE_HOSTNAME} database=${ALLOWED_CLONE_DATABASE}). Aucune requête SQL n’a été envoyée.`,
      { code: 'TARGET_NOT_ALLOWED', step: 'target' },
    )
  }

  if (
    hostname !== ALLOWED_CLONE_HOSTNAME ||
    database !== ALLOWED_CLONE_DATABASE
  ) {
    throw new CliSafeError(
      `Cible refusée : host=${hostname} database=${database} n’est pas le CLONE test_labo autorisé (attendu host=${ALLOWED_CLONE_HOSTNAME} database=${ALLOWED_CLONE_DATABASE}). Aucune requête SQL n’a été envoyée.`,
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
 * Découpe un script SQL en instructions, en respectant les chaînes `'…'`
 * et les dollar-quotes `$tag$…$tag$`.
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

      if (ch === '-' && line[idx + 1] === '-') {
        break
      }

      if (ch === "'") {
        inSingleQuote = true
        idx += 1
        continue
      }

      if (ch === '$') {
        const match = line.slice(idx).match(/^(\$[A-Za-z0-9_]*\$)/)
        if (match) {
          dollarTag = match[1]
          idx += match[1].length
          continue
        }
      }

      idx += 1
    }

    if (dollarTag == null && !inSingleQuote && trimmed.endsWith(';')) {
      const stmt = current.trim()
      if (stmt) statements.push(stmt)
      current = ''
    }
  }

  const tail = current.trim()
  if (tail) statements.push(tail)
  return statements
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
export async function runLaboratoiresOwnerMigration(options = {}) {
  const env = options.env ?? process.env
  const log = options.log ?? console.log
  const sqlFile = options.sqlFile ?? DEFAULT_SQL_FILE
  const readSqlFile = options.readSqlFile ?? ((p) => fs.readFileSync(p, 'utf8'))

  const databaseUrl = requireDatabaseUrlClone(env)
  const target = parseDatabaseTarget(databaseUrl)
  assertAllowedCloneTarget(target)

  log('⏳ Migration M027 laboratoires_owner — CLONE test_labo')
  log(`   Cible : host=${target.hostname} database=${target.database}`)
  log(
    '   Action : CREATE ROLE expiry_laboratoires_owner + USAGE + SELECT/INSERT ref/aliases',
  )
  log(
    '   Impact : pas de DEFINER ; pas de transfert OWNER tables ; pas de GRANT table runtime',
  )
  log('   Hors scope : laboratoires_medicaments / laboratoires_parapharma')
  log(
    '   Membership : session_user seul ; A (grantor=session_user) obligatoire ; B (grantor=cloud_admin) toléré ; jamais REVOKE cloud_admin',
  )
  log(
    '   Non-rejeu : après succès, un second run échoue (ACL préexistantes / état partiel) — audit manuel requis, aucune réparation auto',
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
    '✅ Migration M027 CLONE test_labo terminée — expiry_laboratoires_owner prêt (DEFINER → M028)',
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
    await runLaboratoiresOwnerMigration()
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
