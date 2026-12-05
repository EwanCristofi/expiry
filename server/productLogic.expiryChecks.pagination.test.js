/**
 * F-07 — Pagination et agrégats de listExpiryChecks.
 */
import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'
import {
  EXPIRY_CHECKS_DEFAULT_LIMIT,
  EXPIRY_CHECKS_MAX_LIMIT,
  EXPIRY_CHECKS_MAX_OFFSET,
  EXPIRY_CHECKS_OFFSET_TOO_LARGE_MESSAGE,
  listExpiryChecks,
  listExpiryCheckZoneStats,
  normalizeExpiryChecksPagination,
  setProductLogicDbForTests,
  setScanVerified,
} from './productLogic.js'
import { HttpError } from './httpError.js'

const ADMIN_ZONE_SCOPE = Object.freeze({ isAdmin: true, zoneIds: [] })

const PHARMACY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PHARMACY_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

/** @type {{
 *   withPharmacyCalls: Array<{ pharmacyId: string, queries: Array<{ text: string, values: unknown[] }> }>,
 *   countTotal: number,
 *   pageRows: Array<object>,
 *   statsRows: Array<object>,
 * }} */
let dbState

function joinSql(strings) {
  return Array.from(strings).join('?')
}

function makeScanRow(index, overrides = {}) {
  const id = `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`
  return {
    id,
    code_gtin: `340093000${String(index).padStart(4, '0')}`,
    nom_produit: `Produit ${String(index).padStart(3, '0')}`,
    date_peremption: '2027-06-15',
    date_scan: `2026-01-${String((index % 28) + 1).padStart(2, '0')}T10:00:00.000Z`,
    quantite: 1,
    is_verified: false,
    zone_id: 1,
    nom_zone: 'Frigo',
    ...overrides,
  }
}

/**
 * @param {{
 *   countTotal?: number,
 *   pageRows?: Array<object>,
 *   statsRows?: Array<object>,
 * }} [options]
 */
function installDbMock(options = {}) {
  dbState = {
    withPharmacyCalls: [],
    countTotal: options.countTotal ?? 0,
    pageRows: options.pageRows ?? [],
    statsRows: options.statsRows ?? [],
  }

  setProductLogicDbForTests({
    withPharmacy: async (pharmacyId, queries) => {
      const normalized = queries.map((q) => ({
        text: q?.text ?? String(q ?? ''),
        values: q?.values ?? [],
      }))
      dbState.withPharmacyCalls.push({ pharmacyId, queries: normalized })

      const texts = normalized.map((q) => q.text)
      // Agrégats zones : une seule requête GROUP BY.
      if (texts.length === 1 && /GROUP BY/i.test(texts[0])) {
        return [dbState.statsRows]
      }
      // setScanVerified : UPDATE … RETURNING
      if (texts.length === 1 && /UPDATE\s+scans/i.test(texts[0])) {
        const row = dbState.pageRows[0] ?? {
          id: normalized[0].values[1] ?? 'scan-id',
          is_verified: normalized[0].values[0],
        }
        return [[{ id: row.id, is_verified: normalized[0].values[0] }]]
      }
      // listExpiryChecks : COUNT puis page LIMIT/OFFSET
      if (texts.length === 2) {
        return [[{ total: dbState.countTotal }], dbState.pageRows]
      }
      throw new Error(`withPharmacy mock: requêtes inattendues (${texts.length})`)
    },
    sql: Object.assign(
      (strings, ...values) => ({
        text: joinSql(strings),
        values,
        then(resolve, reject) {
          return Promise.reject(
            new Error('sql direct inattendu (withPharmacy attendu)'),
          ).then(resolve, reject)
        },
      }),
      {
        query() {
          throw new Error('sql.query unexpected')
        },
        transaction() {
          throw new Error('sql.transaction unexpected')
        },
      },
    ),
  })
}

beforeEach(() => {
  installDbMock()
})

afterEach(() => {
  setProductLogicDbForTests(null)
})

describe('F-07 — constantes et normalisation', () => {
  it('défaut 100 / max 200 / offset max borné', () => {
    assert.equal(EXPIRY_CHECKS_DEFAULT_LIMIT, 100)
    assert.equal(EXPIRY_CHECKS_MAX_LIMIT, 200)
    assert.equal(EXPIRY_CHECKS_MAX_OFFSET, 10_000)
  })

  it('pagination par défaut', () => {
    assert.deepEqual(normalizeExpiryChecksPagination(undefined, undefined), {
      limit: 100,
      offset: 0,
    })
  })

  it('taille de page personnalisée', () => {
    assert.deepEqual(normalizeExpiryChecksPagination(50, 100), {
      limit: 50,
      offset: 100,
    })
  })

  it('plafonne limit à 200', () => {
    assert.deepEqual(normalizeExpiryChecksPagination(9999, 0), {
      limit: 200,
      offset: 0,
    })
  })

  it('paramètres invalides → valeurs sûres', () => {
    assert.deepEqual(normalizeExpiryChecksPagination('abc', -5), {
      limit: 100,
      offset: 0,
    })
    assert.deepEqual(normalizeExpiryChecksPagination(0, NaN), {
      limit: 100,
      offset: 0,
    })
    assert.deepEqual(normalizeExpiryChecksPagination(null, 'x'), {
      limit: 100,
      offset: 0,
    })
  })

  it('offset > 10 000 → 400 explicite (pas de clamp silencieux)', () => {
    assert.throws(
      () => normalizeExpiryChecksPagination(100, EXPIRY_CHECKS_MAX_OFFSET + 1),
      (err) =>
        err instanceof HttpError &&
        err.status === 400 &&
        err.message === EXPIRY_CHECKS_OFFSET_TOO_LARGE_MESSAGE,
    )
    assert.throws(
      () => normalizeExpiryChecksPagination(100, 999_999),
      (err) => err instanceof HttpError && err.status === 400,
    )
  })

  it('offset = 10 000 encore accepté', () => {
    assert.deepEqual(
      normalizeExpiryChecksPagination(100, EXPIRY_CHECKS_MAX_OFFSET),
      { limit: 100, offset: EXPIRY_CHECKS_MAX_OFFSET },
    )
  })
})

describe('F-07 — listExpiryChecks pagination', () => {
  it('page par défaut (limit 100, offset 0) + LIMIT/OFFSET SQL', async () => {
    const rows = [makeScanRow(1), makeScanRow(2)]
    installDbMock({ countTotal: 2, pageRows: rows })

    const page = await listExpiryChecks(PHARMACY_A, {
      zoneScope: ADMIN_ZONE_SCOPE,
      year: 2027,
      month: 6,
      status: 'all',
    })

    assert.equal(page.limit, 100)
    assert.equal(page.offset, 0)
    assert.equal(page.total, 2)
    assert.equal(page.items.length, 2)
    assert.equal(page.items[0].nom_produit, 'Produit 001')

    const call = dbState.withPharmacyCalls[0]
    assert.equal(call.pharmacyId, PHARMACY_A)
    assert.equal(call.queries.length, 2)
    assert.match(call.queries[0].text, /COUNT\(\*\)/i)
    assert.match(call.queries[1].text, /LIMIT\s*\?/i)
    assert.match(call.queries[1].text, /OFFSET\s*\?/i)
    // limit puis offset en fin de values de la requête page
    const pageValues = call.queries[1].values
    assert.equal(pageValues[pageValues.length - 2], 100)
    assert.equal(pageValues[pageValues.length - 1], 0)
  })

  it('taille de page personnalisée (ex. 25)', async () => {
    installDbMock({ countTotal: 40, pageRows: [makeScanRow(1)] })
    const page = await listExpiryChecks(PHARMACY_A, {
      zoneScope: ADMIN_ZONE_SCOPE,
      year: 2027,
      month: 6,
      limit: 25,
      offset: 25,
      status: 'all',
    })
    assert.equal(page.limit, 25)
    assert.equal(page.offset, 25)
    const pageValues = dbState.withPharmacyCalls[0].queries[1].values
    assert.equal(pageValues.at(-2), 25)
    assert.equal(pageValues.at(-1), 25)
  })

  it('plafonne à 200 même si le client demande plus', async () => {
    installDbMock({ countTotal: 500, pageRows: [] })
    const page = await listExpiryChecks(PHARMACY_A, {
      zoneScope: ADMIN_ZONE_SCOPE,
      year: 2027,
      month: 6,
      limit: 10_000,
      status: 'all',
    })
    assert.equal(page.limit, 200)
    const pageValues = dbState.withPharmacyCalls[0].queries[1].values
    assert.equal(pageValues.at(-2), 200)
  })

  it('absence de résultats', async () => {
    installDbMock({ countTotal: 0, pageRows: [] })
    const page = await listExpiryChecks(PHARMACY_A, {
      zoneScope: ADMIN_ZONE_SCOPE,
      year: 2027,
      month: 6,
      status: 'all',
    })
    assert.deepEqual(page.items, [])
    assert.equal(page.total, 0)
  })

  it('mois invalide → 400', async () => {
    await assert.rejects(
      () => listExpiryChecks(PHARMACY_A, { year: 2027, month: 13 }),
      (err) => err instanceof HttpError && err.status === 400,
    )
    assert.equal(dbState.withPharmacyCalls.length, 0)
  })

  it('offset > 10 000 → 400 sans requête SQL', async () => {
    await assert.rejects(
      () =>
        listExpiryChecks(PHARMACY_A, {
      zoneScope: ADMIN_ZONE_SCOPE,
          year: 2027,
          month: 6,
          status: 'all',
          offset: EXPIRY_CHECKS_MAX_OFFSET + 1,
        }),
      (err) =>
        err instanceof HttpError &&
        err.status === 400 &&
        err.message === EXPIRY_CHECKS_OFFSET_TOO_LARGE_MESSAGE,
    )
    assert.equal(dbState.withPharmacyCalls.length, 0)
  })

  it('pages successives sans doublons (jeu stable)', async () => {
    const all = Array.from({ length: 5 }, (_, i) => makeScanRow(i + 1))

    installDbMock({ countTotal: 5, pageRows: all.slice(0, 2) })
    const page1 = await listExpiryChecks(PHARMACY_A, {
      zoneScope: ADMIN_ZONE_SCOPE,
      year: 2027,
      month: 6,
      limit: 2,
      offset: 0,
      status: 'all',
      sort: 'date',
    })

    installDbMock({ countTotal: 5, pageRows: all.slice(2, 4) })
    const page2 = await listExpiryChecks(PHARMACY_A, {
      zoneScope: ADMIN_ZONE_SCOPE,
      year: 2027,
      month: 6,
      limit: 2,
      offset: 2,
      status: 'all',
      sort: 'date',
    })

    installDbMock({ countTotal: 5, pageRows: all.slice(4, 5) })
    const page3 = await listExpiryChecks(PHARMACY_A, {
      zoneScope: ADMIN_ZONE_SCOPE,
      year: 2027,
      month: 6,
      limit: 2,
      offset: 4,
      status: 'all',
      sort: 'date',
    })

    const ids = [...page1.items, ...page2.items, ...page3.items].map((r) => r.id)
    assert.equal(ids.length, 5)
    assert.equal(new Set(ids).size, 5)
    assert.deepEqual(
      ids,
      all.map((r) => String(r.id)),
    )
  })

  it('tri stable : ORDER BY inclut s.id', async () => {
    installDbMock({ countTotal: 1, pageRows: [makeScanRow(1)] })
    await listExpiryChecks(PHARMACY_A, {
      zoneScope: ADMIN_ZONE_SCOPE,
      year: 2027,
      month: 6,
      status: 'all',
      sort: 'name',
    })
    const pageSql = dbState.withPharmacyCalls[0].queries[1].text
    assert.match(pageSql, /s\.id\s+ASC/i)
  })

  it('isolation : pharmacyId de session uniquement (pas de param client)', async () => {
    installDbMock({ countTotal: 0, pageRows: [] })
    await listExpiryChecks(PHARMACY_A, {
      zoneScope: ADMIN_ZONE_SCOPE,
      year: 2027,
      month: 6,
      status: 'all',
      // @ts-expect-error — tentative d'injection côté options
      pharmacyId: PHARMACY_B,
    })
    assert.equal(dbState.withPharmacyCalls[0].pharmacyId, PHARMACY_A)

    // Aucune value des requêtes ne doit être PHARMACY_B
    for (const q of dbState.withPharmacyCalls[0].queries) {
      assert.ok(!q.values.includes(PHARMACY_B))
    }
  })

  it('paramètres de pagination ne changent pas le tenant', async () => {
    installDbMock({ countTotal: 0, pageRows: [] })
    await listExpiryChecks(PHARMACY_B, {
      zoneScope: ADMIN_ZONE_SCOPE,
      year: 2027,
      month: 6,
      limit: 200,
      offset: 50,
      zoneId: 99,
      status: 'all',
    })
    assert.equal(dbState.withPharmacyCalls[0].pharmacyId, PHARMACY_B)
    assert.equal(dbState.withPharmacyCalls.length, 1)
  })
})

describe('F-07 — agrégats zones', () => {
  it('totaux par zone sur l’ensemble du mois', async () => {
    installDbMock({
      statsRows: [
        { zone_id: 1, nom_zone: 'Frigo', total: 12, pending: 5 },
        { zone_id: 2, nom_zone: 'Gondole', total: 8, pending: 8 },
      ],
    })
    const summary = await listExpiryCheckZoneStats(PHARMACY_A, {
      year: 2027,
      month: 6,
      zoneScope: ADMIN_ZONE_SCOPE,
    })
    assert.equal(summary.total, 20)
    assert.equal(summary.pending, 13)
    assert.equal(summary.zones.length, 2)
    assert.equal(summary.zones[0].nom_zone, 'Frigo')
    assert.equal(dbState.withPharmacyCalls[0].pharmacyId, PHARMACY_A)
    assert.match(dbState.withPharmacyCalls[0].queries[0].text, /GROUP BY/i)
    assert.ok(!/LIMIT/i.test(dbState.withPharmacyCalls[0].queries[0].text))
  })

  it('mois vide → agrégats à zéro', async () => {
    installDbMock({ statsRows: [] })
    const summary = await listExpiryCheckZoneStats(PHARMACY_A, {
      year: 2027,
      month: 1,
      zoneScope: ADMIN_ZONE_SCOPE,
    })
    assert.deepEqual(summary, { zones: [], total: 0, pending: 0 })
  })
})

describe('F-07 — setScanVerified (non-régression actions)', () => {
  it('marque un contrôle vérifié dans le périmètre pharmacie', async () => {
    const scanId = '11111111-1111-4111-8111-000000000001'
    installDbMock({
      pageRows: [{ id: scanId, is_verified: true }],
    })
    const result = await setScanVerified(PHARMACY_A, scanId, true, ADMIN_ZONE_SCOPE)
    assert.equal(result.id, scanId)
    assert.equal(result.is_verified, true)
    assert.equal(dbState.withPharmacyCalls[0].pharmacyId, PHARMACY_A)
  })
})
