/**
 * F-04 — Validation stricte des booléens JSON clients.
 */
import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'
import { AuthError, publicAuthError } from './auth.js'
import { HttpError } from './httpError.js'
import {
  saveScan,
  setProductLogicDbForTests,
  setScanVerified,
  setZoneVerified,
} from './productLogic.js'
import {
  isStrictBoolean,
  readOptionalStrictBoolean,
  readRequiredStrictBoolean,
  requireStrictBoolean,
  strictBooleanInvalidMessage,
  strictBooleanRequiredMessage,
} from './strictBoolean.js'
import {
  setTeamMemberActive,
  setTeamSqlFactoryForTests,
  updateTeamMember,
} from './team.js'

const PHARMACY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const USER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ADMIN_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const STAFF_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const SCAN_ID = '11111111-1111-4111-8111-111111111111'
const ZONE_ID = 42
const DATE = '2027-06-01'

/** Valeurs non-booléennes à rejeter pour chaque champ. */
const INVALID_BOOLEANS = [
  'true',
  'false',
  1,
  0,
  null,
  [],
  {},
  '1',
  '0',
  '',
  NaN,
]

describe('strictBoolean — helper', () => {
  it('isStrictBoolean n’accepte que true/false', () => {
    assert.equal(isStrictBoolean(true), true)
    assert.equal(isStrictBoolean(false), true)
    for (const bad of INVALID_BOOLEANS) {
      assert.equal(isStrictBoolean(bad), false, String(bad))
    }
    assert.equal(isStrictBoolean(undefined), false)
  })

  it('requireStrictBoolean accepte true et false', () => {
    assert.equal(requireStrictBoolean(true, 'flag'), true)
    assert.equal(requireStrictBoolean(false, 'flag'), false)
  })

  it('requireStrictBoolean rejette les non-booléens (400, message explicite)', () => {
    for (const bad of INVALID_BOOLEANS) {
      assert.throws(
        () => requireStrictBoolean(bad, 'flag'),
        (err) =>
          err instanceof HttpError &&
          err.status === 400 &&
          err.expose === true &&
          err.message === strictBooleanInvalidMessage('flag'),
        String(bad),
      )
    }
  })

  it('requireStrictBoolean peut utiliser publicAuthError (AuthError)', () => {
    assert.throws(
      () => requireStrictBoolean('false', 'is_active', publicAuthError),
      (err) =>
        err instanceof AuthError &&
        err.status === 400 &&
        err.message === strictBooleanInvalidMessage('is_active'),
    )
  })

  it('readOptionalStrictBoolean : absent vs true vs false vs invalide', () => {
    assert.deepEqual(readOptionalStrictBoolean({}, 'flag'), { present: false })
    assert.deepEqual(readOptionalStrictBoolean({ other: true }, 'flag'), {
      present: false,
    })
    assert.deepEqual(readOptionalStrictBoolean({ flag: true }, 'flag'), {
      present: true,
      value: true,
    })
    assert.deepEqual(readOptionalStrictBoolean({ flag: false }, 'flag'), {
      present: true,
      value: false,
    })
    assert.throws(
      () => readOptionalStrictBoolean({ flag: 'false' }, 'flag'),
      (err) => err instanceof HttpError && err.status === 400,
    )
  })

  it('readOptionalStrictBoolean : alias (première clé own-property)', () => {
    assert.deepEqual(
      readOptionalStrictBoolean({ isVerified: false }, [
        'is_verified',
        'isVerified',
      ]),
      { present: true, value: false },
    )
    assert.deepEqual(
      readOptionalStrictBoolean(
        { is_verified: true, isVerified: false },
        ['is_verified', 'isVerified'],
      ),
      { present: true, value: true },
    )
  })

  it('readRequiredStrictBoolean : true/false ok ; absent → 400', () => {
    assert.equal(
      readRequiredStrictBoolean({ is_verified: true }, 'is_verified'),
      true,
    )
    assert.equal(
      readRequiredStrictBoolean({ is_verified: false }, 'is_verified'),
      false,
    )
    assert.throws(
      () => readRequiredStrictBoolean({}, 'is_verified'),
      (err) =>
        err instanceof HttpError &&
        err.status === 400 &&
        err.message === strictBooleanRequiredMessage('is_verified'),
    )
    assert.throws(
      () => readRequiredStrictBoolean({ is_verified: 1 }, 'is_verified'),
      (err) =>
        err instanceof HttpError &&
        err.status === 400 &&
        err.message === strictBooleanInvalidMessage('is_verified'),
    )
  })
})

describe('F-04 — is_verified (zones / scans) : pas d’écriture DB si invalide', () => {
  /** @type {{ withPharmacy: number }} */
  let dbCalls

  /**
   * @param {unknown} returnRows
   */
  function installVerifiedDbMock(returnRows) {
    dbCalls = { withPharmacy: 0 }
    setProductLogicDbForTests({
      withPharmacy: async () => {
        dbCalls.withPharmacy += 1
        return [returnRows]
      },
      // sqlImpl`…` est évalué avant withPharmacy — doit rester hors Neon.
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

  afterEach(() => {
    setProductLogicDbForTests(null)
  })

  it('setZoneVerified : true et false acceptés', async () => {
    installVerifiedDbMock([
      { id: ZONE_ID, nom_zone: 'A', is_verified: true },
    ])
    await setZoneVerified(PHARMACY_ID, ZONE_ID, true)
    installVerifiedDbMock([
      { id: ZONE_ID, nom_zone: 'A', is_verified: false },
    ])
    await setZoneVerified(PHARMACY_ID, ZONE_ID, false)
    assert.equal(dbCalls.withPharmacy, 1)
  })

  it('setZoneVerified : invalides → 400, aucune écriture', async () => {
    installVerifiedDbMock([
      { id: ZONE_ID, nom_zone: 'A', is_verified: true },
    ])
    for (const bad of INVALID_BOOLEANS) {
      dbCalls.withPharmacy = 0
      await assert.rejects(
        () => setZoneVerified(PHARMACY_ID, ZONE_ID, bad),
        (err) =>
          err instanceof HttpError &&
          err.status === 400 &&
          err.message === strictBooleanInvalidMessage('is_verified'),
      )
      assert.equal(dbCalls.withPharmacy, 0, String(bad))
    }
  })

  it('setZoneVerified : absent (undefined) → 400, aucune écriture', async () => {
    installVerifiedDbMock([
      { id: ZONE_ID, nom_zone: 'A', is_verified: true },
    ])
    await assert.rejects(
      () => setZoneVerified(PHARMACY_ID, ZONE_ID, undefined),
      (err) => err instanceof HttpError && err.status === 400,
    )
    assert.equal(dbCalls.withPharmacy, 0)
  })

  it('setScanVerified : true et false acceptés', async () => {
    installVerifiedDbMock([{ id: SCAN_ID, is_verified: true }])
    await setScanVerified(PHARMACY_ID, SCAN_ID, true)
    installVerifiedDbMock([{ id: SCAN_ID, is_verified: false }])
    await setScanVerified(PHARMACY_ID, SCAN_ID, false)
    assert.equal(dbCalls.withPharmacy, 1)
  })

  it('setScanVerified : invalides → 400, aucune écriture', async () => {
    installVerifiedDbMock([{ id: SCAN_ID, is_verified: true }])
    for (const bad of INVALID_BOOLEANS) {
      dbCalls.withPharmacy = 0
      await assert.rejects(
        () => setScanVerified(PHARMACY_ID, SCAN_ID, bad),
        (err) =>
          err instanceof HttpError &&
          err.status === 400 &&
          err.message === strictBooleanInvalidMessage('is_verified'),
      )
      assert.equal(dbCalls.withPharmacy, 0, String(bad))
    }
  })
})

describe('F-04 — nomManuel (saveScan) : facultatif, strict si présent', () => {
  /** @type {{ withPharmacy: number }} */
  let dbCalls

  function installSaveScanMock() {
    dbCalls = { withPharmacy: 0 }
    setProductLogicDbForTests({
      withPharmacy: async () => {
        dbCalls.withPharmacy += 1
        return [
          [
            {
              id: SCAN_ID,
              nom_produit: 'Produit',
              date_peremption: DATE,
              quantite: 1,
            },
          ],
        ]
      },
      sql: Object.assign(
        () => ({
          then(resolve, reject) {
            return Promise.resolve([]).then(resolve, reject)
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

  beforeEach(installSaveScanMock)
  afterEach(() => setProductLogicDbForTests(null))

  const base = {
    gtin: '3400930000000',
    nomProduit: 'Produit test',
    datePeremption: DATE,
    zoneId: ZONE_ID,
    typeProduit: 'medicament',
    userId: USER_ID,
  }

  it('true et false acceptés', async () => {
    await saveScan(PHARMACY_ID, { ...base, nomManuel: true })
    await saveScan(PHARMACY_ID, { ...base, nomManuel: false })
    assert.equal(dbCalls.withPharmacy, 2)
  })

  it('absent → défaut false, écriture autorisée', async () => {
    await saveScan(PHARMACY_ID, { ...base })
    assert.equal(dbCalls.withPharmacy, 1)
  })

  it('invalides → 400, aucune écriture', async () => {
    for (const bad of INVALID_BOOLEANS) {
      dbCalls.withPharmacy = 0
      await assert.rejects(
        () => saveScan(PHARMACY_ID, { ...base, nomManuel: bad }),
        (err) =>
          err instanceof HttpError &&
          err.status === 400 &&
          err.message === strictBooleanInvalidMessage('nomManuel'),
      )
      assert.equal(dbCalls.withPharmacy, 0, String(bad))
    }
  })
})

describe('F-04 — is_active (équipe) : facultatif, strict si présent', () => {
  /** @type {number} */
  let sqlCalls
  /** @type {{ id: string, email: string, nom: string, role: string, is_active: boolean, session_version: number, created_at: string, pharmacy_id: string }} */
  let staffRow

  beforeEach(() => {
    sqlCalls = 0
    staffRow = {
      id: STAFF_ID,
      email: 'staff@test.local',
      nom: 'Staff',
      role: 'staff',
      is_active: true,
      session_version: 0,
      created_at: new Date().toISOString(),
      pharmacy_id: PHARMACY_ID,
    }

    setTeamSqlFactoryForTests(() => {
      /** @param {TemplateStringsArray} strings */
      const sql = (strings, ...values) => {
        sqlCalls += 1
        const text = strings.join(' ')
        const normalized = text.replace(/\s+/g, ' ')

        // Mutations + audit CTE avant le SELECT final (même fragment de colonnes).
        if (
          normalized.includes('WITH locked_admins') &&
          normalized.includes('is_active = false')
        ) {
          const pharmacyId = String(values[0])
          const targetId = String(values[1])
          if (
            targetId === STAFF_ID &&
            pharmacyId === PHARMACY_ID &&
            staffRow.is_active
          ) {
            staffRow.is_active = false
            staffRow.session_version += 1
            return Promise.resolve([{ ...staffRow }])
          }
          return Promise.resolve([])
        }

        if (
          normalized.includes('SET is_active = true') &&
          normalized.includes('is_active = false')
        ) {
          const targetId = String(values[0])
          const pharmacyId = String(values[1])
          if (
            targetId === STAFF_ID &&
            pharmacyId === PHARMACY_ID &&
            !staffRow.is_active
          ) {
            staffRow.is_active = true
            return Promise.resolve([{ ...staffRow }])
          }
          return Promise.resolve([])
        }

        if (
          normalized.includes(
            'SELECT id, email, nom, role, is_active, session_version, created_at',
          ) &&
          normalized.includes('LIMIT 1')
        ) {
          const targetId = String(values[0])
          const pharmacyId = String(values[1])
          if (targetId === STAFF_ID && pharmacyId === PHARMACY_ID) {
            return Promise.resolve([{ ...staffRow }])
          }
          return Promise.resolve([])
        }

        throw new Error(`SQL inattendue dans test F-04 is_active: ${text}`)
      }
      return sql
    })
  })

  afterEach(() => {
    setTeamSqlFactoryForTests(null)
  })

  it('true et false acceptés (setTeamMemberActive)', async () => {
    const off = await setTeamMemberActive(
      PHARMACY_ID,
      ADMIN_ID,
      STAFF_ID,
      false,
    )
    assert.equal(off.is_active, false)
    const on = await setTeamMemberActive(
      PHARMACY_ID,
      ADMIN_ID,
      STAFF_ID,
      true,
    )
    assert.equal(on.is_active, true)
  })

  it('invalides → 400 AuthError, aucune requête SQL', async () => {
    for (const bad of INVALID_BOOLEANS) {
      sqlCalls = 0
      await assert.rejects(
        () => setTeamMemberActive(PHARMACY_ID, ADMIN_ID, STAFF_ID, bad),
        (err) =>
          err instanceof AuthError &&
          err.status === 400 &&
          err.message === strictBooleanInvalidMessage('is_active'),
      )
      assert.equal(sqlCalls, 0, String(bad))
      assert.equal(staffRow.is_active, true, String(bad))
    }
  })

  it('updateTeamMember : is_active absent → pas de rejet booléen', async () => {
    await assert.rejects(
      () => updateTeamMember(PHARMACY_ID, ADMIN_ID, STAFF_ID, {}),
      (err) =>
        err instanceof AuthError &&
        err.status === 400 &&
        err.message === 'Aucune modification fournie',
    )
    assert.equal(sqlCalls, 0)
  })

  it('updateTeamMember : is_active invalide → 400, aucune SQL', async () => {
    for (const bad of [...INVALID_BOOLEANS, undefined]) {
      sqlCalls = 0
      await assert.rejects(
        () =>
          updateTeamMember(PHARMACY_ID, ADMIN_ID, STAFF_ID, {
            is_active: /** @type {any} */ (bad),
          }),
        (err) =>
          err instanceof AuthError &&
          err.status === 400 &&
          err.message === strictBooleanInvalidMessage('is_active'),
      )
      assert.equal(sqlCalls, 0, String(bad))
      assert.equal(staffRow.is_active, true, String(bad))
    }
  })

  it('updateTeamMember : is_active true/false acceptés', async () => {
    const off = await updateTeamMember(PHARMACY_ID, ADMIN_ID, STAFF_ID, {
      is_active: false,
    })
    assert.equal(off.is_active, false)
    const on = await updateTeamMember(PHARMACY_ID, ADMIN_ID, STAFF_ID, {
      is_active: true,
    })
    assert.equal(on.is_active, true)
  })
})
