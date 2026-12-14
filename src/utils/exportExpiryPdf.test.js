/**
 * F-07 — Export PDF : parcours paginé + refus explicite si trop volumineux.
 */
import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'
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
  normalizePdfText,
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

describe('PDF recherche — EAN / accents / espaces', () => {
  it('formatPdfGtin conserve les zéros initiaux (jamais Number)', () => {
    assert.equal(formatPdfGtin('03400930000007'), '03400930000007')
    assert.equal(formatPdfGtin(' 3400930000007 '), '3400930000007')
    assert.equal(formatPdfGtin(null), '—')
    assert.equal(formatPdfGtin(''), '—')
    // Number perdrait le zéro ; String côté helper ne doit pas passer par Number.
    assert.notEqual(formatPdfGtin('0123456789012'), String(Number('0123456789012')))
  })

  it('normalizePdfText : NFC (diacritiques combinants → pas de ÿ)', () => {
    const nfd = 'Pa\u0302te rafrai\u0302chissante'
    const out = normalizePdfText(nfd)
    assert.equal(out, 'Pâte rafraîchissante')
    assert.equal(out.normalize('NFC'), out)
    assert.doesNotMatch(out, /\u0302/)
    assert.doesNotMatch(out, /\u00ff/i)
  })

  it('normalizePdfText : accents français NFC préservés', () => {
    assert.equal(normalizePdfText('polyéthylène'), 'polyéthylène')
    assert.equal(normalizePdfText('âge'), 'âge')
    assert.equal(normalizePdfText('œufs'), 'œufs')
  })

  it('collapseSpacedLetters : suites lettre-à-lettre seulement', () => {
    assert.equal(collapseSpacedLetters('B I O L A N E E X P'), 'BIOLANEEXP')
    assert.equal(collapseSpacedLetters('BIOLANE EXP'), 'BIOLANE EXP')
    assert.equal(
      collapseSpacedLetters('Gel rafraîchissant visage'),
      'Gel rafraîchissant visage',
    )
    assert.equal(collapseSpacedLetters('B I O L A N E   E X P'), 'BIOLANE EXP')
    assert.equal(
      normalizePdfText('Pa\u0302te hydratante B I O L A N E'),
      'Pâte hydratante BIOLANE',
    )
  })

  it('generateSearchPdf : EAN en 1re colonne + texte normalisé', () => {
    const gtin = '03400930000007'
    const result = generateSearchPdf({
      pharmacyName: 'Pharmacie Test',
      filtersSummary: 'Mot-clé : « pâte »',
      items: [
        {
          code_gtin: gtin,
          nom_produit: 'Pa\u0302te hydratante B I O L A N E',
          laboratoire: 'LABO ÉTÉ',
          nom_zone: 'Zone A',
          date_peremption: '2027-06-15',
        },
        {
          code_gtin: '3400930000007',
          nom_produit: 'Produit long '.repeat(12).trim(),
          laboratoire: 'LAB',
          nom_zone: 'Réserve',
          date_peremption: '2027-01-01',
        },
      ],
    })
    assert.equal(result.count, 2)
    assert.match(result.filename, /^Expiry_Recherche_\d{4}-\d{2}-\d{2}\.pdf$/)
    assert.equal(formatPdfGtin(gtin), gtin)
    assert.equal(
      normalizePdfText('Pa\u0302te hydratante B I O L A N E'),
      'Pâte hydratante BIOLANE',
    )
  })
})

describe('PDF péremptions (ExportPdfModal) — accents / espaces', () => {
  it('mapExpiryPdfBodyRows : NFC, lettres espacées, espaces mots, EAN', () => {
    const rows = mapExpiryPdfBodyRows([
      {
        date_peremption: '2027-06-15',
        nom_zone: 'Re\u0301serve',
        nom_produit: 'Pa\u0302te hydratante B I O L A N E   E X P',
        code_gtin: '03400930000007',
      },
      {
        date_peremption: '2027-01-01',
        nom_zone: 'Zone A',
        nom_produit: 'Gel rafraîchissant polyéthylène œufs',
        code_gtin: '3400930000007',
      },
      {
        date_peremption: '2027-03-01',
        nom_zone: null,
        nom_produit: 'BIOLANE EXP',
        code_gtin: null,
      },
    ])

    assert.deepEqual(rows[0], [
      '06/2027',
      'Réserve',
      'Pâte hydratante BIOLANE EXP',
      '03400930000007',
      '',
    ])
    assert.deepEqual(rows[1], [
      '01/2027',
      'Zone A',
      'Gel rafraîchissant polyéthylène œufs',
      '3400930000007',
      '',
    ])
    assert.deepEqual(rows[2], ['03/2027', '—', 'BIOLANE EXP', '—', ''])
    assert.equal(rows[0][2].normalize('NFC'), rows[0][2])
    assert.doesNotMatch(rows[0][2], /\u0302/)
    assert.doesNotMatch(rows[0][1], /\u0301/)
  })

  it('collapseSpacedLetters : ne fusionne pas les mots séparés normalement', () => {
    assert.equal(collapseSpacedLetters('BIOLANE EXP'), 'BIOLANE EXP')
    assert.equal(
      collapseSpacedLetters('Gel rafraîchissant visage'),
      'Gel rafraîchissant visage',
    )
    assert.equal(collapseSpacedLetters('B I O L A N E   E X P'), 'BIOLANE EXP')
  })

  it('generateExpiryPdf : contenu normalisé sans régression structurelle', () => {
    const items = [
      {
        date_peremption: '2027-06-15',
        nom_zone: 'Réserve',
        nom_produit: 'Pa\u0302te hydratante B I O L A N E',
        code_gtin: '03400930000007',
      },
      {
        date_peremption: '2027-01-01',
        nom_zone: 'Zone A',
        nom_produit: 'âge polyéthylène œufs',
        code_gtin: '3400930000007',
      },
    ]
    const rows = mapExpiryPdfBodyRows(items)
    assert.equal(rows.length, 2)
    assert.equal(rows[0].length, 5)
    assert.equal(rows[0][2], 'Pâte hydratante BIOLANE')
    assert.equal(rows[1][2], 'âge polyéthylène œufs')
    assert.equal(rows[0][3], '03400930000007')

    const result = generateExpiryPdf({
      pharmacyName: 'Pharmacie Été',
      reportTitle: 'Liste des péremptions — Horizon 6 mois',
      items,
    })
    assert.equal(result.count, 2)
    assert.match(result.filename, /^Expiry_Peremptions_\d{4}-\d{2}-\d{2}\.pdf$/)
  })
})
