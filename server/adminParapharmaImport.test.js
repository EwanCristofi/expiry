/**
 * Import admin parapharmacie — parse, plan, conservation désignation, doublons.
 */
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { hasValidGtinCheckDigit } from './gtinCheckDigit.js'
import {
  MAX_ADMIN_PARAPHARMA_CSV_BYTES,
  applyAdminParapharmaImport,
  buildAdminParapharmaPlan,
  decodeAndValidateCsvInput,
  parseAdminParapharmaCsv,
  previewAdminParapharmaImport,
  publicPreview,
  setAdminParapharmaImportDbForTests,
} from './adminParapharmaImport.js'

const GTIN_A = '3400930000007'
const GTIN_B = '5901234123457'
const GTIN_C = '3401543978851'

assert.equal(hasValidGtinCheckDigit(GTIN_A), true)
assert.equal(hasValidGtinCheckDigit(GTIN_B), true)
assert.equal(hasValidGtinCheckDigit(GTIN_C), true)

afterEach(() => {
  setAdminParapharmaImportDbForTests(null)
})

function csv(rows, sep = ';') {
  return ['EAN', 'DESIGNATION', 'LABORATOIRE']
    .join(sep)
    .concat('\n')
    .concat(rows.map((r) => r.join(sep)).join('\n'))
}

describe('parseAdminParapharmaCsv', () => {
  it('accepte labo vide et gère les doublons last-wins', () => {
    const text = csv([
      [GTIN_A, 'Produit A', ''],
      [GTIN_A, 'Produit A2', 'LABO'],
      [GTIN_B, 'Produit B', 'AUTRE'],
    ])
    const parsed = parseAdminParapharmaCsv(text)
    assert.equal(parsed.records.length, 2)
    assert.equal(parsed.stats.intraCsvOverrides, 1)
    const a = parsed.records.find((r) => r.gtin === GTIN_A)
    assert.equal(a.nomProduit, 'Produit A2')
    assert.equal(a.laboratoire, 'LABO')
  })

  it('rejette GTIN invalide et conserve les zéros initiaux', () => {
    const text = csv([
      ['01234567', 'Bad', 'L'],
      [GTIN_A, 'Ok', 'L'],
    ])
    const parsed = parseAdminParapharmaCsv(text)
    assert.equal(parsed.records.length, 1)
    assert.equal(parsed.records[0].gtin, GTIN_A)
    assert.ok(parsed.rejected.length >= 1)
  })
})

describe('buildAdminParapharmaPlan', () => {
  it('Cas A insert ; Cas B fill / replace / unchanged ; jamais toucher désignation', () => {
    const plan = buildAdminParapharmaPlan({
      records: [
        { gtin: GTIN_A, nomProduit: 'Nouveau', laboratoire: 'LAB1' },
        { gtin: GTIN_B, nomProduit: 'CSV B', laboratoire: 'LAB2' },
        { gtin: GTIN_C, nomProduit: 'CSV C', laboratoire: 'LAB3' },
      ],
      dbRefs: new Map([
        [GTIN_B, { nom_produit: 'Nom DB B', laboratoire: null }],
        [GTIN_C, { nom_produit: 'Nom DB C', laboratoire: 'OLD' }],
      ]),
    })

    assert.equal(plan.toInsert.length, 1)
    assert.equal(plan.toInsert[0].gtin, GTIN_A)
    assert.equal(plan.toFillLab.length, 1)
    assert.equal(plan.toFillLab[0].gtin, GTIN_B)
    assert.equal(plan.toFillLab[0].nomProduitDb, 'Nom DB B')
    assert.equal(plan.toReplaceLab.length, 1)
    assert.equal(plan.toReplaceLab[0].fromLab, 'OLD')
    assert.equal(plan.toReplaceLab[0].toLab, 'LAB3')
    assert.equal(plan.toReplaceLab[0].nomProduitDb, 'Nom DB C')

    const unchangedPlan = buildAdminParapharmaPlan({
      records: [
        { gtin: GTIN_C, nomProduit: 'Autre désignation CSV', laboratoire: null },
        { gtin: GTIN_B, nomProduit: 'x', laboratoire: 'LAB2' },
      ],
      dbRefs: new Map([
        [GTIN_B, { nom_produit: 'Nom DB B', laboratoire: 'LAB2' }],
        [GTIN_C, { nom_produit: 'Nom DB C', laboratoire: 'OLD' }],
      ]),
    })
    assert.equal(unchangedPlan.unchanged.length, 2)
    assert.equal(unchangedPlan.toReplaceLab.length, 0)
    assert.equal(unchangedPlan.toFillLab.length, 0)
  })
})

describe('preview / apply admin parapharma import', () => {
  it('preview classe les 3 cas et expose un publicPreview sans plan interne', async () => {
    const text = csv([
      [GTIN_A, 'Nouveau', 'LAB1'],
      [GTIN_B, 'CSV B', 'LAB2'],
      [GTIN_C, 'CSV C', 'LAB3'],
    ])

    setAdminParapharmaImportDbForTests({
      withPharmacy: async (_pharmacyId, queries) => {
        // 1st call: parapharma snapshot ; 2nd: laboratoires_ref names
        const q = queries[0]
        const textSql = String(q?.text ?? q)
        if (/FROM parapharma_ref/i.test(textSql)) {
          return [
            [
              { gtin: GTIN_B, nom_produit: 'Nom DB B', laboratoire: null },
              { gtin: GTIN_C, nom_produit: 'Nom DB C', laboratoire: 'OLD' },
            ],
          ]
        }
        if (/FROM laboratoires_ref/i.test(textSql)) {
          return [[{ nom_laboratoire: 'LAB2' }]]
        }
        return [[]]
      },
      sql: Object.assign(
        (strings, ...values) => ({
          text: Array.from(strings).join('?'),
          values,
        }),
        { query() {}, transaction() {} },
      ),
    })

    const preview = await previewAdminParapharmaImport({
      pharmacyId: 'pharm',
      csvRaw: text,
    })
    assert.equal(preview.counts.insert, 1)
    assert.equal(preview.counts.fillLab, 1)
    assert.equal(preview.counts.replaceLab, 1)
    assert.equal(preview.counts.labsToEnsure, 2) // LAB1 + LAB3 (LAB2 exists)
    const pub = publicPreview(preview)
    assert.equal(pub.plan, undefined)
    assert.equal(pub.counts.insert, 1)
  })

  it('apply appelle les DEFINER en transaction et ne réécrit pas la désignation', async () => {
    const text = csv([[GTIN_A, 'Nouveau', 'LAB1']])
    /** @type {string[]} */
    const stmts = []

    setAdminParapharmaImportDbForTests({
      withPharmacy: async () => [[]],
      sql: Object.assign(
        (strings, ...values) => ({
          text: Array.from(strings).join('?'),
          values,
        }),
        { query() {}, transaction() {} },
      ),
      createSql: () => ({
        query: (s, params) => {
          stmts.push(String(s))
          return { __stmt: s, params }
        },
        transaction: async (queries) => {
          for (const q of queries) stmts.push(String(q.__stmt ?? q))
        },
      }),
    })

    const result = await applyAdminParapharmaImport({
      pharmacyId: 'pharm',
      csvRaw: text,
    })
    assert.equal(result.applied, true)
    assert.ok(
      stmts.some((s) => /admin_parapharma_import_apply/i.test(s)),
    )
    assert.ok(
      stmts.some((s) => /admin_laboratoires_ensure_parapharma_names/i.test(s)),
    )
    assert.doesNotMatch(
      stmts.join('\n'),
      /nom_produit\s*=\s*EXCLUDED/i,
    )
  })

  it('refuse un CSV trop volumineux', () => {
    assert.throws(
      () =>
        decodeAndValidateCsvInput(
          Buffer.alloc(MAX_ADMIN_PARAPHARMA_CSV_BYTES + 1),
        ),
      /volumineux/,
    )
  })
})
