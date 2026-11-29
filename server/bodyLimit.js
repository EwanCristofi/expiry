/**
 * Limite applicative de la taille des corps HTTP (F-01).
 *
 * Deux points d’application :
 * 1. `readBodyWithLimit` — adaptateur Vercel (`api/index.js`) qui bufferise
 *    l’IncomingMessage *avant* Hono.
 * 2. `jsonBodyLimitMiddleware` — middleware Hono pour le serveur local
 *    (`@hono/node-server`) et les `Request` Web déjà formées.
 *
 * Les deux comptent les octets *réellement* reçus (Content-Length absent
 * ou mensonger ne contourne pas la limite). Seuil inclusif : exactement
 * {@link MAX_JSON_BODY_BYTES} est accepté ; +1 octet → 413.
 */

/** 256 Kio */
export const MAX_JSON_BODY_BYTES = 256 * 1024

/** Message public (JSON `{ error }`) — aucun détail technique. */
export const PAYLOAD_TOO_LARGE_MESSAGE = 'Corps de requête trop volumineux'

export class BodyLimitExceededError extends Error {
  constructor() {
    super(PAYLOAD_TOO_LARGE_MESSAGE)
    this.name = 'BodyLimitExceededError'
    /** @type {413} */
    this.status = 413
  }
}

/**
 * @param {unknown} err
 * @returns {err is BodyLimitExceededError}
 */
export function isBodyLimitExceededError(err) {
  return (
    err instanceof BodyLimitExceededError ||
    (Boolean(err) &&
      typeof err === 'object' &&
      /** @type {{ name?: unknown }} */ (err).name === 'BodyLimitExceededError')
  )
}

/**
 * Arrête l’accumulation et draine le reste du body **sans** fermer le socket.
 *
 * `IncomingMessage` et `ServerResponse` partagent le même socket : un
 * `req.destroy()` ici empêcherait l’envoi de la réponse HTTP 413
 * (ECONNRESET côté client). On se contente de `resume()` pour éviter un
 * hang TCP ; la réponse 413 est écrite ensuite par l’adaptateur.
 *
 * @param {import('node:http').IncomingMessage | { resume?: () => void }} req
 */
function abandonIncomingBody(req) {
  try {
    if (typeof req.resume === 'function') req.resume()
  } catch {
    // ignore
  }
}

/**
 * @param {unknown} raw
 * @returns {number | null}
 */
function parseContentLengthHeader(raw) {
  if (raw == null) return null
  const value = Array.isArray(raw) ? raw[0] : raw
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const n = Number.parseInt(String(value), 10)
  if (!Number.isFinite(n) || n < 0) return null
  return n
}

/**
 * Lit un IncomingMessage Node en limitant la taille réelle des octets reçus.
 * Rejette dès le dépassement (avant `Buffer.concat` final).
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [maxBytes=MAX_JSON_BODY_BYTES]
 * @returns {Promise<Buffer>}
 */
export function readBodyWithLimit(req, maxBytes = MAX_JSON_BODY_BYTES) {
  const declared = parseContentLengthHeader(req.headers?.['content-length'])
  if (declared != null && declared > maxBytes) {
    abandonIncomingBody(req)
    return Promise.reject(new BodyLimitExceededError())
  }

  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = []
    let size = 0
    let settled = false

    const cleanup = () => {
      req.removeListener('data', onData)
      req.removeListener('end', onEnd)
      req.removeListener('error', onError)
    }

    const fail = (err) => {
      if (settled) return
      settled = true
      cleanup()
      abandonIncomingBody(req)
      reject(err)
    }

    const onData = (chunk) => {
      if (settled) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buf.length
      if (size > maxBytes) {
        fail(new BodyLimitExceededError())
        return
      }
      chunks.push(buf)
    }

    const onEnd = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve(chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, size))
    }

    const onError = (err) => {
      fail(err instanceof Error ? err : new Error(String(err)))
    }

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
  })
}

/**
 * Réponse JSON 413 uniforme (Hono + adaptateur Vercel).
 * @returns {{ status: 413, headers: Record<string, string>, body: string }}
 */
export function payloadTooLargeResponseParts() {
  return {
    status: 413,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ error: PAYLOAD_TOO_LARGE_MESSAGE }),
  }
}

/**
 * Middleware Hono : contrôle la taille réelle du body (ne se fie pas au
 * Content-Length). GET/HEAD/OPTIONS et requêtes sans body passent.
 *
 * @param {number} [maxBytes=MAX_JSON_BODY_BYTES]
 * @returns {import('hono').MiddlewareHandler}
 */
export function jsonBodyLimitMiddleware(maxBytes = MAX_JSON_BODY_BYTES) {
  return async function jsonBodyLimit(c, next) {
    const method = c.req.method.toUpperCase()
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      return next()
    }

    const raw = c.req.raw
    if (!raw.body) {
      return next()
    }

    const hasTransferEncoding = raw.headers.has('transfer-encoding')
    if (raw.headers.has('content-length') && !hasTransferEncoding) {
      const declared = parseContentLengthHeader(raw.headers.get('content-length'))
      if (declared != null && declared > maxBytes) {
        return c.json({ error: PAYLOAD_TOO_LARGE_MESSAGE }, 413)
      }
    }

    let size = 0
    /** @type {Uint8Array[]} */
    const chunks = []
    const reader = raw.body.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        size += value.byteLength
        if (size > maxBytes) {
          try {
            await reader.cancel()
          } catch {
            // ignore
          }
          return c.json({ error: PAYLOAD_TOO_LARGE_MESSAGE }, 413)
        }
        chunks.push(value)
      }
    } catch (err) {
      try {
        await reader.cancel()
      } catch {
        // ignore
      }
      throw err
    }

    if (size === 0) {
      return next()
    }

    const body = Buffer.concat(
      chunks.map((u8) => Buffer.from(u8)),
      size,
    )

    /** @type {RequestInit & { duplex: 'half' }} */
    const init = {
      body,
      duplex: 'half',
    }
    c.req.raw = new Request(raw, init)
    return next()
  }
}
