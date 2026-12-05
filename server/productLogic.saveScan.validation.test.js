/**
 * Validation serveur de saveScan (GTIN + nomProduit) et non-régression parapharma_ref.
 */
import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'
import {
  parseScanExpiryDate,
  saveScan,
  SCAN_EXPIRY_DATE_INVALID_MESSAGE,
  SCAN_GTIN_CHECK_DIGIT_INVALID_MESSAGE,
  SCAN_TYPE_PRODUIT_INVALID_MESSAGE,
  SCAN_ZONE_ID_INVALID_MESSAGE,
  setSaveScanDbForTests,
} from './productLogic.js'
import { PARAPHARMA_REF_STATUS } from './parapharmaRefQuota.js'
import { HttpError } from './httpError.js'

const ADMIN_ZONE_SCOPE = Object.freeze({ isAdmin: true, zoneIds: [] })
const PHARMACY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const USER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ZONE_ID = 1
const DATE = '2027-06-01'

/** @type {{ withPharmacy: number, sql: Array<{ text: string, values: unknown[] }>, scanValues: unknown[] | null }} */
let dbCalls

function joinSql(strings) {
  return Array.from(strings).join('?')
}

/**
 * Simule Neon : le tagged-template construit une requête ;
 * elle n'est « exécutée » que via withPharmacy ou await.
 * L'appel quota passe par `try_create_parapharma_ref` (mock ledger en mémoire).
 */
function installDbMock(options = {}) {
  const refStore = options.refStore ?? new Map()
  /** @type {Map<string, { pharmacyId: string, userId: string }>} */
  const ledger = options.ledger ?? new Map()
  const scanNomByCall = options.scanNomByCall ?? []
  const quotaLimit = options.quotaLimit ?? 100
  /** @type {((args: { gtin: string, pharmacyId: string }) => 'created' | 'already_exists' | 'quota_exceeded') | null} */
  const forceStatus = options.forceStatus ?? null

  dbCalls = { withPharmacy: 0, sql: [], scanValues: null }

  setSaveScanDbForTests({
    withPharmacy: async (_pharmacyId, queries) => {
      dbCalls.withPharmacy += 1
      const scanQuery = queries[0]
      dbCalls.scanValues = scanQuery?.values ?? null
      // Option de test FAIL-03 : simuler une erreur PG uniquement sur l'INSERT scans.
      if (options.scanInsertError) {
        throw options.scanInsertError
      }
      const nom =
        scanNomByCall.length > 0
          ? scanNomByCall.shift()
          : (options.defaultScanNom ??
            scanQuery?.values?.[1] ??
            'Produit test')
      return [
        [
          {
            id: '11111111-1111-4111-8111-111111111111',
            nom_produit: nom,
            date_peremption: DATE,
            quantite: 1,
          },
        ],
      ]
    },
    sql: Object.assign(
      (strings, ...values) => {
        const text = joinSql(strings)
        const query = {
          text,
          values,
          then(resolve, reject) {
            dbCalls.sql.push({ text, values })
            if (text.includes('try_create_parapharma_ref')) {
              const [gtin, nom, pharmacyId, userId, limit] = values
              if (forceStatus) {
                const status = forceStatus({ gtin, pharmacyId, userId, nom })
                return Promise.resolve([{ status, created: status === 'created' }]).then(
                  resolve,
                  reject,
                )
              }
              if (refStore.has(gtin)) {
                return Promise.resolve([
                  { status: 'already_exists', created: false },
                ]).then(resolve, reject)
              }
              const monthCount = [...ledger.values()].filter(
                (row) => row.pharmacyId === pharmacyId,
              ).length
              const max = Number(limit ?? quotaLimit)
              if (monthCount >= max) {
                return Promise.resolve([
                  { status: 'quota_exceeded', created: false },
                ]).then(resolve, reject)
              }
              refStore.set(gtin, nom)
              ledger.set(gtin, { pharmacyId, userId })
              return Promise.resolve([{ status: 'created', created: true }]).then(
                resolve,
                reject,
              )
            }
            return Promise.resolve([]).then(resolve, reject)
          },
        }
        return query
      },
      {
        query: () => {
          throw new Error('sql.query unexpected in saveScan tests')
        },
        transaction: () => {
          throw new Error('sql.transaction unexpected in saveScan tests')
        },
      },
    ),
  })

  return { refStore, ledger }
}

beforeEach(() => {
  installDbMock()
})

afterEach(() => {
  setSaveScanDbForTests(null)
})

async function expectRejection(payload, messagePattern) {
  dbCalls = { withPharmacy: 0, sql: [], scanValues: null }
  await assert.rejects(
    () =>
      saveScan(PHARMACY_ID, {
        datePeremption: DATE,
        zoneId: ZONE_ID,
        typeProduit: 'parapharma',
        userId: USER_ID,
        zoneScope: ADMIN_ZONE_SCOPE,
        ...payload,
      }),
    messagePattern,
  )
  assert.equal(dbCalls.withPharmacy, 0, 'withPharmacy ne doit pas être appelé')
  assert.equal(dbCalls.sql.length, 0, 'sql ne doit pas être exécuté')
}

describe('saveScan — GTIN acceptés', () => {
  for (const gtin of [
    '12345670',
    '123456789012',
    '3400930000007',
    '01234567890128',
  ]) {
    it(`accepte ${gtin.length} chiffres (${gtin})`, async () => {
      const result = await saveScan(PHARMACY_ID, {
        gtin,
        nomProduit: 'Crème hydratante',
        datePeremption: DATE,
        zoneId: ZONE_ID,
        zoneScope: ADMIN_ZONE_SCOPE,
        typeProduit: 'parapharma',
        nomManuel: true,
        userId: USER_ID,
      })
      assert.equal(result.id, '11111111-1111-4111-8111-111111111111')
      assert.equal(result.parapharma_ref_status, PARAPHARMA_REF_STATUS.CREATED)
      assert.equal(dbCalls.withPharmacy, 1)
      assert.equal(dbCalls.scanValues[0], gtin)
      assert.equal(dbCalls.sql.length, 1)
      assert.equal(dbCalls.sql[0].values[0], gtin)
      assert.match(dbCalls.sql[0].text, /try_create_parapharma_ref/)
    })
  }

  it('normalise les espaces autour du GTIN', async () => {
    await saveScan(PHARMACY_ID, {
      gtin: '  3400930000007  ',
      nomProduit: 'Test',
      datePeremption: DATE,
      zoneId: ZONE_ID,
      zoneScope: ADMIN_ZONE_SCOPE,
      typeProduit: 'parapharma',
      nomManuel: true,
      userId: USER_ID,
    })
    assert.equal(dbCalls.withPharmacy, 1)
    assert.equal(dbCalls.scanValues[0], '3400930000007')
    assert.equal(dbCalls.sql[0].values[0], '3400930000007')
  })
})

describe('saveScan — GTIN rejetés', () => {
  it('rejette une chaîne vide', async () => {
    await expectRejection({ gtin: '' }, /GTIN invalide/)
  })

  it('rejette des espaces seuls', async () => {
    await expectRejection({ gtin: '   ' }, /GTIN invalide/)
  })

  it('rejette des lettres', async () => {
    await expectRejection({ gtin: '340093000000A' }, /GTIN invalide/)
  })

  it('rejette des caractères spéciaux', async () => {
    await expectRejection({ gtin: '34009300-0000' }, /GTIN invalide/)
  })

  it('rejette 7 chiffres', async () => {
    await expectRejection({ gtin: '1234567' }, /GTIN invalide/)
  })

  it('rejette 9 chiffres', async () => {
    await expectRejection({ gtin: '123456789' }, /GTIN invalide/)
  })

  it('rejette 11 chiffres', async () => {
    await expectRejection({ gtin: '12345678901' }, /GTIN invalide/)
  })

  it('rejette 15 chiffres', async () => {
    await expectRejection({ gtin: '123456789012345' }, /GTIN invalide/)
  })

  it('rejette un nombre JSON', async () => {
    await expectRejection({ gtin: 3400930000000 }, /chaîne de caractères/)
  })

  it('rejette null', async () => {
    await expectRejection({ gtin: null }, /chaîne de caractères/)
  })

  it('rejette une valeur absente', async () => {
    await expectRejection({}, /chaîne de caractères/)
  })
})

describe('FAIL-04 — chiffre de contrôle GS1 Mod-10', () => {
  const validByLength = [
    ['GTIN-8', '96385074'],
    ['GTIN-12', '042100005264'],
    ['GTIN-13', '5901234123457'],
    ['GTIN-14', '09501101530003'],
  ]

  const invalidByLength = [
    ['GTIN-8', '96385075'],
    ['GTIN-12', '042100005265'],
    ['GTIN-13', '5901234123458'],
    ['GTIN-14', '09501101530004'],
  ]

  for (const [label, gtin] of validByLength) {
    it(`accepte ${label} de référence (${gtin})`, async () => {
      await saveScan(PHARMACY_ID, {
        gtin,
        nomProduit: 'Réf GS1',
        datePeremption: DATE,
        zoneId: ZONE_ID,
        zoneScope: ADMIN_ZONE_SCOPE,
        typeProduit: 'medicament',
        nomManuel: false,
        userId: USER_ID,
      })
      assert.equal(dbCalls.withPharmacy, 1)
      assert.equal(dbCalls.scanValues[0], gtin)
      assert.equal(dbCalls.sql.length, 0)
    })
  }

  for (const [label, gtin] of invalidByLength) {
    it(`refuse ${label} mauvais check digit (${gtin}) sans SQL`, async () => {
      await expectRejection({ gtin, nomProduit: 'x' }, (err) => {
        assert.equal(err.status, 400)
        assert.equal(err.message, SCAN_GTIN_CHECK_DIGIT_INVALID_MESSAGE)
        return true
      })
    })
  }

  for (const gtin of [
    '9501101530003',
    '0042100005264',
    '12345670',
    '123456789012',
    '01234567890128',
    '3400930000007',
  ]) {
    it(`accepte le GTIN valide ${gtin}`, async () => {
      await saveScan(PHARMACY_ID, {
        gtin,
        nomProduit: 'OK',
        datePeremption: DATE,
        zoneId: ZONE_ID,
        zoneScope: ADMIN_ZONE_SCOPE,
        typeProduit: 'medicament',
        nomManuel: false,
        userId: USER_ID,
      })
      assert.equal(dbCalls.withPharmacy, 1)
      assert.equal(dbCalls.scanValues[0], gtin)
    })
  }

  it('refuse 3400930000000 (check digit incorrect) sans SQL', async () => {
    await expectRejection(
      { gtin: '3400930000000', nomProduit: 'x' },
      (err) => {
        assert.equal(err.status, 400)
        assert.equal(err.message, SCAN_GTIN_CHECK_DIGIT_INVALID_MESSAGE)
        return true
      },
    )
  })
})

describe('saveScan — noms', () => {
  it('accepte un nom avec accents', async () => {
    const { refStore } = installDbMock()
    const result = await saveScan(PHARMACY_ID, {
      gtin: '3400930000007',
      nomProduit: 'Crème hydratée été',
      datePeremption: DATE,
      zoneId: ZONE_ID,
      zoneScope: ADMIN_ZONE_SCOPE,
      typeProduit: 'parapharma',
      nomManuel: true,
      userId: USER_ID,
    })
    assert.equal(result.nom_produit, 'Crème hydratée été')
    assert.equal(refStore.get('3400930000007'), 'Crème hydratée été')
  })

  it('applique trim sur le nom', async () => {
    const { refStore } = installDbMock()
    await saveScan(PHARMACY_ID, {
      gtin: '3400930000007',
      nomProduit: '  Produit trim  ',
      datePeremption: DATE,
      zoneId: ZONE_ID,
      zoneScope: ADMIN_ZONE_SCOPE,
      typeProduit: 'parapharma',
      nomManuel: true,
      userId: USER_ID,
    })
    assert.equal(dbCalls.scanValues[1], 'Produit trim')
    assert.equal(refStore.get('3400930000007'), 'Produit trim')
  })

  it('rejette un nom vide avec nomManuel', async () => {
    await expectRejection(
      {
        gtin: '3400930000007',
        nomProduit: '',
        nomManuel: true,
        typeProduit: 'parapharma',
      },
      /obligatoire/,
    )
  })

  it('rejette un nom uniquement espaces avec nomManuel', async () => {
    await expectRejection(
      {
        gtin: '3400930000007',
        nomProduit: '   ',
        nomManuel: true,
        typeProduit: 'inconnu',
      },
      /obligatoire/,
    )
  })

  it('accepte un nom de 255 caractères', async () => {
    const nom = 'é'.repeat(255)
    installDbMock()
    await saveScan(PHARMACY_ID, {
      gtin: '3400930000007',
      nomProduit: nom,
      datePeremption: DATE,
      zoneId: ZONE_ID,
      zoneScope: ADMIN_ZONE_SCOPE,
      typeProduit: 'parapharma',
      nomManuel: true,
      userId: USER_ID,
    })
    assert.equal(dbCalls.sql[0].values[1], nom)
  })

  it('rejette un nom de 256 caractères', async () => {
    await expectRejection(
      {
        gtin: '3400930000007',
        nomProduit: 'a'.repeat(256),
        nomManuel: true,
        typeProduit: 'parapharma',
      },
      /255/,
    )
  })

  it('rejette une valeur non textuelle', async () => {
    await expectRejection(
      {
        gtin: '3400930000007',
        nomProduit: { label: 'x' },
        nomManuel: false,
      },
      /chaîne de caractères/,
    )
  })

  it('rejette un manuel sans userId', async () => {
    await expectRejection(
      {
        gtin: '3400930000007',
        nomProduit: 'Produit',
        nomManuel: true,
        typeProduit: 'parapharma',
        userId: null,
      },
      /utilisateur manquant/,
    )
  })
})

describe('saveScan — non-régression', () => {
  it('autorise un scan non manuel sans nom', async () => {
    installDbMock({ defaultScanNom: null })
    const result = await saveScan(PHARMACY_ID, {
      gtin: '3400930000007',
      datePeremption: DATE,
      zoneId: ZONE_ID,
      zoneScope: ADMIN_ZONE_SCOPE,
      typeProduit: 'medicament',
      nomManuel: false,
    })
    assert.equal(result.id, '11111111-1111-4111-8111-111111111111')
    assert.equal(dbCalls.withPharmacy, 1)
    assert.equal(dbCalls.sql.length, 0)
    assert.equal(dbCalls.scanValues[1], undefined)
    assert.equal(result.parapharma_ref_status, null)
    assert.deepEqual(Object.keys(result).sort(), [
      'date_peremption',
      'id',
      'nom_produit',
      'parapharma_ref_status',
      'quantite',
    ])
  })

  it('appelle try_create_parapharma_ref pour un scan manuel valide', async () => {
    const { refStore, ledger } = installDbMock()
    const result = await saveScan(PHARMACY_ID, {
      gtin: '3400930000007',
      nomProduit: 'Sérum vitamine C',
      datePeremption: DATE,
      zoneId: ZONE_ID,
      zoneScope: ADMIN_ZONE_SCOPE,
      typeProduit: 'parapharma',
      nomManuel: true,
      userId: USER_ID,
    })
    assert.equal(refStore.get('3400930000007'), 'Sérum vitamine C')
    assert.equal(ledger.get('3400930000007')?.pharmacyId, PHARMACY_ID)
    assert.equal(result.nom_produit, 'Sérum vitamine C')
    assert.equal(result.parapharma_ref_status, PARAPHARMA_REF_STATUS.CREATED)
    assert.equal(dbCalls.sql.length, 1)
    assert.match(dbCalls.sql[0].text, /try_create_parapharma_ref/)
    assert.doesNotMatch(dbCalls.sql[0].text, /DO UPDATE/)
  })

  it('conserve la première dénomination (already_exists) et le nom du scan saisi', async () => {
    const { refStore } = installDbMock({
      scanNomByCall: ['Nom pharmacie A', 'Nom pharmacie B'],
    })

    await saveScan(PHARMACY_ID, {
      gtin: '3400930000007',
      nomProduit: 'Nom pharmacie A',
      datePeremption: DATE,
      zoneId: ZONE_ID,
      zoneScope: ADMIN_ZONE_SCOPE,
      typeProduit: 'parapharma',
      nomManuel: true,
      userId: USER_ID,
    })

    const second = await saveScan(PHARMACY_ID, {
      gtin: '3400930000007',
      nomProduit: 'Nom pharmacie B',
      datePeremption: DATE,
      zoneId: ZONE_ID,
      zoneScope: ADMIN_ZONE_SCOPE,
      typeProduit: 'parapharma',
      nomManuel: true,
      userId: USER_ID,
    })

    assert.equal(refStore.get('3400930000007'), 'Nom pharmacie A')
    assert.equal(second.nom_produit, 'Nom pharmacie B')
    assert.equal(second.parapharma_ref_status, PARAPHARMA_REF_STATUS.ALREADY_EXISTS)
    assert.equal(dbCalls.sql.length, 2)
    assert.equal(dbCalls.withPharmacy, 2)
  })

  it('enregistre le scan même si le quota est atteint', async () => {
    installDbMock({
      forceStatus: () => 'quota_exceeded',
    })
    const result = await saveScan(PHARMACY_ID, {
      gtin: '3400930000007',
      nomProduit: 'Produit quota',
      datePeremption: DATE,
      zoneId: ZONE_ID,
      zoneScope: ADMIN_ZONE_SCOPE,
      typeProduit: 'parapharma',
      nomManuel: true,
      userId: USER_ID,
    })
    assert.equal(result.id, '11111111-1111-4111-8111-111111111111')
    assert.equal(result.parapharma_ref_status, PARAPHARMA_REF_STATUS.QUOTA_EXCEEDED)
    assert.equal(dbCalls.withPharmacy, 1)
  })
})

describe('FAIL-03 — parseScanExpiryDate / date calendaire', () => {
  it('accepte une date ordinaire et une bissextile valide', () => {
    assert.equal(parseScanExpiryDate('2027-06-01'), '2027-06-01')
    assert.equal(parseScanExpiryDate(' 2024-02-29 '), '2024-02-29')
  })

  it('accepte 2000-02-29 (siècle bissextile)', () => {
    assert.equal(parseScanExpiryDate('2000-02-29'), '2000-02-29')
  })

  it('refuse 1900-02-29 et 2100-02-29 (siècles non bissextiles)', () => {
    for (const value of ['1900-02-29', '2100-02-29']) {
      assert.throws(
        () => parseScanExpiryDate(value),
        (err) => {
          assert.equal(err.status, 400)
          assert.equal(err.message, SCAN_EXPIRY_DATE_INVALID_MESSAGE)
          return true
        },
      )
    }
  })

  it('refuse les années 0000 / 0001 / 0099 (expansion Date.UTC 0–99)', () => {
    for (const value of ['0000-01-01', '0001-01-01', '0099-06-15']) {
      assert.throws(
        () => parseScanExpiryDate(value),
        (err) => {
          assert.equal(err.status, 400)
          assert.equal(err.message, SCAN_EXPIRY_DATE_INVALID_MESSAGE)
          return true
        },
      )
    }
  })

  it('refuse les dates impossibles et le mauvais type', () => {
    for (const value of [
      '2025-02-29',
      '2026-02-30',
      '2027-13-01',
      '2026-00-15',
      '2026-04-00',
      '2026-04-31',
      '01/01/2027',
      '2027-1-1',
    ]) {
      assert.throws(
        () => parseScanExpiryDate(value),
        (err) => {
          assert.equal(err.status, 400)
          assert.equal(err.message, SCAN_EXPIRY_DATE_INVALID_MESSAGE)
          return true
        },
      )
    }
    assert.throws(
      () => parseScanExpiryDate(/** @type {any} */ (20270101)),
      (err) => {
        assert.equal(err.status, 400)
        assert.equal(err.message, SCAN_EXPIRY_DATE_INVALID_MESSAGE)
        return true
      },
    )
    assert.throws(
      () => parseScanExpiryDate(''),
      (err) => {
        assert.equal(err.status, 400)
        assert.match(String(err.message), /obligatoires/)
        return true
      },
    )
  })
})

describe('FAIL-03 — saveScan datePeremption', () => {
  it('date valide ordinaire → acceptée, SQL appelé', async () => {
    const result = await saveScan(PHARMACY_ID, {
      gtin: '3400930000007',
      nomProduit: 'Test date',
      datePeremption: '2027-06-01',
      zoneId: ZONE_ID,
      zoneScope: ADMIN_ZONE_SCOPE,
      typeProduit: 'medicament',
      nomManuel: false,
      userId: USER_ID,
    })
    assert.equal(result.id, '11111111-1111-4111-8111-111111111111')
    assert.equal(dbCalls.withPharmacy, 1)
    assert.equal(dbCalls.scanValues[2], '2027-06-01')
  })

  it('2024-02-29 bissextile → acceptée', async () => {
    await saveScan(PHARMACY_ID, {
      gtin: '3400930000007',
      nomProduit: 'Leap',
      datePeremption: '2024-02-29',
      zoneId: ZONE_ID,
      zoneScope: ADMIN_ZONE_SCOPE,
      typeProduit: 'medicament',
      nomManuel: false,
      userId: USER_ID,
    })
    assert.equal(dbCalls.withPharmacy, 1)
    assert.equal(dbCalls.scanValues[2], '2024-02-29')
  })

  it('2025-02-29 → 400 sans SQL', async () => {
    await expectRejection(
      { gtin: '3400930000007', datePeremption: '2025-02-29' },
      /Date de péremption invalide/,
    )
  })

  it('2026-02-30 → 400 sans SQL', async () => {
    await expectRejection(
      { gtin: '3400930000007', datePeremption: '2026-02-30' },
      /Date de péremption invalide/,
    )
  })

  it('2027-13-01 → 400 sans SQL', async () => {
    await expectRejection(
      { gtin: '3400930000007', datePeremption: '2027-13-01' },
      /Date de péremption invalide/,
    )
  })

  it('mois 00 → 400 sans SQL', async () => {
    await expectRejection(
      { gtin: '3400930000007', datePeremption: '2026-00-10' },
      /Date de péremption invalide/,
    )
  })

  it('jour 00 → 400 sans SQL', async () => {
    await expectRejection(
      { gtin: '3400930000007', datePeremption: '2026-04-00' },
      /Date de péremption invalide/,
    )
  })

  it('2026-04-31 → 400 sans SQL', async () => {
    await expectRejection(
      { gtin: '3400930000007', datePeremption: '2026-04-31' },
      /Date de péremption invalide/,
    )
  })

  it('format non conforme → 400 sans SQL', async () => {
    await expectRejection(
      { gtin: '3400930000007', datePeremption: '01/01/2027' },
      /Date de péremption invalide/,
    )
  })

  it('valeur vide → 400 sans SQL', async () => {
    await expectRejection(
      { gtin: '3400930000007', datePeremption: '' },
      /obligatoires/,
    )
  })

  it('type non-string → 400 sans SQL', async () => {
    await expectRejection(
      {
        gtin: '3400930000007',
        datePeremption: /** @type {any} */ (20270101),
      },
      /Date de péremption invalide/,
    )
  })

  it('null → 400 sans SQL', async () => {
    await expectRejection(
      { gtin: '3400930000007', datePeremption: null },
      /obligatoires/,
    )
  })

  it('undefined → 400 sans SQL', async () => {
    await expectRejection(
      { gtin: '3400930000007', datePeremption: undefined },
      /obligatoires/,
    )
  })

  it('filet PG 22008 sur INSERT scans → HTTP 400', async () => {
    installDbMock({ scanInsertError: { code: '22008' } })
    dbCalls = { withPharmacy: 0, sql: [], scanValues: null }
    await assert.rejects(
      () =>
        saveScan(PHARMACY_ID, {
          gtin: '3400930000007',
          nomProduit: 'Test',
          datePeremption: '2027-06-01',
          zoneId: ZONE_ID,
          zoneScope: ADMIN_ZONE_SCOPE,
          typeProduit: 'medicament',
          nomManuel: false,
          userId: USER_ID,
        }),
      (err) => {
        assert.equal(err.status, 400)
        assert.equal(err.message, SCAN_EXPIRY_DATE_INVALID_MESSAGE)
        return true
      },
    )
    assert.equal(dbCalls.withPharmacy, 1, 'INSERT scans atteint')
    assert.equal(dbCalls.sql.length, 0, 'pas de suite après l’INSERT')
  })

  it('erreur PG 23505 sur INSERT scans → non transformée en 400', async () => {
    const pgError = Object.assign(new Error('duplicate key'), { code: '23505' })
    installDbMock({ scanInsertError: pgError })
    dbCalls = { withPharmacy: 0, sql: [], scanValues: null }
    await assert.rejects(
      () =>
        saveScan(PHARMACY_ID, {
          gtin: '3400930000007',
          nomProduit: 'Test',
          datePeremption: '2027-06-01',
          zoneId: ZONE_ID,
          zoneScope: ADMIN_ZONE_SCOPE,
          typeProduit: 'medicament',
          nomManuel: false,
          userId: USER_ID,
        }),
      (err) => {
        assert.equal(err, pgError)
        assert.notEqual(err.status, 400)
        assert.notEqual(err.message, SCAN_EXPIRY_DATE_INVALID_MESSAGE)
        return true
      },
    )
    assert.equal(dbCalls.withPharmacy, 1, 'INSERT scans atteint')
    assert.equal(dbCalls.sql.length, 0, 'pas de suite après l’INSERT')
  })
})

describe('PARTIAL-07 — saveScan zoneId', () => {
  it('accepte un entier positif sûr', async () => {
    installDbMock()
    await saveScan(PHARMACY_ID, {
      gtin: '3400930000007',
      datePeremption: DATE,
      zoneId: 12,
      zoneScope: ADMIN_ZONE_SCOPE,
      typeProduit: 'medicament',
    })
    assert.equal(dbCalls.withPharmacy, 1)
    assert.equal(dbCalls.scanValues[3], 12)
  })

  for (const [label, bad] of [
    ['0', 0],
    ['négatif', -1],
    ['décimal', 1.9],
    ['chaîne numérique', '12'],
    ['chaîne vide', ''],
    ['null', null],
    ['undefined', undefined],
    ['booléen', true],
    ['tableau', [12]],
    ['objet', { id: 12 }],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['> MAX_SAFE_INTEGER', Number.MAX_SAFE_INTEGER + 1],
  ]) {
    it(`rejette ${label} → 400, zéro SQL`, async () => {
      dbCalls = { withPharmacy: 0, sql: [], scanValues: null }
      await assert.rejects(
        () =>
          saveScan(PHARMACY_ID, {
            gtin: '3400930000007',
            datePeremption: DATE,
            zoneId: bad,
            typeProduit: 'medicament',
          }),
        (err) =>
          err instanceof HttpError &&
          err.status === 400 &&
          (err.message === SCAN_ZONE_ID_INVALID_MESSAGE ||
            /Sélectionnez une zone/.test(err.message)),
      )
      assert.equal(dbCalls.withPharmacy, 0)
      assert.equal(dbCalls.sql.length, 0)
    })
  }
})

describe('PARTIAL-07 — saveScan typeProduit', () => {
  for (const type of [
    'medicament',
    'parapharma',
    'parapharmacie',
    'inconnu',
  ]) {
    it(`accepte ${type}`, async () => {
      installDbMock()
      await saveScan(PHARMACY_ID, {
        gtin: '3400930000007',
        datePeremption: DATE,
        zoneId: ZONE_ID,
        zoneScope: ADMIN_ZONE_SCOPE,
        typeProduit: type,
        nomManuel: false,
      })
      assert.equal(dbCalls.withPharmacy, 1)
    })
  }

  it('propriétés absentes → défaut inconnu (manuel → parapharma_ref)', async () => {
    installDbMock()
    const result = await saveScan(PHARMACY_ID, {
      gtin: '3400930000007',
      nomProduit: 'Produit défaut',
      datePeremption: DATE,
      zoneId: ZONE_ID,
      zoneScope: ADMIN_ZONE_SCOPE,
      nomManuel: true,
      userId: USER_ID,
    })
    assert.equal(result.parapharma_ref_status, PARAPHARMA_REF_STATUS.CREATED)
    assert.equal(dbCalls.sql.length, 1)
    assert.match(dbCalls.sql[0].text, /try_create_parapharma_ref/)
  })

  it('alias type_produit accepté', async () => {
    installDbMock()
    const result = await saveScan(PHARMACY_ID, {
      gtin: '3400930000007',
      nomProduit: 'Alias snake',
      datePeremption: DATE,
      zoneId: ZONE_ID,
      zoneScope: ADMIN_ZONE_SCOPE,
      type_produit: 'parapharma',
      nomManuel: true,
      userId: USER_ID,
    })
    assert.equal(result.parapharma_ref_status, PARAPHARMA_REF_STATUS.CREATED)
  })

  it('typeProduit prime sur type_produit (valides)', async () => {
    installDbMock()
    const result = await saveScan(PHARMACY_ID, {
      gtin: '3400930000007',
      nomProduit: 'Priorité camel',
      datePeremption: DATE,
      zoneId: ZONE_ID,
      zoneScope: ADMIN_ZONE_SCOPE,
      typeProduit: 'medicament',
      type_produit: 'parapharma',
      nomManuel: true,
      userId: USER_ID,
    })
    // medicament + manuel → pas de try_create_parapharma_ref
    assert.equal(result.parapharma_ref_status, null)
    assert.equal(dbCalls.sql.length, 0)
  })

  it('shouldInsertParapharmaRef : parapharma / parapharmacie / inconnu', async () => {
    for (const type of ['parapharma', 'parapharmacie', 'inconnu']) {
      installDbMock()
      const result = await saveScan(PHARMACY_ID, {
        gtin: '3400930000007',
        nomProduit: `Nom ${type}`,
        datePeremption: DATE,
        zoneId: ZONE_ID,
        zoneScope: ADMIN_ZONE_SCOPE,
        typeProduit: type,
        nomManuel: true,
        userId: USER_ID,
      })
      assert.equal(
        result.parapharma_ref_status,
        PARAPHARMA_REF_STATUS.CREATED,
        type,
      )
      assert.match(dbCalls.sql[0].text, /try_create_parapharma_ref/)
    }
  })

  it('shouldInsertParapharmaRef : medicament → pas de ref', async () => {
    installDbMock()
    const result = await saveScan(PHARMACY_ID, {
      gtin: '3400930000007',
      nomProduit: 'Médicament manuel',
      datePeremption: DATE,
      zoneId: ZONE_ID,
      zoneScope: ADMIN_ZONE_SCOPE,
      typeProduit: 'medicament',
      nomManuel: true,
      userId: USER_ID,
    })
    assert.equal(result.parapharma_ref_status, null)
    assert.equal(dbCalls.sql.length, 0)
  })

  for (const [label, bad] of [
    ['null', null],
    ['chaîne vide', ''],
    ['espaces', '   '],
    ['arbitraire', 'foo'],
    ['nombre', 1],
    ['booléen', true],
    ['tableau', ['parapharma']],
    ['objet', { type: 'parapharma' }],
  ]) {
    it(`rejette ${label} → 400, zéro SQL`, async () => {
      await expectRejection(
        { gtin: '3400930000007', typeProduit: bad },
        (err) =>
          err instanceof HttpError &&
          err.status === 400 &&
          err.message === SCAN_TYPE_PRODUIT_INVALID_MESSAGE,
      )
    })
  }

  it('typeProduit null explicite (clé présente) → 400 même si type_produit valide', async () => {
    dbCalls = { withPharmacy: 0, sql: [], scanValues: null }
    await assert.rejects(
      () =>
        saveScan(PHARMACY_ID, {
          gtin: '3400930000007',
          datePeremption: DATE,
          zoneId: ZONE_ID,
          zoneScope: ADMIN_ZONE_SCOPE,
          typeProduit: null,
          type_produit: 'parapharma',
        }),
      (err) =>
        err instanceof HttpError &&
        err.status === 400 &&
        err.message === SCAN_TYPE_PRODUIT_INVALID_MESSAGE,
    )
    assert.equal(dbCalls.withPharmacy, 0)
    assert.equal(dbCalls.sql.length, 0)
  })
})
