/**
 * F-05 — Validation stricte des noms de zones (création / renommage unitaires).
 * Réutilise {@link normalizeZoneName} partagé avec F-02 (bulk).
 */
import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'
import {
  ZONE_NAME_MAX_LENGTH,
  createZone,
  normalizeZoneName,
  renameZone,
  setProductLogicDbForTests,
} from './productLogic.js'
import { HttpError } from './httpError.js'

const ADMIN_ZONE_SCOPE = Object.freeze({ isAdmin: true, zoneIds: [] })

const PHARMACY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PHARMACY_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ZONE_ID = 7

/** @type {{ withPharmacyCalls: number, lastPharmacyId: string | null, lastValues: unknown[] | null, zoneRow: { id: number, nom_zone: string, is_verified: boolean } }} */
let dbState

function installDbMock() {
  dbState = {
    withPharmacyCalls: 0,
    lastPharmacyId: null,
    lastValues: null,
    zoneRow: {
      id: ZONE_ID,
      nom_zone: 'Frigo',
      is_verified: false,
    },
  }

  setProductLogicDbForTests({
    withPharmacy: async (pharmacyId, queries) => {
      dbState.withPharmacyCalls += 1
      dbState.lastPharmacyId = pharmacyId
      const query = queries[0]
      dbState.lastValues = query?.values ?? null

      const text = String(query?.text ?? '')
      if (text.includes('INSERT INTO zones_stockage')) {
        const nom = query?.values?.[0]
        dbState.zoneRow = {
          id: ZONE_ID,
          nom_zone: String(nom),
          is_verified: false,
        }
        return [[dbState.zoneRow]]
      }
      if (text.includes('UPDATE zones_stockage')) {
        const nom = query?.values?.[0]
        dbState.zoneRow = {
          ...dbState.zoneRow,
          nom_zone: String(nom),
        }
        return [[dbState.zoneRow]]
      }
      return [[dbState.zoneRow]]
    },
    sql: Object.assign(
      (strings, ...values) => ({
        text: Array.from(strings).join('?'),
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

/**
 * @param {unknown} err
 * @param {RegExp | string} [messageMatch]
 */
function assertHttp400(err, messageMatch) {
  assert.ok(err instanceof HttpError, 'doit être une HttpError')
  assert.equal(err.status, 400)
  assert.equal(err.expose, true)
  if (messageMatch) {
    assert.match(String(err.message), messageMatch)
  }
}

const INVALID_NAMES = [
  '',
  '   ',
  ' \t\n ',
  null,
  42,
  true,
  false,
  { nested: true },
  ['Frigo'],
  undefined,
]

beforeEach(() => {
  installDbMock()
})

afterEach(() => {
  setProductLogicDbForTests(null)
})

describe('F-05 — normalizeZoneName', () => {
  it('accepte un nom valide et applique trim', () => {
    assert.equal(normalizeZoneName('  Rayon A  '), 'Rayon A')
  })

  it('accepte exactement 100 caractères', () => {
    const nom = 'a'.repeat(ZONE_NAME_MAX_LENGTH)
    assert.equal(normalizeZoneName(nom), nom)
  })

  it('rejette 101 caractères sans troncature', () => {
    assert.throws(
      () => normalizeZoneName('a'.repeat(101)),
      (err) => {
        assertHttp400(err, /100/)
        return true
      },
    )
  })

  it('rejette types non-string et vides', () => {
    for (const bad of INVALID_NAMES) {
      assert.throws(
        () => normalizeZoneName(bad),
        (err) => {
          assert.ok(err instanceof HttpError && err.status === 400)
          return true
        },
        String(bad),
      )
    }
  })
})

describe('F-05 — createZone', () => {
  it('crée une zone avec un nom valide', async () => {
    const zone = await createZone(PHARMACY_A, 'Frigo')
    assert.equal(zone.nom_zone, 'Frigo')
    assert.equal(dbState.withPharmacyCalls, 1)
    assert.equal(dbState.lastPharmacyId, PHARMACY_A)
    assert.equal(dbState.lastValues?.[0], 'Frigo')
    assert.equal(dbState.lastValues?.[1], PHARMACY_A)
  })

  it('accepte un nom de 100 caractères', async () => {
    const nom = 'b'.repeat(100)
    const zone = await createZone(PHARMACY_A, nom)
    assert.equal(zone.nom_zone, nom)
    assert.equal(dbState.withPharmacyCalls, 1)
  })

  it('trim avant insertion', async () => {
    const zone = await createZone(PHARMACY_A, '  Cave  ')
    assert.equal(zone.nom_zone, 'Cave')
    assert.equal(dbState.lastValues?.[0], 'Cave')
  })

  it('rejette 101 caractères sans écriture DB', async () => {
    await assert.rejects(
      () => createZone(PHARMACY_A, 'c'.repeat(101)),
      (err) => {
        assertHttp400(err, /100/)
        return true
      },
    )
    assert.equal(dbState.withPharmacyCalls, 0)
  })

  it('rejette noms vides / espaces / types invalides sans écriture DB', async () => {
    for (const bad of INVALID_NAMES) {
      dbState.withPharmacyCalls = 0
      await assert.rejects(
        () => createZone(PHARMACY_A, bad),
        (err) => {
          assert.ok(err instanceof HttpError && err.status === 400)
          return true
        },
        String(bad),
      )
      assert.equal(dbState.withPharmacyCalls, 0, String(bad))
    }
  })

  it('isole par pharmacyId (jamais depuis une valeur client)', async () => {
    await createZone(PHARMACY_A, 'Frigo')
    assert.equal(dbState.lastPharmacyId, PHARMACY_A)
    assert.ok(!dbState.lastValues?.includes(PHARMACY_B))
  })
})

describe('F-05 — renameZone', () => {
  it('renomme avec un nom valide', async () => {
    const zone = await renameZone(PHARMACY_A, ZONE_ID, 'Nouveau', ADMIN_ZONE_SCOPE)
    assert.equal(zone.nom_zone, 'Nouveau')
    assert.equal(dbState.withPharmacyCalls, 1)
    assert.equal(dbState.lastPharmacyId, PHARMACY_A)
  })

  it('accepte un nom de 100 caractères', async () => {
    const nom = 'd'.repeat(100)
    const zone = await renameZone(PHARMACY_A, ZONE_ID, nom, ADMIN_ZONE_SCOPE)
    assert.equal(zone.nom_zone, nom)
  })

  it('trim avant mise à jour', async () => {
    const zone = await renameZone(PHARMACY_A, ZONE_ID, '  Rayon B  ', ADMIN_ZONE_SCOPE)
    assert.equal(zone.nom_zone, 'Rayon B')
    assert.equal(dbState.lastValues?.[0], 'Rayon B')
  })

  it('rejette 101 caractères : aucune écriture, nom inchangé', async () => {
    const before = dbState.zoneRow.nom_zone
    await assert.rejects(
      () => renameZone(PHARMACY_A, ZONE_ID, 'e'.repeat(101), ADMIN_ZONE_SCOPE),
      (err) => {
        assertHttp400(err, /100/)
        return true
      },
    )
    assert.equal(dbState.withPharmacyCalls, 0)
    assert.equal(dbState.zoneRow.nom_zone, before)
  })

  it('rejette invalides : aucune écriture, nom existant inchangé', async () => {
    for (const bad of INVALID_NAMES) {
      dbState.zoneRow.nom_zone = 'Original'
      dbState.withPharmacyCalls = 0
      await assert.rejects(
        () => renameZone(PHARMACY_A, ZONE_ID, bad, ADMIN_ZONE_SCOPE),
        (err) => {
          assert.ok(err instanceof HttpError && err.status === 400)
          return true
        },
        String(bad),
      )
      assert.equal(dbState.withPharmacyCalls, 0, String(bad))
      assert.equal(dbState.zoneRow.nom_zone, 'Original', String(bad))
    }
  })

  it('doublon métier → 409 (validation passée, contrainte unique)', async () => {
    setProductLogicDbForTests({
      withPharmacy: async () => {
        dbState.withPharmacyCalls += 1
        throw Object.assign(new Error('duplicate'), { code: '23505' })
      },
      sql: Object.assign(
        (strings, ...values) => ({
          text: Array.from(strings).join('?'),
          values,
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
    await assert.rejects(
      () => renameZone(PHARMACY_A, ZONE_ID, 'Déjà pris', ADMIN_ZONE_SCOPE),
      (err) =>
        err instanceof HttpError &&
        err.status === 409 &&
        /existe déjà/.test(err.message),
    )
    assert.equal(dbState.withPharmacyCalls, 1)
  })
})
