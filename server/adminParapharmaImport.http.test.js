/**
 * Routes admin import parapharmacie — auth plateforme uniquement.
 */
import assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, describe, it } from 'node:test'
import { setAdminParapharmaImportDbForTests } from './adminParapharmaImport.js'

const JWT_SECRET = 'test-admin-parapharma-import-secret'
const USER_PLATFORM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const USER_STAFF = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const PHARMACY_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const GTIN_A = '3400930000007'

const ORIGINAL = {
  NODE_ENV: process.env.NODE_ENV,
  JWT_SECRET: process.env.JWT_SECRET,
  ADMIN_EMAIL: process.env.ADMIN_EMAIL,
  ADMIN_USER_ID: process.env.ADMIN_USER_ID,
  DATABASE_URL: process.env.DATABASE_URL,
}

describe('HTTP admin parapharma import', () => {
  /** @type {import('./app.js').default} */
  let app
  /** @type {typeof import('./auth.js').signToken} */
  let signToken
  /** @type {typeof import('./auth.js').setAuthUserFinderForTests} */
  let setAuthUserFinderForTests
  /** @type {typeof import('./trial.js').setPharmacyTrialFinderForTests} */
  let setPharmacyTrialFinderForTests

  function restoreEnv() {
    for (const [key, value] of Object.entries(ORIGINAL)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }

  before(async () => {
    process.env.NODE_ENV = 'test'
    process.env.JWT_SECRET = JWT_SECRET
    delete process.env.ADMIN_EMAIL
    process.env.ADMIN_USER_ID = USER_PLATFORM
    process.env.DATABASE_URL = 'postgres://mock:mock@localhost/mock'
    app = (await import(`./app.js?adminParaImport=${Date.now()}`)).default
    ;({ signToken, setAuthUserFinderForTests } = await import('./auth.js'))
    ;({ setPharmacyTrialFinderForTests } = await import('./trial.js'))
  })

  after(() => {
    restoreEnv()
    setAdminParapharmaImportDbForTests(null)
    setAuthUserFinderForTests?.(null)
    setPharmacyTrialFinderForTests?.(null)
  })

  beforeEach(() => {
    setPharmacyTrialFinderForTests(async () => ({
      id: PHARMACY_A,
      status: 'ACTIVE',
      trial_ends_at: null,
      trialExpired: false,
      suspended: false,
      accessBlocked: false,
    }))
  })

  afterEach(() => {
    setAdminParapharmaImportDbForTests(null)
    setAuthUserFinderForTests(null)
  })

  async function tokenFor(userId, email, role = 'admin') {
    setAuthUserFinderForTests(async () => ({
      id: userId,
      email,
      role,
      pharmacy_id: PHARMACY_A,
      session_version: 0,
      is_active: true,
    }))
    return signToken({
      id: userId,
      email,
      role,
      pharmacy_id: PHARMACY_A,
      session_version: 0,
    })
  }

  it('401 sans auth ; 403 non plateforme', async () => {
    const noAuth = await app.request(
      'http://localhost/api/admin/parapharma-import/preview',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ csvText: 'EAN;DESIGNATION;LABORATOIRE\n' }),
      },
    )
    assert.equal(noAuth.status, 401)

    const token = await tokenFor(USER_STAFF, 'staff@test.local')
    const forbidden = await app.request(
      'http://localhost/api/admin/parapharma-import/preview',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          csvText: `EAN;DESIGNATION;LABORATOIRE\n${GTIN_A};Prod;LAB\n`,
        }),
      },
    )
    assert.equal(forbidden.status, 403)
  })

  it('200 preview pour platform admin', async () => {
    setAdminParapharmaImportDbForTests({
      withPharmacy: async () => [[]],
      sql: Object.assign(
        (strings, ...values) => ({
          text: Array.from(strings).join('?'),
          values,
        }),
        { query() {}, transaction() {} },
      ),
    })

    const token = await tokenFor(USER_PLATFORM, 'platform@test.local')
    const res = await app.request(
      'http://localhost/api/admin/parapharma-import/preview',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          csvText: `EAN;DESIGNATION;LABORATOIRE\n${GTIN_A};Prod;LAB\n`,
        }),
      },
    )
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.counts.insert, 1)
    assert.equal(body.plan, undefined)
  })

  it('apply exige confirm: true', async () => {
    const token = await tokenFor(USER_PLATFORM, 'platform@test.local')
    const res = await app.request(
      'http://localhost/api/admin/parapharma-import/apply',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          csvText: `EAN;DESIGNATION;LABORATOIRE\n${GTIN_A};Prod;LAB\n`,
        }),
      },
    )
    assert.equal(res.status, 400)
  })
})
