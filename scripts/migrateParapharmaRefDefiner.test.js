/**
 * Tests du runner migrateParapharmaRefDefiner (F09-M020) — sans connexion Neon.
 * Ne remplace pas les tests historiques du contrat 010 (INVOKER).
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CliSafeError, formatCliFailure } from './cliSafeError.js'
import {
  CONFIRM_VALUE,
  DEFAULT_SQL_FILE,
  extractFunctionSql,
  parseDatabaseTarget,
  requireDatabaseUrl,
  requireMigrationConfirm,
  runParapharmaRefDefinerMigration,
  splitSqlStatements,
} from './migrateParapharmaRefDefiner.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SQL_010 = path.join(__dirname, '..', 'sql', '010_parapharma_ref_quota.sql')

describe('migrateParapharmaRefDefiner — garde-fous runner', () => {
  it('exige DATABASE_URL', () => {
    assert.throws(() => requireDatabaseUrl({}), /DATABASE_URL manquante/)
  })

  it('exige CONFIRM=PARAPHARMA_REF_DEFINER', () => {
    assert.throws(() => requireMigrationConfirm({}), /Confirmation refusée/)
    assert.throws(
      () => requireMigrationConfirm({ CONFIRM: 'PARAPHARMA_REF_QUOTA' }),
      /Confirmation refusée/,
    )
    assert.doesNotThrow(() =>
      requireMigrationConfirm({ CONFIRM: CONFIRM_VALUE }),
    )
    assert.equal(CONFIRM_VALUE, 'PARAPHARMA_REF_DEFINER')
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
        runParapharmaRefDefinerMigration({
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
    const result = await runParapharmaRefDefinerMigration({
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
        runParapharmaRefDefinerMigration({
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
          script: 'migrateParapharmaRefDefiner',
          err,
        })
        assert.doesNotMatch(out, /PASSWORD/)
        return true
      },
    )
  })
})

describe('migrateParapharmaRefDefiner — contrat SQL 020 (texte)', () => {
  const raw = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')
  const fnSql = extractFunctionSql(raw, 'try_create_parapharma_ref')
  const body010 = fs.readFileSync(SQL_010, 'utf8')

  it('pointe DEFAULT_SQL_FILE vers sql/020_parapharma_ref_definer.sql', () => {
    assert.match(DEFAULT_SQL_FILE, /sql[/\\]020_parapharma_ref_definer\.sql$/)
    assert.equal(fs.existsSync(DEFAULT_SQL_FILE), true)
  })

  it('découpe le fichier 020 (dollar-quotes)', () => {
    const stmts = splitSqlStatements(raw)
    assert.ok(stmts.length >= 8)
    assert.ok(stmts.some((s) => /\$m020_guard\$/i.test(s)))
    assert.ok(stmts.some((s) => /\$m020_post\$/i.test(s)))
    assert.ok(fnSql)
  })

  it('guards : rôle, membership SET, fonction/signature, tables/colonnes', () => {
    assert.match(raw, /expiry_parapharma_owner missing/)
    assert.match(raw, /lacks operational SET on expiry_parapharma_owner/)
    assert.match(raw, /try_create_parapharma_ref\(text,text,uuid,uuid,integer\) missing/)
    assert.match(raw, /table public\.% missing/)
    assert.match(raw, /public\.parapharma_ref_creations\.% missing/)
    assert.match(raw, /refusing re-run \/ silent repair/)
    assert.match(raw, /unexpected state, refusing silent repair/)
  })

  it('ownership : CREATE OR REPLACE + ALTER OWNER (pattern M015, pas create-only M019)', () => {
    assert.match(raw, /CREATE OR REPLACE FUNCTION public\.try_create_parapharma_ref/)
    assert.match(
      raw,
      /ALTER FUNCTION public\.try_create_parapharma_ref\(TEXT, TEXT, UUID, UUID, INT\)\s+OWNER TO expiry_parapharma_owner/,
    )
    assert.match(raw, /SET LOCAL ROLE expiry_parapharma_owner/)
    assert.match(raw, /RESET ROLE/)
    assert.doesNotMatch(raw, /ALTER TABLE[\s\S]*OWNER TO expiry_parapharma_owner/)

    // CREATE temporaire avant ALTER OWNER, puis REVOKE (aligné M015)
    const grantCreateIdx = raw.search(
      /GRANT CREATE ON SCHEMA public TO expiry_parapharma_owner/,
    )
    const alterOwnerIdx = raw.search(
      /ALTER FUNCTION public\.try_create_parapharma_ref\(TEXT, TEXT, UUID, UUID, INT\)\s+OWNER TO expiry_parapharma_owner/,
    )
    const revokeCreateIdx = raw.search(
      /REVOKE CREATE ON SCHEMA public FROM expiry_parapharma_owner/,
    )
    assert.ok(grantCreateIdx >= 0, 'GRANT CREATE manquant')
    assert.ok(alterOwnerIdx >= 0, 'ALTER OWNER manquant')
    assert.ok(revokeCreateIdx >= 0, 'REVOKE CREATE manquant')
    assert.ok(
      grantCreateIdx < alterOwnerIdx,
      'GRANT CREATE doit précéder ALTER OWNER',
    )
    assert.ok(
      alterOwnerIdx < revokeCreateIdx,
      'REVOKE CREATE doit suivre ALTER OWNER',
    )
  })

  it('fonction : DEFINER, search_path, pas INVOKER, pas app.pharmacy_id GUC', () => {
    assert.ok(fnSql)
    assert.match(fnSql, /SECURITY DEFINER/)
    assert.doesNotMatch(fnSql, /SECURITY INVOKER/)
    assert.match(fnSql, /SET search_path = pg_catalog/)
    assert.match(fnSql, /LANGUAGE plpgsql/)
    assert.doesNotMatch(fnSql, /current_setting\s*\(/)
  })

  it('corps métier aligné sur 010 (lock, quota, ON CONFLICT, ledger)', () => {
    assert.ok(fnSql)
    assert.match(fnSql, /pg_advisory_xact_lock/)
    assert.match(fnSql, /c_lock_ns CONSTANT INT := 87201401/)
    assert.match(fnSql, /Europe\/Paris/)
    assert.match(fnSql, /ON CONFLICT \(gtin\) DO NOTHING/)
    assert.match(fnSql, /INSERT INTO public\.parapharma_ref_creations/)
    assert.match(fnSql, /status := 'already_exists'/)
    assert.match(fnSql, /status := 'quota_exceeded'/)
    assert.match(fnSql, /status := 'created'/)
    assert.match(fnSql, /user_id n''appartient pas à pharmacy_id/)

    // Extrait le corps dollar-quote de 010 et 020 pour comparaison structurelle clé
    const extractBody = (sql) => {
      const m = String(sql).match(/AS \$fn\$([\s\S]*?)\$fn\$;/)
      return m ? m[1] : ''
    }
    const b010 = extractBody(body010)
    const b020 = extractBody(fnSql)
    assert.ok(b010.length > 100)
    assert.equal(b020.trim(), b010.trim())
  })

  it('grants table minimaux ; pas de droits table runtime', () => {
    assert.match(raw, /GRANT USAGE ON SCHEMA public TO expiry_parapharma_owner/)
    assert.match(
      raw,
      /GRANT SELECT \(id\) ON TABLE public\.pharmacies TO expiry_parapharma_owner/,
    )
    assert.match(
      raw,
      /GRANT SELECT \(id, pharmacy_id\) ON TABLE public\.users TO expiry_parapharma_owner/,
    )
    assert.match(
      raw,
      /GRANT SELECT, INSERT ON TABLE public\.parapharma_ref TO expiry_parapharma_owner/,
    )
    assert.match(
      raw,
      /GRANT SELECT, INSERT ON TABLE public\.parapharma_ref_creations TO expiry_parapharma_owner/,
    )
    assert.doesNotMatch(
      raw,
      /GRANT\s+(SELECT|INSERT|UPDATE|DELETE)[^;]*TO expiry_runtime/i,
    )
    assert.doesNotMatch(
      raw,
      /GRANT\s+(INSERT|UPDATE|DELETE)[^;]*TO expiry_app/i,
    )
  })

  it('ACL EXECUTE : runtime + migrateur ; pas PUBLIC / expiry_app', () => {
    assert.match(
      raw,
      /REVOKE\s+ALL ON FUNCTION public\.try_create_parapharma_ref\(TEXT, TEXT, UUID, UUID, INT\)\s+FROM PUBLIC/,
    )
    assert.match(
      raw,
      /GRANT EXECUTE ON FUNCTION public\.try_create_parapharma_ref\(TEXT, TEXT, UUID, UUID, INT\)\s+TO expiry_runtime/,
    )
    assert.match(
      raw,
      /GRANT EXECUTE ON FUNCTION public\.try_create_parapharma_ref\(TEXT, TEXT, UUID, UUID, INT\) TO %I/,
    )
    assert.match(
      raw,
      /REVOKE ALL ON FUNCTION public\.try_create_parapharma_ref\(TEXT, TEXT, UUID, UUID, INT\)\s+FROM expiry_app/,
    )
    assert.match(raw, /expiry_app must not have EXECUTE/)
    assert.match(raw, /would imply PUBLIC EXECUTE/)
    assert.doesNotMatch(
      raw,
      /GRANT EXECUTE ON FUNCTION[^;]*try_create_parapharma_ref[^;]*TO expiry_app/i,
    )
  })

  it('post-checks : owner, prosecdef, search_path, tables non transférées', () => {
    assert.match(raw, /expected expiry_parapharma_owner/)
    assert.match(raw, /is not SECURITY DEFINER/)
    assert.match(raw, /expected \{search_path=pg_catalog\}/)
    assert.match(raw, /must not call current_setting/)
    assert.match(raw, /OWNER must not be expiry_parapharma_owner/)
    assert.match(raw, /unexpected explicit table privilege/)
    assert.match(raw, /lacks SELECT\/INSERT on public\.parapharma_ref/)
    assert.match(
      raw,
      /has_schema_privilege\('expiry_parapharma_owner', 'public', 'CREATE'\)/,
    )
    assert.match(
      raw,
      /expiry_parapharma_owner still has CREATE on schema public/,
    )
  })
})
