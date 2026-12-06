/**
 * Diagnostic temporaire — connexion Neon directe (rôle expiry_runtime attendu).
 *
 * Usage : node scripts/testExpiryRuntimeConnection.js
 *
 * - Ne lit / ne modifie ni .env, ni .env.local, ni DATABASE_URL.
 * - Demande la chaîne de connexion en saisie réellement masquée (raw mode).
 * - N’affiche jamais la chaîne de connexion, l’e-mail, err.message, err.detail.
 * - Intercepte HTTP via neonConfig.fetchFunction (status / ok / MIME only).
 * - À supprimer après validation (script hors suite npm).
 */

import readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import { neon, neonConfig } from '@neondatabase/serverless'

const SCRIPT = 'testExpiryRuntimeConnection'

/**
 * Message Neon anonymisé pour diagnostic (jamais le texte brut).
 * @param {unknown} message
 * @returns {string}
 */
function redactNeonMessage(message) {
  let s = String(message ?? '')
  // URLs / chaînes de connexion
  s = s.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi, '[REDACTED_URL]')
  // user:password@host
  s = s.replace(/\b[^:\s/@]+:[^@\s/]+@[^\s'"]+/g, '[REDACTED_USERINFO_HOST]')
  // adresses e-mail
  s = s.replace(
    /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
    '[REDACTED_EMAIL]',
  )
  // UUID (toute variante de forme 8-4-4-4-12)
  s = s.replace(
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
    '[REDACTED_UUID]',
  )
  // tokens Neon npg_…
  s = s.replace(/\bnpg_[A-Za-z0-9]+/g, '[REDACTED_TOKEN]')
  return s.slice(0, 300)
}

/**
 * Catégorie MIME sûre à partir de Content-Type : ne conserve ni n’affiche
 * la valeur du header — uniquement JSON | OTHER | ABSENT.
 * @param {Response} response
 * @returns {'JSON' | 'OTHER' | 'ABSENT'}
 */
function classifyResponseMimeCategory(response) {
  const raw =
    typeof response.headers?.get === 'function'
      ? response.headers.get('content-type')
      : null
  if (raw == null || String(raw).trim() === '') return 'ABSENT'
  const lower = String(raw).toLowerCase()
  if (lower.includes('application/json') || lower.includes('+json')) {
    return 'JSON'
  }
  return 'OTHER'
}

/**
 * Diagnostic temporaire HTTP via neonConfig.fetchFunction (driver 1.2.0).
 * - Un seul appel au fetch natif ; Response originale renvoyée telle quelle.
 * - Si MIME JSON : inspection structurelle via response.clone().json() uniquement
 *   (pas de valeurs, pas de body sur la Response originale).
 * - Si fetch throw : propagation intacte → le driver gère (sourceError).
 * Portée : ce script uniquement (pas server/db.js).
 */
function installNeonFetchDiagnostics() {
  neonConfig.fetchFunction = async (...args) => {
    const response = await fetch(...args)
    const mimeCategory = classifyResponseMimeCategory(response)
    console.error(`[${SCRIPT}] réponse HTTP reçue`)
    console.error(`  httpStatus   : ${response.status}`)
    console.error(`  httpOk       : ${response.ok ? 'oui' : 'non'}`)
    console.error(`  mimeCategory : ${mimeCategory}`)

    if (mimeCategory === 'JSON') {
      try {
        const payload = await response.clone().json()
        /** @type {'OBJECT' | 'ARRAY' | 'OTHER'} */
        let payloadType = 'OTHER'
        /** @type {string[]} */
        let payloadKeys = []
        if (payload !== null && typeof payload === 'object') {
          if (Array.isArray(payload)) {
            payloadType = 'ARRAY'
          } else {
            payloadType = 'OBJECT'
            payloadKeys = Object.keys(payload)
          }
        }
        const message =
          payloadType === 'OBJECT' &&
          typeof /** @type {{ message?: unknown }} */ (payload).message ===
            'string'
            ? /** @type {{ message: string }} */ (payload).message
            : null
        console.error(`  payloadType  : ${payloadType}`)
        console.error(
          `  payloadKeys  : ${
            payloadKeys.length > 0 ? payloadKeys.join(',') : '(none)'
          }`,
        )
        console.error(
          `  messageRedacted: ${
            message != null ? redactNeonMessage(message) : '(absent)'
          }`,
        )
        const code =
          payloadType === 'OBJECT'
            ? /** @type {{ code?: unknown }} */ (payload).code
            : undefined
        const severity =
          payloadType === 'OBJECT'
            ? /** @type {{ severity?: unknown }} */ (payload).severity
            : undefined
        console.error(
          `  codeType       : ${code === null ? 'NULL' : typeof code}`,
        )
        console.error(
          `  codeLength      : ${typeof code === 'string' ? code.length : '(absent)'}`,
        )
        console.error(
          `  codeTrimLength  : ${typeof code === 'string' ? code.trim().length : '(absent)'}`,
        )
        console.error(
          `  codeHasWhitespace: ${typeof code === 'string' && /\s/.test(code) ? 'oui' : 'non'}`,
        )
        console.error(
          `  codeIsSqlState  : ${hasValidSqlState(code) ? 'oui' : 'non'}`,
        )
        console.error(
          `  severityType   : ${severity === null ? 'NULL' : typeof severity}`,
        )
        console.error(
          `  severityNonEmpty: ${
            typeof severity === 'string' && severity.trim().length > 0
              ? 'oui'
              : 'non'
          }`,
        )
        console.error(
          `  severityLength     : ${typeof severity === 'string' ? severity.length : '(absent)'}`,
        )
        console.error(
          `  severityTrimLength : ${typeof severity === 'string' ? severity.trim().length : '(absent)'}`,
        )
      } catch {
        console.error('  payloadInspection: FAILED')
      }
    }

    return response
  }
}

/**
 * Saisie masquée réelle : raw mode, aucun écho des caractères.
 * Restaure toujours le terminal (raw mode + pause) en finally.
 * @param {string} prompt
 * @returns {Promise<string>}
 */
function askHidden(prompt) {
  return new Promise((resolve, reject) => {
    if (!input.isTTY) {
      reject(new Error('stdin TTY requis pour la saisie masquée'))
      return
    }

    const wasRaw = Boolean(input.isRaw)
    /** @type {string} */
    let value = ''
    let settled = false

    const restore = () => {
      try {
        if (input.isTTY && input.isRaw !== wasRaw) {
          input.setRawMode(wasRaw)
        }
      } catch {
        // ignore restore errors
      }
      input.removeListener('data', onData)
      if (input.isTTY) {
        input.pause()
      }
    }

    const finish = (result, err) => {
      if (settled) return
      settled = true
      restore()
      output.write('\n')
      if (err) reject(err)
      else resolve(result)
    }

    /**
     * @param {Buffer | string} chunk
     */
    const onData = (chunk) => {
      const s = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      for (const char of s) {
        if (char === '\n' || char === '\r' || char === '\u0004') {
          finish(value)
          return
        }
        if (char === '\u0003') {
          const interrupted = new Error('Interrupted')
          interrupted.name = 'Interrupted'
          finish('', interrupted)
          return
        }
        // Backspace / DEL
        if (char === '\u007f' || char === '\b') {
          value = value.slice(0, -1)
          continue
        }
        // Ignore other controls
        if (char < ' ' && char !== '\t') {
          continue
        }
        value += char
      }
    }

    output.write(prompt)
    try {
      input.setRawMode(true)
      input.resume()
      input.setEncoding('utf8')
      input.on('data', onData)
    } catch (err) {
      finish('', err instanceof Error ? err : new Error(String(err)))
    }
  })
}

/**
 * Prompt visible (valeur non réaffichée ensuite).
 * @param {string} prompt
 * @returns {Promise<string>}
 */
async function askVisible(prompt) {
  const rl = readline.createInterface({ input, output })
  try {
    return String((await rl.question(prompt)) ?? '')
  } finally {
    rl.close()
  }
}

/**
 * Valeur technique sûre : string courte sans URL / secret.
 * @param {unknown} value
 * @returns {string | undefined}
 */
function safeTechToken(value) {
  if (value == null) return undefined
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value !== 'string') return undefined
  const t = value.trim()
  if (!t || t.length > 80) return undefined
  if (/[/\s:=@]/.test(t)) return undefined
  if (!/^[A-Za-z0-9._-]+$/.test(t)) return undefined
  return t
}

/**
 * Noms de propriétés sûrs uniquement (jamais les valeurs).
 * @param {unknown} obj
 * @returns {string}
 */
function safePropertyNamesList(obj) {
  if (obj == null || typeof obj !== 'object') return '(absent)'
  /** @type {string[]} */
  const names = []
  for (const key of Object.getOwnPropertyNames(obj)) {
    const token = safeTechToken(key)
    if (token) names.push(token)
  }
  return names.length > 0 ? names.join(',') : '(aucun)'
}

/**
 * Noms de propriétés du prototype immédiat (jamais les valeurs).
 * @param {unknown} obj
 * @returns {string}
 */
function safePrototypePropertyNamesList(obj) {
  if (obj == null || typeof obj !== 'object') return '(absent)'
  const proto = Object.getPrototypeOf(obj)
  if (proto == null || typeof proto !== 'object') return '(absent)'
  return safePropertyNamesList(proto)
}

/**
 * SQLSTATE PostgreSQL (5 caractères) — jamais affiché ici, seulement testé.
 * @param {unknown} value
 * @returns {boolean}
 */
function hasValidSqlState(value) {
  return typeof value === 'string' && /^[0-9A-Z]{5}$/i.test(value.trim())
}

/**
 * Token métier déduit du message (lu en mémoire uniquement ; jamais retourné/affiché).
 * Ordre : AUTH → ROLE → PERMISSION → DATABASE → LIMIT → API_OR_PROXY → OTHER.
 * @param {string} message
 * @returns {'AUTH' | 'ROLE' | 'PERMISSION' | 'DATABASE' | 'API_OR_PROXY' | 'LIMIT' | 'OTHER'}
 */
function classifyMessageCategory(message) {
  if (typeof message !== 'string' || message.length === 0) return 'OTHER'

  // AUTH — authentification / refus de connexion par credentials
  if (
    /password authentication failed/i.test(message) ||
    /\bauthentication failed\b/i.test(message) ||
    /\binvalid (password|credentials)\b/i.test(message) ||
    /\bSASL\b/i.test(message) ||
    /\bSCRAM\b/i.test(message) ||
    /\bcould not authenticate\b/i.test(message) ||
    /\bauth(?:entication)?\s+reject/i.test(message) ||
    /\bunauthorized\b/i.test(message)
  ) {
    return 'AUTH'
  }

  // ROLE — rôle / utilisateur inconnu
  if (
    /\brole\b.+\bdoes not exist\b/i.test(message) ||
    /\bdoes not exist\b.+\brole\b/i.test(message) ||
    /\buser(name)?\b.+\bdoes not exist\b/i.test(message) ||
    /\bunknown (role|user)\b/i.test(message) ||
    /\brole\b.+\bis not permitted\b/i.test(message)
  ) {
    return 'ROLE'
  }

  // PERMISSION — droits refusés
  if (
    /\bpermission denied\b/i.test(message) ||
    /\baccess denied\b/i.test(message) ||
    /\binsufficient[_ ]privilege/i.test(message) ||
    /\bmust be (owner|superuser)\b/i.test(message) ||
    /\bnot allowed to\b/i.test(message) ||
    /\bforbidden\b/i.test(message)
  ) {
    return 'PERMISSION'
  }

  // DATABASE — base inconnue
  if (
    /\bdatabase\b.+\bdoes not exist\b/i.test(message) ||
    /\bdoes not exist\b.+\bdatabase\b/i.test(message) ||
    /\bunknown database\b/i.test(message)
  ) {
    return 'DATABASE'
  }

  // LIMIT — quota / connexions / rate limit
  if (
    /\btoo many connections\b/i.test(message) ||
    /\bremaining connection slots\b/i.test(message) ||
    /\bconnection limit\b/i.test(message) ||
    /\brate[_ ]?limit/i.test(message) ||
    /\bquota\b/i.test(message) ||
    /\blimit exceeded\b/i.test(message) ||
    /\bmax[_ ]?(clients|connections)\b/i.test(message)
  ) {
    return 'LIMIT'
  }

  // API_OR_PROXY — endpoint / API Neon (hors motifs réseau déjà classés ailleurs)
  if (
    /\bcompute (is )?(not active|unavailable|suspended)\b/i.test(message) ||
    /\bendpoint\b.+\b(not found|disabled|inactive)\b/i.test(message) ||
    /\bproject\b.+\b(not found|disabled)\b/i.test(message) ||
    /\bNeon\b.+\b(API|proxy|endpoint)\b/i.test(message) ||
    /\binvalid\s+(API|JWT|bearer)\b/i.test(message)
  ) {
    return 'API_OR_PROXY'
  }

  return 'OTHER'
}

/**
 * Classifie une erreur Neon à partir de `message` lu en mémoire uniquement.
 * Ne retourne jamais le message ni un extrait affichable hors catégorie / statut.
 * Sans indicateur structurel fiable sur l’objet erreur, un HTTP 400 JSON du driver
 * 1.2.0 (payload sans champs PG) reste indistinguable des autres NeonDbError
 * internes → catégorie `UNKNOWN` (le statut 400 n’est pas confirmable).
 * @param {unknown} err
 * @returns {{
 *   category: string,
 *   httpStatus?: number,
 *   messageLen: number,
 *   messageEmpty: boolean,
 *   hasSqlState: boolean,
 *   hasSeverity: boolean,
 *   messageCategory: string,
 * }}
 */
function classifyNeonError(err) {
  const obj =
    err && typeof err === 'object'
      ? /** @type {{ message?: unknown, name?: unknown, code?: unknown, severity?: unknown, sourceError?: unknown }} */ (
          err
        )
      : null

  const message = typeof obj?.message === 'string' ? obj.message : ''
  const messageLen = message.length
  const messageEmpty = messageLen === 0
  const hasSqlState = hasValidSqlState(obj?.code)
  const hasSeverity =
    typeof obj?.severity === 'string' && obj.severity.trim().length > 0
  const messageCategory = classifyMessageCategory(message)

  /** @type {{ category: string, httpStatus?: number, messageLen: number, messageEmpty: boolean, hasSqlState: boolean, hasSeverity: boolean, messageCategory: string }} */
  const base = {
    messageLen,
    messageEmpty,
    hasSqlState,
    hasSeverity,
    messageCategory,
    category: 'UNKNOWN',
  }

  const httpMatch = message.match(/HTTP status\s+(\d{3})\b/i)
  const httpStatus =
    httpMatch && httpMatch[1] ? Number.parseInt(httpMatch[1], 10) : undefined

  if (
    /not a valid URL/i.test(message) ||
    /Wrong URL scheme or missing user/i.test(message) ||
    /Connection string must be a string/i.test(message) ||
    /Connection parameter "[^"]+" must be/i.test(message) ||
    /Please specify one only of (user|host)/i.test(message)
  ) {
    return { ...base, category: 'INVALID_CONNECTION_URL' }
  }

  if (httpStatus === 400) {
    return { ...base, category: 'HTTP_STATUS_400', httpStatus: 400 }
  }
  if (httpStatus != null && Number.isFinite(httpStatus)) {
    return { ...base, category: 'HTTP_STATUS_OTHER', httpStatus }
  }

  if (
    /\bENOTFOUND\b/i.test(message) ||
    /\bEAI_AGAIN\b/i.test(message) ||
    /\bgetaddrinfo\b/i.test(message) ||
    /\bDNS\b/.test(message)
  ) {
    return { ...base, category: 'DNS' }
  }

  if (
    /\bUNABLE_TO_VERIFY_LEAF_SIGNATURE\b/i.test(message) ||
    /\bCERT_/i.test(message) ||
    /\bERR_TLS\b/i.test(message) ||
    /\bcertificate\b/i.test(message) ||
    /\bSSL\b/.test(message) ||
    /\bTLS\b/.test(message)
  ) {
    return { ...base, category: 'TLS_CERTIFICATE' }
  }

  if (
    /\bETIMEDOUT\b/i.test(message) ||
    /\bTimeoutError\b/i.test(message) ||
    /\bAbortError\b/i.test(message) ||
    /\baborted\b/i.test(message) ||
    /\btimed?\s*out\b/i.test(message) ||
    /\btimeout\b/i.test(message)
  ) {
    return { ...base, category: 'CONNECTION_TIMEOUT' }
  }

  if (
    /\bECONNRESET\b/i.test(message) ||
    /\bEPIPE\b/i.test(message) ||
    /\bconnection reset\b/i.test(message)
  ) {
    return { ...base, category: 'CONNECTION_RESET' }
  }

  if (/Error connecting to database/i.test(message) || /\bfetch failed\b/i.test(message)) {
    return { ...base, category: 'NETWORK_FETCH' }
  }

  // Pas d’indicateur structurel fiable ici : NeonDbError sans sourceError ni champs
  // PG renseignés peut être validation interne ou HTTP 400 JSON minimal — UNKNOWN.
  return base
}

/**
 * Diagnostic d’échec par étape — jamais message, detail, URL, e-mail, params SQL.
 * Inclut `sourceError` (driver Neon 1.2.0) en plus de `cause`.
 * @param {number} step
 * @param {string} label
 * @param {unknown} err
 */
function printStepError(step, label, err) {
  const e =
    err && typeof err === 'object'
      ? /** @type {{ name?: unknown, code?: unknown, severity?: unknown, cause?: unknown, sourceError?: unknown, constructor?: { name?: unknown } }} */ (
          err
        )
      : null
  const cause =
    e?.cause && typeof e.cause === 'object'
      ? /** @type {{ name?: unknown, code?: unknown, constructor?: { name?: unknown } }} */ (
          e.cause
        )
      : null
  const sourceError =
    e?.sourceError && typeof e.sourceError === 'object'
      ? /** @type {{ name?: unknown, code?: unknown, cause?: unknown, constructor?: { name?: unknown } }} */ (
          e.sourceError
        )
      : null
  const sourceCause =
    sourceError?.cause && typeof sourceError.cause === 'object'
      ? /** @type {{ name?: unknown, code?: unknown, constructor?: { name?: unknown } }} */ (
          sourceError.cause
        )
      : null

  const classified = classifyNeonError(err)

  console.error(`[${SCRIPT}] échec étape ${step} — ${label}`)
  const name = safeTechToken(e?.name)
  const ctor = safeTechToken(e?.constructor?.name)
  const code = safeTechToken(e?.code)
  const severity = safeTechToken(e?.severity)
  const causeName = safeTechToken(cause?.name)
  const causeCode = safeTechToken(cause?.code)
  const sourceName = safeTechToken(sourceError?.name)
  const sourceCtor = safeTechToken(sourceError?.constructor?.name)
  const sourceCode = safeTechToken(sourceError?.code)
  const sourceCauseName = safeTechToken(sourceCause?.name)
  const sourceCauseCtor = safeTechToken(sourceCause?.constructor?.name)
  const sourceCauseCode = safeTechToken(sourceCause?.code)

  console.error(`  name            : ${name ?? '(absent)'}`)
  console.error(`  constructor.name: ${ctor ?? '(absent)'}`)
  console.error(`  code            : ${code ?? '(absent)'}`)
  console.error(`  severity        : ${severity ?? '(absent)'}`)
  console.error(`  cause.name      : ${causeName ?? '(absent)'}`)
  console.error(`  cause.code      : ${causeCode ?? '(absent)'}`)
  console.error(`  sourceError.name            : ${sourceName ?? '(absent)'}`)
  console.error(`  sourceError.constructor.name: ${sourceCtor ?? '(absent)'}`)
  console.error(`  sourceError.code            : ${sourceCode ?? '(absent)'}`)
  console.error(`  sourceError.cause.name      : ${sourceCauseName ?? '(absent)'}`)
  console.error(
    `  sourceError.cause.constructor.name: ${sourceCauseCtor ?? '(absent)'}`,
  )
  console.error(`  sourceError.cause.code      : ${sourceCauseCode ?? '(absent)'}`)
  console.error(`  category        : ${classified.category}`)
  console.error(
    `  httpStatus      : ${
      classified.httpStatus != null ? String(classified.httpStatus) : '(absent)'
    }`,
  )
  console.error(`  messageLen      : ${classified.messageLen}`)
  console.error(`  messageEmpty    : ${classified.messageEmpty ? 'oui' : 'non'}`)
  console.error(`  hasSqlState     : ${classified.hasSqlState ? 'oui' : 'non'}`)
  console.error(`  hasSeverity     : ${classified.hasSeverity ? 'oui' : 'non'}`)
  console.error(
    `  severityTypeOf : ${e ? typeof e.severity : 'NO_ERR'}`,
  )
  console.error(
    `  codeTypeOf     : ${e ? typeof e.code : 'NO_ERR'}`,
  )
  console.error(
    `  severityNonEmpty: ${
      typeof e?.severity === 'string' && e.severity.trim().length > 0
        ? 'oui'
        : 'non'
    }`,
  )
  console.error(`  messageCategory : ${classified.messageCategory}`)
  console.error(`  ownPropertyNames: ${safePropertyNamesList(e)}`)
  console.error(`  protoPropertyNames: ${safePrototypePropertyNamesList(e)}`)
}

async function main() {
  console.log('─'.repeat(60))
  console.log(`[${SCRIPT}] Diagnostic temporaire F09 / expiry_runtime`)
  console.log('  Ne lit pas .env / DATABASE_URL.')
  console.log('  Ne journalise ni chaîne, ni e-mail, ni message/detail.')
  console.log('─'.repeat(60))

  let databaseUrl
  try {
    databaseUrl = (
      await askHidden('Chaîne de connexion Neon (saisie masquée) : ')
    ).trim()
  } catch (err) {
    console.error(`[${SCRIPT}] saisie connexion interrompue ou impossible`)
    if (
      err &&
      typeof err === 'object' &&
      /** @type {{ name?: string }} */ (err).name === 'Interrupted'
    ) {
      process.exitCode = 130
      return
    }
    printStepError(0, 'saisie connexion', err)
    process.exitCode = 1
    return
  }

  if (!databaseUrl) {
    console.error(`[${SCRIPT}] chaîne de connexion vide — abandon`)
    process.exitCode = 1
    return
  }

  const testEmail = (
    await askVisible('Adresse e-mail de test (non réaffichée) : ')
  ).trim()
  if (!testEmail) {
    console.error(`[${SCRIPT}] e-mail de test vide — abandon`)
    process.exitCode = 1
    return
  }

  /** @type {ReturnType<typeof neon> | null} */
  let sql = null

  // Wrapper HTTP temporaire (neonConfig global, ce script seulement).
  installNeonFetchDiagnostics()

  // Étape 1 — création du client (souvent lazy ; isole tout throw synchrone).
  console.log('\n[étape 1/3] création client Neon')
  try {
    const parsedUrl = new URL(databaseUrl)
    console.log('[diagnostic local]')
    console.log('username:', parsedUrl.username)
    console.log('passwordPresent:', parsedUrl.password.length > 0)
    console.log('hostPresent:', Boolean(parsedUrl.hostname))
    console.log('databasePresent:', Boolean(parsedUrl.pathname))

    sql = neon(databaseUrl)
    console.log('  ok')
  } catch (err) {
    printStepError(1, 'création du client Neon', err)
    process.exitCode = 1
    return
  }

  // Étape 2 — première requête SQL (identité session).
  console.log('\n[étape 2/3] première requête SQL (session_user / current_user)')
  try {
    const identity = await sql`
      SELECT session_user, current_user, current_database() AS database
    `
    const row = identity?.[0]
    console.log(`  session_user : ${row?.session_user ?? '(absent)'}`)
    console.log(`  current_user : ${row?.current_user ?? '(absent)'}`)
    console.log(`  database     : ${row?.database ?? '(absent)'}`)
  } catch (err) {
    printStepError(2, 'première requête SQL', err)
    process.exitCode = 1
    sql = null
    return
  }

  // Étape 3 — auth_find_user_by_email (EXISTS uniquement).
  console.log('\n[étape 3/3] EXISTS public.auth_find_user_by_email($1)')
  try {
    const existsRows = await sql`
      SELECT EXISTS (
        SELECT 1
        FROM public.auth_find_user_by_email(${testEmail})
      ) AS user_found
    `
    const found = existsRows?.[0]?.user_found === true
    console.log(`  user_found : ${found ? 'oui' : 'non'}`)
  } catch (err) {
    printStepError(3, 'appel auth_find_user_by_email', err)
    process.exitCode = 1
    sql = null
    return
  }

  console.log(`\n[${SCRIPT}] diagnostic terminé (OK)`)
  sql = null
}

main()
