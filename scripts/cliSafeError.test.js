/**
 * Tests F09-05 — journalisation CLI sécurisée (sans Neon).
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  CliSafeError,
  formatCliFailure,
  logCliFailure,
  pickPosition,
  pickSafeWhere,
  pickSeverity,
  pickSqlState,
  resolveErrorType,
  sanitizeIdent,
} from './cliSafeError.js'

const SENTINELS = [
  'postgresql://user:PASSWORD@host/db',
  'DATABASE_URL=secret',
  'Bearer tok_live_xxx',
  'api_key=SECRET',
  "INSERT INTO users VALUES ('secret@example.com')",
  'Key (email)=(secret@example.com) already exists',
  'DETAIL: leaked',
  'HINT: leaked',
  'parameters',
  '/Users/francois/Developer/Perso/expiry/scripts/cliSafeError.js',
  'PASSWORD',
  'tok_live_xxx',
  'secret@example.com',
]

function assertNoSentinels(output) {
  const text = String(output)
  for (const s of SENTINELS) {
    assert.doesNotMatch(
      text,
      new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
      `sortie ne doit pas contenir: ${s}`,
    )
  }
}

/**
 * @param {Partial<{
 *   name: string,
 *   code: string,
 *   severity: string,
 *   position: string,
 *   where: string,
 *   routine: string,
 *   schema: string,
 *   table: string,
 *   column: string,
 *   detail: string,
 *   hint: string,
 *   query: string,
 *   parameters: unknown,
 *   internalQuery: string,
 *   stack: string,
 *   file: string,
 *   line: string,
 * }>} fields
 */
function neonDbErrorLike(message, fields = {}) {
  const err = new Error(String(message))
  err.name = fields.name ?? 'NeonDbError'
  for (const [key, value] of Object.entries(fields)) {
    if (key === 'name') continue
    /** @type {Record<string, unknown>} */ (err)[key] = value
  }
  return err
}

describe('pickSqlState', () => {
  it('accepte un SQLSTATE de 5 caractères', () => {
    assert.equal(pickSqlState({ code: '42P01' }), '42P01')
    assert.equal(pickSqlState({ code: '23505' }), '23505')
  })

  it('refuse un code arbitraire ou sensible', () => {
    assert.equal(pickSqlState({ code: 'PASSWORD' }), undefined)
    assert.equal(pickSqlState({ code: 'tok_live_xxx' }), undefined)
    assert.equal(pickSqlState({ code: '42P0' }), undefined)
    assert.equal(pickSqlState({ code: '42P011' }), undefined)
    assert.equal(pickSqlState({ code: 'api_key=SECRET' }), undefined)
  })
})

describe('pickSeverity / pickPosition / pickSafeWhere', () => {
  it('pickSeverity allowlist', () => {
    assert.equal(pickSeverity('ERROR'), 'ERROR')
    assert.equal(pickSeverity('fatal'), 'FATAL')
    assert.equal(pickSeverity('LEAKED'), undefined)
    assert.equal(pickSeverity('ERROR; DROP'), undefined)
  })

  it('pickPosition digits only', () => {
    assert.equal(pickPosition('4521'), '4521')
    assert.equal(pickPosition(12), '12')
    assert.equal(pickPosition('12a'), undefined)
    assert.equal(pickPosition('-1'), undefined)
  })

  it('pickSafeWhere : RAISE et SQL statement', () => {
    assert.equal(
      pickSafeWhere('PL/pgSQL function inline_code_block line 187 at RAISE'),
      'PL/pgSQL function inline_code_block line 187 at RAISE',
    )
    assert.equal(
      pickSafeWhere(
        'PL/pgSQL function inline_code_block line 10 at SQL statement',
      ),
      'PL/pgSQL function inline_code_block line 10 at SQL statement',
    )
  })

  it('pickSafeWhere : multiligne contaminé → lignes valides seulement', () => {
    const raw = [
      'PL/pgSQL function inline_code_block line 140 at RAISE',
      'SQL statement "SELECT secret FROM users"',
      "PL/pgSQL function public.foo line 3 at SQL statement",
    ].join('\n')
    assert.equal(
      pickSafeWhere(raw),
      'PL/pgSQL function inline_code_block line 140 at RAISE | PL/pgSQL function public.foo line 3 at SQL statement',
    )
  })

  it('pickSafeWhere : texte libre / URL rejetés', () => {
    assert.equal(pickSafeWhere('F09-M015: session_user lacks SET'), undefined)
    assert.equal(
      pickSafeWhere('postgresql://user:PASSWORD@host/db'),
      undefined,
    )
    assert.equal(
      pickSafeWhere(
        'PL/pgSQL function inline_code_block line 1 at RAISE; DROP TABLE',
      ),
      undefined,
    )
  })
})

describe('resolveErrorType / sanitizeIdent', () => {
  it('limite les types affichés', () => {
    assert.equal(resolveErrorType(new TypeError('x')), 'TypeError')
    assert.equal(resolveErrorType(new CliSafeError('x')), 'CliSafeError')
    const neonLike = new Error('x')
    neonLike.name = 'NeonDbError'
    assert.equal(resolveErrorType(neonLike), 'NeonDbError')
    const evil = new Error('x')
    evil.name = 'postgresql://user:PASSWORD@host/db'
    assert.equal(resolveErrorType(evil), 'Error')
  })

  it('sanitizeIdent refuse secrets / SQL', () => {
    assert.equal(sanitizeIdent('instruction-3'), 'instruction-3')
    assert.equal(sanitizeIdent('postgresql://u:p@h/db'), undefined)
    assert.equal(sanitizeIdent("INSERT INTO users"), undefined)
  })
})

describe('formatCliFailure — sentinelles', () => {
  it('n’expose jamais message/stack/detail/hint/query/parameters', () => {
    const err = new Error(
      `postgresql://user:PASSWORD@host/db DATABASE_URL=secret Bearer tok_live_xxx api_key=SECRET INSERT INTO users VALUES ('secret@example.com') Key (email)=(secret@example.com) already exists`,
    )
    err.name = 'NeonDbError'
    err.code = '42P01'
    err.detail = 'Key (email)=(secret@example.com) already exists'
    err.hint = 'DETAIL: leaked HINT: leaked'
    err.query = "INSERT INTO users VALUES ('secret@example.com')"
    err.parameters = ['secret@example.com', 'PASSWORD']
    err.stack = `Error: leaked\n    at /Users/francois/Developer/Perso/expiry/scripts/cliSafeError.js:1:1`

    const out = formatCliFailure({
      script: 'migrateSecurityAuditLogs',
      step: 'instruction-3',
      err,
    })

    assert.match(out, /^\[CLI\] script=migrateSecurityAuditLogs step=instruction-3 type=NeonDbError pgCode=42P01$/)
    assertNoSentinels(out)
    assert.doesNotMatch(out, /stack/i)
    assert.doesNotMatch(out, /detail/i)
    assert.doesNotMatch(out, /hint/i)
  })

  it('code arbitraire sensible → pas de pgCode', () => {
    const err = new Error('secret')
    err.code = 'PASSWORD'
    const out = formatCliFailure({ script: 'importBdpm', step: 'import', err })
    assert.match(out, /script=importBdpm/)
    assert.match(out, /step=import/)
    assert.match(out, /type=Error/)
    assert.doesNotMatch(out, /pgCode=/)
    assert.doesNotMatch(out, /PASSWORD/)
  })

  it('sans SQLSTATE : reste diagnostiquable', () => {
    const out = formatCliFailure({
      script: 'fixMojibake',
      step: 'scan',
      err: new TypeError('internal'),
    })
    assert.equal(
      out,
      '[CLI] script=fixMojibake step=scan type=TypeError',
    )
  })

  it('CliSafeError conserve le message statique contrôlé', () => {
    const out = formatCliFailure({
      script: 'migrateUsersIsActive',
      err: new CliSafeError(
        'Confirmation refusée : définissez CONFIRM=USERS_IS_ACTIVE pour exécuter cette migration. Aucune requête SQL n’a été envoyée.',
        { code: 'CONFIRM_REQUIRED', step: 'confirm' },
      ),
    })
    assert.match(out, /\[CLI\] script=migrateUsersIsActive step=confirm code=CONFIRM_REQUIRED type=CliSafeError/)
    assert.match(out, /❌ Confirmation refusée/)
    assert.doesNotMatch(out, /postgresql:/)
  })

  it('CliSafeError + cause SQL : pgCode depuis la cause, message contrôlé', () => {
    const cause = new Error(
      "relation missing DETAIL Key (email)=(secret@example.com) postgresql://user:PASSWORD@host/db",
    )
    cause.name = 'NeonDbError'
    cause.code = '42P01'
    cause.detail = 'Key (email)=(secret@example.com) already exists'

    const out = formatCliFailure({
      script: 'migrateResetTokenHash',
      err: new CliSafeError(
        'Migration échouée (transaction annulée si supportée par Neon HTTP)',
        { code: 'MIGRATION_TRANSACTION_FAILED', step: 'transaction', cause },
      ),
    })

    assert.match(
      out,
      /\[CLI\] script=migrateResetTokenHash step=transaction code=MIGRATION_TRANSACTION_FAILED type=NeonDbError pgCode=42P01/,
    )
    assert.match(out, /❌ Migration échouée/)
    assertNoSentinels(out)
  })
})

describe('formatCliFailure — champs PostgreSQL temporaires', () => {
  it('happy path : CliSafeError.cause = NeonDbError avec champs sûrs', () => {
    const cause = neonDbErrorLike(
      'F09-M015: session_user=neondb_owner lacks operational SET postgresql://user:PASSWORD@host/db',
      {
        code: 'P0001',
        severity: 'ERROR',
        position: '4521',
        where: 'PL/pgSQL function inline_code_block line 187 at RAISE',
        routine: 'exec_stmt_raise',
        schema: 'public',
        table: 'security_audit_logs',
        column: 'pharmacy_id',
        detail: 'Key (email)=(secret@example.com) already exists',
        hint: 'HINT: leaked',
        query: "INSERT INTO users VALUES ('secret@example.com')",
        parameters: ['secret@example.com', 'PASSWORD'],
        internalQuery: 'SELECT secret',
        file: 'pl_exec.c',
        line: '999',
        stack: `Error: leaked\n    at /Users/francois/Developer/Perso/expiry/scripts/cliSafeError.js:1:1`,
      },
    )

    const out = formatCliFailure({
      script: 'migrateSecurityAuditOwner',
      err: new CliSafeError(
        'Migration échouée (transaction annulée si supportée par Neon HTTP)',
        {
          code: 'MIGRATION_TRANSACTION_FAILED',
          step: 'transaction',
          cause,
        },
      ),
    })

    const [diagLine, ...rest] = out.split('\n')
    assert.equal(
      diagLine,
      '[CLI] script=migrateSecurityAuditOwner step=transaction code=MIGRATION_TRANSACTION_FAILED type=NeonDbError pgCode=P0001 severity=ERROR position=4521 where="PL/pgSQL function inline_code_block line 187 at RAISE" routine=exec_stmt_raise schema=public table=security_audit_logs column=pharmacy_id',
    )
    assert.equal(rest.length, 1)
    assert.equal(
      rest[0],
      '❌ Migration échouée (transaction annulée si supportée par Neon HTTP)',
    )
    assert.doesNotMatch(out, /\bdetail=/i)
    assert.doesNotMatch(out, /\bhint=/i)
    assert.doesNotMatch(out, /\bquery=/i)
    assert.doesNotMatch(out, /\bparameters=/i)
    assert.doesNotMatch(out, /\binternalQuery=/i)
    assert.doesNotMatch(out, /\bstack=/i)
    assert.doesNotMatch(out, /\bfile=/)
    assert.doesNotMatch(out, /\bline=/)
    assertNoSentinels(out)
  })

  it('where multiligne contaminé : seules les lignes PL/pgSQL valides', () => {
    const cause = neonDbErrorLike('secret message', {
      code: 'P0001',
      where: [
        'PL/pgSQL function inline_code_block line 140 at RAISE',
        'SQL statement "SELECT secret FROM users WHERE email=\'secret@example.com\'"',
        'postgresql://user:PASSWORD@host/db',
      ].join('\n'),
    })

    const out = formatCliFailure({
      script: 'migrateSecurityAuditOwner',
      err: new CliSafeError('Migration échouée', {
        code: 'MIGRATION_TRANSACTION_FAILED',
        step: 'transaction',
        cause,
      }),
    })

    assert.match(
      out,
      /where="PL\/pgSQL function inline_code_block line 140 at RAISE"/,
    )
    assert.doesNotMatch(out, /SELECT secret/)
    assert.doesNotMatch(out, /secret@example.com/)
    assert.doesNotMatch(out, /postgresql:\/\//)
    assertNoSentinels(out)
  })

  it('where libre ou URL → champ where omis', () => {
    const cause = neonDbErrorLike('x', {
      code: 'P0001',
      where: 'postgresql://user:PASSWORD@host/db F09-M015 leaked',
    })
    const out = formatCliFailure({
      script: 'migrateSecurityAuditOwner',
      err: new CliSafeError('Migration échouée', {
        code: 'MIGRATION_TRANSACTION_FAILED',
        step: 'transaction',
        cause,
      }),
    })
    assert.doesNotMatch(out, /where=/)
    assertNoSentinels(out)
  })

  it('at SQL statement accepté', () => {
    const cause = neonDbErrorLike('x', {
      code: 'P0001',
      where: 'PL/pgSQL function inline_code_block line 10 at SQL statement',
    })
    const out = formatCliFailure({
      script: 'migrateSecurityAuditOwner',
      err: new CliSafeError('Migration échouée', {
        code: 'MIGRATION_TRANSACTION_FAILED',
        step: 'transaction',
        cause,
      }),
    })
    assert.match(
      out,
      /where="PL\/pgSQL function inline_code_block line 10 at SQL statement"/,
    )
  })

  it('identifiants invalides rejetés', () => {
    const cause = neonDbErrorLike('x', {
      code: 'P0001',
      routine: 'postgresql://user:PASSWORD@host/db',
      schema: 'public; DROP',
      table: "users VALUES ('secret@example.com')",
      column: 'api_key=SECRET',
    })
    const out = formatCliFailure({
      script: 'migrateSecurityAuditOwner',
      err: new CliSafeError('Migration échouée', {
        code: 'MIGRATION_TRANSACTION_FAILED',
        step: 'transaction',
        cause,
      }),
    })
    assert.doesNotMatch(out, /routine=/)
    assert.doesNotMatch(out, /schema=/)
    assert.doesNotMatch(out, /table=/)
    assert.doesNotMatch(out, /column=/)
    assertNoSentinels(out)
  })

  it('régression : erreur sans champs supplémentaires, sortie inchangée', () => {
    const err = neonDbErrorLike(
      `postgresql://user:PASSWORD@host/db DATABASE_URL=secret Bearer tok_live_xxx api_key=SECRET INSERT INTO users VALUES ('secret@example.com') Key (email)=(secret@example.com) already exists`,
      {
        code: '42P01',
        detail: 'Key (email)=(secret@example.com) already exists',
        hint: 'DETAIL: leaked HINT: leaked',
        query: "INSERT INTO users VALUES ('secret@example.com')",
        parameters: ['secret@example.com', 'PASSWORD'],
        stack: `Error: leaked\n    at /Users/francois/Developer/Perso/expiry/scripts/cliSafeError.js:1:1`,
      },
    )

    const out = formatCliFailure({
      script: 'migrateSecurityAuditLogs',
      step: 'instruction-3',
      err,
    })

    assert.equal(
      out,
      '[CLI] script=migrateSecurityAuditLogs step=instruction-3 type=NeonDbError pgCode=42P01',
    )
    assertNoSentinels(out)
  })

  it('erreur PostgreSQL directe (NeonDbError sans CliSafeError)', () => {
    const err = neonDbErrorLike('leaked message with PASSWORD', {
      code: 'P0001',
      severity: 'ERROR',
      position: '12',
      where: 'PL/pgSQL function inline_code_block line 5 at RAISE',
      routine: 'exec_stmt_raise',
      detail: 'Key (email)=(secret@example.com) already exists',
    })

    const out = formatCliFailure({
      script: 'migrateSecurityAuditOwner',
      step: 'transaction',
      err,
    })

    assert.equal(
      out,
      '[CLI] script=migrateSecurityAuditOwner step=transaction type=NeonDbError pgCode=P0001 severity=ERROR position=12 where="PL/pgSQL function inline_code_block line 5 at RAISE" routine=exec_stmt_raise',
    )
    assert.doesNotMatch(out, /❌/)
    assertNoSentinels(out)
  })
})

describe('logCliFailure — une seule écriture', () => {
  it('journalise une seule fois', () => {
    const lines = []
    logCliFailure(new TypeError('x'), {
      script: 'importZones',
      step: 'import',
      error: (...args) => lines.push(args.join(' ')),
    })
    assert.equal(lines.length, 1)
    assert.equal(lines[0], '[CLI] script=importZones step=import type=TypeError')
  })
})
