/**
 * Tests du runner migrateAuthBumpSessionVersion (F09-M023) — sans connexion Neon.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import fs from 'node:fs'
import {
  CONFIRM_VALUE,
  DEFAULT_SQL_FILE,
  parseDatabaseTarget,
  requireDatabaseUrl,
  requireMigrationConfirm,
  runAuthBumpSessionVersionMigration,
  splitSqlStatements,
} from './migrateAuthBumpSessionVersion.js'

describe('migrateAuthBumpSessionVersion — garde-fous runner', () => {
  it('exige DATABASE_URL', () => {
    assert.throws(() => requireDatabaseUrl({}), /DATABASE_URL manquante/)
  })

  it('exige CONFIRM=AUTH_BUMP_SESSION_VERSION', () => {
    assert.throws(() => requireMigrationConfirm({}), /Confirmation refusée/)
    assert.doesNotThrow(() =>
      requireMigrationConfirm({ CONFIRM: CONFIRM_VALUE }),
    )
    assert.equal(CONFIRM_VALUE, 'AUTH_BUMP_SESSION_VERSION')
  })

  it('parse la cible sans secrets', () => {
    const target = parseDatabaseTarget(
      'postgresql://u:secret@ep-x.eu-central-1.aws.neon.tech/neondb',
    )
    assert.equal(target.hostname, 'ep-x.eu-central-1.aws.neon.tech')
    assert.doesNotMatch(JSON.stringify(target), /secret/)
  })

  it('refuse sans confirmation', async () => {
    let clientBuilt = false
    await assert.rejects(
      () =>
        runAuthBumpSessionVersionMigration({
          env: {
            DATABASE_URL:
              'postgresql://u:p@ep-x.eu-central-1.aws.neon.tech/neondb',
          },
          createClient: () => {
            clientBuilt = true
            return { query: () => {}, transaction: async () => {} }
          },
          log: () => {},
        }),
      /Confirmation refusée/,
    )
    assert.equal(clientBuilt, false)
  })

  it('exécute une seule transaction (client mock)', async () => {
    /** @type {unknown[][]} */
    const transactions = []
    const result = await runAuthBumpSessionVersionMigration({
      env: {
        DATABASE_URL:
          'postgresql://u:p@ep-x.eu-central-1.aws.neon.tech/neondb',
        CONFIRM: CONFIRM_VALUE,
      },
      createClient: () => ({
        query: (s) => ({ __stmt: String(s) }),
        transaction: async (queries) => {
          transactions.push(queries)
        },
      }),
      readSqlFile: () => 'SELECT 1;\nSELECT 2;',
      log: () => {},
    })
    assert.equal(result.ok, true)
    assert.equal(result.statementCount, 2)
    assert.equal(transactions.length, 1)
    assert.deepEqual(transactions[0], [
      { __stmt: 'SELECT 1' },
      { __stmt: 'SELECT 2' },
    ])
  })
})

describe('migrateAuthBumpSessionVersion — contrat SQL 023 (texte)', () => {
  const raw = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')

  it('pointe DEFAULT_SQL_FILE vers sql/023_auth_bump_session_version.sql', () => {
    assert.match(
      DEFAULT_SQL_FILE,
      /sql[/\\]023_auth_bump_session_version\.sql$/,
    )
    assert.equal(fs.existsSync(DEFAULT_SQL_FILE), true)
  })

  it('découpe le fichier 023 (dollar-quotes)', () => {
    const stmts = splitSqlStatements(raw)
    assert.ok(stmts.length >= 4)
    assert.ok(stmts.some((s) => /\$m023_guard\$/i.test(s)))
    assert.ok(stmts.some((s) => /\$m023_post\$/i.test(s)))
    assert.ok(
      stmts.some((s) =>
        /CREATE FUNCTION public\.auth_bump_session_version\(p_user_id uuid\)/i.test(
          s,
        ),
      ),
    )
  })

  it('fonction : DEFINER, search_path, owner identity, retour boolean', () => {
    assert.match(
      raw,
      /CREATE FUNCTION public\.auth_bump_session_version\(p_user_id uuid\)[\s\S]*?RETURNS boolean[\s\S]*?SECURITY DEFINER[\s\S]*?SET search_path = pg_catalog/,
    )
    assert.match(raw, /SET LOCAL ROLE expiry_identity_owner/)
    assert.match(
      raw,
      /session_version = u\.session_version \+ 1/,
    )
    assert.match(raw, /RETURN v_id IS NOT NULL/)
    assert.match(
      raw,
      /REVOKE ALL ON FUNCTION public\.auth_bump_session_version\(uuid\) FROM PUBLIC/,
    )
    assert.match(
      raw,
      /GRANT EXECUTE ON FUNCTION public\.auth_bump_session_version\(uuid\) TO expiry_runtime/,
    )
    assert.doesNotMatch(
      raw,
      /GRANT EXECUTE ON FUNCTION public\.auth_bump_session_version\(uuid\) TO expiry_app/,
    )
  })

  it('post : owner + pas de privilege table runtime INSERT/UPDATE/DELETE', () => {
    assert.match(raw, /owner is %, expected expiry_identity_owner/)
    assert.match(raw, /auth_bump_session_version is not SECURITY DEFINER/)
    assert.match(raw, /expiry_runtime lacks EXECUTE on auth_bump_session_version/)
    assert.match(
      raw,
      /expiry_app must not have EXECUTE on auth_bump_session_version/,
    )
    assert.match(
      raw,
      /expiry_runtime has unexpected INSERT\/UPDATE\/DELETE on public\.users/,
    )
    assert.doesNotMatch(
      raw,
      /GRANT\s+(SELECT|INSERT|UPDATE|DELETE|ALL)[\s\S]{0,80}ON\s+TABLE\s+public\.users/i,
    )
  })
})
