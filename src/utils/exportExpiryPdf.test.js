/**
 * F-07 — Export PDF : parcours paginé + refus explicite si trop volumineux.
 */
import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'
import {
  EXPIRY_PDF_MAX_ITEMS,
  EXPIRY_PDF_PAGE_SIZE,
  EXPIRY_PDF_TOO_LARGE_MESSAGE,
  fetchExportItems,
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
