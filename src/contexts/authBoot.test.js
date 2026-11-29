/**
 * F09-04 — Boot auth : logs console sans fuite (Error / message / payload / stack).
 */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { logAuthBootError, performAuthBoot } from './authBoot.js'

const SENTINELS = {
  message: 'neon connection refused detail Key (email)=leak@example.com',
  token: 'expiry_token=secretcookievalue',
  payloadError: 'JWT_SECRET missing postgres://user:pass@db/expiry',
  stack: 'Error: SuperSecretPassword!99\n    at auth/boot.js:1:1',
}

describe('F09-04 — logAuthBootError', () => {
  /** @type {unknown[][]} */
  let captured
  /** @type {typeof console.error} */
  let originalError

  beforeEach(() => {
    captured = []
    originalError = console.error
    console.error = (...args) => {
      captured.push(args)
    }
  })

  afterEach(() => {
    console.error = originalError
  })

  function dump() {
    return JSON.stringify(captured)
  }

  function assertNoSentinels() {
    const text = dump()
    for (const [label, value] of Object.entries(SENTINELS)) {
      assert.doesNotMatch(
        text,
        new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
        `sentinel ${label} leaked into console.error args`,
      )
    }
    assert.doesNotMatch(text, /stack|payload|SuperSecret|postgres:\/\/|JWT_SECRET/i)
  }

  it('HTTP 500 → console.error avec [auth/boot] et status uniquement', () => {
    const err = new Error(SENTINELS.message)
    err.status = 500
    err.payload = {
      error: SENTINELS.payloadError,
      token: SENTINELS.token,
    }
    err.stack = SENTINELS.stack

    logAuthBootError(err)

    assert.equal(captured.length, 1)
    assert.equal(captured[0][0], '[auth/boot]')
    assert.deepEqual(captured[0][1], { status: 500 })
    assert.equal(Object.keys(captured[0][1]).join(','), 'status')
    assertNoSentinels()
  })

  it('HTTP 401 → aucun console.error', () => {
    const err = new Error(SENTINELS.message)
    err.status = 401
    err.payload = { error: SENTINELS.payloadError }
    logAuthBootError(err)
    assert.equal(captured.length, 0)
  })

  it('erreur réseau sans status → aucun console.error', () => {
    logAuthBootError(new TypeError('Failed to fetch'))
    logAuthBootError(new Error(SENTINELS.message))
    assert.equal(captured.length, 0)
  })
})

describe('F09-04 — performAuthBoot', () => {
  /** @type {unknown[][]} */
  let captured
  /** @type {typeof console.error} */
  let originalError
  let clearCalls

  beforeEach(() => {
    captured = []
    clearCalls = 0
    originalError = console.error
    console.error = (...args) => {
      captured.push(args)
    }
  })

  afterEach(() => {
    console.error = originalError
  })

  it('HTTP 500 → user null, log status only, loading path caller-side', async () => {
    const err = new Error(SENTINELS.message)
    err.status = 500
    err.payload = { error: SENTINELS.payloadError, token: SENTINELS.token }
    err.stack = SENTINELS.stack

    const result = await performAuthBoot({
      clearLegacyFn: () => {
        clearCalls += 1
      },
      fetchMeFn: async () => {
        throw err
      },
    })

    assert.equal(clearCalls, 1)
    assert.equal(result.user, null)
    assert.equal(captured.length, 1)
    assert.equal(captured[0][0], '[auth/boot]')
    assert.deepEqual(captured[0][1], { status: 500 })
    assert.doesNotMatch(
      JSON.stringify(captured),
      /leak@example|secretcookie|JWT_SECRET|SuperSecret|postgres:\/\//,
    )
  })

  it('HTTP 401 → user null, aucun console.error', async () => {
    const err = new Error('Non authentifié')
    err.status = 401
    const result = await performAuthBoot({
      clearLegacyFn: () => {
        clearCalls += 1
      },
      fetchMeFn: async () => {
        throw err
      },
    })
    assert.equal(clearCalls, 1)
    assert.equal(result.user, null)
    assert.equal(captured.length, 0)
  })

  it('erreur réseau sans status → user null, aucun console.error', async () => {
    const result = await performAuthBoot({
      clearLegacyFn: () => {
        clearCalls += 1
      },
      fetchMeFn: async () => {
        throw new TypeError('Failed to fetch')
      },
    })
    assert.equal(clearCalls, 1)
    assert.equal(result.user, null)
    assert.equal(captured.length, 0)
  })

  it('succès fetchMe → user renseigné, aucun log d’erreur', async () => {
    const profile = {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      email: 'a@b.c',
      role: 'admin',
    }
    const result = await performAuthBoot({
      clearLegacyFn: () => {
        clearCalls += 1
      },
      fetchMeFn: async () => profile,
    })
    assert.equal(clearCalls, 1)
    assert.equal(result.user, profile)
    assert.equal(captured.length, 0)
  })
})
