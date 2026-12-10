/**
 * Lot 1 — client admin laboratoires (liste, création, alias, 409).
 * Mock fetch — aucun appel réseau réel.
 */
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import {
  createLaboratoire,
  createLaboratoireAlias,
  formatLaboratoireConflictMessage,
  getLaboratoire,
  listLaboratoires,
} from './adminLaboratoiresService.js'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

/**
 * @param {number} status
 * @param {unknown} body
 * @param {{ method?: string, urlIncludes?: string }} [expect]
 */
function mockFetchJson(status, body, expect = {}) {
  /** @type {RequestInit[]} */
  const calls = []
  globalThis.fetch = async (input, init = {}) => {
    calls.push(init)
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
  return calls
}

describe('Lot 1 — adminLaboratoiresService', () => {
  it('liste avec recherche et pagination', async () => {
    mockFetchJson(
      200,
      {
        total: 1,
        limit: 50,
        offset: 0,
        items: [
          {
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
            nom_canonique: 'Pfizer',
            nom_normalise: 'pfizer',
            created_at: '2024-01-01T00:00:00.000Z',
            updated_at: '2024-01-01T00:00:00.000Z',
          },
        ],
      },
      { method: 'GET', urlIncludes: 'q=pfizer.*limit=50.*offset=0' },
    )

    const data = await listLaboratoires({ q: 'pfizer', limit: 50, offset: 0 })
    assert.equal(data.total, 1)
    assert.equal(data.items[0].nom_canonique, 'Pfizer')
  })

  it('création réussie', async () => {
    mockFetchJson(
      201,
      {
        laboratoire: {
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
          nom_canonique: 'Sanofi',
          nom_normalise: 'sanofi',
          created_at: '2024-01-01T00:00:00.000Z',
          updated_at: '2024-01-01T00:00:00.000Z',
        },
      },
      { method: 'POST', urlIncludes: '/api/admin/laboratoires$' },
    )
    const lab = await createLaboratoire('Sanofi')
    assert.equal(lab.nom_canonique, 'Sanofi')
  })

  it('affichage erreur 409 nom + existing', async () => {
    mockFetchJson(409, {
      error: 'Un laboratoire avec ce nom existe déjà',
      code: 'LABORATOIRE_NOM_CONFLICT',
      existing: {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        nom_canonique: 'Pfizer',
        nom_normalise: 'pfizer',
      },
    })

    await assert.rejects(() => createLaboratoire('pfizer'), (err) => {
      assert.equal(err.status, 409)
      assert.equal(
        formatLaboratoireConflictMessage(err),
        'Ce nom est déjà utilisé par « Pfizer ».',
      )
      return true
    })
  })

  it('consultation alias via getLaboratoire', async () => {
    const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
    mockFetchJson(
      200,
      {
        laboratoire: {
          id,
          nom_canonique: 'Pfizer',
          nom_normalise: 'pfizer',
          created_at: null,
          updated_at: null,
        },
        aliases: [
          {
            id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
            laboratoire_id: id,
            alias: 'Pfizer FR',
            alias_normalise: 'pfizer fr',
            source: 'manuel',
            created_at: null,
          },
        ],
      },
      { method: 'GET', urlIncludes: `/api/admin/laboratoires/${id}` },
    )
    const detail = await getLaboratoire(id)
    assert.equal(detail.aliases.length, 1)
    assert.equal(detail.aliases[0].source, 'manuel')
  })

  it('ajout alias + message 409', async () => {
    const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
    mockFetchJson(
      201,
      {
        alias: {
          id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
          laboratoire_id: id,
          alias: 'PFZ',
          alias_normalise: 'pfz',
          source: 'manuel',
          created_at: null,
        },
      },
      { method: 'POST', urlIncludes: `/aliases` },
    )
    const alias = await createLaboratoireAlias(id, 'PFZ')
    assert.equal(alias.alias, 'PFZ')

    mockFetchJson(409, {
      error: 'Cet alias est déjà associé à un laboratoire',
      code: 'LABORATOIRE_ALIAS_CONFLICT',
      existing: { id: 'x', nom_canonique: 'Autre' },
    })
    await assert.rejects(() => createLaboratoireAlias(id, 'PFZ'), (err) => {
      assert.match(
        formatLaboratoireConflictMessage(err),
        /déjà associé à « Autre »/,
      )
      return true
    })
  })
})
