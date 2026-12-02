/**
 * PARTIAL-03 — parseOptionalZoneIdQuery (validation stricte).
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { HttpError } from './httpError.js'
import {
  ZONE_ID_QUERY_INVALID_MESSAGE,
  parseOptionalZoneIdQuery,
} from './parseOptionalZoneIdQuery.js'

describe('PARTIAL-03 — parseOptionalZoneIdQuery', () => {
  it('undefined / null / vide / all → null', () => {
    assert.equal(parseOptionalZoneIdQuery(undefined), null)
    assert.equal(parseOptionalZoneIdQuery(null), null)
    assert.equal(parseOptionalZoneIdQuery(''), null)
    assert.equal(parseOptionalZoneIdQuery('all'), null)
  })

  it('entier positif (chiffres uniquement) → nombre', () => {
    assert.equal(parseOptionalZoneIdQuery('12'), 12)
    assert.equal(parseOptionalZoneIdQuery('0012'), 12)
    assert.equal(parseOptionalZoneIdQuery('1'), 1)
  })

  it('rejette les valeurs invalides (400, expose)', () => {
    for (const bad of ['abc', '1.5', '0', '-1', 'Infinity', ' 12 ', '12a', '1e2']) {
      assert.throws(
        () => parseOptionalZoneIdQuery(bad),
        (err) =>
          err instanceof HttpError &&
          err.status === 400 &&
          err.expose === true &&
          err.message === ZONE_ID_QUERY_INVALID_MESSAGE,
        String(bad),
      )
    }
  })
})
