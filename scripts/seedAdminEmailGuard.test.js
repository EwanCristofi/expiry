/**
 * Garde-fou seed vs ADMIN_EMAIL (utilisé par migrateMultiTenant.js).
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it, beforeEach, after } from 'node:test'
import { fileURLToPath } from 'node:url'
import { CliSafeError } from './cliSafeError.js'
import { assertSeedAdminEmailAllowed } from './seedAdminEmailGuard.js'

const ORIGINAL = {
  ADMIN_EMAIL: process.env.ADMIN_EMAIL,
}

function restoreEnv() {
  if (ORIGINAL.ADMIN_EMAIL === undefined) delete process.env.ADMIN_EMAIL
  else process.env.ADMIN_EMAIL = ORIGINAL.ADMIN_EMAIL
}

beforeEach(() => {
  delete process.env.ADMIN_EMAIL
})

after(() => {
  restoreEnv()
})

describe('assertSeedAdminEmailAllowed', () => {
  it('refuse SEED_ADMIN_EMAIL === ADMIN_EMAIL', () => {
    process.env.ADMIN_EMAIL = 'admin@expiry.local'
    assert.throws(
      () => assertSeedAdminEmailAllowed('admin@expiry.local'),
      (err) => {
        assert.ok(err instanceof CliSafeError)
        assert.equal(err.code, 'SEED_EMAIL_CONFLICTS_ADMIN_EMAIL')
        assert.equal(err.step, 'seed-admin')
        return true
      },
    )
  })

  it('refuse casse / espaces alignés sur normalizeEmail', () => {
    process.env.ADMIN_EMAIL = 'Admin@Expiry.local'
    assert.throws(
      () => assertSeedAdminEmailAllowed(' ADMIN@expiry.local '),
      (err) => err instanceof CliSafeError && err.code === 'SEED_EMAIL_CONFLICTS_ADMIN_EMAIL',
    )
  })

  it('autorise deux adresses distinctes', () => {
    process.env.ADMIN_EMAIL = 'admin@expiry.local'
    assert.doesNotThrow(() =>
      assertSeedAdminEmailAllowed('demo@expiry.local'),
    )
  })

  it('autorise si ADMIN_EMAIL absent', () => {
    assert.doesNotThrow(() =>
      assertSeedAdminEmailAllowed('admin@demo.local'),
    )
  })

  it('migrateMultiTenant appelle le garde-fou avant le seed SQL', () => {
    const dir = dirname(fileURLToPath(import.meta.url))
    const src = readFileSync(join(dir, 'migrateMultiTenant.js'), 'utf8')
    assert.match(src, /assertSeedAdminEmailAllowed/)
    assert.match(src, /from '\.\/seedAdminEmailGuard\.js'/)
    const guardIdx = src.indexOf('assertSeedAdminEmailAllowed(seedEmail)')
    const seedSelectIdx = src.indexOf(
      "SELECT id FROM pharmacies WHERE code_client = 'DEMO'",
    )
    const seedInsertIdx = src.indexOf('INSERT INTO users')
    assert.ok(guardIdx > 0)
    assert.ok(seedSelectIdx > guardIdx)
    assert.ok(seedInsertIdx > guardIdx)
  })
})
