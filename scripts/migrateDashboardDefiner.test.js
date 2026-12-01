/**
 * Tests du runner migrateDashboardDefiner (F09-M019) — sans connexion Neon.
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
  runDashboardDefinerMigration,
  splitSqlStatements,
} from './migrateDashboardDefiner.js'

describe('migrateDashboardDefiner — garde-fous runner', () => {
  it('exige DATABASE_URL', () => {
    assert.throws(() => requireDatabaseUrl({}), /DATABASE_URL manquante/)
  })

  it('exige CONFIRM=DASHBOARD_DEFINER', () => {
    assert.throws(() => requireMigrationConfirm({}), /Confirmation refusée/)
    assert.throws(
      () => requireMigrationConfirm({ CONFIRM: 'DASHBOARD_OWNER' }),
      /Confirmation refusée/,
    )
    assert.doesNotThrow(() =>
      requireMigrationConfirm({ CONFIRM: CONFIRM_VALUE }),
    )
    assert.equal(CONFIRM_VALUE, 'DASHBOARD_DEFINER')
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
        runDashboardDefinerMigration({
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
    const result = await runDashboardDefinerMigration({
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
        runDashboardDefinerMigration({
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
          script: 'migrateDashboardDefiner',
          err,
        })
        assert.doesNotMatch(out, /PASSWORD/)
        return true
      },
    )
  })
})

describe('migrateDashboardDefiner — contrat SQL 019 (texte)', () => {
  const raw = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')
  const fnSql = extractFunctionSql(raw, 'admin_dashboard_snapshot')

  it('pointe DEFAULT_SQL_FILE vers sql/019_dashboard_definer.sql', () => {
    assert.match(DEFAULT_SQL_FILE, /sql[/\\]019_dashboard_definer\.sql$/)
    assert.equal(fs.existsSync(DEFAULT_SQL_FILE), true)
  })

  it('découpe le fichier 019 (dollar-quotes)', () => {
    const stmts = splitSqlStatements(raw)
    assert.ok(stmts.length >= 5)
    assert.ok(stmts.some((s) => /\$m019_guard\$/i.test(s)))
    assert.ok(stmts.some((s) => /\$m019_post\$/i.test(s)))
    assert.ok(fnSql)
  })

  it('fonction : signature, DEFINER, STABLE, search_path', () => {
    assert.match(
      fnSql,
      /CREATE FUNCTION public\.admin_dashboard_snapshot\(\)\s*RETURNS jsonb/,
    )
    assert.match(fnSql, /SECURITY DEFINER/)
    assert.match(fnSql, /\bSTABLE\b/)
    assert.match(fnSql, /SET search_path = pg_catalog/)
    assert.match(fnSql, /LANGUAGE sql/)
  })

  it('créée sous SET LOCAL ROLE expiry_dashboard_owner', () => {
    assert.match(raw, /SET LOCAL ROLE expiry_dashboard_owner/)
    assert.match(raw, /RESET ROLE/)
    assert.match(raw, /REVOKE CREATE ON SCHEMA public FROM expiry_dashboard_owner/)
  })

  it('préserve fenêtres / contact / ordre / NULL manual_rate', () => {
    assert.match(fnSql, /CURRENT_DATE - INTERVAL '3 months'/)
    assert.match(fnSql, /date_trunc\('month', CURRENT_DATE\) \+ INTERVAL '15 months'/)
    assert.match(fnSql, /NOW\(\) - INTERVAL '7 days'/)
    assert.match(fnSql, /NOW\(\) - INTERVAL '30 days'/)
    assert.match(fnSql, /CURRENT_DATE \+ INTERVAL '90 days'/)
    assert.match(fnSql, /DISTINCT ON \(u\.pharmacy_id\)/)
    assert.match(fnSql, /lower\(u\.role\) = 'admin'/)
    assert.match(fnSql, /ORDER BY pr\.created_at DESC/)
    assert.match(fnSql, /manual_rate_pct/)
    assert.match(fnSql, /NULLIF\(COUNT\(sb\.id\), 0\)/)
  })

  it('jsonb : kpis / pharmacies / health', () => {
    assert.match(fnSql, /'kpis'/)
    assert.match(fnSql, /'pharmacies'/)
    assert.match(fnSql, /'health'/)
    assert.match(fnSql, /'table_counts'/)
    assert.match(fnSql, /'zones_stockage'/)
    assert.match(fnSql, /COALESCE\(\s*\([\s\S]*jsonb_agg[\s\S]*\),\s*'\[\]'::jsonb\s*\)/)
  })

  it('COUNT(id) pour privilèges colonnes ; schémas explicites', () => {
    assert.match(fnSql, /COUNT\(p\.id\)/)
    assert.match(fnSql, /COUNT\(u\.id\)/)
    assert.match(fnSql, /COUNT\(z\.id\)/)
    assert.match(fnSql, /COUNT\(sb\.id\)/)
    assert.match(fnSql, /FROM public\.scans/)
    assert.match(fnSql, /FROM public\.pharmacies/)
    assert.match(fnSql, /FROM public\.users/)
    assert.match(fnSql, /FROM public\.zones_stockage/)
    assert.doesNotMatch(fnSql, /password_hash/)
    assert.doesNotMatch(fnSql, /reset_token/)
  })

  it('ACL EXECUTE : runtime + migrateur ; pas PUBLIC / expiry_app', () => {
    assert.match(
      raw,
      /REVOKE ALL ON FUNCTION public\.admin_dashboard_snapshot\(\) FROM PUBLIC/,
    )
    assert.match(
      raw,
      /GRANT EXECUTE ON FUNCTION public\.admin_dashboard_snapshot\(\) TO expiry_runtime/,
    )
    assert.match(raw, /GRANT EXECUTE ON FUNCTION public\.admin_dashboard_snapshot\(\) TO %I/)
    assert.match(raw, /expiry_app must not have EXECUTE/)
    assert.match(raw, /would imply PUBLIC EXECUTE/)
    assert.doesNotMatch(
      raw,
      /GRANT EXECUTE ON FUNCTION public\.admin_dashboard_snapshot\(\) TO expiry_app/,
    )
  })

  it('préexistence refusée ; pas de CREATE OR REPLACE', () => {
    assert.match(raw, /already present; refusing re-run/)
    assert.doesNotMatch(raw, /CREATE OR REPLACE FUNCTION public\.admin_dashboard_snapshot/)
  })

  it('post : pas de SELECT password_hash/reset pour dashboard_owner', () => {
    assert.match(
      raw,
      /must not SELECT password_hash\/reset columns/,
    )
  })
})
