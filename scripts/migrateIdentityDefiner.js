import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { neon } from '@neondatabase/serverless'
import dotenv from 'dotenv'
import { CliSafeError, logCliFailure } from './cliSafeError.js'

export const CONFIRM_VALUE = 'IDENTITY_DEFINER'
export const REQUIRED_CONFIRM_ENV = 'CONFIRM'
const SCRIPT = 'migrateIdentityDefiner'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const DEFAULT_SQL_FILE = path.join(
  __dirname,
  '..',
  'sql',
  '017_identity_definer.sql',
)

/**
 * Contrats structurés M017 (source de vérité pour les tests locaux).
 * Les tests vérifient l’alignement SQL ↔ ce registre ; ce n’est pas une preuve PG.
 */
export const IDENTITY_DEFINER_CONTRACTS = Object.freeze({
  ownerRole: 'expiry_identity_owner',
  searchPath: 'pg_catalog',
  security: 'DEFINER',
  volatility: 'VOLATILE',
  errorTokens: Object.freeze([
    'expiry:not_found',
    'expiry:last_admin_active',
    'expiry:last_admin',
    'expiry:conflict',
    'expiry:bad_param',
    'expiry:forbidden',
    'expiry:reset_invalid',
  ]),
  sqlstates: Object.freeze({
    not_found: 'P0404',
    conflict: 'P0409',
    reset_invalid: 'P0400',
    bad_param: '22023',
    forbidden: '42501',
    unique: '23505',
  }),
  types: Object.freeze([
    'team_member_public',
    'team_member_internal',
    'pharmacy_public',
    'auth_login_row',
    'auth_user_row',
    'auth_profile_row',
    'pharmacy_trial_row',
    'auth_register_row',
  ]),
  tableGrants: Object.freeze({
    pharmacies: Object.freeze(['SELECT', 'INSERT', 'UPDATE']),
    users: Object.freeze(['SELECT', 'INSERT', 'UPDATE', 'DELETE']),
  }),
  functions: Object.freeze([
    Object.freeze({
      name: 'team_member_create',
      args: 'uuid,uuid,text,text,text,text',
      returns: 'team_member_public',
      locksPharmacy: true,
      audits: Object.freeze(['team_member_created']),
    }),
    Object.freeze({
      name: 'team_member_update',
      args: 'uuid,uuid,uuid,boolean,text,boolean,text,boolean,boolean,boolean,text',
      returns: 'team_member_internal',
      locksPharmacy: true,
      lastAdmin: 'active',
      audits: Object.freeze([
        'team_member_updated',
        'team_member_role_changed',
        'team_member_password_changed',
        'team_member_activated',
        'team_member_deactivated',
      ]),
    }),
    Object.freeze({
      name: 'team_member_set_active',
      args: 'uuid,uuid,uuid,boolean',
      returns: 'team_member_internal',
      locksPharmacy: true,
      lastAdmin: 'active',
      idempotent: true,
      audits: Object.freeze(['team_member_activated', 'team_member_deactivated']),
    }),
    Object.freeze({
      name: 'team_member_delete',
      args: 'uuid,uuid,uuid',
      returns: 'uuid',
      locksPharmacy: true,
      lastAdmin: 'all',
      audits: Object.freeze(['team_member_deleted']),
    }),
    Object.freeze({
      name: 'team_member_list',
      args: 'uuid',
      returns: 'SETOF team_member_public',
    }),
    Object.freeze({
      name: 'team_member_find',
      args: 'uuid,uuid',
      returns: 'team_member_internal',
    }),
    Object.freeze({
      name: 'pharmacy_set_status',
      args: 'uuid,uuid,text',
      returns: 'pharmacy_public',
      locksPharmacy: true,
      idempotent: true,
      audits: Object.freeze(['pharmacy_suspended', 'pharmacy_reactivated']),
    }),
    Object.freeze({
      name: 'pharmacy_register',
      args: 'text,text,text,text,text,timestamptz',
      returns: 'auth_register_row',
    }),
    Object.freeze({
      name: 'auth_find_user_by_email',
      args: 'text',
      returns: 'auth_login_row',
      returnsPasswordHash: true,
    }),
    Object.freeze({
      name: 'auth_find_user_by_id',
      args: 'uuid',
      returns: 'auth_user_row',
      returnsPasswordHash: false,
    }),
    Object.freeze({
      name: 'auth_get_user_profile',
      args: 'uuid',
      returns: 'auth_profile_row',
      returnsPasswordHash: false,
    }),
    Object.freeze({
      name: 'auth_find_email_id',
      args: 'text',
      returns: 'TABLE(id uuid, email text)',
      returnsPasswordHash: false,
    }),
    Object.freeze({
      name: 'trial_get_pharmacy',
      args: 'uuid',
      returns: 'pharmacy_trial_row',
    }),
    Object.freeze({
      name: 'password_reset_save_token',
      args: 'uuid,text,timestamptz',
      returns: 'boolean',
    }),
    Object.freeze({
      name: 'password_reset_clear_token',
      args: 'uuid,text',
      returns: 'boolean',
    }),
    Object.freeze({
      name: 'password_reset_consume',
      args: 'uuid,text,text,timestamptz',
      returns: 'boolean',
      audits: Object.freeze(['password_reset_completed']),
      singleWinner: true,
    }),
    Object.freeze({
      name: 'password_reset_find_by_hash',
      args: 'text',
      returns: 'TABLE(id uuid, reset_token_expires timestamptz)',
      returnsPasswordHash: false,
    }),
  ]),
})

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
 * Extrait le corps d’une fonction CREATE FUNCTION public.<name>… du SQL.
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
 *   error?: (...args: unknown[]) => void,
 * }} [options]
 */
export async function runIdentityDefinerMigration(options = {}) {
  const env = options.env ?? process.env
  const log = options.log ?? console.log
  const sqlFile = options.sqlFile ?? DEFAULT_SQL_FILE
  const readSqlFile = options.readSqlFile ?? ((p) => fs.readFileSync(p, 'utf8'))

  const databaseUrl = requireDatabaseUrl(env)
  const target = parseDatabaseTarget(databaseUrl)

  log('⏳ Migration identity_definer (F09-M017)')
  log(`   Cible : host=${target.hostname} database=${target.database}`)
  log(
    '   Action : types + fonctions SECURITY DEFINER identity + GRANT tables/append',
  )
  log(
    '   Impact : pas de bascule DATABASE_URL ; EXECUTE append runtime conservé ; pas de révocation INSERT M015',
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
  log('✅ Migration terminée — branchement JS / bascule runtime reportés')
  return { ok: true, target, statementCount: statements.length }
}

function loadEnvFiles() {
  dotenv.config({ path: '.env.local' })
  dotenv.config({ path: '.env' })
}

async function main() {
  loadEnvFiles()
  try {
    await runIdentityDefinerMigration()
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
