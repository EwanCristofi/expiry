/**
 * Claim JWT zone_ids : signature, parse fail-closed, rôle DB vs claims ignorés.
 */
import assert from 'node:assert/strict'
import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import { SignJWT, decodeJwt } from 'jose'
import {
  resolveAuthSession,
  setAuthUserFinderForTests,
  signToken,
  verifyToken,
} from './auth.js'
import { JWT_MAX_BYTES, ZONE_IDS_MAX_COUNT } from './zoneScope.js'

const USER_ID = '11111111-1111-4111-8111-111111111111'
const PHARMACY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PHARMACY_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const ORIGINAL_JWT = process.env.JWT_SECRET

before(() => {
  process.env.JWT_SECRET = 'test-jwt-secret-16chars-min'
})

after(() => {
  if (ORIGINAL_JWT === undefined) delete process.env.JWT_SECRET
  else process.env.JWT_SECRET = ORIGINAL_JWT
  setAuthUserFinderForTests(null)
})

beforeEach(() => {
  setAuthUserFinderForTests(null)
})

afterEach(() => {
  setAuthUserFinderForTests(null)
})

function dbUser(overrides = {}) {
  return {
    id: overrides.id ?? USER_ID,
    email: overrides.email ?? 'user@db.local',
    role: overrides.role ?? 'staff',
    pharmacy_id: overrides.pharmacy_id ?? PHARMACY_A,
    session_version: overrides.session_version ?? 0,
    is_active: Object.prototype.hasOwnProperty.call(overrides, 'is_active')
      ? overrides.is_active
      : true,
  }
}

describe('auth — claim zone_ids', () => {
  it('signToken inclut zone_ids (y compris [])', async () => {
    const token = await signToken({
      id: USER_ID,
      pharmacy_id: PHARMACY_A,
      role: 'admin',
      email: 'a@b.c',
      session_version: 0,
      zone_ids: [4, 8],
    })
    const payload = decodeJwt(token)
    assert.deepEqual(payload.zone_ids, [4, 8])

    const empty = await signToken({
      id: USER_ID,
      pharmacy_id: PHARMACY_A,
      role: 'staff',
      email: 'a@b.c',
      session_version: 0,
      zone_ids: [],
    })
    assert.deepEqual(decodeJwt(empty).zone_ids, [])
  })

  it('undefined zone_ids à la signature → claim []', async () => {
    const token = await signToken({
      id: USER_ID,
      pharmacy_id: PHARMACY_A,
      role: 'staff',
      email: 'a@b.c',
      session_version: 0,
    })
    assert.deepEqual(decodeJwt(token).zone_ids, [])
  })

  it('JWT sans zone_ids → verifyToken null (reconnexion)', async () => {
    const secret = new TextEncoder().encode(process.env.JWT_SECRET)
    const token = await new SignJWT({
      pharmacy_id: PHARMACY_A,
      role: 'staff',
      email: 'a@b.c',
      session_version: 0,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(USER_ID)
      .setIssuedAt()
      .setExpirationTime('7d')
      .sign(secret)
    assert.equal(await verifyToken(token), null)
    setAuthUserFinderForTests(async () => dbUser())
    assert.equal(await resolveAuthSession(token), null)
  })

  it('zone_ids: [] → session avec tableau vide', async () => {
    setAuthUserFinderForTests(async () => dbUser({ role: 'staff' }))
    const token = await signToken({
      id: USER_ID,
      pharmacy_id: PHARMACY_A,
      role: 'staff',
      email: 'a@b.c',
      session_version: 0,
      zone_ids: [],
    })
    const session = await resolveAuthSession(token)
    assert.deepEqual(session?.zoneIds, [])
    assert.equal(session?.role, 'staff')
  })

  it('zone_ids invalide / dupliqué → refus', async () => {
    const secret = new TextEncoder().encode(process.env.JWT_SECRET)
    for (const bad of [[1, 1], [0], ['1'], '1', {}, [1.5]]) {
      const token = await new SignJWT({
        pharmacy_id: PHARMACY_A,
        role: 'staff',
        email: 'a@b.c',
        session_version: 0,
        zone_ids: bad,
      })
        .setProtectedHeader({ alg: 'HS256' })
        .setSubject(USER_ID)
        .setIssuedAt()
        .setExpirationTime('7d')
        .sign(secret)
      assert.equal(await verifyToken(token), null, JSON.stringify(bad))
    }
  })

  it('trop de zone_ids → refus à la vérif ; trop gros JWT → erreur à la signature', async () => {
    const secret = new TextEncoder().encode(process.env.JWT_SECRET)
    const huge = Array.from({ length: ZONE_IDS_MAX_COUNT + 1 }, (_, i) => i + 1)
    const token = await new SignJWT({
      pharmacy_id: PHARMACY_A,
      role: 'staff',
      email: 'a@b.c',
      session_version: 0,
      zone_ids: huge,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(USER_ID)
      .setIssuedAt()
      .setExpirationTime('7d')
      .sign(secret)
    assert.equal(await verifyToken(token), null)

    const almostCookie = Array.from(
      { length: ZONE_IDS_MAX_COUNT },
      (_, i) => 10_000_000 + i,
    )
    await assert.rejects(
      () =>
        signToken({
          id: USER_ID,
          pharmacy_id: PHARMACY_A,
          role: 'staff',
          email: 'a@b.c',
          session_version: 0,
          zone_ids: almostCookie,
        }),
      (err) =>
        err?.status === 500 &&
        /zones accessibles|cookie|zone_ids invalide/i.test(
          String(err?.message ?? err),
        ),
    )
    assert.ok(JWT_MAX_BYTES < 4096)
  })

  it('claims role / pharmacy_id / email JWT ignorés ; zoneIds depuis JWT', async () => {
    setAuthUserFinderForTests(async () =>
      dbUser({
        role: 'staff',
        pharmacy_id: PHARMACY_B,
        email: 'db@local',
      }),
    )
    const token = await signToken({
      id: USER_ID,
      pharmacy_id: PHARMACY_A,
      role: 'admin',
      email: 'jwt@local',
      session_version: 0,
      zone_ids: [7, 9],
    })
    const session = await resolveAuthSession(token)
    assert.deepEqual(session, {
      userId: USER_ID,
      pharmacyId: PHARMACY_B,
      role: 'staff',
      email: 'db@local',
      zoneIds: [7, 9],
    })
  })

  it('admin DB bypass séparément : zoneIds JWT conservés après signature', async () => {
    setAuthUserFinderForTests(async () => dbUser({ role: 'admin' }))
    const token = await signToken({
      id: USER_ID,
      pharmacy_id: PHARMACY_A,
      role: 'admin',
      email: 'a@b.c',
      session_version: 0,
      zone_ids: [1, 2],
    })
    const session = await resolveAuthSession(token)
    assert.equal(session?.role, 'admin')
    assert.deepEqual(session?.zoneIds, [1, 2])
  })
})
