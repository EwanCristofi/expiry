/**
 * F-01 — Tests d’intégration HTTP réels (createServer + http.request / net.Socket).
 * Vérifie qu’un body trop grand reçoit bien une 413 JSON (pas ECONNRESET).
 */
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import net from 'node:net'
import { describe, it, before, after } from 'node:test'
import {
  MAX_JSON_BODY_BYTES,
  PAYLOAD_TOO_LARGE_MESSAGE,
} from './bodyLimit.js'

const JWT_SECRET = 'body-limit-http-test-secret-32ch!'

/**
 * @param {number} byteLength
 */
function jsonBodyOfSize(byteLength) {
  const prefix = '{"pad":"'
  const suffix = '"}'
  const overhead =
    Buffer.byteLength(prefix, 'utf8') + Buffer.byteLength(suffix, 'utf8')
  assert.ok(byteLength >= overhead)
  const body = `${prefix}${'a'.repeat(byteLength - overhead)}${suffix}`
  assert.equal(Buffer.byteLength(body, 'utf8'), byteLength)
  return body
}

/**
 * Client HTTP Node standard.
 * @param {{
 *   port: number,
 *   method?: string,
 *   path?: string,
 *   headers?: Record<string, string | number>,
 *   body?: Buffer | string | null,
 *   writeChunks?: Buffer[] | null,
 *   chunked?: boolean,
 * }} opts
 */
function clientRequest(opts) {
  const {
    port,
    method = 'POST',
    path = '/api/auth/logout',
    headers = {},
    body = null,
    writeChunks = null,
    chunked = false,
  } = opts

  return new Promise((resolve) => {
    /** @type {Record<string, string | number>} */
    const reqHeaders = {
      Host: '127.0.0.1',
      'Content-Type': 'application/json',
      ...headers,
    }

    if (chunked) {
      reqHeaders['Transfer-Encoding'] = 'chunked'
      delete reqHeaders['Content-Length']
      delete reqHeaders['content-length']
    }

    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: reqHeaders,
      },
      (res) => {
        /** @type {Buffer[]} */
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          let json = null
          try {
            json = raw ? JSON.parse(raw) : null
          } catch {
            json = null
          }
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            raw,
            json,
            socketError: null,
          })
        })
      },
    )

    req.on('error', (err) => {
      resolve({
        statusCode: 0,
        headers: {},
        raw: '',
        json: null,
        socketError: /** @type {NodeJS.ErrnoException} */ (err),
      })
    })

    if (writeChunks) {
      for (const chunk of writeChunks) {
        req.write(chunk)
      }
      req.end()
      return
    }

    if (body != null) {
      req.end(body)
      return
    }

    req.end()
  })
}

/**
 * Requête HTTP brute (contrôle exact des en-têtes / du volume envoyé).
 * @param {{
 *   port: number,
 *   path?: string,
 *   extraHeaders?: string[],
 *   bodyPrefix?: Buffer,
 * }} opts
 */
function rawClientRequest(opts) {
  const {
    port,
    path = '/api/auth/logout',
    extraHeaders = [],
    bodyPrefix = Buffer.alloc(0),
  } = opts

  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port })
    let raw = ''
    let settled = false

    const finish = (socketError = null) => {
      if (settled) return
      settled = true
      try {
        sock.destroy()
      } catch {
        // ignore
      }
      const statusMatch = /^HTTP\/1\.[01] (\d{3})/.exec(raw)
      const statusCode = statusMatch ? Number(statusMatch[1]) : 0
      const sep = raw.indexOf('\r\n\r\n')
      const bodyStr = sep >= 0 ? raw.slice(sep + 4) : ''
      let json = null
      try {
        json = bodyStr ? JSON.parse(bodyStr) : null
      } catch {
        json = null
      }
      resolve({
        statusCode,
        raw,
        json,
        socketError,
      })
    }

    sock.on('data', (c) => {
      raw += c.toString('utf8')
      // Réponse complète dès que le JSON 413 (Content-Length connu) est là,
      // ou dès la fin de connexion.
      if (raw.includes('\r\n\r\n')) {
        const head = raw.slice(0, raw.indexOf('\r\n\r\n'))
        const cl = /Content-Length:\s*(\d+)/i.exec(head)
        if (cl) {
          const need = Number(cl[1])
          const bodySoFar = raw.slice(raw.indexOf('\r\n\r\n') + 4)
          if (Buffer.byteLength(bodySoFar, 'utf8') >= need) finish()
        }
      }
    })
    sock.on('end', () => finish())
    sock.on('error', (err) =>
      finish(/** @type {NodeJS.ErrnoException} */ (err)),
    )
    sock.on('connect', () => {
      const lines = [
        `POST ${path} HTTP/1.1`,
        'Host: 127.0.0.1',
        'Content-Type: application/json',
        ...extraHeaders,
        'Connection: close',
        '',
        '',
      ]
      sock.write(lines.join('\r\n'))
      if (bodyPrefix.length > 0) sock.write(bodyPrefix)
    })

    // Filet : ne pas bloquer la suite de tests.
    setTimeout(() => finish(), 5000).unref?.()
  })
}

describe('F-01 intégration HTTP réelle (createServer + client)', () => {
  /** @type {import('node:http').Server} */
  let server
  /** @type {number} */
  let port
  /** @type {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<unknown>} */
  let vercelHandler

  before(async () => {
    process.env.JWT_SECRET = JWT_SECRET
    process.env.APP_URL = 'https://expiry.example.com'
    process.env.NODE_ENV = 'test'
    vercelHandler = (
      await import(`../api/index.js?bodyLimitHttp=${Date.now()}`)
    ).default

    server = createServer((req, res) => {
      Promise.resolve(vercelHandler(req, res)).catch((err) => {
        if (!res.headersSent) {
          res.statusCode = 500
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify({ error: 'test harness failure' }))
        }
        console.error('[bodyLimit.http.test] handler error', err)
      })
    })

    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve)
    })
    const addr = server.address()
    assert.ok(addr && typeof addr === 'object')
    port = addr.port
  })

  after(async () => {
    await new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve(undefined)))
    })
    delete process.env.JWT_SECRET
    delete process.env.APP_URL
  })

  it('A. body > 256 Kio, Content-Length présent → 413 JSON, pas ECONNRESET', async () => {
    const payload = jsonBodyOfSize(MAX_JSON_BODY_BYTES + 1)
    const result = await clientRequest({
      port,
      body: payload,
      headers: {
        'Content-Length': Buffer.byteLength(payload),
      },
    })

    assert.equal(
      result.socketError,
      null,
      `coupure socket inattendue: ${result.socketError?.code || result.socketError?.message}`,
    )
    assert.equal(result.statusCode, 413)
    assert.ok(result.json)
    assert.equal(result.json.error, PAYLOAD_TOO_LARGE_MESSAGE)
    assert.deepEqual(Object.keys(result.json), ['error'])
    assert.doesNotMatch(result.raw, /stack|ECONNRESET|at /i)
  })

  it('B. body > 256 Kio, Content-Length absent (chunked multi-chunks) → 413 JSON', async () => {
    const total = MAX_JSON_BODY_BYTES + 64
    const chunkSize = 32 * 1024
    /** @type {Buffer[]} */
    const chunks = []
    let remaining = total
    while (remaining > 0) {
      const n = Math.min(chunkSize, remaining)
      chunks.push(Buffer.alloc(n, 0x61))
      remaining -= n
    }
    assert.ok(chunks.length >= 2, 'plusieurs chunks requis')

    const result = await clientRequest({
      port,
      chunked: true,
      writeChunks: chunks,
      headers: {},
    })

    assert.equal(
      result.socketError,
      null,
      `coupure socket inattendue: ${result.socketError?.code || result.socketError?.message}`,
    )
    assert.equal(result.statusCode, 413)
    assert.equal(result.json?.error, PAYLOAD_TOO_LARGE_MESSAGE)
  })

  it('C. Content-Length mensonger (annoncé > limite, body partiel) → 413 anticipé', async () => {
    // Annonce un Content-Length > 256 Kio sans envoyer tout le body.
    // readBodyWithLimit rejette sur l’en-tête ; resume() draine sans destroy().
    // (Un CL trop bas + body plus grand est impossible via le parseur HTTP Node :
    //  le serveur ne livre que CL octets — couvert par les tests unitaires stream.)
    const declared = MAX_JSON_BODY_BYTES + 50_000
    const result = await rawClientRequest({
      port,
      extraHeaders: [`Content-Length: ${declared}`],
      bodyPrefix: Buffer.alloc(8 * 1024, 0x61),
    })

    assert.equal(
      result.socketError,
      null,
      `coupure socket inattendue: ${result.socketError?.code || result.socketError?.message}`,
    )
    assert.equal(result.statusCode, 413)
    assert.equal(result.json?.error, PAYLOAD_TOO_LARGE_MESSAGE)
    assert.deepEqual(Object.keys(result.json || {}), ['error'])
  })

  it('D. body valide < 256 Kio → pas de 413, requête traitée', async () => {
    const payload = JSON.stringify({ ok: true })
    const result = await clientRequest({
      port,
      body: payload,
      headers: {
        'Content-Length': Buffer.byteLength(payload),
      },
    })

    assert.equal(result.socketError, null)
    assert.notEqual(result.statusCode, 413)
    assert.equal(result.statusCode, 200)
    assert.equal(result.json?.ok, true)
  })

  it('contrat source : abandonIncomingBody ne détruit pas le socket', async () => {
    const { readFileSync } = await import('node:fs')
    const { dirname, join } = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const src = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), 'bodyLimit.js'),
      'utf8',
    )
    const fnStart = src.indexOf('function abandonIncomingBody')
    assert.ok(fnStart >= 0)
    const brace = src.indexOf('{', fnStart)
    let depth = 0
    let end = brace
    for (; end < src.length; end += 1) {
      if (src[end] === '{') depth += 1
      else if (src[end] === '}') {
        depth -= 1
        if (depth === 0) {
          end += 1
          break
        }
      }
    }
    const fnBody = src.slice(fnStart, end)
    assert.match(fnBody, /\.resume\s*\(/)
    assert.doesNotMatch(fnBody, /\.destroy\s*\(/)
  })
})
