/**
 * Tests du runner migrateDashboardOwner (F09-M018) — sans connexion Neon.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import fs from 'node:fs'
import { CliSafeError, formatCliFailure } from './cliSafeError.js'
import {
  CONFIRM_VALUE,
  DEFAULT_SQL_FILE,
  parseDatabaseTarget,
  requireDatabaseUrl,
  requireMigrationConfirm,
  runDashboardOwnerMigration,
  splitSqlStatements,
} from './migrateDashboardOwner.js'

describe('migrateDashboardOwner — garde-fous runner', () => {
  it('exige DATABASE_URL', () => {
    assert.throws(() => requireDatabaseUrl({}), /DATABASE_URL manquante/)
  })

  it('exige CONFIRM=DASHBOARD_OWNER', () => {
    assert.throws(() => requireMigrationConfirm({}), /Confirmation refusée/)
    assert.throws(
      () => requireMigrationConfirm({ CONFIRM: 'IDENTITY_OWNER' }),
      /Confirmation refusée/,
    )
    assert.doesNotThrow(() =>
      requireMigrationConfirm({ CONFIRM: CONFIRM_VALUE }),
    )
    assert.equal(CONFIRM_VALUE, 'DASHBOARD_OWNER')
  })

  it('parse la cible sans secrets', () => {
    const target = parseDatabaseTarget(
      'postgresql://u:secret@ep-x.eu-central-1.aws.neon.tech/neondb?sslmode=require',
    )
    assert.deepEqual(target, {
      hostname: 'ep-x.eu-central-1.aws.neon.tech',
      database: 'neondb',
    })
    assert.doesNotMatch(JSON.stringify(target), /secret/)
  })

  it('refuse sans confirmation (aucune requête)', async () => {
    let clientBuilt = false
    await assert.rejects(
      () =>
        runDashboardOwnerMigration({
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
    const result = await runDashboardOwnerMigration({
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
      readSqlFile: () =>
        "DO $x$ BEGIN RAISE NOTICE 'ok'; END $x$;\nGRANT USAGE ON SCHEMA public TO expiry_dashboard_owner;",
      log: () => {},
    })
    assert.equal(result.ok, true)
    assert.equal(result.statementCount, 2)
    assert.equal(transactions.length, 1)
  })

  it('échec transaction : CliSafeError sans fuite', async () => {
    const cause = new Error(
      'fail postgresql://user:PASSWORD@host/db DATABASE_URL=secret',
    )
    cause.name = 'NeonDbError'
    cause.code = '42501'
    await assert.rejects(
      () =>
        runDashboardOwnerMigration({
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
        assert.equal(err.code, 'MIGRATION_TRANSACTION_FAILED')
        const out = formatCliFailure({
          script: 'migrateDashboardOwner',
          err,
        })
        assert.doesNotMatch(out, /PASSWORD/)
        return true
      },
    )
  })
})

describe('migrateDashboardOwner — contrat SQL 018 (texte)', () => {
  const raw = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')

  it('pointe DEFAULT_SQL_FILE vers sql/018_dashboard_owner.sql', () => {
    assert.match(DEFAULT_SQL_FILE, /sql[/\\]018_dashboard_owner\.sql$/)
    assert.equal(fs.existsSync(DEFAULT_SQL_FILE), true)
  })

  it('découpe le fichier 018 en instructions', () => {
    const stmts = splitSqlStatements(raw)
    assert.ok(stmts.length >= 8)
    assert.ok(stmts.some((s) => /\$m018_guard\$/i.test(s)))
    assert.ok(stmts.some((s) => /\$m018_post\$/i.test(s)))
  })

  it('exige PG16 et current_user = session_user ; pas de CREATE ROLE dashboard', () => {
    assert.match(raw, /160000/)
    assert.match(raw, /current_user IS DISTINCT FROM session_user/)
    assert.doesNotMatch(raw, /CREATE ROLE expiry_dashboard_owner\b/)
    assert.match(raw, /refusing silent CREATE/)
  })

  it('membership SET TRUE / INHERIT FALSE / ADMIN FALSE', () => {
    assert.match(
      raw,
      /GRANT %I TO %I WITH INHERIT FALSE, SET TRUE, ADMIN FALSE/,
    )
    assert.match(raw, /refusing silent repair/)
  })

  it('SELECT colonnes users sans password_hash / reset', () => {
    assert.match(
      raw,
      /GRANT SELECT \(id, pharmacy_id, email, role, created_at\)\s+ON TABLE public\.users TO expiry_dashboard_owner/,
    )
    assert.doesNotMatch(
      raw,
      /GRANT SELECT[^\n]*password_hash[^\n]*ON TABLE public\.users/i,
    )
    assert.doesNotMatch(
      raw,
      /GRANT SELECT[^\n]*reset_token[^\n]*ON TABLE public\.users/i,
    )
    assert.match(raw, /unexpected SELECT on public\.users\.%/)
    assert.match(raw, /'password_hash'/)
    assert.match(raw, /'reset_token'/)
    assert.match(raw, /'reset_token_expires'/)
  })

  it('SELECT colonnes pharmacies / scans / zones ; pas siret', () => {
    assert.match(
      raw,
      /GRANT SELECT \(id, nom, code_client, status, created_at, trial_ends_at\)\s+ON TABLE public\.pharmacies/,
    )
    assert.match(
      raw,
      /GRANT SELECT \(id, pharmacy_id, date_scan, date_peremption, is_manual\)\s+ON TABLE public\.scans/,
    )
    assert.match(
      raw,
      /GRANT SELECT \(id\)\s+ON TABLE public\.zones_stockage/,
    )
    assert.match(raw, /unexpected SELECT on public\.pharmacies\.siret/)
  })

  it('aucun droit d’écriture', () => {
    assert.doesNotMatch(raw, /GRANT INSERT\b/)
    assert.doesNotMatch(raw, /GRANT UPDATE\b/)
    assert.doesNotMatch(raw, /GRANT DELETE\b/)
    assert.doesNotMatch(raw, /GRANT TRUNCATE\b/)
    assert.match(raw, /must not have % on dashboard tables/)
  })

  it('policies SELECT dashboard_owner USING (true) ; tenant intact', () => {
    assert.match(raw, /CREATE POLICY scans_dashboard_owner_select/)
    assert.match(raw, /CREATE POLICY zones_dashboard_owner_select/)
    assert.match(raw, /TO expiry_dashboard_owner\s+USING \(true\)/)
    assert.match(raw, /scans_tenant_isolation/)
    assert.match(raw, /zones_tenant_isolation/)
    assert.doesNotMatch(raw, /FOR INSERT/)
    assert.doesNotMatch(raw, /FOR UPDATE/)
    assert.doesNotMatch(raw, /FOR DELETE/)
  })

  it('USAGE schema public', () => {
    assert.match(raw, /GRANT USAGE ON SCHEMA public TO expiry_dashboard_owner/)
  })
})
