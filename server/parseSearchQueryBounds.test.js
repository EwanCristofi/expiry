/**
 * PARTIAL-04 — bornage q / laboratoire / code (helpers).
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { HttpError } from './httpError.js'
import { SCAN_GTIN_CHECK_DIGIT_INVALID_MESSAGE } from './productLogic.js'
import {
  RESOLVE_CODE_CHECK_DIGIT_MESSAGE,
  RESOLVE_CODE_FORMAT_MESSAGE,
  RESOLVE_CODE_TYPE_MESSAGE,
  SEARCH_LABORATOIRE_MAX_LENGTH,
  SEARCH_LABORATOIRE_TOO_LONG_MESSAGE,
  SEARCH_LABORATOIRE_TYPE_MESSAGE,
  SEARCH_Q_MAX_LENGTH,
  SEARCH_Q_TOO_LONG_MESSAGE,
  SEARCH_Q_TYPE_MESSAGE,
  parseOptionalLaboratoireQuery,
  parseOptionalResolveCodeQuery,
  parseOptionalSearchQuery,
} from './parseSearchQueryBounds.js'

describe('PARTIAL-04 — parseOptionalSearchQuery', () => {
  it('absent / null / vide → ""', () => {
    assert.equal(parseOptionalSearchQuery(undefined), '')
    assert.equal(parseOptionalSearchQuery(null), '')
    assert.equal(parseOptionalSearchQuery(''), '')
    assert.equal(parseOptionalSearchQuery('   '), '')
  })

  it('trim et longueurs limites', () => {
    assert.equal(parseOptionalSearchQuery(' a '), 'a')
    assert.equal(parseOptionalSearchQuery('ab'), 'ab')
    const max = 'x'.repeat(SEARCH_Q_MAX_LENGTH)
    assert.equal(parseOptionalSearchQuery(max), max)
    assert.equal(parseOptionalSearchQuery(`  ${max}  `), max)
  })

  it('rejette trop long et non-string', () => {
    assert.throws(
      () => parseOptionalSearchQuery('x'.repeat(SEARCH_Q_MAX_LENGTH + 1)),
      (err) =>
        err instanceof HttpError &&
        err.status === 400 &&
        err.message === SEARCH_Q_TOO_LONG_MESSAGE,
    )
    assert.throws(
      () => parseOptionalSearchQuery(` ${'x'.repeat(SEARCH_Q_MAX_LENGTH + 1)} `),
      (err) =>
        err instanceof HttpError &&
        err.status === 400 &&
        err.message === SEARCH_Q_TOO_LONG_MESSAGE,
    )
    assert.throws(
      () => parseOptionalSearchQuery(12),
      (err) =>
        err instanceof HttpError &&
        err.status === 400 &&
        err.message === SEARCH_Q_TYPE_MESSAGE,
    )
  })
})

describe('PARTIAL-04 — parseOptionalLaboratoireQuery', () => {
  it('absent / null / vide → ""', () => {
    assert.equal(parseOptionalLaboratoireQuery(undefined), '')
    assert.equal(parseOptionalLaboratoireQuery(null), '')
    assert.equal(parseOptionalLaboratoireQuery(''), '')
    assert.equal(parseOptionalLaboratoireQuery('   '), '')
  })

  it('trim et longueurs limites', () => {
    assert.equal(parseOptionalLaboratoireQuery(' Pfizer '), 'Pfizer')
    const max = 'L'.repeat(SEARCH_LABORATOIRE_MAX_LENGTH)
    assert.equal(parseOptionalLaboratoireQuery(max), max)
    assert.equal(parseOptionalLaboratoireQuery(` ${max} `), max)
  })

  it('rejette trop long et non-string', () => {
    assert.throws(
      () =>
        parseOptionalLaboratoireQuery(
          'L'.repeat(SEARCH_LABORATOIRE_MAX_LENGTH + 1),
        ),
      (err) =>
        err instanceof HttpError &&
        err.status === 400 &&
        err.message === SEARCH_LABORATOIRE_TOO_LONG_MESSAGE,
    )
    assert.throws(
      () =>
        parseOptionalLaboratoireQuery(
          ` ${'L'.repeat(SEARCH_LABORATOIRE_MAX_LENGTH + 1)} `,
        ),
      (err) =>
        err instanceof HttpError &&
        err.status === 400 &&
        err.message === SEARCH_LABORATOIRE_TOO_LONG_MESSAGE,
    )
    assert.throws(
      () => parseOptionalLaboratoireQuery(['Sanofi']),
      (err) =>
        err instanceof HttpError &&
        err.status === 400 &&
        err.message === SEARCH_LABORATOIRE_TYPE_MESSAGE,
    )
  })
})

describe('PARTIAL-04 — parseOptionalResolveCodeQuery', () => {
  it('absent / vide après trim → null', () => {
    assert.equal(parseOptionalResolveCodeQuery(undefined), null)
    assert.equal(parseOptionalResolveCodeQuery(null), null)
    assert.equal(parseOptionalResolveCodeQuery(''), null)
    assert.equal(parseOptionalResolveCodeQuery('   '), null)
  })

  it('accepte GTIN 8/12/13/14 valides (+ trim)', () => {
    assert.equal(parseOptionalResolveCodeQuery('96385074'), '96385074')
    assert.equal(parseOptionalResolveCodeQuery('042100005264'), '042100005264')
    assert.equal(parseOptionalResolveCodeQuery('5901234123457'), '5901234123457')
    assert.equal(
      parseOptionalResolveCodeQuery('09501101530003'),
      '09501101530003',
    )
    assert.equal(parseOptionalResolveCodeQuery('  3400930000007  '), '3400930000007')
  })

  it('rejette format, clé, type, trop long', () => {
    assert.equal(
      RESOLVE_CODE_CHECK_DIGIT_MESSAGE,
      SCAN_GTIN_CHECK_DIGIT_INVALID_MESSAGE,
    )
    for (const [raw, message] of [
      ['1234567', RESOLVE_CODE_FORMAT_MESSAGE],
      ['340093000000A', RESOLVE_CODE_FORMAT_MESSAGE],
      ['3400930000000', RESOLVE_CODE_CHECK_DIGIT_MESSAGE],
      ['9'.repeat(100), RESOLVE_CODE_FORMAT_MESSAGE],
      [12345670, RESOLVE_CODE_TYPE_MESSAGE],
      [['96385074'], RESOLVE_CODE_TYPE_MESSAGE],
      [{ code: '96385074' }, RESOLVE_CODE_TYPE_MESSAGE],
    ]) {
      assert.throws(
        () => parseOptionalResolveCodeQuery(raw),
        (err) =>
          err instanceof HttpError &&
          err.status === 400 &&
          err.expose === true &&
          err.message === message,
        String(raw),
      )
    }
  })
})
