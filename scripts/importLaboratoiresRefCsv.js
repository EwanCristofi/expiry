/**
 * Import CSV initial → laboratoires_ref (M029).
 *
 * Colonnes requises : nom_generique, nom_laboratoire, table_source
 * - table_source : medicaments_ref | parapharma_ref (allowlist stricte)
 * - nom_generique peut être vide → NULL
 *
 * Clone-only : DATABASE_URL_CLONE + CONFIRM=LABORATOIRES_REF_CSV
 * Dry-run par défaut ; --apply pour écrire.
 */

import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { neon } from '@neondatabase/serverless'
import dotenv from 'dotenv'
import { decodeImportBuffer } from '../server/encoding.js'
import {
  isLaboratoireTableSource,
  parseLaboratoireTableSource,
} from '../server/laboratoiresTableSource.js'
import { CliSafeError, logCliFailure } from './cliSafeError.js'
import {
  ALLOWED_CLONE_DATABASE,
  ALLOWED_CLONE_HOSTNAME,
  FORBIDDEN_PRODUCTION_HOSTNAME,
  assertAllowedCloneTarget,
  parseDatabaseTarget,
  requireDatabaseUrlClone,
} from './migrateLaboratoiresDefiner.js'

const SCRIPT = 'importLaboratoiresRefCsv'
export const CONFIRM_VALUE = 'LABORATOIRES_REF_CSV'
export const REQUIRED_CONFIRM_ENV = 'CONFIRM'
export const REQUIRED_DATABASE_URL_ENV = 'DATABASE_URL_CLONE'
export {
  ALLOWED_CLONE_DATABASE,
  ALLOWED_CLONE_HOSTNAME,
  FORBIDDEN_PRODUCTION_HOSTNAME,
}

const HEADER_NOM_GENERIQUE = 'nom_generique'
const HEADER_NOM_LABORATOIRE = 'nom_laboratoire'
const HEADER_TABLE_SOURCE = 'table_source'

/**
 * @param {string} text
 * @returns {string[][]}
 */
export function parseCsvRows(text) {
  const lines = String(text ?? '')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
  if (lines.length === 0) return []

  const delim = lines[0].includes(';')
    ? ';'
    : lines[0].includes('\t')
      ? '\t'
      : ','

  return lines.map((line) =>
    line.split(delim).map((cell) => String(cell ?? '').trim()),
  )
}

/**
 * @param {string[][]} rows
 * @returns {{
 *   records: Array<{
 *     nom_generique: string | null,
 *     nom_laboratoire: string,
 *     table_source: 'medicaments_ref' | 'parapharma_ref',
 *   }>,
 *   rejected: Array<{ line: number, reason: string }>,
 * }}
 */
export function parseLaboratoiresRefCsv(rows) {
  if (!rows.length) {
    throw new CliSafeError('CSV vide', { code: 'EMPTY_CSV', step: 'csv' })
  }

  const header = rows[0].map((h) => h.toLowerCase())
  const iGen = header.indexOf(HEADER_NOM_GENERIQUE)
  const iLab = header.indexOf(HEADER_NOM_LABORATOIRE)
  const iSrc = header.indexOf(HEADER_TABLE_SOURCE)
  if (iGen < 0 || iLab < 0 || iSrc < 0) {
    throw new CliSafeError(
      'En-têtes requis : nom_generique, nom_laboratoire, table_source',
      { code: 'BAD_HEADERS', step: 'csv' },
    )
  }

  /** @type {Map<string, { nom_generique: string | null, nom_laboratoire: string, table_source: 'medicaments_ref' | 'parapharma_ref' }>} */
  const byKey = new Map()
  /** @type {Array<{ line: number, reason: string }>} */
  const rejected = []

  for (let i = 1; i < rows.length; i += 1) {
    const cols = rows[i]
    const line = i + 1
    const nom_laboratoire = String(cols[iLab] ?? '').trim()
    const generiqueRaw = String(cols[iGen] ?? '').trim()
    const sourceRaw = String(cols[iSrc] ?? '').trim()

    if (!nom_laboratoire) {
      rejected.push({ line, reason: 'empty_nom_laboratoire' })
      continue
    }
    if (nom_laboratoire.length > 100) {
      rejected.push({ line, reason: 'nom_laboratoire_too_long' })
      continue
    }
    if (generiqueRaw.length > 100) {
      rejected.push({ line, reason: 'nom_generique_too_long' })
      continue
    }
    if (!isLaboratoireTableSource(sourceRaw)) {
      rejected.push({ line, reason: 'invalid_table_source' })
      continue
    }

    const table_source = parseLaboratoireTableSource(sourceRaw)
    const nom_generique = generiqueRaw === '' ? null : generiqueRaw
    const key = `${table_source}\0${nom_laboratoire}`
    byKey.set(key, { nom_generique, nom_laboratoire, table_source })
  }

  return { records: [...byKey.values()], rejected }
}

/**
 * @param {{
 *   nom_generique: string | null,
 *   nom_laboratoire: string,
 *   table_source: 'medicaments_ref' | 'parapharma_ref',
 * }} row
 */
export function buildUpsertLaboratoireRefSql(row) {
  const table_source = parseLaboratoireTableSource(row.table_source)
  return {
    text: `
      INSERT INTO public.laboratoires_ref (nom_laboratoire, table_source, nom_generique)
      VALUES ($1, $2, $3)
      ON CONFLICT ON CONSTRAINT laboratoires_ref_source_nom_key
      DO UPDATE SET
        nom_generique = EXCLUDED.nom_generique,
        updated_at = now()
    `,
    params: [row.nom_laboratoire, table_source, row.nom_generique],
  }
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
export async function runImportLaboratoiresRefCsv(options) {
  const env = options.env ?? process.env
  const log = options.log ?? console.log
  const apply = options.apply === true
  const readFile = options.readFile ?? ((p) => fs.readFileSync(p))

  const databaseUrl = requireDatabaseUrlClone(env)
  const target = parseDatabaseTarget(databaseUrl)
  assertAllowedCloneTarget(target)

  const buf = readFile(options.csvPath)
  const text = decodeImportBuffer(buf)
  const { records, rejected } = parseLaboratoiresRefCsv(parseCsvRows(text))

  log(`⏳ Import laboratoires_ref CSV — ${apply ? 'APPLY' : 'dry-run'}`)
  log(`   Cible : host=${target.hostname} database=${target.database}`)
  log(`   Lignes valides : ${records.length} ; rejetées : ${rejected.length}`)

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

function loadEnvFiles() {
  dotenv.config({ path: '.env.local' })
  dotenv.config({ path: '.env' })
}

async function main() {
  loadEnvFiles()
  const args = process.argv.slice(2)
  const apply = args.includes('--apply')
  const csvArg = args.find((a) => !a.startsWith('--'))
  if (!csvArg) {
    throw new CliSafeError(
      'Usage : node scripts/importLaboratoiresRefCsv.js <file.csv> [--apply]',
      { code: 'USAGE', step: 'args' },
    )
  }
  const csvPath = path.resolve(csvArg)
  try {
    await runImportLaboratoiresRefCsv({ csvPath, apply })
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
