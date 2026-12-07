import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { neon } from '@neondatabase/serverless'
import dotenv from 'dotenv'
import {
  GTIN_PATTERN,
  hasValidGtinCheckDigit,
} from '../server/gtinCheckDigit.js'
import {
  decodeImportBuffer,
  withUtf8ClientEncoding,
} from '../server/encoding.js'
import { CliSafeError, logCliFailure } from './cliSafeError.js'

const SCRIPT = 'importParapharma'
const CSV_FILE_PATH = path.join(process.cwd(), 'mon_catalogue_parapharma.csv')

/**
 * @typedef {{
 *   linesRead: number,
 *   importable: number,
 *   rejected: number,
 *   rejectedFormatLength: number,
 *   rejectedCheckDigit: number,
 *   rejectedEmptyName: number,
 *   duplicates: number,
 *   skippedHeader: number,
 * }} ParapharmaImportStats
 */

/**
 * Parse le CSV catalogue parapharma (séparateur `;`) sans accès DB.
 * Même trim / guillemets / dédoublonnage qu'auparavant ; validation GTIN
 * alignée sur saveScan (8|12|13|14 + Mod-10).
 *
 * @param {string} fileContent
 * @returns {{
 *   records: Array<{ gtin: string, nomProduit: string }>,
 *   stats: ParapharmaImportStats,
 * }}
 */
export function parseParapharmaCatalogue(fileContent) {
  const lines = String(fileContent ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')

  /** @type {Array<{ gtin: string, nomProduit: string }>} */
  const records = []
  const uniqueGtins = new Set()

  /** @type {ParapharmaImportStats} */
  const stats = {
    linesRead: 0,
    importable: 0,
    rejected: 0,
    rejectedFormatLength: 0,
    rejectedCheckDigit: 0,
    rejectedEmptyName: 0,
    duplicates: 0,
    skippedHeader: 0,
  }

  for (const line of lines) {
    if (!line.trim()) continue
    stats.linesRead += 1

    const cols = line.split(';').map((c) => c.trim().replace(/^["']|["']$/g, ''))
    const gtin = cols[0] ?? ''
    const nomProduit = cols[1] ?? ''

    if (gtin === 'AMM' || nomProduit === 'LIBELLEARTICLE') {
      stats.skippedHeader += 1
      continue
    }

    if (!GTIN_PATTERN.test(gtin)) {
      stats.rejected += 1
      stats.rejectedFormatLength += 1
      continue
    }

    if (!hasValidGtinCheckDigit(gtin)) {
      stats.rejected += 1
      stats.rejectedCheckDigit += 1
      continue
    }

    if (!nomProduit) {
      stats.rejected += 1
      stats.rejectedEmptyName += 1
      continue
    }

    if (uniqueGtins.has(gtin)) {
      stats.duplicates += 1
      stats.rejected += 1
      continue
    }

    uniqueGtins.add(gtin)
    records.push({ gtin, nomProduit })
    stats.importable += 1
  }

  return { records, stats }
}

/**
 * Affiche le bilan d'import sans GTIN ni noms produits.
 * @param {ParapharmaImportStats} stats
 */
export function formatParapharmaImportSummary(stats) {
  return [
    `lignes lues: ${stats.linesRead}`,
    `importables: ${stats.importable}`,
    `rejetées: ${stats.rejected}`,
    `  format/longueur: ${stats.rejectedFormatLength}`,
    `  clé Mod-10: ${stats.rejectedCheckDigit}`,
    `  nom vide: ${stats.rejectedEmptyName}`,
    `  doublons: ${stats.duplicates}`,
    `en-têtes ignorés: ${stats.skippedHeader}`,
  ].join('\n')
}

/**
 * @param {{
 *   csvPath?: string,
 *   sql?: { query: (text: string, params: unknown[]) => Promise<unknown> },
 * }} [options]
 */
export async function importCustomParapharma(options = {}) {
  const csvPath = options.csvPath ?? CSV_FILE_PATH
  if (!fs.existsSync(csvPath)) {
    throw new CliSafeError(
      'Fichier catalogue introuvable (mon_catalogue_parapharma.csv)',
      {
        code: 'MISSING_INPUT_FILE',
        step: 'config',
      },
    )
  }

  console.log('⏳ Lecture de votre fichier de parapharmacie...')
  const fileContent = decodeImportBuffer(fs.readFileSync(csvPath))
  const { records, stats } = parseParapharmaCatalogue(fileContent)

  console.log('📊 Bilan parsing catalogue')
  console.log(formatParapharmaImportSummary(stats))

  if (records.length === 0) {
    console.log('Aucun produit importable — aucune écriture en base.')
    return { records, stats, insertedCount: 0 }
  }

  const sqlClient = options.sql
  if (!sqlClient) {
    throw new CliSafeError('Client SQL manquant', {
      code: 'MISSING_SQL_CLIENT',
      step: 'import',
    })
  }

  console.log('⏳ Insertion dans la table Neon parapharma_ref...')

  const BATCH_SIZE = 500
  let insertedCount = 0

  for (let i = 0; i < records.length; i += BATCH_SIZE) {
    const batch = records.slice(i, i + BATCH_SIZE)

    const valuesClause = batch
      .map((_, index) => `($${index * 2 + 1}, $${index * 2 + 2})`)
      .join(', ')

    const queryParams = batch.flatMap((item) => [item.gtin, item.nomProduit])

    const query = `
      INSERT INTO parapharma_ref (gtin, nom_produit)
      VALUES ${valuesClause}
      ON CONFLICT (gtin)
      DO UPDATE SET nom_produit = EXCLUDED.nom_produit;
    `

    await sqlClient.query(query, queryParams)
    insertedCount += batch.length
    console.log(`   ➔ ${insertedCount} / ${records.length} insérés...`)
  }

  console.log('🎉 Importation de votre catalogue officinal terminée avec succès !')
  return { records, stats, insertedCount }
}

function isExecutedAsMain() {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return path.resolve(entry) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
}

if (isExecutedAsMain()) {
  dotenv.config({ path: '.env.local' })
  dotenv.config({ path: '.env' })

  const dbUrl = process.env.VITE_NEON_DATABASE_URL || process.env.DATABASE_URL
  if (!dbUrl) {
    logCliFailure(
      new CliSafeError('DATABASE_URL non trouvée', {
        code: 'MISSING_DATABASE_URL',
        step: 'config',
      }),
      { script: SCRIPT },
    )
    process.exit(1)
  }

  const sql = neon(withUtf8ClientEncoding(dbUrl))

  importCustomParapharma({ sql })
    .then(() => {
      process.exitCode = 0
    })
    .catch((err) => {
      logCliFailure(err, { script: SCRIPT, step: 'import' })
      process.exit(1)
    })
}
