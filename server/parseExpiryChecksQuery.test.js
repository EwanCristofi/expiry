/**
 * PARTIAL-05 — year / month / status (helpers).
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { HttpError } from './httpError.js'
import {
  EXPIRY_CHECKS_STATUS_INVALID_MESSAGE,
  EXPIRY_CHECKS_YEAR_MONTH_INVALID_MESSAGE,
  parseOptionalExpiryStatusQuery,
  parseRequiredExpiryMonthQuery,
  parseRequiredExpiryYearQuery,
} from './parseExpiryChecksQuery.js'

describe('PARTIAL-05 — parseRequiredExpiryYearQuery', () => {
  it('accepte 2000 et 2100', () => {
    assert.equal(parseRequiredExpiryYearQuery('2000'), 2000)
    assert.equal(parseRequiredExpiryYearQuery('2100'), 2100)
    assert.equal(parseRequiredExpiryYearQuery('2027'), 2027)
  })

  it('rejette hors plage, décimal, négatif, vide, absent, non numérique', () => {
    for (const bad of [
      undefined,
      null,
      '',
      '1999',
      '2101',
      '2025.9',
      '-2025',
      'abc',
      ' 2027 ',
      2027,
    ]) {
      assert.throws(
        () => parseRequiredExpiryYearQuery(bad),
        (err) =>
          err instanceof HttpError &&
          err.status === 400 &&
          err.message === EXPIRY_CHECKS_YEAR_MONTH_INVALID_MESSAGE,
        String(bad),
      )
    }
  })
})

describe('PARTIAL-05 — parseRequiredExpiryMonthQuery', () => {
  it('accepte 1 et 12', () => {
    assert.equal(parseRequiredExpiryMonthQuery('1'), 1)
    assert.equal(parseRequiredExpiryMonthQuery('12'), 12)
    assert.equal(parseRequiredExpiryMonthQuery('06'), 6)
  })

  it('rejette 0, 13, décimal, vide, absent', () => {
    for (const bad of [
      undefined,
      null,
      '',
      '0',
      '13',
      '6.5',
      '-1',
      'ab',
      ' 6 ',
    ]) {
      assert.throws(
        () => parseRequiredExpiryMonthQuery(bad),
        (err) =>
          err instanceof HttpError &&
          err.status === 400 &&
          err.message === EXPIRY_CHECKS_YEAR_MONTH_INVALID_MESSAGE,
        String(bad),
      )
    }
  })
})

describe('PARTIAL-05 — parseOptionalExpiryStatusQuery', () => {
  it('absent → unverified ; valeurs exactes acceptées', () => {
    assert.equal(parseOptionalExpiryStatusQuery(undefined), 'unverified')
    assert.equal(parseOptionalExpiryStatusQuery(null), 'unverified')
    assert.equal(parseOptionalExpiryStatusQuery('unverified'), 'unverified')
    assert.equal(parseOptionalExpiryStatusQuery('verified'), 'verified')
    assert.equal(parseOptionalExpiryStatusQuery('all'), 'all')
  })

  it('rejette vide, ALL, foo et non-string', () => {
    for (const bad of ['', 'foo', 'ALL', 'STATUS', 'Unverified', ['all'], 1]) {
      assert.throws(
        () => parseOptionalExpiryStatusQuery(bad),
        (err) =>
          err instanceof HttpError &&
          err.status === 400 &&
          err.expose === true &&
          err.message === EXPIRY_CHECKS_STATUS_INVALID_MESSAGE,
        String(bad),
      )
    }
  })
})
