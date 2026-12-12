/**
 * Client admin laboratoires M029 — mock fetch, aucun réseau.
 */
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import {
  getLaboratoireGenerique,
  listLaboratoires,
  listUnclassifiedLaboratoires,
  setLaboratoireGenerique,
} from './adminLaboratoiresService.js'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

/**
 * @param {number} status
 * @param {unknown} body
 * @param {{ method?: string, urlIncludes?: string | RegExp }} [expect]
 */
function mockFetchJson(status, body, expect = {}) {
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input)
    if (expect.urlIncludes) {
      assert.match(url, new RegExp(expect.urlIncludes))
    }
    if (expect.method) {
      assert.equal((init.method || 'GET').toUpperCase(), expect.method)
    }
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: {
        get(name) {
          return String(name).toLowerCase() === 'content-type'
            ? 'application/json'
            : null
        },
      },
      async json() {
        return body
      },
    }
  }
}

describe('adminLaboratoiresService M029', () => {
  it('liste génériques', async () => {
    mockFetchJson(
      200,
      {
        total: 1,
        items: [{ nom_generique: 'Pfizer', nb_noms: 2 }],
      },
      { method: 'GET', urlIncludes: 'q=pf.*limit=50' },
    )
    const data = await listLaboratoires({ q: 'pf', limit: 50, offset: 0 })
    assert.equal(data.items[0].nom_generique, 'Pfizer')
  })

  it('non classés + get + set', async () => {
    mockFetchJson(
      200,
      {
        total: 1,
        items: [
          {
            id: 'a',
            nom_laboratoire: 'CODIFRA',
            table_source: 'parapharma_ref',
            nom_generique: null,
          },
        ],
      },
      { urlIncludes: '/api/admin/laboratoires/unclassified' },
    )
    const unclassified = await listUnclassifiedLaboratoires()
    assert.equal(unclassified.items[0].nom_laboratoire, 'CODIFRA')

    mockFetchJson(
      200,
      {
        nom_generique: 'Pfizer',
        rows: [
          {
            id: 'b',
            nom_laboratoire: 'PFIZER',
            table_source: 'medicaments_ref',
          },
        ],
      },
      { urlIncludes: '/api/admin/laboratoires/generique' },
    )
    const detail = await getLaboratoireGenerique('Pfizer')
    assert.equal(detail.rows[0].table_source, 'medicaments_ref')

    mockFetchJson(
      200,
      {
        row: {
          id: 'a',
          nom_generique: 'Codifra',
          nom_laboratoire: 'CODIFRA',
          table_source: 'parapharma_ref',
        },
      },
      { method: 'PATCH', urlIncludes: '/api/admin/laboratoires/rows/a' },
    )
    const row = await setLaboratoireGenerique('a', 'Codifra')
    assert.equal(row.nom_generique, 'Codifra')
  })
})
