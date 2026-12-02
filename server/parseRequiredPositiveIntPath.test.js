/**
 * PARTIAL-06 — parseRequiredPositiveIntPath (IDs path numériques).
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { HttpError } from './httpError.js'
import {
  ZONE_ID_QUERY_INVALID_MESSAGE,
  parseOptionalZoneIdQuery,
  parseRequiredPositiveIntPath,
} from './parseOptionalZoneIdQuery.js'

describe('PARTIAL-06 — parseRequiredPositiveIntPath', () => {
  it('accepte les entiers positifs sûrs', () => {
    assert.equal(parseRequiredPositiveIntPath('1'), 1)
    assert.equal(parseRequiredPositiveIntPath('12'), 12)
    assert.equal(parseRequiredPositiveIntPath('0012'), 12)
    assert.equal(
      parseRequiredPositiveIntPath(String(Number.MAX_SAFE_INTEGER)),
      Number.MAX_SAFE_INTEGER,
    )
  })

  it('rejette décimaux, négatifs, zéro, expo, hors plage, vide, non-string', () => {
    for (const bad of [
      '1.9',
      '-1',
      '0',
      'abc',
      '',
      '1e2',
      ' 12 ',
      String(Number.MAX_SAFE_INTEGER + 1),
      '9007199254740993',
      undefined,
      null,
      12,
    ]) {
      assert.throws(
        () => parseRequiredPositiveIntPath(bad),
        (err) =>
          err instanceof HttpError &&
          err.status === 400 &&
          err.message === ZONE_ID_QUERY_INVALID_MESSAGE,
        String(bad),
      )
    }
  })

  it('parseOptionalZoneIdQuery conserve absent/vide/all → null', () => {
    assert.equal(parseOptionalZoneIdQuery(undefined), null)
    assert.equal(parseOptionalZoneIdQuery(''), null)
    assert.equal(parseOptionalZoneIdQuery('all'), null)
    assert.equal(parseOptionalZoneIdQuery('12'), 12)
    assert.throws(() => parseOptionalZoneIdQuery('1.9'))
  })
})
