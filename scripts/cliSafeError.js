/**
 * Journalisation CLI sécurisée (F09-05).
 * Jamais d’objet Error, stack, message driver, SQL, secrets ou PII.
 */

const SQLSTATE_RE = /^[0-9A-Z]{5}$/i

/** Types d’erreur affichés tels quels ; le reste → Error. */
const ALLOWED_ERROR_TYPES = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'URIError',
  'EvalError',
  'CliSafeError',
  'NeonDbError',
  'DatabaseError',
  'PostgresError',
])

const IDENT_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/

const SEVERITY_RE = /^(ERROR|FATAL|PANIC|WARNING|NOTICE|DEBUG|INFO|LOG)$/i
const POSITION_RE = /^\d{1,9}$/
/** CONTEXT PL/pgSQL sûr uniquement (pas de SQL / texte libre). */
const WHERE_LINE_RE =
  /^PL\/pgSQL function [A-Za-z0-9_$.]+ line \d{1,6} at (?:RAISE|SQL statement)$/

/**
 * Erreur applicative CLI au message statique contrôlé.
 * Ne jamais y placer un message provenant d’un driver SQL ou d’une URL.
 */
export class CliSafeError extends Error {
  /**
   * @param {string} message Message statique défini dans le code applicatif
   * @param {{
   *   code?: string,
   *   step?: string,
   *   cause?: unknown,
   * }} [options]
   */
  constructor(message, options = {}) {
    super(String(message || 'Erreur CLI'))
    this.name = 'CliSafeError'
    /** @type {string} */
    this.safeMessage = String(message || 'Erreur CLI')
    if (options.code != null) {
      const code = sanitizeIdent(options.code)
      if (code) this.code = code
    }
    if (options.step != null) {
      const step = sanitizeIdent(options.step)
      if (step) this.step = step
    }
    if (options.cause !== undefined) {
      this.cause = options.cause
    }
  }
}

/**
 * @param {unknown} value
 * @returns {string | undefined}
 */
export function pickSqlState(value) {
  if (value == null) return undefined
  const code =
    typeof value === 'object' && value !== null
      ? /** @type {{ code?: unknown }} */ (value).code
      : value
  if (typeof code === 'string' && SQLSTATE_RE.test(code)) {
    return code.toUpperCase()
  }
  return undefined
}

/**
 * @param {unknown} value
 * @returns {string | undefined}
 */
export function sanitizeIdent(value) {
  if (value == null) return undefined
  const s = String(value).trim()
  if (!IDENT_RE.test(s)) return undefined
  return s
}

/**
 * @param {unknown} value
 * @returns {string | undefined}
 */
export function pickSeverity(value) {
  if (typeof value !== 'string') return undefined
  const s = value.trim()
  if (!SEVERITY_RE.test(s)) return undefined
  return s.toUpperCase()
}

/**
 * @param {unknown} value
 * @returns {string | undefined}
 */
export function pickPosition(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined
  const s = String(value).trim()
  if (!POSITION_RE.test(s)) return undefined
  return s
}

/**
 * Ne conserve que les lignes CONTEXT PL/pgSQL allowlistées.
 * @param {unknown} value
 * @returns {string | undefined}
 */
export function pickSafeWhere(value) {
  if (typeof value !== 'string') return undefined
  const lines = value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  /** @type {string[]} */
  const safe = []
  for (const line of lines) {
    if (line.length <= 160 && WHERE_LINE_RE.test(line)) {
      safe.push(line)
    }
  }
  if (safe.length === 0) return undefined
  return safe.slice(0, 3).join(' | ')
}

/**
 * @param {unknown} err
 * @returns {string}
 */
export function resolveErrorType(err) {
  if (err == null || typeof err !== 'object') return 'Error'
  const name = /** @type {{ name?: unknown }} */ (err).name
  if (typeof name === 'string' && ALLOWED_ERROR_TYPES.has(name)) {
    return name
  }
  const ctor = /** @type {{ constructor?: { name?: unknown } }} */ (err)
    .constructor?.name
  if (typeof ctor === 'string' && ALLOWED_ERROR_TYPES.has(ctor)) {
    return ctor
  }
  return 'Error'
}

/**
 * Source pour type / SQLSTATE (cause technique si CliSafeError).
 * @param {unknown} err
 */
function diagnosticSource(err) {
  if (err instanceof CliSafeError && err.cause != null) {
    return err.cause
  }
  return err
}

/**
 * Champs PostgreSQL sûrs lus sur la source technique (jamais message/detail/…).
 * @param {unknown} source
 * @returns {{
 *   severity?: string,
 *   position?: string,
 *   where?: string,
 *   routine?: string,
 *   schema?: string,
 *   table?: string,
 *   column?: string,
 * }}
 */
function pickSafePgFields(source) {
  if (source == null || typeof source !== 'object') return {}
  const obj = /** @type {Record<string, unknown>} */ (source)
  return {
    severity: pickSeverity(obj.severity),
    position: pickPosition(obj.position),
    where: pickSafeWhere(obj.where),
    routine: sanitizeIdent(obj.routine),
    schema: sanitizeIdent(obj.schema),
    table: sanitizeIdent(obj.table),
    column: sanitizeIdent(obj.column),
  }
}

/**
 * Construit une (ou deux) ligne(s) de diagnostic CLI contrôlée.
 *
 * @param {{
 *   script?: string,
 *   step?: string,
 *   err?: unknown,
 * }} [opts]
 * @returns {string}
 */
export function formatCliFailure(opts = {}) {
  const err = opts.err
  const script = sanitizeIdent(opts.script)
  const stepFromErr =
    err instanceof CliSafeError ? sanitizeIdent(err.step) : undefined
  const step = sanitizeIdent(opts.step) ?? stepFromErr

  const source = diagnosticSource(err)
  const type = resolveErrorType(source)
  const pgCode =
    pickSqlState(source) ??
    (source && typeof source === 'object'
      ? pickSqlState(/** @type {{ cause?: unknown }} */ (source).cause)
      : undefined)
  const appCode =
    err instanceof CliSafeError ? sanitizeIdent(err.code) : undefined
  const pgFields = pickSafePgFields(source)

  /** @type {string[]} */
  const parts = ['[CLI]']
  if (script) parts.push(`script=${script}`)
  if (step) parts.push(`step=${step}`)
  if (appCode) parts.push(`code=${appCode}`)
  parts.push(`type=${type}`)
  if (pgCode) parts.push(`pgCode=${pgCode}`)
  if (pgFields.severity) parts.push(`severity=${pgFields.severity}`)
  if (pgFields.position) parts.push(`position=${pgFields.position}`)
  if (pgFields.where) parts.push(`where=${JSON.stringify(pgFields.where)}`)
  if (pgFields.routine) parts.push(`routine=${pgFields.routine}`)
  if (pgFields.schema) parts.push(`schema=${pgFields.schema}`)
  if (pgFields.table) parts.push(`table=${pgFields.table}`)
  if (pgFields.column) parts.push(`column=${pgFields.column}`)

  const diag = parts.join(' ')

  if (err instanceof CliSafeError) {
    return `${diag}\n❌ ${err.safeMessage}`
  }

  return diag
}

/**
 * Journalise une seule fois l’échec CLI.
 * @param {unknown} err
 * @param {{
 *   script?: string,
 *   step?: string,
 *   error?: (...args: unknown[]) => void,
 * }} [opts]
 */
export function logCliFailure(err, opts = {}) {
  const error = opts.error ?? console.error
  error(formatCliFailure({ script: opts.script, step: opts.step, err }))
}
