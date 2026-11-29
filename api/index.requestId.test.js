/**
 * F09-03 — Catch adaptateur Vercel hors Hono : requestId serveur toujours présent.
 */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { GENERIC_HTTP_ERROR_MESSAGE } from '../server/httpError.js'
import handler from './index.js'

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

describe('F09-03 — api/index catch hors Hono', () => {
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

  it('génère un UUID serveur même sans x-vercel-id ; ignore x-request-id', async () => {
    let endCalls = 0
    /** @type {{ statusCode: number, body?: string, headers: Record<string, string> }} */
    const state = { statusCode: 0, headers: {} }

    const req = {
      method: 'GET',
      url: '/api/health',
      headers: {
        host: 'localhost',
        'x-request-id': 'attacker-chosen-vercel',
      },
    }

    const res = {
      headersSent: false,
      get statusCode() {
        return state.statusCode
      },
      set statusCode(v) {
        state.statusCode = v
      },
      setHeader(key, value) {
        state.headers[String(key).toLowerCase()] = String(value)
      },
      end(chunk) {
        endCalls += 1
        if (endCalls === 1) {
          throw new Error('simulated send failure')
        }
        state.body = chunk == null ? '' : String(chunk)
      },
    }

    await handler(req, res)

    assert.equal(state.statusCode, 500)
    assert.ok(state.body)
    const json = JSON.parse(state.body)
    assert.equal(json.error, GENERIC_HTTP_ERROR_MESSAGE)
    assert.equal('requestId' in json, false)
    assert.equal(state.headers['x-request-id'], undefined)

    const vercelLog = captured.find((a) => a[0] === '[api/vercel]')
    assert.ok(vercelLog)
    const meta = vercelLog[1]
    assert.ok(typeof meta.requestId === 'string' && UUID_RE.test(meta.requestId))
    assert.notEqual(meta.requestId, 'attacker-chosen-vercel')
    assert.equal(meta.method, 'GET')
    assert.equal(meta.path, '/api/health')
  })
})
