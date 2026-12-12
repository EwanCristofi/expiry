/**
 * Tests importLabCatalogue — parse, plan, clone guards, dry-run no-write, apply rollback.
 * Aucune connexion Neon réelle.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import iconv from 'iconv-lite'
import { hasValidGtinCheckDigit } from '../server/gtinCheckDigit.js'
import {
  ALLOWED_CLONE_DATABASE,
  ALLOWED_CLONE_HOSTNAME,
  CONFIRM_VALUE,
  DESIGNATION_MAX_LENGTH,
  FORBIDDEN_PRODUCTION_HOSTNAME,
  LABORATOIRE_MAX_LENGTH,
  LAB_CATALOGUE_LABORATOIRES_TABLE_SOURCE,
  REQUIRED_DATABASE_URL_ENV,
  assertAllowedCloneTarget,
  assertReadOnlySql,
  assertReportMatchesCurrent,
  buildApplyTransactionQueries,
  buildLaboratoirePlan,
  buildProductPlan,
  buildReport,
  detectDelimiter,
  fingerprintSortedStrings,
  normalizeLaboratoireKey,
  parseCliArgs,
  parseDatabaseTarget,
  parseLabCatalogue,
  requireApplyConfirm,
  requireDatabaseUrlClone,
  runApply,
  runDryRun,
  sha256Buffer,
} from './importLabCatalogue.js'

const VALID_GTIN = '3400930000007'
const VALID_GTIN_B = '5901234123457'
const VALID_GTIN_C = '3401543978851'
const ACCENTED = 'Crème d’été à l’œillet — ça s’achète'

const CLONE_URL = `postgresql://u:secret@${ALLOWED_CLONE_HOSTNAME}/${ALLOWED_CLONE_DATABASE}`
const PRODUCTION_URL = `postgresql://u:secret@${FORBIDDEN_PRODUCTION_HOSTNAME}/${ALLOWED_CLONE_DATABASE}`

function headerLine(sep) {
  return ['EAN', 'DESIGNATION', 'LABORATOIRE'].join(sep)
}

function row(sep, gtin, designation, lab) {
  return [gtin, designation, lab].join(sep)
}

describe('detectDelimiter / parseLabCatalogue', () => {
  it('détecte tab, point-virgule et virgule', () => {
    assert.equal(detectDelimiter('EAN\tDESIGNATION\tLABORATOIRE'), '\t')
    assert.equal(detectDelimiter('EAN;DESIGNATION;LABORATOIRE'), ';')
    assert.equal(detectDelimiter('EAN,DESIGNATION,LABORATOIRE'), ',')
  })

  it('parse TSV + BOM via contenu déjà décodé', () => {
    const csv = [
      headerLine('\t'),
      row('\t', VALID_GTIN, 'Produit A', 'CODIFRA'),
      row('\t', VALID_GTIN_B, ACCENTED, 'CODIFRA'),
    ].join('\n')
    const { records, stats } = parseLabCatalogue(csv)
    assert.equal(records.length, 2)
    assert.equal(records[0].laboratoire, 'CODIFRA')
    assert.equal(records[1].nomProduit, ACCENTED)
    assert.equal(stats.importable, 2)
    assert.equal(stats.skippedHeader, 1)
  })

  it('accepte séparateur point-virgule et virgule', () => {
    for (const sep of [';', ',']) {
      const csv = `${headerLine(sep)}\n${row(sep, VALID_GTIN, 'Prod', 'LAB')}\n`
      const { records } = parseLabCatalogue(csv)
      assert.equal(records.length, 1)
      assert.equal(records[0].gtin, VALID_GTIN)
    }
  })

  it('valide Mod-10 et rejette les longueurs invalides', () => {
    assert.equal(hasValidGtinCheckDigit(VALID_GTIN), true)
    const csv = [
      headerLine(';'),
      row(';', '1234567', 'TropCourt', 'LAB'),
      row(';', '3400930000000', 'BadCheck', 'LAB'),
      row(';', VALID_GTIN, 'Ok', 'LAB'),
    ].join('\n')
    const { records, stats, rejected } = parseLabCatalogue(csv)
    assert.equal(records.length, 1)
    assert.equal(stats.rejectedFormatLength, 1)
    assert.equal(stats.rejectedCheckDigit, 1)
    assert.equal(rejected.length, 2)
  })

  it('rejette désignation > 255 sans tronquer', () => {
    const tooLong = 'x'.repeat(DESIGNATION_MAX_LENGTH + 1)
    const csv = `${headerLine(';')}\n${row(';', VALID_GTIN, tooLong, 'LAB')}\n`
    const { records, stats, rejected } = parseLabCatalogue(csv)
    assert.equal(records.length, 0)
    assert.equal(stats.rejectedDesignationTooLong, 1)
    assert.equal(rejected[0].reason, 'designation_too_long')
    assert.match(rejected[0].detail ?? '', /len=256/)
  })

  it('accepte désignation de longueur 255 exacte', () => {
    const max = 'y'.repeat(DESIGNATION_MAX_LENGTH)
    const csv = `${headerLine(';')}\n${row(';', VALID_GTIN, max, 'LAB')}\n`
    const { records } = parseLabCatalogue(csv)
    assert.equal(records.length, 1)
    assert.equal(records[0].nomProduit.length, 255)
  })

  it('rejette laboratoire vide ou > 100', () => {
    const tooLong = 'L'.repeat(LABORATOIRE_MAX_LENGTH + 1)
    const csv = [
      headerLine(';'),
      row(';', VALID_GTIN, 'A', ''),
      row(';', VALID_GTIN_B, 'B', tooLong),
    ].join('\n')
    const { records, stats } = parseLabCatalogue(csv)
    assert.equal(records.length, 0)
    assert.equal(stats.rejectedEmptyLaboratoire, 1)
    assert.equal(stats.rejectedLaboratoireTooLong, 1)
  })

  it('applique last-wins sur doublons EAN avec traçabilité', () => {
    const csv = [
      headerLine(';'),
      row(';', VALID_GTIN, 'Premier', 'LAB1'),
      row(';', VALID_GTIN, 'Second', 'LAB2'),
      row(';', VALID_GTIN_B, 'Autre', 'LAB1'),
    ].join('\n')
    const { records, stats, intraCsvOverrides } = parseLabCatalogue(csv)
    assert.equal(records.length, 2)
    assert.equal(records[0].nomProduit, 'Second')
    assert.equal(records[0].laboratoire, 'LAB2')
    assert.equal(stats.intraCsvOverrides, 1)
    assert.equal(intraCsvOverrides.length, 1)
    assert.equal(intraCsvOverrides[0].previous.nomProduit, 'Premier')
    assert.equal(intraCsvOverrides[0].next.nomProduit, 'Second')
  })

  it('normalise la clé labo en lower(btrim)', () => {
    assert.equal(normalizeLaboratoireKey('  Codifra  '), 'codifra')
  })
})

describe('buildProductPlan / buildLaboratoirePlan', () => {
  it('classe create / update / unchanged (produits)', () => {
    const records = [
      {
        gtin: VALID_GTIN,
        nomProduit: 'Nouveau',
        laboratoire: 'CODIFRA',
        labKey: 'codifra',
      },
      {
        gtin: VALID_GTIN_B,
        nomProduit: 'Maj',
        laboratoire: 'CODIFRA',
        labKey: 'codifra',
      },
      {
        gtin: VALID_GTIN_C,
        nomProduit: 'Same',
        laboratoire: 'CODIFRA',
        labKey: 'codifra',
      },
    ]
    const dbRefs = new Map([
      [VALID_GTIN_B, { nom_produit: 'Ancien', laboratoire: 'OLD' }],
      [VALID_GTIN_C, { nom_produit: 'Same', laboratoire: 'CODIFRA' }],
    ])
    const plan = buildProductPlan({ records, dbRefs })
    assert.equal(plan.counts.create, 1)
    assert.equal(plan.counts.update, 1)
    assert.equal(plan.counts.unchanged, 1)
    assert.equal(plan.toCreate[0].gtin, VALID_GTIN)
    assert.equal(plan.toUpdate[0].gtin, VALID_GTIN_B)
    assert.equal(plan.unchanged[0].gtin, VALID_GTIN_C)
  })

  it('liste les noms distincts à upsert (absents de laboratoires_ref)', () => {
    const records = [
      { laboratoire: 'Pfizer' },
      { laboratoire: 'PFIZER FRANCE' },
      { laboratoire: 'CODIFRA' },
      { laboratoire: 'CODIFRA' },
    ]
    const labPlan = buildLaboratoirePlan({
      records,
      existingLabNames: new Set(['Pfizer']),
    })
    assert.equal(labPlan.counts.distinct, 3)
    assert.equal(labPlan.counts.alreadyPresent, 1)
    assert.equal(labPlan.counts.toUpsert, 2)
    assert.deepEqual(labPlan.labsToUpsert.sort(), ['CODIFRA', 'PFIZER FRANCE'])
  })

  it('fingerprint labsToUpsert déterministe', () => {
    const records = [{ laboratoire: 'A' }, { laboratoire: 'B' }]
    const plan = buildLaboratoirePlan({
      records,
      existingLabNames: new Set(),
    })
    const plan2 = buildLaboratoirePlan({
      records: [{ laboratoire: 'B' }, { laboratoire: 'A' }],
      existingLabNames: new Set(),
    })
    assert.equal(
      plan.fingerprints.labsToUpsertSha256,
      plan2.fingerprints.labsToUpsertSha256,
    )
  })
})

describe('clone guards / CLI', () => {
  it('exige DATABASE_URL_CLONE exclusivement', () => {
    assert.throws(
      () => requireDatabaseUrlClone({}),
      (err) => err.code === 'MISSING_DATABASE_URL_CLONE',
    )
    assert.equal(REQUIRED_DATABASE_URL_ENV, 'DATABASE_URL_CLONE')
    const url = requireDatabaseUrlClone({ DATABASE_URL_CLONE: CLONE_URL })
    assert.equal(url, CLONE_URL)
  })

  it('parseDatabaseTarget n’expose pas le secret', () => {
    const t = parseDatabaseTarget(CLONE_URL)
    assert.equal(t.hostname, ALLOWED_CLONE_HOSTNAME)
    assert.equal(t.database, ALLOWED_CLONE_DATABASE)
    assert.doesNotMatch(JSON.stringify(t), /secret/)
  })

  it('refuse hostname production et cibles hors clone', () => {
    assert.throws(
      () =>
        assertAllowedCloneTarget(
          parseDatabaseTarget(PRODUCTION_URL),
        ),
      (err) => err.code === 'TARGET_NOT_ALLOWED',
    )
    assert.throws(
      () =>
        assertAllowedCloneTarget({
          hostname: 'ep-other.eu-central-1.aws.neon.tech',
          database: 'neondb',
        }),
      (err) => err.code === 'TARGET_NOT_ALLOWED',
    )
    assert.throws(
      () =>
        assertAllowedCloneTarget({
          hostname: ALLOWED_CLONE_HOSTNAME,
          database: 'otherdb',
        }),
      (err) => err.code === 'TARGET_NOT_ALLOWED',
    )
    assert.doesNotThrow(() =>
      assertAllowedCloneTarget(parseDatabaseTarget(CLONE_URL)),
    )
  })

  it('exige CONFIRM pour apply', () => {
    assert.throws(
      () => requireApplyConfirm({}),
      (err) => err.code === 'CONFIRM_REQUIRED',
    )
    assert.doesNotThrow(() =>
      requireApplyConfirm({ CONFIRM: CONFIRM_VALUE }),
    )
  })

  it('parse les flags CLI', () => {
    const cli = parseCliArgs([
      '--apply',
      '--csv=a.csv',
      '--from-report=r.json',
      '--write-report=w.json',
    ])
    assert.equal(cli.apply, true)
    assert.equal(cli.csvPath, 'a.csv')
    assert.equal(cli.reportPath, 'r.json')
    assert.equal(cli.writeReportPath, 'w.json')
  })

  it('assertReadOnlySql bloque les écritures', () => {
    assert.doesNotThrow(() =>
      assertReadOnlySql('SELECT gtin FROM parapharma_ref'),
    )
    assert.throws(
      () => assertReadOnlySql('INSERT INTO parapharma_ref VALUES (1)'),
      (err) => err.code === 'DRY_RUN_WRITE_ATTEMPT',
    )
  })
})

describe('runDryRun — aucune écriture SQL', () => {
  /** @type {string} */
  let tempDir

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-cat-dry-'))
  })
  after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it('n’exécute que des SELECT et écrit un rapport local', async () => {
    const csvPath = path.join(tempDir, 'codifra.tsv')
    const body = [
      headerLine('\t'),
      row('\t', VALID_GTIN, ACCENTED, 'CODIFRA'),
      row('\t', VALID_GTIN_B, 'Autre', 'CODIFRA'),
    ].join('\n')
    const withBom = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(body, 'utf8'),
    ])
    fs.writeFileSync(csvPath, withBom)

    /** @type {string[]} */
    const texts = []
    const sql = {
      query: async (text) => {
        texts.push(String(text))
        assertReadOnlySql(text)
        if (/FROM public\.parapharma_ref/i.test(text)) {
          return [
            {
              gtin: VALID_GTIN_B,
              nom_produit: 'Ancien',
              laboratoire: 'OLD',
            },
          ]
        }
        if (/FROM public\.laboratoires_ref/i.test(text)) return []
        return []
      },
    }

    const reportPath = path.join(tempDir, 'preview.json')
    const result = await runDryRun({
      csvPath,
      sql,
      databaseTarget: {
        hostname: ALLOWED_CLONE_HOSTNAME,
        database: ALLOWED_CLONE_DATABASE,
      },
      writeReportPath: reportPath,
      log: () => {},
    })

    assert.ok(texts.length > 0)
    for (const t of texts) {
      assert.doesNotMatch(t, /\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP)\b/i)
    }
    assert.equal(result.productPlan.counts.create, 1)
    assert.equal(result.productPlan.counts.update, 1)
    assert.equal(result.labPlan.counts.toUpsert, 1)
    assert.equal(result.labPlan.labsToUpsert[0], 'CODIFRA')
    assert.ok(fs.existsSync(reportPath))
    const saved = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
    assert.equal(saved.version, 1)
    assert.equal(saved.csvSha256, sha256Buffer(withBom))
    assert.doesNotMatch(JSON.stringify(saved), /password|secret|postgresql:\/\//i)
    assert.equal(result.parsed.records[0].nomProduit, ACCENTED.normalize('NFC'))
  })

  it('décode Windows-1252 sans \\uFFFD', async () => {
    const csvPath = path.join(tempDir, 'win1252.csv')
    const csv = `${headerLine(';')}\n${row(';', VALID_GTIN, ACCENTED, 'LAB')}\n`
    fs.writeFileSync(csvPath, iconv.encode(csv, 'win1252'))
    const sql = {
      query: async (text) => {
        assertReadOnlySql(text)
        return []
      },
    }
    const result = await runDryRun({
      csvPath,
      sql,
      databaseTarget: {
        hostname: ALLOWED_CLONE_HOSTNAME,
        database: ALLOWED_CLONE_DATABASE,
      },
      log: () => {},
    })
    assert.equal(result.parsed.records[0].nomProduit, ACCENTED.normalize('NFC'))
    assert.equal(result.parsed.records[0].nomProduit.includes('\uFFFD'), false)
  })
})

describe('runApply — garde-fous et rollback mock', () => {
  /** @type {string} */
  let tempDir

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-cat-apply-'))
  })
  after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  function makePreviewFixture() {
    const csv = [
      headerLine(';'),
      row(';', VALID_GTIN, 'Produit A', 'CODIFRA'),
      row(';', VALID_GTIN_B, 'Produit B', 'CODIFRA'),
    ].join('\n')
    const csvBuffer = Buffer.from(csv, 'utf8')
    const csvPath = path.join(tempDir, 'apply.csv')
    fs.writeFileSync(csvPath, csvBuffer)

    const parsed = parseLabCatalogue(csv)
    const dbRefs = new Map([
      [VALID_GTIN_B, { nom_produit: 'Old B', laboratoire: 'OLD' }],
    ])
    const productPlan = buildProductPlan({ records: parsed.records, dbRefs })
    const labPlan = buildLaboratoirePlan({
      records: parsed.records,
      existingLabNames: new Set(),
    })
    const databaseTarget = {
      hostname: ALLOWED_CLONE_HOSTNAME,
      database: ALLOWED_CLONE_DATABASE,
    }
    const report = buildReport({
      mode: 'preview',
      csvSha256: sha256Buffer(csvBuffer),
      csvPath,
      databaseTarget,
      parsed,
      productPlan,
      labPlan,
    })
    const reportPath = path.join(tempDir, 'from-report.json')
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2))
    return { csvPath, csvBuffer, report, reportPath, parsed, productPlan, labPlan }
  }

  it('refuse apply sans CONFIRM / sans rapport', async () => {
    const fx = makePreviewFixture()
    const sql = {
      query: async () => [],
      transaction: async () => {
        throw new Error('should not run')
      },
    }
    await assert.rejects(
      () =>
        runApply({
          csvPath: fx.csvPath,
          sql,
          databaseTarget: fx.report.databaseTarget,
          report: fx.report,
          env: {},
          log: () => {},
        }),
      (err) => err.code === 'CONFIRM_REQUIRED',
    )
    await assert.rejects(
      () =>
        runApply({
          csvPath: fx.csvPath,
          sql,
          databaseTarget: fx.report.databaseTarget,
          env: { CONFIRM: CONFIRM_VALUE },
          log: () => {},
        }),
      (err) => err.code === 'MISSING_REPORT',
    )
  })

  it('détecte drift csvSha256', () => {
    const fx = makePreviewFixture()
    assert.throws(
      () =>
        assertReportMatchesCurrent(fx.report, {
          csvSha256: '0'.repeat(64),
          databaseTarget: fx.report.databaseTarget,
          productPlan: fx.productPlan,
          labPlan: fx.labPlan,
        }),
      (err) => err.code === 'CSV_SHA_MISMATCH',
    )
  })

  /**
   * Mock style Neon : SELECT awaités → rows ; sinon thenable pour transaction().
   * @param {{ parapharmaRows?: any[], labRefRows?: any[] }} snapshot
   */
  function mockSql(snapshot = {}) {
    const parapharmaRows = snapshot.parapharmaRows ?? []
    const labRefRows = snapshot.labRefRows ?? []

    return {
      query: (text, params = []) => {
        const t = String(text)
        if (/FROM public\.parapharma_ref/i.test(t) && /SELECT/i.test(t)) {
          return Promise.resolve(parapharmaRows)
        }
        if (/FROM public\.laboratoires_ref/i.test(t) && /SELECT/i.test(t)) {
          return Promise.resolve(labRefRows)
        }
        const p = Promise.resolve([])
        /** @type {any} */
        const q = p
        q.text = t
        q.params = params
        return q
      },
      transaction: async () => {},
    }
  }

  it('rollback si la transaction échoue', async () => {
    const fx = makePreviewFixture()
    let transactionCalls = 0
    const sql = mockSql({
      parapharmaRows: [
        {
          gtin: VALID_GTIN_B,
          nom_produit: 'Old B',
          laboratoire: 'OLD',
        },
      ],
    })
    sql.transaction = async () => {
      transactionCalls += 1
      throw new Error('simulated failure')
    }

    await assert.rejects(
      () =>
        runApply({
          csvPath: fx.csvPath,
          csvBuffer: fx.csvBuffer,
          sql,
          databaseTarget: fx.report.databaseTarget,
          report: fx.report,
          env: { CONFIRM: CONFIRM_VALUE },
          log: () => {},
        }),
      (err) => err.code === 'APPLY_TRANSACTION_FAILED',
    )
    assert.equal(transactionCalls, 1)
  })

  it('apply nominal mock commit', async () => {
    const fx = makePreviewFixture()
    /** @type {any[]} */
    const txQueries = []

    const builderSql = {
      query: (text, params = []) => ({ text: String(text), params }),
    }
    const built = buildApplyTransactionQueries({
      sql: builderSql,
      records: fx.parsed.records,
      expected: {
        createCount: fx.productPlan.counts.create,
        updateCount: fx.productPlan.counts.update,
      },
    })
    const allText = built.map((q) => q.text).join('\n')
    assert.ok(built.length > 3)
    assert.ok(
      built.some((q) => /INSERT INTO public\.parapharma_ref/i.test(q.text)),
    )
    const labUpserts = built.filter((q) =>
      /INSERT INTO public\.laboratoires_ref/i.test(q.text),
    )
    assert.equal(labUpserts.length, 1)
    assert.match(labUpserts[0].text, /nom_generique/)
    assert.match(labUpserts[0].text, /ON CONFLICT/)
    assert.equal(labUpserts[0].params[0], 'CODIFRA')
    assert.equal(
      labUpserts[0].params[1],
      LAB_CATALOGUE_LABORATOIRES_TABLE_SOURCE,
    )
    assert.doesNotMatch(allText, /\blaboratoires_aliases\b/i)
    assert.doesNotMatch(allText, /\blaboratoires_parapharma\b/i)
    assert.doesNotMatch(allText, /\bnom_canonique\b/i)
    assert.doesNotMatch(allText, /\bDELETE FROM\b/i)
    assert.doesNotMatch(
      allText,
      /\b(scans|parapharma_ref_creations|medicaments_ref)\b/i,
    )

    const sql = mockSql({
      parapharmaRows: [
        {
          gtin: VALID_GTIN_B,
          nom_produit: 'Old B',
          laboratoire: 'OLD',
        },
      ],
    })
    sql.transaction = async (queries) => {
      txQueries.push(...queries)
      return { ok: true }
    }

    const result = await runApply({
      csvPath: fx.csvPath,
      csvBuffer: fx.csvBuffer,
      sql,
      databaseTarget: fx.report.databaseTarget,
      report: fx.report,
      env: { CONFIRM: CONFIRM_VALUE },
      writeFinalReportPath: path.join(tempDir, 'final.json'),
      log: () => {},
    })

    assert.equal(result.productPlan.counts.create, 1)
    assert.equal(result.productPlan.counts.update, 1)
    assert.ok(txQueries.length > 0)
    assert.ok(
      txQueries.some((q) =>
        /INSERT INTO public\.parapharma_ref/i.test(String(q.text)),
      ),
    )
    assert.ok(fs.existsSync(path.join(tempDir, 'final.json')))
  })

  it('fingerprint trié déterministe', () => {
    assert.equal(
      fingerprintSortedStrings(['b', 'a']),
      fingerprintSortedStrings(['a', 'b']),
    )
  })
})
