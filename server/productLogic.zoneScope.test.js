/**
 * Filtrage métier par zoneScope (JWT) — sans table d’affectations.
 */
import assert from 'node:assert/strict'
import { describe, it, afterEach } from 'node:test'
import {
  deleteScan,
  listExpiryChecks,
  listExpiryCheckZoneStats,
  listLaboratoires,
  listZones,
  saveScan,
  searchScans,
  setProductLogicDbForTests,
  setScanVerified,
} from './productLogic.js'
import { HttpError } from './httpError.js'

afterEach(() => {
  setProductLogicDbForTests(null)
})

function joinSql(strings) {
  return Array.from(strings).join('?')
}

/** @type {{ text: string, values: unknown[] }[]} */
let captured = []

function installCapture(resultRows = [[]]) {
  captured = []
  setProductLogicDbForTests({
    withPharmacy: async (_pharmacyId, queries) => {
      for (const q of queries) {
        captured.push({
          text: String(q?.text ?? q),
          values: q?.values ?? [],
        })
      }
      if (queries.length === 2) {
        return resultRows.length >= 2 ? resultRows : [[{ total: 0 }], []]
      }
      return resultRows
    },
    sql: Object.assign(
      (strings, ...values) => ({ text: joinSql(strings), values }),
      {
        query(text, values) {
          return { text, values }
        },
        transaction() {},
      },
    ),
  })
}

const staff = { isAdmin: false, zoneIds: [2, 5] }
const admin = { isAdmin: true, zoneIds: [2] }

describe('productLogic — effectiveZoneScope fail-closed', () => {
  it('scope absent / invalide : isAdmin false (pas de bypass)', async () => {
    installCapture([[]])
    await listZones('p')
    assert.equal(captured[0].values[0], false)
    assert.deepEqual(captured[0].values[1], [])

    installCapture([[]])
    await listZones('p', /** @type {any} */ ({ isAdmin: true }))
    assert.equal(captured[0].values[0], false)

    installCapture([[]])
    await assert.rejects(
      () =>
        saveScan('p', {
          gtin: '3400930000007',
          nomProduit: 'Test',
          datePeremption: '2026-12-01',
          zoneId: 1,
        }),
      (err) => err instanceof HttpError && err.status === 403,
    )
  })

  it('admin explicite (isAdmin true) conserve le bypass', async () => {
    installCapture([[]])
    await listZones('p', { isAdmin: true, zoneIds: [] })
    assert.equal(captured[0].values[0], true)
  })
})

describe('productLogic — zoneScope staff', () => {
  it('listZones filtre ANY(zoneIds)', async () => {
    installCapture([[]])
    await listZones('p', staff)
    assert.match(captured[0].text, /id = ANY/i)
    assert.ok(captured[0].values.some((v) => Array.isArray(v) && v.includes(2)))
  })

  it('listLaboratoires lit nom_generique ; summary filtre zone_id', async () => {
    installCapture([[]])
    await listLaboratoires('p', staff)
    assert.match(captured[0].text, /laboratoires_ref/i)
    assert.match(captured[0].text, /nom_generique/i)
    assert.doesNotMatch(captured[0].text, /zone_id = ANY/i)

    installCapture([[]])
    await listExpiryCheckZoneStats('p', {
      year: 2026,
      month: 3,
      zoneScope: staff,
    })
    assert.match(captured[0].text, /zone_id = ANY/i)
  })

  it('listExpiryChecks / searchScans filtrent ; zone hors scope → 403', async () => {
    installCapture([[{ total: 0 }], []])
    await listExpiryChecks('p', {
      year: 2026,
      month: 3,
      zoneScope: staff,
    })
    assert.ok(captured.some((c) => /zone_id = ANY/i.test(c.text)))

    await assert.rejects(
      () =>
        listExpiryChecks('p', {
          year: 2026,
          month: 3,
          zoneId: 9,
          zoneScope: staff,
        }),
      (err) => err instanceof HttpError && err.status === 403,
    )

    installCapture([[]])
    await searchScans('p', { q: 'doliprane', zoneScope: staff })
    assert.ok(captured.some((c) => /zone_id = ANY/i.test(c.text)))
  })

  it('saveScan refuse une zone hors périmètre avant SQL utile', async () => {
    installCapture([[]])
    await assert.rejects(
      () =>
        saveScan('p', {
          gtin: '3400930000007',
          nomProduit: 'Test',
          datePeremption: '2026-12-01',
          zoneId: 9,
          zoneScope: staff,
        }),
      (err) => err instanceof HttpError && err.status === 403,
    )
    assert.equal(captured.length, 0)
  })

  it('setScanVerified / deleteScan ajoutent le filtre zone', async () => {
    const scanId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    installCapture([[{ id: scanId, is_verified: true }]])
    await setScanVerified('p', scanId, true, staff)
    assert.match(captured[0].text, /zone_id = ANY/i)

    installCapture([[{ id: scanId, quantite: 1 }], [{ id: scanId }]])
    // deleteScan fait 2 withPharmacy si qty=1 : select puis delete
    setProductLogicDbForTests({
      withPharmacy: async (_pharmacyId, queries) => {
        for (const q of queries) {
          captured.push({
            text: String(q?.text ?? q),
            values: q?.values ?? [],
          })
        }
        if (/SELECT id, quantite/i.test(String(queries[0]?.text))) {
          return [[{ id: scanId, quantite: 1 }]]
        }
        return [[{ id: scanId }]]
      },
      sql: Object.assign(
        (strings, ...values) => ({ text: joinSql(strings), values }),
        { query() {}, transaction() {} },
      ),
    })
    captured = []
    await deleteScan('p', scanId, staff)
    assert.ok(captured.every((c) => /zone_id = ANY/i.test(c.text)))
  })
})

describe('productLogic — zoneScope admin', () => {
  it('admin : predicate isAdmin true (pas de restriction effective)', async () => {
    installCapture([[]])
    await listZones('p', admin)
    assert.match(captured[0].text, /\$\{?\d*\}?::boolean|true::boolean|=\s*ANY/i)
    // Le booléen admin est passé en premier paramètre du WHERE OR
    assert.equal(captured[0].values[0], true)
  })
})
