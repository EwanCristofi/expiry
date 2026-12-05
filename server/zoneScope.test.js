import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  JWT_MAX_BYTES,
  ZONE_IDS_MAX_COUNT,
  assertZoneInScope,
  isPharmacyAdminRole,
  normalizeZoneIdsForSign,
  parseJwtZoneIds,
  resolveZoneScope,
  zoneIdInScope,
} from './zoneScope.js'
import { HttpError } from './httpError.js'

describe('zoneScope — parseJwtZoneIds', () => {
  it('absent / null → null (fail-closed)', () => {
    assert.equal(parseJwtZoneIds(undefined), null)
    assert.equal(parseJwtZoneIds(null), null)
  })

  it('[] est valide', () => {
    assert.deepEqual(parseJwtZoneIds([]), [])
  })

  it('accepte des entiers positifs uniques', () => {
    assert.deepEqual(parseJwtZoneIds([1, 2, 99]), [1, 2, 99])
  })

  it('refuse doublons, non-entiers, ≤0, trop volumineux', () => {
    assert.equal(parseJwtZoneIds([1, 1]), null)
    assert.equal(parseJwtZoneIds([1.5]), null)
    assert.equal(parseJwtZoneIds([0]), null)
    assert.equal(parseJwtZoneIds([-1]), null)
    assert.equal(parseJwtZoneIds(['1']), null)
    assert.equal(parseJwtZoneIds({}), null)
    assert.equal(
      parseJwtZoneIds(Array.from({ length: ZONE_IDS_MAX_COUNT + 1 }, (_, i) => i + 1)),
      null,
    )
  })

  it('normalizeZoneIdsForSign : undefined → []', () => {
    assert.deepEqual(normalizeZoneIdsForSign(undefined), [])
    assert.equal(normalizeZoneIdsForSign([1, 1]), null)
  })
})

describe('zoneScope — admin DB + périmètre', () => {
  it('isPharmacyAdminRole', () => {
    assert.equal(isPharmacyAdminRole('admin'), true)
    assert.equal(isPharmacyAdminRole('ADMIN'), true)
    assert.equal(isPharmacyAdminRole('staff'), false)
  })

  it('resolveZoneScope utilise le rôle DB et zoneIds JWT', () => {
    assert.deepEqual(resolveZoneScope({ role: 'staff', zoneIds: [3] }), {
      isAdmin: false,
      zoneIds: [3],
    })
    assert.deepEqual(resolveZoneScope({ role: 'admin', zoneIds: [1] }), {
      isAdmin: true,
      zoneIds: [1],
    })
  })

  it('admin ignore la liste pour l’accès ; staff respecte zoneIds', () => {
    const admin = { isAdmin: true, zoneIds: [1] }
    const staff = { isAdmin: false, zoneIds: [2, 3] }
    assert.equal(zoneIdInScope(99, admin), true)
    assert.equal(zoneIdInScope(2, staff), true)
    assert.equal(zoneIdInScope(9, staff), false)
    assert.throws(
      () => assertZoneInScope(9, staff),
      (err) => err instanceof HttpError && err.status === 403,
    )
  })

  it('JWT_MAX_BYTES sous la limite cookie', () => {
    assert.ok(JWT_MAX_BYTES < 4096)
    assert.ok(JWT_MAX_BYTES >= 2000)
  })
})
