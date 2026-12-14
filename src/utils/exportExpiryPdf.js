import { jsPDF } from 'jspdf'
import autoTable from 'jspdf-autotable'
import { listExpiryChecks } from '../services/productService.js'

/** Plafond d'export PDF — jamais un PDF tronqué en silence. */
export const EXPIRY_PDF_MAX_ITEMS = 5_000
/** Taille de page pour le parcours d'export (≤ max API 200). */
export const EXPIRY_PDF_PAGE_SIZE = 200

export const EXPIRY_PDF_TOO_LARGE_MESSAGE =
  `L'export dépasse la limite de ${EXPIRY_PDF_MAX_ITEMS} références. Affinez l'horizon ou excluez les produits déjà contrôlés.`

const MONTH_LABELS = [
  'Janvier',
  'Février',
  'Mars',
  'Avril',
  'Mai',
  'Juin',
  'Juillet',
  'Août',
  'Septembre',
  'Octobre',
  'Novembre',
  'Décembre',
]

/**
 * @param {number} count
 * @param {Date} [from]
 * @returns {Array<{ year: number, month: number }>}
 */
export function monthsFromNow(count, from = new Date()) {
  const months = []
  let year = from.getFullYear()
  let month = from.getMonth() + 1
  for (let i = 0; i < count; i += 1) {
    months.push({ year, month })
    month += 1
    if (month > 12) {
      month = 1
      year += 1
    }
  }
  return months
}

/**
 * @param {{
 *   horizon: 'current' | '3' | '6' | 'specific',
 *   specificYear?: number,
 *   specificMonth?: number,
 * }} options
 */
export function resolveExportMonths(options) {
  const { horizon, specificYear, specificMonth } = options
  if (horizon === 'current') return monthsFromNow(1)
  if (horizon === '3') return monthsFromNow(3)
  if (horizon === '6') return monthsFromNow(6)
  if (
    horizon === 'specific' &&
    specificYear &&
    specificMonth >= 1 &&
    specificMonth <= 12
  ) {
    return [{ year: specificYear, month: specificMonth }]
  }
  return monthsFromNow(6)
}

/**
 * @param {{
 *   horizon: 'current' | '3' | '6' | 'specific',
 *   specificYear?: number,
 *   specificMonth?: number,
 * }} options
 */
export function horizonReportTitle(options) {
  const { horizon, specificYear, specificMonth } = options
  if (horizon === 'current') return 'Liste des péremptions — Mois en cours'
  if (horizon === '3') return 'Liste des péremptions — Horizon 3 mois'
  if (horizon === '6') return 'Liste des péremptions — Horizon 6 mois'
  if (horizon === 'specific' && specificYear && specificMonth) {
    const label = MONTH_LABELS[specificMonth - 1] || String(specificMonth)
    return `Liste des péremptions — ${label} ${specificYear}`
  }
  return 'Liste des péremptions'
}

function formatExpiryMonthYear(isoDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate ?? '')) return isoDate || '—'
  const year = isoDate.slice(0, 4)
  const month = isoDate.slice(5, 7)
  return `${month}/${year}`
}

function formatEditionDate(date = new Date()) {
  return date.toLocaleDateString('fr-FR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  })
}

function formatFileDate(date = new Date()) {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/**
 * EAN/GTIN pour PDF : toujours une chaîne (jamais Number — conserve les zéros).
 * @param {unknown} value
 * @returns {string}
 */
export function formatPdfGtin(value) {
  if (value == null) return '—'
  const raw = String(value).trim()
  if (!raw) return '—'
  return raw
}

/**
 * Réduit les suites « B I O L A N E » (lettres isolées séparées d’un espace)
 * sans toucher aux espaces normaux entre mots (« BIOLANE EXP »).
 *
 * Les mots artificiellement espacés séparés par ≥2 espaces sont traités
 * indépendamment : `G R A N I O N S  R E S V E R A T R O L` → `GRANIONS RESVERATROL`.
 *
 * @param {string} value
 * @returns {string}
 */
export function collapseSpacedLetters(value) {
  const s = String(value ?? '')
  if (!s.includes(' ')) return s
  // Mots séparés par ≥2 espaces : normaliser indépendamment (BIOLANE / EXP).
  // Au sein d’un mot : suites d’au moins 3 mono-caractères séparés d’un seul espace.
  return s
    .split(/ {2,}/)
    .map((part) =>
      part.replace(
        /(?<![^\s])(?:[\p{L}\p{N}] ){2,}[\p{L}\p{N}](?![^\s])/gu,
        (run) => run.replace(/ /g, ''),
      ),
    )
    .join(' ')
}

/**
 * Retire les caractères qui forcent jsPDF/Helvetica en encodage UTF-16 « identity »
 * (NUL entre chaque glyphe → lettres apparemment espacées à l’affichage/copie ;
 * U+FFFD rendu en `ÿý`).
 *
 * À appeler **après** NFC. Ne restaure pas le glyphe perdu (é/è…) : U+FFFD
 * signifie déjà une perte côté donnée. Ne touche pas aux `ÿ` littéraux source.
 *
 * @param {string} value
 * @returns {string}
 */
export function stripPdfEncodingBreakers(value) {
  return String(value ?? '')
    .replace(/\uFFFD/g, '')
    .replace(/\p{M}+/gu, '')
}

/**
 * Texte PDF : NFC → retrait des breakers d’encodage → collapse lettre-à-lettre.
 * Ne remplace pas les ÿ déjà présents en base (corruption source distincte).
 * @param {unknown} value
 * @returns {string}
 */
export function normalizePdfText(value) {
  if (value == null) return '—'
  const raw = stripPdfEncodingBreakers(String(value).normalize('NFC')).trim()
  if (!raw) return '—'
  return collapseSpacedLetters(raw)
}

function throwPdfTooLarge() {
  const err = new Error(EXPIRY_PDF_TOO_LARGE_MESSAGE)
  err.code = 'EXPIRY_PDF_TOO_LARGE'
  throw err
}

/**
 * Charge toutes les pages d'un mois (pagination serveur).
 * Refuse dès que le total du mois ferait dépasser le plafond d'export.
 * @param {{
 *   year: number,
 *   month: number,
 *   status: string,
 *   maxItems: number,
 *   collectedSoFar: number,
 * }} options
 */
async function fetchAllExpiryChecksForMonth({
  year,
  month,
  status,
  maxItems,
  collectedSoFar,
}) {
  if (collectedSoFar >= maxItems) throwPdfTooLarge()

  /** @type {Array<object>} */
  const items = []
  let offset = 0
  let total = null

  while (total == null || offset < total) {
    const page = await listExpiryChecks({
      year,
      month,
      zoneId: null,
      status,
      sort: 'date',
      limit: EXPIRY_PDF_PAGE_SIZE,
      offset,
    })

    if (total == null) {
      total = Number(page.total ?? 0)
      if (collectedSoFar + total > maxItems) throwPdfTooLarge()
      if (total === 0) return items
    }

    const batch = page.items ?? []
    if (batch.length === 0) break

    items.push(...batch)
    offset += batch.length
    if (offset >= total) break
  }

  return items
}

/**
 * Charge les scans pour les mois demandés (toutes les pages), filtre et trie.
 * Refuse explicitement un export trop volumineux (jamais de PDF incomplet).
 * @param {{
 *   months: Array<{ year: number, month: number }>,
 *   excludeVerified: boolean,
 *   maxItems?: number,
 * }} options
 */
export async function fetchExportItems({
  months,
  excludeVerified,
  maxItems = EXPIRY_PDF_MAX_ITEMS,
}) {
  const status = excludeVerified ? 'unverified' : 'all'
  /** @type {Array<object>} */
  const items = []

  for (const { year, month } of months) {
    const batch = await fetchAllExpiryChecksForMonth({
      year,
      month,
      status,
      maxItems,
      collectedSoFar: items.length,
    })
    items.push(...batch)
  }

  items.sort((a, b) => {
    const byDate = String(a.date_peremption).localeCompare(
      String(b.date_peremption),
    )
    if (byDate !== 0) return byDate
    return String(a.nom_zone || '').localeCompare(String(b.nom_zone || ''), 'fr')
  })
  return items
}

/**
 * Lignes du tableau PDF péremptions (ExportPdfModal) — texte déjà normalisé.
 * @param {Array<{
 *   date_peremption: string,
 *   nom_zone: string | null,
 *   nom_produit: string,
 *   code_gtin: string,
 * }>} items
 * @returns {Array<[string, string, string, string, string]>}
 */
export function mapExpiryPdfBodyRows(items) {
  return (items ?? []).map((item) => [
    formatExpiryMonthYear(item.date_peremption),
    normalizePdfText(item.nom_zone),
    normalizePdfText(item.nom_produit),
    formatPdfGtin(item.code_gtin),
    '',
  ])
}

/**
 * @param {{
 *   pharmacyName: string,
 *   items: Array<{
 *     date_peremption: string,
 *     nom_zone: string | null,
 *     nom_produit: string,
 *     code_gtin: string,
 *   }>,
 *   reportTitle: string,
 * }} options
 */
export function generateExpiryPdf({ pharmacyName, items, reportTitle }) {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' })
  const pageWidth = doc.internal.pageSize.getWidth()
  const marginX = 14
  const now = new Date()

  doc.setFont('helvetica', 'bold')
  doc.setFontSize(16)
  doc.setTextColor(15, 118, 110)
  doc.text('EXPIRY', marginX, 18)

  doc.setFont('helvetica', 'normal')
  doc.setFontSize(11)
  doc.setTextColor(30, 41, 59)
  const pharmacyLabel = normalizePdfText(pharmacyName || 'Pharmacie').toUpperCase()
  doc.text(pharmacyLabel, marginX, 25)

  doc.setFont('helvetica', 'bold')
  doc.setFontSize(12)
  doc.setTextColor(15, 23, 42)
  doc.text(String(reportTitle ?? '').normalize('NFC'), marginX, 36)

  doc.setFont('helvetica', 'normal')
  doc.setFontSize(9)
  doc.setTextColor(71, 85, 105)
  doc.text(`Édité le ${formatEditionDate(now)}`.normalize('NFC'), marginX, 42)
  doc.text(
    `${items.length} référence${items.length === 1 ? '' : 's'}`.normalize('NFC'),
    pageWidth - marginX,
    42,
    { align: 'right' },
  )

  const tableBody = mapExpiryPdfBodyRows(items)

  autoTable(doc, {
    startY: 48,
    margin: { left: marginX, right: marginX },
    head: [
      [
        'Péremption',
        'Zone',
        'Désignation',
        'Code CIP/EAN',
        'Contrôle',
      ].map((label) => String(label).normalize('NFC')),
    ],
    body: tableBody.length
      ? tableBody
      : [['—', '—', 'Aucun produit pour cet horizon', '—', '']],
    styles: {
      font: 'helvetica',
      fontSize: 8,
      cellPadding: { top: 3, bottom: 3, left: 2, right: 2 },
      textColor: [30, 41, 59],
      lineColor: [203, 213, 225],
      lineWidth: 0.2,
      valign: 'middle',
      overflow: 'linebreak',
    },
    headStyles: {
      fillColor: [15, 118, 110],
      textColor: [255, 255, 255],
      fontStyle: 'bold',
      fontSize: 8,
    },
    alternateRowStyles: {
      fillColor: [248, 250, 252],
    },
    columnStyles: {
      0: { cellWidth: 24, halign: 'center' },
      1: { cellWidth: 28 },
      2: { cellWidth: 'auto' },
      3: { cellWidth: 32, font: 'courier', fontSize: 7 },
      4: { cellWidth: 18, halign: 'center' },
    },
    didDrawCell(data) {
      if (data.section !== 'body' || data.column.index !== 4) return
      if (!tableBody.length) return
      const size = 4
      const x = data.cell.x + (data.cell.width - size) / 2
      const y = data.cell.y + (data.cell.height - size) / 2
      doc.setDrawColor(100, 116, 139)
      doc.setLineWidth(0.35)
      doc.rect(x, y, size, size)
    },
  })

  const pageCount = doc.getNumberOfPages()
  for (let page = 1; page <= pageCount; page += 1) {
    doc.setPage(page)
    doc.setFont('helvetica', 'normal')
    doc.setFontSize(8)
    doc.setTextColor(148, 163, 184)
    doc.text(
      `Page ${page} / ${pageCount}`,
      pageWidth / 2,
      doc.internal.pageSize.getHeight() - 8,
      { align: 'center' },
    )
  }

  const filename = `Expiry_Peremptions_${formatFileDate(now)}.pdf`
  doc.save(filename)
  return { filename, count: items.length }
}

/**
 * Lignes du tableau PDF recherche — texte déjà normalisé.
 * @param {Array<{
 *   nom_produit: string,
 *   laboratoire?: string | null,
 *   nom_zone: string | null,
 *   date_peremption: string,
 *   code_gtin?: string,
 * }>} items
 * @returns {Array<[string, string, string, string, string]>}
 */
export function mapSearchPdfBodyRows(items) {
  return (items ?? []).map((item) => [
    formatPdfGtin(item.code_gtin),
    normalizePdfText(item.nom_produit),
    normalizePdfText(item.laboratoire),
    normalizePdfText(item.nom_zone),
    formatExpiryMonthYear(item.date_peremption),
  ])
}

/**
 * PDF de la liste filtrée issue de la recherche globale.
 * @param {{
 *   pharmacyName: string,
 *   items: Array<{
 *     nom_produit: string,
 *     laboratoire?: string | null,
 *     nom_zone: string | null,
 *     date_peremption: string,
 *     code_gtin?: string,
 *   }>,
 *   filtersSummary?: string,
 * }} options
 */
export function generateSearchPdf({
  pharmacyName,
  items,
  filtersSummary = '',
}) {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' })
  const pageWidth = doc.internal.pageSize.getWidth()
  const marginX = 14
  const now = new Date()

  doc.setFont('helvetica', 'bold')
  doc.setFontSize(16)
  doc.setTextColor(15, 118, 110)
  doc.text('EXPIRY', marginX, 18)

  doc.setFont('helvetica', 'normal')
  doc.setFontSize(11)
  doc.setTextColor(30, 41, 59)
  const pharmacyLabel = normalizePdfText(pharmacyName || 'Pharmacie').toUpperCase()
  doc.text(pharmacyLabel, marginX, 25)

  doc.setFont('helvetica', 'bold')
  doc.setFontSize(12)
  doc.setTextColor(15, 23, 42)
  doc.text('Recherche — liste filtrée'.normalize('NFC'), marginX, 36)

  doc.setFont('helvetica', 'normal')
  doc.setFontSize(9)
  doc.setTextColor(71, 85, 105)
  let metaY = 42
  doc.text(`Édité le ${formatEditionDate(now)}`.normalize('NFC'), marginX, metaY)
  doc.text(
    `${items.length} référence${items.length === 1 ? '' : 's'}`.normalize('NFC'),
    pageWidth - marginX,
    metaY,
    { align: 'right' },
  )

  if (filtersSummary) {
    metaY += 5
    doc.text(String(filtersSummary).normalize('NFC'), marginX, metaY)
  }

  const tableBody = mapSearchPdfBodyRows(items)

  autoTable(doc, {
    startY: metaY + 6,
    margin: { left: marginX, right: marginX },
    head: [['EAN', 'Nom', 'Laboratoire', 'Zone', 'Péremption'].map((label) =>
      String(label).normalize('NFC'),
    )],
    body: tableBody.length
      ? tableBody
      : [['—', 'Aucun résultat pour ces filtres', '—', '—', '—']],
    styles: {
      font: 'helvetica',
      fontSize: 8,
      cellPadding: { top: 3, bottom: 3, left: 2, right: 2 },
      textColor: [30, 41, 59],
      lineColor: [203, 213, 225],
      lineWidth: 0.2,
      valign: 'middle',
      overflow: 'linebreak',
    },
    headStyles: {
      fillColor: [15, 118, 110],
      textColor: [255, 255, 255],
      fontStyle: 'bold',
      fontSize: 8,
    },
    alternateRowStyles: {
      fillColor: [248, 250, 252],
    },
    columnStyles: {
      0: { cellWidth: 34, font: 'courier', fontSize: 7 },
      1: { cellWidth: 'auto' },
      2: { cellWidth: 36 },
      3: { cellWidth: 28 },
      4: { cellWidth: 22, halign: 'center' },
    },
  })

  const pageCount = doc.getNumberOfPages()
  for (let page = 1; page <= pageCount; page += 1) {
    doc.setPage(page)
    doc.setFont('helvetica', 'normal')
    doc.setFontSize(8)
    doc.setTextColor(148, 163, 184)
    doc.text(
      `Page ${page} / ${pageCount}`,
      pageWidth / 2,
      doc.internal.pageSize.getHeight() - 8,
      { align: 'center' },
    )
  }

  const filename = `Expiry_Recherche_${formatFileDate(now)}.pdf`
  doc.save(filename)
  return { filename, count: items.length }
}
