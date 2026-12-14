/**
 * F-07 — Export PDF : parcours paginé + refus explicite si trop volumineux.
 * Encodage PDF : NFC, U+FFFD, lettres espacées (recherche + ExportPdfModal).
 */
import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'
import { jsPDF } from 'jspdf'
import autoTable from 'jspdf-autotable'
import {
  EXPIRY_PDF_MAX_ITEMS,
  EXPIRY_PDF_PAGE_SIZE,
  EXPIRY_PDF_TOO_LARGE_MESSAGE,
  collapseSpacedLetters,
  fetchExportItems,
  formatPdfGtin,
  generateExpiryPdf,
  generateSearchPdf,
  mapExpiryPdfBodyRows,
  mapSearchPdfBodyRows,
  normalizePdfText,
  stripPdfEncodingBreakers,
} from './exportExpiryPdf.js'

/** @type {typeof globalThis.fetch | undefined} */
let originalFetch

/**
 * @param {Array<{
 *   total: number,
 *   pages: Array<Array<object>>,
 * }>} monthResponses — une entrée par mois, pages successives
 */
function installFetchMock(monthResponses) {
  /** @type {Map<string, number>} */
  const callIndexByMonth = new Map()

  globalThis.fetch = async (input) => {
    const url = String(input)
    assert.match(url, /\/api\/expiry-checks\?/)
    const parsed = new URL(url, 'http://localhost')
    const year = parsed.searchParams.get('year')
    const month = parsed.searchParams.get('month')
    const limit = Number(parsed.searchParams.get('limit'))
    const offset = Number(parsed.searchParams.get('offset') || 0)
    assert.ok(limit <= 200)
    assert.ok(limit <= EXPIRY_PDF_PAGE_SIZE)

    const key = `${year}-${month}`
    // Associer par ordre d'apparition year-month dans la séquence d'export.
    if (!callIndexByMonth.has(key)) {
      callIndexByMonth.set(key, callIndexByMonth.size)
    }
    const idx = callIndexByMonth.get(key)
    const spec = monthResponses[idx]
    assert.ok(spec, `pas de mock pour ${key}`)

    const pageIdx = Math.floor(offset / EXPIRY_PDF_PAGE_SIZE)
    const items = spec.pages[pageIdx] ?? []
    return new Response(
      JSON.stringify({
        items,
        total: spec.total,
        limit,
        offset,
      }),
      {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      },
    )
  }
}

/**
 * jsPDF bascule en UTF-16 identity (NUL entre glyphes) dès qu’un caractère
 * n’est pas WinAnsi — symptôme : lettres « espacées » à la copie/affichage.
 * @param {string} text
 * @returns {boolean}
 */
function pdfTextUsesUtf16Identity(text) {
  const doc = new jsPDF()
  autoTable(doc, {
    startY: 10,
    head: [['X']],
    body: [[text]],
    styles: { font: 'helvetica', fontSize: 8 },
  })
  const binary = Buffer.from(doc.output('arraybuffer')).toString('binary')
  return /\x00[A-Za-z]/.test(binary)
}

beforeEach(() => {
  originalFetch = globalThis.fetch
})

afterEach(() => {
  if (originalFetch) globalThis.fetch = originalFetch
})

describe('F-07 — constantes export PDF', () => {
  it('plafond et taille de page', () => {
    assert.equal(EXPIRY_PDF_MAX_ITEMS, 5_000)
    assert.equal(EXPIRY_PDF_PAGE_SIZE, 200)
    assert.match(EXPIRY_PDF_TOO_LARGE_MESSAGE, /5000/)
  })
})

describe('F-07 — fetchExportItems pagination', () => {
  it('parcourt plusieurs pages jusqu’à épuisement', async () => {
    const page1 = Array.from({ length: 200 }, (_, i) => ({
      id: `p1-${i}`,
      date_peremption: '2027-06-01',
      nom_zone: 'A',
      nom_produit: `P${i}`,
      code_gtin: '1',
    }))
    const page2 = Array.from({ length: 50 }, (_, i) => ({
      id: `p2-${i}`,
      date_peremption: '2027-06-02',
      nom_zone: 'B',
      nom_produit: `Q${i}`,
      code_gtin: '2',
    }))
    installFetchMock([{ total: 250, pages: [page1, page2] }])

    // apiFetch lit les cookies / credentials — stub minimal via Response ok.
    // productService.listExpiryChecks utilise apiFetch qui peut exiger plus ;
    // on mocke au niveau fetch HTTP brut.
    const items = await fetchExportItems({
      months: [{ year: 2027, month: 6 }],
      excludeVerified: true,
    })
    assert.equal(items.length, 250)
    assert.equal(new Set(items.map((i) => i.id)).size, 250)
  })

  it('refuse explicitement un export trop volumineux (pas de PDF partiel)', async () => {
    installFetchMock([
      {
        total: EXPIRY_PDF_MAX_ITEMS + 1,
        pages: [
          Array.from({ length: 200 }, (_, i) => ({
            id: `x-${i}`,
            date_peremption: '2027-06-01',
            nom_zone: 'A',
            nom_produit: 'X',
            code_gtin: '1',
          })),
        ],
      },
    ])

    await assert.rejects(
      () =>
        fetchExportItems({
          months: [{ year: 2027, month: 6 }],
          excludeVerified: false,
        }),
      (err) =>
        err instanceof Error &&
        err.message === EXPIRY_PDF_TOO_LARGE_MESSAGE &&
        err.code === 'EXPIRY_PDF_TOO_LARGE',
    )
  })
})

describe('PDF texte — NFC / U+FFFD / lettres espacées', () => {
  it('normalizePdfText : NFC (diacritiques combinants → pas de ÿ de rendu)', () => {
    const nfd = 'Pa\u0302te rafrai\u0302chissante'
    const out = normalizePdfText(nfd)
    assert.equal(out, 'Pâte rafraîchissante')
    assert.equal(out.normalize('NFC'), out)
    assert.doesNotMatch(out, /\u0302/)
  })

  it('normalizePdfText : accents français NFC préservés', () => {
    assert.equal(normalizePdfText('polyéthylène'), 'polyéthylène')
    assert.equal(normalizePdfText('âge'), 'âge')
    assert.equal(normalizePdfText('œufs'), 'œufs')
    assert.equal(
      normalizePdfText('GRANIONS RESVERATROL Gél B/30'),
      'GRANIONS RESVERATROL Gél B/30',
    )
  })

  it('stripPdfEncodingBreakers : retire U+FFFD sans inventer d’accent', () => {
    // Donnée réelle scans EAN 3760155210507 : é perdu → U+FFFD (catalogue a « Gél »)
    const scanRaw = 'GRANIONS RESVERATROL G\uFFFDl B/30'
    assert.equal(stripPdfEncodingBreakers(scanRaw), 'GRANIONS RESVERATROL Gl B/30')
    assert.equal(normalizePdfText(scanRaw), 'GRANIONS RESVERATROL Gl B/30')
    // Pas de remplacement arbitraire de ÿ littéral source
    assert.equal(normalizePdfText('marque ÿ legacy'), 'marque ÿ legacy')
  })

  it('U+FFFD brut force UTF-16 identity ; texte normalisé reste WinAnsi', () => {
    const scanRaw = 'GRANIONS RESVERATROL G\uFFFDl B/30'
    assert.equal(pdfTextUsesUtf16Identity(scanRaw), true)
    assert.equal(pdfTextUsesUtf16Identity(normalizePdfText(scanRaw)), false)
    assert.equal(
      pdfTextUsesUtf16Identity('GRANIONS RESVERATROL Gél B/30'),
      false,
    )
    assert.equal(
      pdfTextUsesUtf16Identity('Pa\u0302te'.normalize('NFC')),
      false,
    )
    assert.equal(pdfTextUsesUtf16Identity('Pa\u0302te'), true)
  })

  it('collapseSpacedLetters : multi-mots artificiels + mots normaux', () => {
    assert.equal(
      collapseSpacedLetters('G R A N I O N S  R E S V E R A T R O L'),
      'GRANIONS RESVERATROL',
    )
    assert.equal(
      normalizePdfText('G R A N I O N S  R E S V E R A T R O L  G\uFFFDl B/30'),
      'GRANIONS RESVERATROL Gl B/30',
    )
    assert.equal(collapseSpacedLetters('BIOLANE EXP'), 'BIOLANE EXP')
    assert.equal(collapseSpacedLetters('B I O L A N E   E X P'), 'BIOLANE EXP')
    assert.equal(collapseSpacedLetters('B I O L A N E E X P'), 'BIOLANEEXP')
    assert.equal(
      collapseSpacedLetters('Gel rafraîchissant visage'),
      'Gel rafraîchissant visage',
    )
  })

  it('formatPdfGtin conserve les zéros initiaux (jamais Number)', () => {
    assert.equal(formatPdfGtin('03400930000007'), '03400930000007')
    assert.equal(formatPdfGtin(' 3400930000007 '), '3400930000007')
    assert.equal(formatPdfGtin(null), '—')
    assert.equal(formatPdfGtin(''), '—')
    assert.notEqual(
      formatPdfGtin('0123456789012'),
      String(Number('0123456789012')),
    )
  })
})

describe('PDF recherche — chemins normalisés', () => {
  it('mapSearchPdfBodyRows : FFFD + lettres espacées + accents + EAN', () => {
    const rows = mapSearchPdfBodyRows([
      {
        code_gtin: '3760155210507',
        nom_produit: 'G R A N I O N S  R E S V E R A T R O L  G\uFFFDl B/30',
        laboratoire: 'EA PHARMA',
        nom_zone: 'Zone A',
        date_peremption: '2027-06-15',
      },
      {
        code_gtin: '03400930000007',
        nom_produit: 'BIOLANE EXP',
        laboratoire: 'LABO ÉTÉ',
        nom_zone: 'Réserve',
        date_peremption: '2027-01-01',
      },
      {
        code_gtin: '3400930000007',
        nom_produit: 'Pa\u0302te hydratante',
        laboratoire: null,
        nom_zone: null,
        date_peremption: '2027-03-01',
      },
    ])
    assert.deepEqual(rows[0], [
      '3760155210507',
      'GRANIONS RESVERATROL Gl B/30',
      'EA PHARMA',
      'Zone A',
      '06/2027',
    ])
    assert.deepEqual(rows[1], [
      '03400930000007',
      'BIOLANE EXP',
      'LABO ÉTÉ',
      'Réserve',
      '01/2027',
    ])
    assert.equal(rows[2][1], 'Pâte hydratante')
    assert.equal(rows[2][2], '—')
  })

  it('generateSearchPdf : génération avec cas réels sans régression', () => {
    const result = generateSearchPdf({
      pharmacyName: 'Pharmacie Test',
      filtersSummary: 'Mot-clé : « granions »',
      items: [
        {
          code_gtin: '3760155210507',
          nom_produit: 'GRANIONS RESVERATROL G\uFFFDl B/30',
          laboratoire: 'EA PHARMA',
          nom_zone: 'Zone A',
          date_peremption: '2027-06-15',
        },
        {
          code_gtin: '03400930000007',
          nom_produit: 'BIOLANE EXP',
          laboratoire: 'LAB',
          nom_zone: 'Réserve',
          date_peremption: '2027-01-01',
        },
      ],
    })
    assert.equal(result.count, 2)
    assert.match(result.filename, /^Expiry_Recherche_\d{4}-\d{2}-\d{2}\.pdf$/)
    assert.equal(
      mapSearchPdfBodyRows([
        { code_gtin: '3760155210507', nom_produit: 'GRANIONS RESVERATROL G\uFFFDl B/30' },
      ])[0][1],
      'GRANIONS RESVERATROL Gl B/30',
    )
  })
})

describe('PDF péremptions (ExportPdfModal) — chemins normalisés', () => {
  it('mapExpiryPdfBodyRows : FFFD + multi-mots espacés + accents', () => {
    const rows = mapExpiryPdfBodyRows([
      {
        date_peremption: '2027-06-15',
        nom_zone: 'Re\u0301serve',
        nom_produit: 'G R A N I O N S  R E S V E R A T R O L  G\uFFFDl B/30',
        code_gtin: '3760155210507',
      },
      {
        date_peremption: '2027-01-01',
        nom_zone: 'Zone A',
        nom_produit: 'BIOLANE EXP',
        code_gtin: '03400930000007',
      },
      {
        date_peremption: '2027-03-01',
        nom_zone: null,
        nom_produit: 'Gel rafraîchissant polyéthylène œufs',
        code_gtin: null,
      },
    ])

    assert.deepEqual(rows[0], [
      '06/2027',
      'Réserve',
      'GRANIONS RESVERATROL Gl B/30',
      '3760155210507',
      '',
    ])
    assert.deepEqual(rows[1], [
      '01/2027',
      'Zone A',
      'BIOLANE EXP',
      '03400930000007',
      '',
    ])
    assert.equal(rows[2][2], 'Gel rafraîchissant polyéthylène œufs')
    assert.equal(rows[2][1], '—')
    assert.equal(rows[2][3], '—')
  })

  it('generateExpiryPdf : scan U+FFFD réel sans UTF-16 identity', () => {
    const items = [
      {
        date_peremption: '2027-06-15',
        nom_zone: 'Réserve',
        nom_produit: 'GRANIONS RESVERATROL G\uFFFDl B/30',
        code_gtin: '3760155210507',
      },
      {
        date_peremption: '2027-01-01',
        nom_zone: 'Zone A',
        nom_produit: 'G R A N I O N S  R E S V E R A T R O L',
        code_gtin: '3760155210507',
      },
    ]
    const rows = mapExpiryPdfBodyRows(items)
    assert.equal(rows[0][2], 'GRANIONS RESVERATROL Gl B/30')
    assert.equal(rows[1][2], 'GRANIONS RESVERATROL')
    assert.equal(pdfTextUsesUtf16Identity(rows[0][2]), false)

    const result = generateExpiryPdf({
      pharmacyName: 'Pharmacie Été',
      reportTitle: 'Liste des péremptions — Horizon 6 mois',
      items,
    })
    assert.equal(result.count, 2)
    assert.match(result.filename, /^Expiry_Peremptions_\d{4}-\d{2}-\d{2}\.pdf$/)
  })
})
