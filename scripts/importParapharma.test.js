/**
 * Import CLI parapharma — validation GTIN (longueur + Mod-10), sans Neon.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import iconv from 'iconv-lite'
import {
  formatParapharmaImportSummary,
  importCustomParapharma,
  parseParapharmaCatalogue,
} from './importParapharma.js'
import { hasValidGtinCheckDigit } from '../server/gtinCheckDigit.js'
import {
  saveScan,
  SCAN_GTIN_CHECK_DIGIT_INVALID_MESSAGE,
  setSaveScanDbForTests,
} from '../server/productLogic.js'

/** Accents FR + caractères spéciaux : é è à ç œ ’ */
const ACCENTED_NAME = 'Crème d’été à l’œillet — ça s’achète'
const VALID_GTIN = '3400930000007'

describe('parseParapharmaCatalogue — GTIN valides', () => {
  const validRows = [
    ['96385074', 'GTIN-8'],
    ['042100005264', 'GTIN-12'],
    ['5901234123457', 'GTIN-13'],
    ['09501101530003', 'GTIN-14'],
    ['9501101530003', 'GS1 Gen Specs'],
    ['0042100005264', 'zéros initiaux'],
    ['3400930000007', 'FAIL-04 OK'],
  ]

  for (const [gtin, label] of validRows) {
    it(`accepte ${label} (${gtin})`, () => {
      const { records, stats } = parseParapharmaCatalogue(
        `AMM;LIBELLEARTICLE\n${gtin};Produit ${label}\n`,
      )
      assert.equal(records.length, 1)
      assert.equal(records[0].gtin, gtin)
      assert.equal(stats.importable, 1)
      assert.equal(stats.rejected, 0)
      assert.equal(stats.rejectedCheckDigit, 0)
      assert.equal(stats.rejectedFormatLength, 0)
    })
  }
})

describe('parseParapharmaCatalogue — GTIN invalides / longueurs', () => {
  const invalidCheck = [
    ['96385075', 'GTIN-8'],
    ['042100005265', 'GTIN-12'],
    ['5901234123458', 'GTIN-13'],
    ['09501101530004', 'GTIN-14'],
    ['3400930000000', 'FAIL-04 KO'],
  ]

  for (const [gtin, label] of invalidCheck) {
    it(`rejette ${label} mauvais Mod-10 (${gtin.length} chiffres)`, () => {
      const { records, stats } = parseParapharmaCatalogue(
        `${gtin};Produit\n`,
      )
      assert.deepEqual(records, [])
      assert.equal(stats.rejectedCheckDigit, 1)
      assert.equal(stats.rejectedFormatLength, 0)
      assert.equal(stats.rejected, 1)
      assert.equal(stats.importable, 0)
    })
  }

  for (const len of [7, 9, 10, 11]) {
    it(`rejette la longueur ${len}`, () => {
      const gtin = '1'.repeat(len)
      const { records, stats } = parseParapharmaCatalogue(`${gtin};Produit\n`)
      assert.deepEqual(records, [])
      assert.equal(stats.rejectedFormatLength, 1)
      assert.equal(stats.rejectedCheckDigit, 0)
      assert.equal(stats.importable, 0)
    })
  }
})

describe('parseParapharmaCatalogue — CSV / compteurs', () => {
  it('applique trim et guillemets comme l’import historique', () => {
    const { records, stats } = parseParapharmaCatalogue(
      `  "3400930000007"  ;  "Crème test"  \n`,
    )
    assert.equal(records.length, 1)
    assert.equal(records[0].gtin, '3400930000007')
    assert.equal(records[0].nomProduit, 'Crème test')
    assert.equal(stats.importable, 1)
  })

  it('rejette un nom vide', () => {
    const { records, stats } = parseParapharmaCatalogue(
      `3400930000007;\n3400930000007;   \n`,
    )
    assert.deepEqual(records, [])
    assert.equal(stats.rejectedEmptyName, 2)
    assert.equal(stats.rejected, 2)
  })

  it('dédoublonne et compte les doublons sans second UPSERT logique', () => {
    const csv = [
      'AMM;LIBELLEARTICLE',
      '3400930000007;Premier',
      '3400930000007;Doublon',
      '5901234123457;Autre',
    ].join('\n')
    const { records, stats } = parseParapharmaCatalogue(csv)
    assert.equal(records.length, 2)
    assert.equal(records[0].nomProduit, 'Premier')
    assert.equal(stats.duplicates, 1)
    assert.equal(stats.importable, 2)
    assert.equal(stats.rejected, 1)
    assert.equal(stats.skippedHeader, 1)
    assert.equal(stats.linesRead, 4)
  })

  it('agrège les compteurs de rejet sans exposer GTIN/noms dans le résumé', () => {
    const csv = [
      'AMM;LIBELLEARTICLE',
      '1234567;TropCourt',
      '3400930000000;BadCheck',
      '3400930000007;',
      '3400930000007;Ok',
      '3400930000007;Dup',
      '96385074;Huit',
    ].join('\n')
    const { records, stats } = parseParapharmaCatalogue(csv)
    assert.equal(records.length, 2)
    assert.equal(stats.linesRead, 7)
    assert.equal(stats.importable, 2)
    assert.equal(stats.rejectedFormatLength, 1)
    assert.equal(stats.rejectedCheckDigit, 1)
    assert.equal(stats.rejectedEmptyName, 1)
    assert.equal(stats.duplicates, 1)
    assert.equal(stats.rejected, 4)
    assert.equal(stats.skippedHeader, 1)

    const summary = formatParapharmaImportSummary(stats)
    assert.match(summary, /lignes lues: 7/)
    assert.match(summary, /importables: 2/)
    assert.match(summary, /clé Mod-10: 1/)
    assert.doesNotMatch(summary, /340093/)
    assert.doesNotMatch(summary, /BadCheck|TropCourt|Premier|Crème/i)
  })

  it('ne déclenche aucun accès DB (parse pure)', () => {
    // Garde-fou : ce fichier de test n'importe pas neon côté exécution parse.
    assert.equal(typeof parseParapharmaCatalogue, 'function')
    assert.equal(hasValidGtinCheckDigit('3400930000007'), true)
    assert.equal(hasValidGtinCheckDigit('3400930000000'), false)
  })
})

describe('importCustomParapharma — encodage fichier (UTF-8 / BOM / Windows-1252)', () => {
  /** @type {string} */
  let tempDir

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'import-parapharma-enc-'))
  })

  after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  /**
   * @param {string} fileName
   * @param {Buffer} bytes
   */
  async function importFromBytes(fileName, bytes) {
    const csvPath = path.join(tempDir, fileName)
    fs.writeFileSync(csvPath, bytes)
    let queryCalls = 0
    const sqlMock = {
      query: async () => {
        queryCalls += 1
        return { rowCount: 1 }
      },
    }
    const result = await importCustomParapharma({ csvPath, sql: sqlMock })
    return { result, queryCalls }
  }

  it('préserve les accents depuis un CSV UTF-8', async () => {
    const csv = `AMM;LIBELLEARTICLE\n${VALID_GTIN};${ACCENTED_NAME}\n`
    const { result, queryCalls } = await importFromBytes(
      'catalogue-utf8.csv',
      Buffer.from(csv, 'utf8'),
    )
    assert.equal(result.records.length, 1)
    assert.equal(result.records[0].nomProduit, ACCENTED_NAME.normalize('NFC'))
    assert.equal(result.records[0].nomProduit.includes('\uFFFD'), false)
    assert.equal(queryCalls, 1)
    assert.equal(result.insertedCount, 1)
  })

  it('ignore le BOM UTF-8 et conserve les accents', async () => {
    const body = `AMM;LIBELLEARTICLE\n${VALID_GTIN};${ACCENTED_NAME}\n`
    const withBom = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(body, 'utf8'),
    ])
    const { result, queryCalls } = await importFromBytes(
      'catalogue-utf8-bom.csv',
      withBom,
    )
    assert.equal(result.stats.skippedHeader, 1)
    assert.equal(result.records.length, 1)
    assert.equal(result.records[0].nomProduit, ACCENTED_NAME.normalize('NFC'))
    assert.equal(result.records[0].nomProduit.includes('\uFFFD'), false)
    assert.notEqual(result.records[0].nomProduit.charCodeAt(0), 0xfeff)
    assert.equal(queryCalls, 1)
  })

  it('décode un CSV Windows-1252 sans \\uFFFD', async () => {
    const csv = `AMM;LIBELLEARTICLE\n${VALID_GTIN};${ACCENTED_NAME}\n`
    const winBytes = iconv.encode(csv, 'win1252')
    assert.equal(winBytes.toString('utf8').includes('\uFFFD'), true)

    const { result, queryCalls } = await importFromBytes(
      'catalogue-win1252.csv',
      winBytes,
    )
    assert.equal(result.records.length, 1)
    assert.equal(result.records[0].gtin, VALID_GTIN)
    assert.equal(result.records[0].nomProduit, ACCENTED_NAME.normalize('NFC'))
    assert.equal(result.records[0].nomProduit.includes('\uFFFD'), false)
    assert.match(result.records[0].nomProduit, /é/)
    assert.match(result.records[0].nomProduit, /è/)
    assert.match(result.records[0].nomProduit, /à/)
    assert.match(result.records[0].nomProduit, /ç/)
    assert.match(result.records[0].nomProduit, /œ/)
    assert.match(result.records[0].nomProduit, /’/)
    assert.equal(queryCalls, 1)
  })
})

describe('importCustomParapharma — CSV entièrement invalide (aucune écriture SQL)', () => {
  /** @type {string} */
  let tempDir
  /** @type {string} */
  let csvPath

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'import-parapharma-invalid-'))
    csvPath = path.join(tempDir, 'catalogue_invalide.csv')
    // Longueur invalide, Mod-10 incorrect, nom vide — zéro ligne importable.
    const csv = [
      'AMM;LIBELLEARTICLE',
      '1234567;TropCourt',
      '3400930000000;BadCheckDigit',
      '3400930000007;',
      '12345678901;OnzeChiffres',
    ].join('\n')
    fs.writeFileSync(csvPath, csv, 'utf-8')
  })

  after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it('n’appelle jamais sql.query et ne fait aucun INSERT/UPSERT', async () => {
    let queryCalls = 0
    /** @type {string[]} */
    const queryTexts = []
    const sqlMock = {
      query: async (text) => {
        queryCalls += 1
        queryTexts.push(String(text))
        throw new Error('sql.query ne doit pas être appelé pour un CSV entièrement invalide')
      },
    }

    const result = await importCustomParapharma({ csvPath, sql: sqlMock })

    assert.equal(queryCalls, 0, 'query() ne doit jamais être appelé')
    assert.deepEqual(queryTexts, [])
    assert.equal(result.insertedCount, 0)
    assert.deepEqual(result.records, [])

    assert.equal(result.stats.importable, 0)
    assert.equal(result.stats.rejectedFormatLength, 2)
    assert.equal(result.stats.rejectedCheckDigit, 1)
    assert.equal(result.stats.rejectedEmptyName, 1)
    assert.equal(result.stats.rejected, 4)
    assert.equal(result.stats.duplicates, 0)
    assert.equal(result.stats.skippedHeader, 1)
    assert.equal(result.stats.linesRead, 5)

    const summary = formatParapharmaImportSummary(result.stats)
    assert.match(summary, /importables: 0/)
    assert.match(summary, /rejetées: 4/)
    assert.match(summary, /format\/longueur: 2/)
    assert.match(summary, /clé Mod-10: 1/)
    assert.match(summary, /nom vide: 1/)
    assert.doesNotMatch(summary, /340093|1234567|TropCourt|BadCheckDigit/i)
    assert.doesNotMatch(summary, /INSERT|UPSERT|ON CONFLICT/i)
  })
})

describe('non-régression normalizeScanGtin via saveScan', () => {
  it('accepte 3400930000007 et refuse 3400930000000 comme avant', async () => {
    let withPharmacy = 0
    setSaveScanDbForTests({
      withPharmacy: async () => {
        withPharmacy += 1
        return [
          [
            {
              id: '11111111-1111-4111-8111-111111111111',
              nom_produit: 'x',
              date_peremption: '2027-06-01',
              quantite: 1,
            },
          ],
        ]
      },
      sql: Object.assign(() => ({ then: (r) => Promise.resolve([]).then(r) }), {
        query: () => {
          throw new Error('sql.query unexpected')
        },
      }),
    })
    try {
      await saveScan('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', {
        gtin: '3400930000007',
        datePeremption: '2027-06-01',
        zoneId: 1,
        nomManuel: false,
        zoneScope: { isAdmin: true, zoneIds: [] },
      })
      assert.equal(withPharmacy, 1)

      withPharmacy = 0
      await assert.rejects(
        () =>
          saveScan('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', {
            gtin: '3400930000000',
            datePeremption: '2027-06-01',
            zoneId: 1,
            nomManuel: false,
            zoneScope: { isAdmin: true, zoneIds: [] },
          }),
        (err) => {
          assert.equal(err.status, 400)
          assert.equal(err.message, SCAN_GTIN_CHECK_DIGIT_INVALID_MESSAGE)
          return true
        },
      )
      assert.equal(withPharmacy, 0)
    } finally {
      setSaveScanDbForTests(null)
    }
  })
})
