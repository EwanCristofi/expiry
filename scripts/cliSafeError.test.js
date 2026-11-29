/**
 * Tests F09-05 — journalisation CLI sécurisée (sans Neon).
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  CliSafeError,
  formatCliFailure,
  logCliFailure,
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
