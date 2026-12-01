/**
 * Tests du runner migrateCleanupExpiredScansDefiner (F09-M021) — sans connexion Neon.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import fs from 'node:fs'
import { CliSafeError, formatCliFailure } from './cliSafeError.js'
import {
  CONFIRM_VALUE,
  DEFAULT_SQL_FILE,
  extractFunctionSql,
  parseDatabaseTarget,
  requireDatabaseUrl,
  requireMigrationConfirm,
  runCleanupExpiredScansDefinerMigration,
  splitSqlStatements,
} from './migrateCleanupExpiredScansDefiner.js'

describe('migrateCleanupExpiredScansDefiner — garde-fous runner', () => {
  it('exige DATABASE_URL', () => {
    assert.throws(() => requireDatabaseUrl({}), /DATABASE_URL manquante/)
  })

  it('exige CONFIRM=CLEANUP_EXPIRED_SCANS_DEFINER', () => {
    assert.throws(() => requireMigrationConfirm({}), /Confirmation refusée/)
    assert.throws(
      () => requireMigrationConfirm({ CONFIRM: 'DASHBOARD_DEFINER' }),
      /Confirmation refusée/,
    )
    assert.doesNotThrow(() =>
      requireMigrationConfirm({ CONFIRM: CONFIRM_VALUE }),
    )
    assert.equal(CONFIRM_VALUE, 'CLEANUP_EXPIRED_SCANS_DEFINER')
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
        runCleanupExpiredScansDefinerMigration({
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
    const result = await runCleanupExpiredScansDefinerMigration({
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
  })

  it('échec transaction : CliSafeError sans fuite', async () => {
    const cause = new Error('fail postgresql://user:PASSWORD@host/db')
    cause.code = '42501'
    await assert.rejects(
      () =>
        runCleanupExpiredScansDefinerMigration({
          env: {
            DATABASE_URL:
              'postgresql://u:p@ep-x.eu-central-1.aws.neon.tech/neondb',
            CONFIRM: CONFIRM_VALUE,
          },
          createClient: () => ({
            query: (s) => s,
            transaction: async () => {
              throw cause
            },
          }),
          readSqlFile: () => 'SELECT 1;',
          log: () => {},
        }),
      (err) => {
        assert.ok(err instanceof CliSafeError)
        const out = formatCliFailure({
          script: 'migrateCleanupExpiredScansDefiner',
          err,
        })
        assert.doesNotMatch(out, /PASSWORD/)
        return true
      },
    )
  })
})

describe('migrateCleanupExpiredScansDefiner — contrat SQL 021 (texte)', () => {
  const raw = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')
  const fnSql = extractFunctionSql(raw, 'cleanup_expired_scans')

  it('pointe DEFAULT_SQL_FILE vers sql/021_cleanup_expired_scans_definer.sql', () => {
    assert.match(DEFAULT_SQL_FILE, /sql[/\\]021_cleanup_expired_scans_definer\.sql$/)
    assert.equal(fs.existsSync(DEFAULT_SQL_FILE), true)
  })

  it('découpe le fichier 021 (dollar-quotes)', () => {
    const stmts = splitSqlStatements(raw)
    assert.ok(stmts.length >= 5)
    assert.ok(stmts.some((s) => /\$m021_guard\$/i.test(s)))
    assert.ok(stmts.some((s) => /\$m021_preexist\$/i.test(s)))
    assert.ok(stmts.some((s) => /\$m021_post\$/i.test(s)))
    assert.ok(fnSql)
  })

  it('fonction : signature, DEFINER, VOLATILE, search_path, plpgsql', () => {
    assert.match(
      fnSql,
      /CREATE FUNCTION public\.cleanup_expired_scans\(\)\s*RETURNS bigint/,
    )
    assert.match(fnSql, /SECURITY DEFINER/)
    assert.match(fnSql, /\bVOLATILE\b/)
    assert.match(fnSql, /SET search_path = pg_catalog/)
    assert.match(fnSql, /LANGUAGE plpgsql/)
  })

  it('corps : DELETE équivalent + GET DIAGNOSTICS ROW_COUNT', () => {
    assert.match(
      fnSql,
      /DELETE FROM public\.scans\s+WHERE date_peremption < \(CURRENT_DATE - INTERVAL '3 months'\)/,
    )
    assert.match(fnSql, /GET DIAGNOSTICS v_deleted = ROW_COUNT/)
    assert.match(fnSql, /RETURN v_deleted/)
    assert.doesNotMatch(fnSql, /RETURNING/)
    assert.doesNotMatch(fnSql, /\bLIMIT\b/)
  })

  it('créée sous SET LOCAL ROLE expiry_cleanup_owner + CREATE temporaire', () => {
    assert.match(raw, /GRANT CREATE ON SCHEMA public TO expiry_cleanup_owner/)
    assert.match(raw, /SET LOCAL ROLE expiry_cleanup_owner/)
    assert.match(raw, /RESET ROLE/)
    assert.match(
      raw,
      /REVOKE CREATE ON SCHEMA public FROM expiry_cleanup_owner/,
    )
  })

  it('grants table minimaux + policy DELETE ; pas de transfert OWNER scans', () => {
    assert.match(raw, /GRANT USAGE ON SCHEMA public TO expiry_cleanup_owner/)
    assert.match(
      raw,
      /GRANT DELETE ON TABLE public\.scans TO expiry_cleanup_owner/,
    )
    assert.match(
      raw,
      /GRANT SELECT \(date_peremption\) ON TABLE public\.scans TO expiry_cleanup_owner/,
    )
    assert.match(
      raw,
      /CREATE POLICY scans_cleanup_owner_delete\s+ON public\.scans\s+FOR DELETE\s+TO expiry_cleanup_owner\s+USING \(date_peremption < \(CURRENT_DATE - INTERVAL '3 months'\)\)/,
    )
    assert.doesNotMatch(raw, /ALTER TABLE public\.scans OWNER TO/)
    assert.doesNotMatch(raw, /DROP POLICY.*scans_tenant_isolation/)
  })

  it('ACL EXECUTE : runtime + migrateur ; pas PUBLIC / expiry_app', () => {
    assert.match(
      raw,
      /REVOKE ALL ON FUNCTION public\.cleanup_expired_scans\(\) FROM PUBLIC/,
    )
    assert.match(
      raw,
      /GRANT EXECUTE ON FUNCTION public\.cleanup_expired_scans\(\) TO expiry_runtime/,
    )
    assert.match(
      raw,
      /GRANT EXECUTE ON FUNCTION public\.cleanup_expired_scans\(\) TO %I/,
    )
    assert.match(raw, /expiry_app must not have EXECUTE/)
    assert.match(raw, /would imply PUBLIC EXECUTE/)
    assert.doesNotMatch(
      raw,
      /GRANT EXECUTE ON FUNCTION public\.cleanup_expired_scans\(\) TO expiry_app/,
    )
  })

  it('aucun DELETE / privilege table pour expiry_runtime', () => {
    assert.doesNotMatch(
      raw,
      /GRANT\s+(SELECT|INSERT|UPDATE|DELETE|ALL)[^;]*ON TABLE public\.scans[^;]*TO expiry_runtime/i,
    )
    assert.match(
      raw,
      /expiry_runtime has unexpected explicit privilege\(s\) on scans/,
    )
    assert.match(
      raw,
      /expiry_runtime must not have DELETE on public\.scans/,
    )
  })

  it('guards : PG16, rôles, scans FORCE RLS, tenant, préexistence', () => {
    assert.match(raw, /requires PostgreSQL 16\+/)
    assert.match(raw, /current_user \(%\) <> session_user/)
    assert.match(raw, /expiry_cleanup_owner missing/)
    assert.match(raw, /lacks operational SET on expiry_cleanup_owner/)
    assert.match(raw, /expiry_runtime missing/)
    assert.match(raw, /expiry_app missing/)
    assert.match(raw, /table public\.scans missing/)
    assert.match(raw, /date_peremption missing/)
    assert.match(raw, /must have RLS ENABLE \+ FORCE/)
    assert.match(raw, /scans_tenant_isolation missing/)
    assert.match(
      raw,
      /cleanup_expired_scans\(\) already present; refusing re-run/,
    )
    assert.match(
      raw,
      /scans_cleanup_owner_delete already present; refusing re-run/,
    )
  })

  it('post-checks : owner, prosecdef, VOLATILE, CREATE révoqué, tenant intact', () => {
    assert.match(raw, /owner is %, expected expiry_cleanup_owner/)
    assert.match(raw, /is not SECURITY DEFINER/)
    assert.match(raw, /expected VOLATILE \(v\)/)
    assert.match(raw, /expected \{search_path=pg_catalog\}/)
    assert.match(raw, /lacks DELETE on public\.scans/)
    assert.match(raw, /lacks SELECT on public\.scans\.date_peremption/)
    assert.match(raw, /still has CREATE on schema public/)
    assert.match(raw, /scans_tenant_isolation changed/)
    assert.match(raw, /scans_cleanup_owner_delete unexpected shape/)
  })

  it('préexistence refusée ; pas de CREATE OR REPLACE', () => {
    assert.doesNotMatch(
      raw,
      /CREATE OR REPLACE FUNCTION public\.cleanup_expired_scans/,
    )
  })
})
