/**
 * F-01 — Limite applicative 256 Kio sur les corps HTTP.
 */
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { describe, it, before, after } from 'node:test'
import {
  BodyLimitExceededError,
  MAX_JSON_BODY_BYTES,
  PAYLOAD_TOO_LARGE_MESSAGE,
  isBodyLimitExceededError,
  jsonBodyLimitMiddleware,
  payloadTooLargeResponseParts,
  readBodyWithLimit,
} from './bodyLimit.js'
import { GENERIC_HTTP_ERROR_MESSAGE } from './httpError.js'

const JWT_SECRET = 'body-limit-test-secret-32chars!!'

/**
 * IncomingMessage-like Readable with headers.
 * @param {Buffer[]} chunks
 * @param {Record<string, string | string[] | undefined>} [headers]
 */
function createIncoming(chunks, headers = {}) {
  const stream = Readable.from(chunks)
  stream.headers = headers
  return /** @type {import('node:http').IncomingMessage} */ (
    /** @type {unknown} */ (stream)
  )
}

/**
 * JSON body of exact byte length (UTF-8).
 * @param {number} byteLength
 */
function jsonBodyOfSize(byteLength) {
  const prefix = '{"pad":"'
  const suffix = '"}'
  const overhead = Buffer.byteLength(prefix, 'utf8') + Buffer.byteLength(suffix, 'utf8')
  assert.ok(byteLength >= overhead, 'byteLength trop petit pour un JSON pad')
  const pad = 'a'.repeat(byteLength - overhead)
  const body = `${prefix}${pad}${suffix}`
  assert.equal(Buffer.byteLength(body, 'utf8'), byteLength)
  return body
}

describe('bodyLimit — constantes', () => {
  it('MAX_JSON_BODY_BYTES = 256 Kio', () => {
    assert.equal(MAX_JSON_BODY_BYTES, 256 * 1024)
  })

  it('payloadTooLargeResponseParts : 413 JSON propre', () => {
    const parts = payloadTooLargeResponseParts()
    assert.equal(parts.status, 413)
    assert.match(parts.headers['content-type'], /application\/json/)
    const parsed = JSON.parse(parts.body)
    assert.deepEqual(Object.keys(parsed).sort(), ['error'])
    assert.equal(parsed.error, PAYLOAD_TOO_LARGE_MESSAGE)
    assert.doesNotMatch(parts.body, /stack|DATABASE|JWT|Error:/i)
  })
})

describe('readBodyWithLimit — octets réellement reçus', () => {
  it('accepte un corps strictement inférieur à 256 Kio', async () => {
    const raw = jsonBodyOfSize(1024)
    const buf = await readBodyWithLimit(
      createIncoming([Buffer.from(raw)], {
        'content-length': String(Buffer.byteLength(raw)),
      }),
    )
    assert.equal(buf.length, 1024)
    assert.equal(buf.toString('utf8'), raw)
  })

  it('accepte un corps exactement égal à 256 Kio (seuil inclusif)', async () => {
    const raw = jsonBodyOfSize(MAX_JSON_BODY_BYTES)
    const buf = await readBodyWithLimit(
      createIncoming([Buffer.from(raw)], {
        'content-length': String(MAX_JSON_BODY_BYTES),
      }),
    )
    assert.equal(buf.length, MAX_JSON_BODY_BYTES)
  })

  it('rejette un corps supérieur à 256 Kio (BodyLimitExceededError)', async () => {
    const raw = jsonBodyOfSize(MAX_JSON_BODY_BYTES + 1)
    await assert.rejects(
      () =>
        readBodyWithLimit(
          createIncoming([Buffer.from(raw)], {
            'content-length': String(MAX_JSON_BODY_BYTES + 1),
          }),
        ),
      (err) => {
        assert.ok(isBodyLimitExceededError(err))
        assert.equal(/** @type {BodyLimitExceededError} */ (err).status, 413)
        assert.equal(err.message, PAYLOAD_TOO_LARGE_MESSAGE)
        return true
      },
    )
  })

  it('sans Content-Length : dépassement toujours détecté', async () => {
    const raw = jsonBodyOfSize(MAX_JSON_BODY_BYTES + 64)
    // Pas de content-length — lecture chunkée réelle.
    await assert.rejects(
      () => readBodyWithLimit(createIncoming([Buffer.from(raw)], {})),
      (err) => isBodyLimitExceededError(err),
    )
  })

  it('Content-Length falsifié (trop bas) : dépassement toujours détecté', async () => {
    const raw = jsonBodyOfSize(MAX_JSON_BODY_BYTES + 32)
    await assert.rejects(
      () =>
        readBodyWithLimit(
          createIncoming([Buffer.from(raw)], {
            // Mensonge : annonce 100 octets alors que le flux en envoie plus.
            'content-length': '100',
          }),
        ),
      (err) => isBodyLimitExceededError(err),
    )
  })

  it('Content-Length déclaré > limite : rejet immédiat sans bufferiser', async () => {
    const req = createIncoming([], {
      'content-length': String(MAX_JSON_BODY_BYTES + 1),
    })
    await assert.rejects(
      () => readBodyWithLimit(req),
      (err) => isBodyLimitExceededError(err),
    )
  })

  it('corps vide accepté', async () => {
    const buf = await readBodyWithLimit(
      createIncoming([], { 'content-length': '0' }),
    )
    assert.equal(buf.length, 0)
  })

  it('détection multi-chunks (cumul progressif)', async () => {
    const chunk = Buffer.alloc(64 * 1024, 0x61)
    const chunks = [chunk, chunk, chunk, chunk, Buffer.alloc(1, 0x61)] // 256 KiB + 1
    await assert.rejects(
      () => readBodyWithLimit(createIncoming(chunks, {})),
      (err) => isBodyLimitExceededError(err),
    )
  })
})

describe('jsonBodyLimitMiddleware + app Hono', () => {
  /** @type {import('hono').Hono} */
  let app

  before(async () => {
    process.env.JWT_SECRET = JWT_SECRET
    process.env.APP_URL = 'https://expiry.example.com'
    process.env.NODE_ENV = 'test'
    app = (await import(`./app.js?bodyLimit=${Date.now()}`)).default
  })

  after(() => {
    delete process.env.JWT_SECRET
    delete process.env.APP_URL
  })

  it('GET sans corps : fonctionnement normal', async () => {
    const res = await app.request('http://localhost/api/health')
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.deepEqual(body, { ok: true })
  })

  it('POST JSON < 256 Kio : accepté (traité par la route)', async () => {
    const payload = jsonBodyOfSize(2048)
    const res = await app.request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    })
    // logout ne lit pas le body mais le middleware doit laisser passer
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
  })

  it('POST JSON exactement 256 Kio : accepté (seuil inclusif)', async () => {
    const payload = jsonBodyOfSize(MAX_JSON_BODY_BYTES)
    const res = await app.request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    })
    assert.equal(res.status, 200)
  })

  it('POST JSON > 256 Kio : HTTP 413 JSON propre', async () => {
    const payload = jsonBodyOfSize(MAX_JSON_BODY_BYTES + 1)
    const res = await app.request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    })
    assert.equal(res.status, 413)
    const body = await res.json()
    assert.deepEqual(Object.keys(body).sort(), ['error'])
    assert.equal(body.error, PAYLOAD_TOO_LARGE_MESSAGE)
    assert.notEqual(body.error, GENERIC_HTTP_ERROR_MESSAGE)
    assert.doesNotMatch(JSON.stringify(body), /stack|at |\.js:|DATABASE|JWT_SECRET/i)
  })

  it('sans Content-Length (stream) : dépassement → 413', async () => {
    const payload = jsonBodyOfSize(MAX_JSON_BODY_BYTES + 16)
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(payload))
        controller.close()
      },
    })
    const res = await app.request(
      new Request('http://localhost/api/auth/logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: stream,
        duplex: 'half',
      }),
    )
    assert.equal(res.status, 413)
    const body = await res.json()
    assert.equal(body.error, PAYLOAD_TOO_LARGE_MESSAGE)
  })

  it('Content-Length mensonger (annonce petite taille) : dépassement → 413', async () => {
    // Middleware Hono : on force un flux dont la taille réelle dépasse la limite
    // tout en annonçant un Content-Length bas via une Request construite manuellement.
    const payload = jsonBodyOfSize(MAX_JSON_BODY_BYTES + 8)
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(payload))
        controller.close()
      },
    })
    const req = new Request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': '32',
        'Transfer-Encoding': 'chunked',
      },
      body: stream,
      duplex: 'half',
    })
    // Si le runtime ignore Transfer-Encoding et recalcule Content-Length,
    // le middleware compte quand même les octets du stream.
    const res = await app.fetch(req)
    assert.equal(res.status, 413)
    const body = await res.json()
    assert.equal(body.error, PAYLOAD_TOO_LARGE_MESSAGE)
    assert.deepEqual(Object.keys(body), ['error'])
  })

  it('POST login corps valide (petit) : toujours traité (pas de 413)', async () => {
    const res = await app.request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'nobody@example.com',
        password: 'password12',
      }),
    })
    // Rate-limit / auth peuvent répondre 401/503 selon l’env de test,
    // mais jamais 413 pour un petit corps.
    assert.notEqual(res.status, 413)
    assert.ok([401, 400, 500, 503].includes(res.status) || res.status < 500)
  })
})

describe('api/index.js adaptateur Vercel — readBodyWithLimit intégré', () => {
  /** @type {(req: any, res: any) => Promise<any>} */
  let vercelHandler

  before(async () => {
    process.env.JWT_SECRET = JWT_SECRET
    process.env.APP_URL = 'https://expiry.example.com'
    process.env.NODE_ENV = 'test'
    vercelHandler = (await import(`../api/index.js?bodyLimit=${Date.now()}`))
      .default
  })

  after(() => {
    delete process.env.JWT_SECRET
    delete process.env.APP_URL
  })

  /**
   * @param {{
   *   method?: string,
   *   url?: string,
   *   headers?: Record<string, string>,
   *   chunks?: Buffer[],
   * }} opts
   */
  function runHandler(opts) {
    const {
      method = 'POST',
      url = '/api/auth/logout',
      headers = {},
      chunks = [],
    } = opts

    /** @type {any} */
    let statusCode = 0
    /** @type {Record<string, string>} */
    const resHeaders = {}
    /** @type {string} */
    let ended = ''

    const res = {
      headersSent: false,
      set statusCode(v) {
        statusCode = v
      },
      get statusCode() {
        return statusCode
      },
      setHeader(k, v) {
        resHeaders[String(k).toLowerCase()] = String(v)
      },
      end(buf) {
        ended = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf)
        this.headersSent = true
      },
    }

    const req = createIncoming(chunks, {
      host: 'localhost',
      'content-type': 'application/json',
      ...headers,
    })
    req.method = method
    req.url = url

    return vercelHandler(req, res).then(() => ({
      statusCode,
      resHeaders,
      ended,
      body: ended ? JSON.parse(ended) : null,
    }))
  }

  it('GET IncomingMessage sans corps → 200 health', async () => {
    const result = await runHandler({
      method: 'GET',
      url: '/api/health',
      chunks: [],
      headers: {},
    })
    assert.equal(result.statusCode, 200)
    assert.deepEqual(result.body, { ok: true })
  })

  it('POST corps > 256 Kio via adaptateur → 413 sans fuite', async () => {
    const raw = jsonBodyOfSize(MAX_JSON_BODY_BYTES + 1)
    const result = await runHandler({
      method: 'POST',
      url: '/api/auth/logout',
      chunks: [Buffer.from(raw)],
      headers: {
        'content-length': String(Buffer.byteLength(raw)),
      },
    })
    assert.equal(result.statusCode, 413)
    assert.match(result.resHeaders['content-type'], /application\/json/)
    assert.equal(result.body.error, PAYLOAD_TOO_LARGE_MESSAGE)
    assert.deepEqual(Object.keys(result.body), ['error'])
    assert.doesNotMatch(result.ended, /stack|BodyLimit|readBody|at /i)
  })

  it('POST sans Content-Length, flux trop grand → 413', async () => {
    const raw = jsonBodyOfSize(MAX_JSON_BODY_BYTES + 2)
    const result = await runHandler({
      method: 'POST',
      url: '/api/auth/logout',
      chunks: [Buffer.from(raw)],
      headers: {},
    })
    assert.equal(result.statusCode, 413)
    assert.equal(result.body.error, PAYLOAD_TOO_LARGE_MESSAGE)
  })

  it('POST Content-Length falsifié + flux trop grand → 413', async () => {
    const raw = jsonBodyOfSize(MAX_JSON_BODY_BYTES + 4)
    const result = await runHandler({
      method: 'POST',
      url: '/api/auth/logout',
      chunks: [Buffer.from(raw)],
      headers: { 'content-length': '50' },
    })
    assert.equal(result.statusCode, 413)
    assert.equal(result.body.error, PAYLOAD_TOO_LARGE_MESSAGE)
  })

  it('POST corps sous la limite → traité (pas 413)', async () => {
    const raw = JSON.stringify({ ok: true })
    const result = await runHandler({
      method: 'POST',
      url: '/api/auth/logout',
      chunks: [Buffer.from(raw)],
      headers: {
        'content-length': String(Buffer.byteLength(raw)),
      },
    })
    assert.notEqual(result.statusCode, 413)
    assert.equal(result.statusCode, 200)
    assert.equal(result.body.ok, true)
  })
})

describe('jsonBodyLimitMiddleware unitaire', () => {
  it('exporte un middleware appelable', () => {
    const mw = jsonBodyLimitMiddleware(64)
    assert.equal(typeof mw, 'function')
  })
})
