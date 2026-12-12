import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { neon } from '@neondatabase/serverless'
import { CliSafeError, logCliFailure } from './cliSafeError.js'

export const CONFIRM_VALUE = 'LABORATOIRES_DEFINER_PRODUCTION'
export const REQUIRED_CONFIRM_ENV = 'CONFIRM'
/** Variable d’environnement exclusive Production — jamais DATABASE_URL / CLONE / VITE_*. */
export const REQUIRED_DATABASE_URL_ENV = 'DATABASE_URL_PRODUCTION'
/** Hôte Neon Production autorisé — comparaison exacte uniquement. */
export const ALLOWED_PRODUCTION_HOSTNAME =
  'ep-crimson-unit-b9zox3wx-pooler.c-7.eu-central-1.aws.neon.tech'
/** Base Neon Production autorisée. */
export const ALLOWED_PRODUCTION_DATABASE = 'neondb'
/** Utilisateur URL Production autorisé. */
export const EXPECTED_SESSION_USER = 'neondb_owner'
/** Hôte clone explicitement interdit (jamais accepté par ce runner). */
export const FORBIDDEN_CLONE_HOSTNAME =
  'ep-billowing-tree-b9rg951n-pooler.c-7.eu-central-1.aws.neon.tech'

const SCRIPT = 'migrateLaboratoiresDefinerProduction'

/**
 * Runner M028 Production — distinct du runner CLONE (migrateLaboratoiresDefiner.js).
 * Fail-closed. Pas de dotenv / .env.local : DATABASE_URL_PRODUCTION doit être
 * déjà exportée dans l’environnement du process.
 * SQL exclusif : sql/028_laboratoires_definer.sql (jamais M027).
 * Confirmation : CONFIRM=LABORATOIRES_DEFINER_PRODUCTION avant toute connexion.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const DEFAULT_SQL_FILE = path.join(
  __dirname,
  '..',
  'sql',
  '028_laboratoires_definer.sql',
)

/**
 * Lit exclusivement DATABASE_URL_PRODUCTION.
 * Ne lit jamais DATABASE_URL, DATABASE_URL_CLONE, ni aucune variable VITE_*.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function requireDatabaseUrlProduction(env = process.env) {
  const raw = env[REQUIRED_DATABASE_URL_ENV]
  if (raw == null || String(raw).trim() === '') {
    throw new CliSafeError(
      `${REQUIRED_DATABASE_URL_ENV} manquante. Exportez-la vers la Production Neon (jamais via DATABASE_URL, DATABASE_URL_CLONE, .env.local ni une variable VITE_*).`,
      { code: 'MISSING_DATABASE_URL_PRODUCTION', step: 'config' },
    )
  }
  return String(raw).trim()
}

/**
 * @param {string} databaseUrl
 * @returns {{ hostname: string, database: string, username: string }}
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
  let username = ''
  try {
    username = decodeURIComponent(String(parsed.username || '').trim())
  } catch {
    username = String(parsed.username || '').trim()
  }

  if (!hostname || !database) {
    throw new CliSafeError(
      `${REQUIRED_DATABASE_URL_ENV} malformée : hostname et nom de base obligatoires.`,
      { code: 'INVALID_DATABASE_URL', step: 'config' },
    )
  }

  return { hostname, database, username }
}

/**
 * Refuse toute cible hors Production exacte (host + database + user URL).
 * Refuse explicitement le hostname clone.
 * @param {{ hostname: string, database: string, username?: string }} target
 */
export function assertAllowedProductionTarget(target) {
  const hostname = String(target?.hostname ?? '')
  const database = String(target?.database ?? '')
  const username = String(target?.username ?? '')

  if (hostname === FORBIDDEN_CLONE_HOSTNAME) {
    throw new CliSafeError(
      `Cible refusée : host CLONE interdit (${FORBIDDEN_CLONE_HOSTNAME}). Ce runner M028 n’accepte que la Production (host=${ALLOWED_PRODUCTION_HOSTNAME} database=${ALLOWED_PRODUCTION_DATABASE} user=${EXPECTED_SESSION_USER}). Aucune requête SQL n’a été envoyée.`,
      { code: 'TARGET_NOT_ALLOWED', step: 'target' },
    )
  }

  if (
    hostname !== ALLOWED_PRODUCTION_HOSTNAME ||
    database !== ALLOWED_PRODUCTION_DATABASE
  ) {
    throw new CliSafeError(
      `Cible refusée : host=${hostname} database=${database} n’est pas la Production autorisée (attendu host=${ALLOWED_PRODUCTION_HOSTNAME} database=${ALLOWED_PRODUCTION_DATABASE}). Aucune requête SQL n’a été envoyée.`,
      { code: 'TARGET_NOT_ALLOWED', step: 'target' },
    )
  }

  if (username !== EXPECTED_SESSION_USER) {
    throw new CliSafeError(
      `Rôle URL refusé : user=${username || '<vide>'} (attendu ${EXPECTED_SESSION_USER}). Aucune requête SQL n’a été envoyée.`,
      { code: 'ROLE_NOT_ALLOWED', step: 'target' },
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
      `Confirmation refusée : définissez ${REQUIRED_CONFIRM_ENV}=${CONFIRM_VALUE} pour exécuter cette migration Production. Aucune requête SQL n’a été envoyée.`,
      { code: 'CONFIRM_REQUIRED', step: 'confirm' },
    )
  }
}

/**
 * Garde d’identité SQL — 1re instruction du lot `sql.transaction` (Neon HTTP
 * non-interactive). RAISE EXCEPTION abort toute la transaction si l’identité
 * ≠ neondb_owner / neondb_owner / neondb. M028 suit dans le même lot.
 */
export const IDENTITY_GUARD_SQL = `
DO $expiry_identity_guard$
BEGIN
  IF session_user::text IS DISTINCT FROM '${EXPECTED_SESSION_USER}'
     OR current_user::text IS DISTINCT FROM '${EXPECTED_SESSION_USER}'
     OR current_database()::text IS DISTINCT FROM '${ALLOWED_PRODUCTION_DATABASE}' THEN
    RAISE EXCEPTION
      'SESSION_IDENTITY_MISMATCH: expected ${EXPECTED_SESSION_USER}/${EXPECTED_SESSION_USER}/${ALLOWED_PRODUCTION_DATABASE}, got %/%/%',
      session_user::text,
      current_user::text,
      current_database()::text;
  END IF;
END
$expiry_identity_guard$;
`.trim()

/**
 * True si une requête du lot est la garde d’identité SQL.
 * @param {unknown} query
 * @returns {boolean}
 */
export function isIdentityGuardQuery(query) {
  const text = String(
    /** @type {any} */ (query)?.__stmt ??
      /** @type {any} */ (query)?.queryData?.query ??
      query ??
      '',
  )
  return (
    /\$expiry_identity_guard\$/i.test(text) &&
    /RAISE\s+EXCEPTION/i.test(text) &&
    /session_user/i.test(text) &&
    /current_user/i.test(text) &&
    /current_database\s*\(/i.test(text)
  )
}

/**
 * Construit le lot unique : garde SQL puis instructions M028.
 * Refuse d’émettre M028 sans garde.
 * @param {{ query: (sql: string) => unknown }} sql
 * @param {string[]} m028Statements
 * @returns {unknown[]}
 */
export function buildGuardedMigrationQueries(sql, m028Statements) {
  if (!IDENTITY_GUARD_SQL || !/RAISE\s+EXCEPTION/i.test(IDENTITY_GUARD_SQL)) {
    throw new CliSafeError(
      'Garde d’identité SQL absente ou invalide — Migration M028 non envoyée.',
      { code: 'IDENTITY_GUARD_MISSING', step: 'identity' },
    )
  }
  const statements = Array.isArray(m028Statements) ? m028Statements : []
  if (statements.length === 0) {
    throw new CliSafeError(
      'Fichier SQL de migration vide ou sans instruction exécutable',
      { code: 'EMPTY_SQL', step: 'sql-file' },
    )
  }
  const queries = [
    sql.query(IDENTITY_GUARD_SQL),
    ...statements.map((statement) => sql.query(statement)),
  ]
  if (!isIdentityGuardQuery(queries[0]) || queries.length < 2) {
    throw new CliSafeError(
      'Garde d’identité absente du lot transactionnel — Migration M028 non envoyée.',
      { code: 'IDENTITY_GUARD_MISSING', step: 'identity' },
    )
  }
  return queries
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
 * }} [options]
 */
export async function runLaboratoiresDefinerProductionMigration(options = {}) {
  const env = options.env ?? process.env
  const log = options.log ?? console.log
  const sqlFile = options.sqlFile ?? DEFAULT_SQL_FILE
  const readSqlFile = options.readSqlFile ?? ((p) => fs.readFileSync(p, 'utf8'))

  const databaseUrl = requireDatabaseUrlProduction(env)
  const target = parseDatabaseTarget(databaseUrl)
  assertAllowedProductionTarget(target)
  requireMigrationConfirm(env)

  // Garde chemin : égalité stricte avec sql/028_laboratoires_definer.sql du dépôt.
  const resolvedSql = path.resolve(sqlFile)
  const allowedSql = path.resolve(DEFAULT_SQL_FILE)
  if (resolvedSql !== allowedSql) {
    throw new CliSafeError(
      `Fichier SQL refusé : ce runner Production n’exécute que ${allowedSql} (reçu ${resolvedSql}). Aucune requête SQL n’a été envoyée.`,
      { code: 'SQL_FILE_NOT_ALLOWED', step: 'sql-file' },
    )
  }

  log('⏳ Migration M028 laboratoires_definer — Production')
  log(
    `   Cible : host=${target.hostname} database=${target.database} user=${target.username}`,
  )
  log(
    '   Action : 4 fonctions SECURITY DEFINER admin laboratoires + EXECUTE → expiry_runtime',
  )
  log(
    '   Impact : SQL M028 uniquement ; pas de M027 ; pas de transfert OWNER tables ; pas d’appel métier post-migration',
  )
  log(
    '   Fonctions : admin_laboratoires_list / get / create / alias_create ; search_path=pg_catalog ; owner expiry_laboratoires_owner',
  )
  log(
    '   Non-rejeu : après succès, un second run échoue (fonctions déjà présentes) — audit manuel requis',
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

  /*
   * Une seule transaction Neon HTTP (non-interactive) :
   * [garde DO … RAISE EXCEPTION, ...M028].
   * Si l’identité est incorrecte, PostgreSQL abort → rollback du lot entier.
   * Aucun appel SELECT/EXECUTE des fonctions métier après ce lot.
   */
  const queries = buildGuardedMigrationQueries(sql, statements)
  log(
    `✓ Garde d’identité SQL (${EXPECTED_SESSION_USER}/${EXPECTED_SESSION_USER}/${ALLOWED_PRODUCTION_DATABASE}) prependée au lot M028`,
  )

  try {
    await sql.transaction(queries)
  } catch (err) {
    if (err instanceof CliSafeError) throw err
    const causeMsg = String(/** @type {any} */ (err)?.message ?? '')
    if (/SESSION_IDENTITY_MISMATCH/i.test(causeMsg)) {
      throw new CliSafeError(
        'Identité session refusée — transaction annulée, Migration M028 non appliquée.',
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

  log(`✓ ${statements.length} instruction(s) M028 exécutée(s) (1 transaction HTTP avec garde)`)
  log(
    '✅ Migration M028 Production terminée — admin laboratoires DEFINER prêt pour expiry_runtime',
  )
  return { ok: true, target, statementCount: statements.length }
}

async function main() {
  // Pas de dotenv / .env.local : DATABASE_URL_PRODUCTION doit être exportée explicitement.
  try {
    await runLaboratoiresDefinerProductionMigration()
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
