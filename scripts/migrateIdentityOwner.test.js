/**
 * Tests du runner migrateIdentityOwner (F09-M016) — sans connexion Neon.
 * Les gardes SQL sont vérifiées comme contrats de texte — pas une preuve d’exécution PostgreSQL.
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
  runIdentityOwnerMigration,
  splitSqlStatements,
} from './migrateIdentityOwner.js'

describe('migrateIdentityOwner — garde-fous runner', () => {
  it('exige DATABASE_URL', () => {
    assert.throws(() => requireDatabaseUrl({}), /DATABASE_URL manquante/)
    assert.throws(
      () => requireDatabaseUrl({ VITE_DATABASE_URL: 'postgresql://u:p@h/db' }),
      /DATABASE_URL manquante/,
    )
  })

  it('exige CONFIRM=IDENTITY_OWNER (absent ou incorrect)', () => {
    assert.throws(() => requireMigrationConfirm({}), /Confirmation refusée/)
    assert.throws(
      () => requireMigrationConfirm({ CONFIRM: 'YES' }),
      /Confirmation refusée/,
    )
    assert.throws(
      () => requireMigrationConfirm({ CONFIRM: 'ROLES_FOUNDATION' }),
      /Confirmation refusée/,
    )
    assert.throws(
      () => requireMigrationConfirm({ CONFIRM: 'SECURITY_AUDIT_OWNER' }),
      /Confirmation refusée/,
    )
    assert.doesNotThrow(() =>
      requireMigrationConfirm({ CONFIRM: CONFIRM_VALUE }),
    )
    assert.equal(CONFIRM_VALUE, 'IDENTITY_OWNER')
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

  it('refuse sans confirmation (aucune requête / pas de client Neon)', async () => {
    let clientBuilt = false
    let queried = false
    await assert.rejects(
      () =>
        runIdentityOwnerMigration({
          env: {
            DATABASE_URL:
              'postgresql://u:p@ep-x.eu-central-1.aws.neon.tech/neondb',
          },
          createClient: () => {
            clientBuilt = true
            return {
              query: () => {
                queried = true
              },
              transaction: async () => {
                queried = true
              },
            }
          },
          log: () => {},
          error: () => {},
        }),
      /Confirmation refusée/,
    )
    assert.equal(clientBuilt, false)
    assert.equal(queried, false)
  })

  it('refuse DATABASE_URL absente avant tout client', async () => {
    let clientBuilt = false
    await assert.rejects(
      () =>
        runIdentityOwnerMigration({
          env: { CONFIRM: CONFIRM_VALUE },
          createClient: () => {
            clientBuilt = true
            return { query: () => {}, transaction: async () => {} }
          },
          log: () => {},
          error: () => {},
        }),
      /DATABASE_URL manquante/,
    )
    assert.equal(clientBuilt, false)
  })

  it('exécute une seule transaction (client mock)', async () => {
    /** @type {unknown[][]} */
    const transactions = []
    const result = await runIdentityOwnerMigration({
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
        "DO $x$ BEGIN RAISE NOTICE 'ok'; END $x$;\nCOMMENT ON ROLE expiry_identity_owner IS 'x';",
      log: () => {},
      error: () => {},
    })
    assert.equal(result.ok, true)
    assert.equal(result.statementCount, 2)
    assert.equal(transactions.length, 1)
    assert.equal(transactions[0].length, 2)
  })

  it('échec transaction : CliSafeError sans fuite sentinelle', async () => {
    const cause = new Error(
      "CREATE ROLE fail postgresql://user:PASSWORD@host/db DATABASE_URL=secret Bearer tok_live_xxx",
    )
    cause.name = 'NeonDbError'
    cause.code = '42501'

    await assert.rejects(
      () =>
        runIdentityOwnerMigration({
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
          error: () => {},
        }),
      (err) => {
        assert.ok(err instanceof CliSafeError)
        assert.equal(err.code, 'MIGRATION_TRANSACTION_FAILED')
        const out = formatCliFailure({
          script: 'migrateIdentityOwner',
          err,
        })
        assert.match(out, /pgCode=42501/)
        assert.doesNotMatch(out, /PASSWORD/)
        assert.doesNotMatch(out, /tok_live_xxx/)
        assert.doesNotMatch(out, /DATABASE_URL=secret/)
        return true
      },
    )
  })
})

describe('migrateIdentityOwner — contrat SQL 016 (texte)', () => {
  const raw = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')

  it('pointe DEFAULT_SQL_FILE vers sql/016_identity_owner.sql', () => {
    assert.match(DEFAULT_SQL_FILE, /sql[/\\]016_identity_owner\.sql$/)
    assert.equal(fs.existsSync(DEFAULT_SQL_FILE), true)
  })

  it('découpe le fichier 016 en instructions (dollar-quotes)', () => {
    const stmts = splitSqlStatements(raw)
    assert.ok(stmts.length >= 7)
    assert.ok(stmts.some((s) => /\$m016_guard\$/i.test(s)))
    assert.ok(stmts.some((s) => /\$m016_identity\$/i.test(s)))
    assert.ok(stmts.some((s) => /\$m016_post\$/i.test(s)))
  })

  it('exige PostgreSQL >= 16 et current_user = session_user', () => {
    assert.match(raw, /server_version_num/)
    assert.match(raw, /160000/)
    assert.match(raw, /requires PostgreSQL 16\+/)
    assert.match(raw, /current_user IS DISTINCT FROM session_user/)
    assert.match(
      raw,
      /refuse SET ROLE before identity owner foundation/,
    )
  })

  it('probe CREATE ROLE temporaire unique puis DROP', () => {
    assert.match(raw, /expiry_m016_probe_/)
    assert.match(raw, /CREATE ROLE %I NOLOGIN/)
    assert.match(raw, /DROP ROLE %I/)
    assert.match(raw, /cannot CREATE ROLE/)
    assert.match(raw, /CREATEROLE capability probe failed/)
    assert.match(
      raw,
      /Ne repose PAS sur une appartenance à neon_superuser/i,
    )
  })

  it('prérequis M014 : rôles fondation absents → exception (pas de création silencieuse)', () => {
    assert.match(raw, /role expiry_app is missing/)
    assert.match(raw, /role expiry_runtime is missing/)
    for (const name of [
      'expiry_audit_owner',
      'expiry_cleanup_owner',
      'expiry_parapharma_owner',
      'expiry_dashboard_owner',
    ]) {
      assert.match(
        raw,
        new RegExp(`role % is missing[\\s\\S]*${name}|'${name}'[\\s\\S]*role % is missing`),
      )
      assert.match(raw, new RegExp(`'${name}'`))
    }
    assert.doesNotMatch(raw, /CREATE ROLE expiry_app\b/)
    assert.doesNotMatch(raw, /CREATE ROLE expiry_runtime\b/)
    assert.doesNotMatch(raw, /CREATE ROLE expiry_audit_owner\b/)
  })

  it('crée expiry_identity_owner avec attributs exacts ; refuse état incorrect', () => {
    assert.match(
      raw,
      /CREATE ROLE expiry_identity_owner\s+NOLOGIN\s+NOINHERIT\s+NOSUPERUSER\s+NOBYPASSRLS\s+NOCREATEDB\s+NOCREATEROLE/,
    )
    assert.match(
      raw,
      /role expiry_identity_owner exists with unexpected attributes/,
    )
    assert.match(raw, /refusing silent repair/)
    assert.doesNotMatch(raw, /ALTER ROLE expiry_identity_owner\b/)
  })

  function memBlock() {
    const start = raw.indexOf('-- 3) Membership opérationnel')
    const end = raw.indexOf('$m016_mem$;') + '$m016_mem$;'.length
    assert.ok(start >= 0 && end > start)
    return raw.slice(start, end)
  }

  it('membership migrateur : opérationnel exact SET TRUE / INHERIT FALSE / ADMIN FALSE', () => {
    const block = memBlock()
    assert.match(
      block,
      /m\.set_option IS TRUE\s+AND m\.inherit_option IS FALSE\s+AND m\.admin_option IS FALSE/,
    )
    assert.match(
      block,
      /GRANT %I TO %I WITH INHERIT FALSE, SET TRUE, ADMIN FALSE/,
    )
    assert.match(block, /'expiry_identity_owner'/)
  })

  it('membership : bootstrap exact accepté ; hors A/B → exception ; pas de repair', () => {
    const block = memBlock()
    assert.match(
      block,
      /m\.set_option IS FALSE\s+AND m\.inherit_option IS FALSE\s+AND m\.admin_option IS TRUE/,
    )
    assert.match(block, /INTO v_has_disallowed/)
    assert.match(
      block,
      /outside allowed \(operational SET TRUE\/INHERIT FALSE\/ADMIN FALSE or bootstrap SET FALSE\/INHERIT FALSE\/ADMIN TRUE\)/,
    )
    assert.match(block, /refusing silent repair of incorrect membership rows/)
    const disallowedIdx = block.indexOf('INTO v_has_disallowed')
    const raiseIdx = block.indexOf('IF v_has_disallowed THEN')
    const grantIdx = block.indexOf('IF NOT v_has_operational THEN')
    assert.ok(disallowedIdx > 0)
    assert.ok(raiseIdx > disallowedIdx)
    assert.ok(grantIdx > raiseIdx)
    assert.doesNotMatch(block, /^\s*REVOKE\b/im)
    assert.doesNotMatch(block, /EXECUTE format\(\s*'REVOKE/i)
    assert.doesNotMatch(block, /EXECUTE format\(\s*'ALTER/i)
  })

  it('refuse memberships avec rôles interdits (bidirectionnel)', () => {
    assert.match(
      raw,
      /forbidden membership: expiry_identity_owner member of/,
    )
    assert.match(
      raw,
      /forbidden membership: role\(s\) member of expiry_identity_owner/,
    )
    assert.match(
      raw,
      /forbidden membership between expiry_identity_owner and %/,
    )
    for (const name of [
      'expiry_runtime',
      'expiry_app',
      'expiry_audit_owner',
      'expiry_cleanup_owner',
      'expiry_parapharma_owner',
      'expiry_dashboard_owner',
    ]) {
      assert.match(raw, new RegExp(`'${name}'`))
    }
  })

  it('refuse appartenance neon_superuser (direct/indirect)', () => {
    assert.match(
      raw,
      /pg_has_role\(\s*'expiry_identity_owner'::regrole,\s*'neon_superuser'::regrole,\s*'MEMBER'\s*\)/,
    )
    assert.match(
      raw,
      /expiry_identity_owner must not be member of neon_superuser/,
    )
    assert.match(raw, /F09-M016 post: expiry_identity_owner is member of neon_superuser/)
  })

  it('postconditions : attributs + membership opérationnel + catalogues', () => {
    assert.match(raw, /\$m016_post\$/)
    assert.match(raw, /F09-M016 post: role expiry_identity_owner missing/)
    assert.match(
      raw,
      /lacks operational SET \(INHERIT FALSE, ADMIN FALSE\) on expiry_identity_owner/,
    )
    assert.match(
      raw,
      /forbidden membership row\(s\) involving expiry_identity_owner/,
    )
  })

  it('absence de privilèges métier et d’EXECUTE append dans ce lot', () => {
    assert.doesNotMatch(
      raw,
      /GRANT\s+(SELECT|INSERT|UPDATE|DELETE|ALL)\b[\s\S]{0,80}ON\s+(TABLE\s+)?public\.(users|pharmacies|scans)/i,
    )
    assert.doesNotMatch(
      raw,
      /GRANT\s+EXECUTE\s+ON\s+FUNCTION[\s\S]{0,120}security_audit_log_append/i,
    )
    assert.doesNotMatch(
      raw,
      /GRANT\s+EXECUTE[\s\S]{0,80}TO\s+expiry_identity_owner/i,
    )
    assert.match(
      raw,
      /expiry_identity_owner already has explicit EXECUTE on security_audit_log_append; defer to later lot/,
    )
    assert.match(
      raw,
      /unexpected explicit privilege\(s\) on public\.%/,
    )
    assert.match(raw, /aclexplode/)
    assert.match(
      raw,
      /ne pas utiliser has_table_privilege : héritage Neon/i,
    )
  })

  it('n’introduit aucune fonction métier ni ALTER POLICY / OWNER table', () => {
    assert.doesNotMatch(raw, /CREATE\s+(OR\s+REPLACE\s+)?FUNCTION\b/i)
    assert.doesNotMatch(raw, /team_member_/i)
    assert.doesNotMatch(raw, /pharmacy_set_status/i)
    assert.doesNotMatch(raw, /password_reset_/i)
    assert.doesNotMatch(raw, /admin_dashboard_snapshot/i)
    assert.doesNotMatch(raw, /ALTER\s+TABLE\b/i)
    assert.doesNotMatch(raw, /CREATE\s+POLICY\b/i)
    assert.doesNotMatch(raw, /OWNER\s+TO\b/i)
  })

  it('absence de secret / PASSWORD / GRANT CREATE schema public', () => {
    assert.doesNotMatch(raw, /\bWITH\s+PASSWORD\b/i)
    assert.doesNotMatch(raw, /\bPASSWORD\s+'/i)
    assert.doesNotMatch(raw, /GRANT\s+CREATE\s+ON\s+SCHEMA\s+public/i)
  })

  it('COMMENT ON ROLE documente le périmètre M016', () => {
    assert.match(
      raw,
      /COMMENT ON ROLE expiry_identity_owner IS[\s\S]*no table grants in M016/,
    )
  })

  it('ordre des phases : guard → prereq → create → mem → forbid → nsu → post', () => {
    const order = [
      '$m016_guard$',
      '$m016_prereq$',
      '$m016_identity$',
      '$m016_mem$',
      '$m016_forbid$',
      '$m016_nsu$',
      '$m016_post$',
    ]
    let prev = -1
    for (const tag of order) {
      const idx = raw.indexOf(tag)
      assert.ok(idx > prev, `ordre attendu pour ${tag}`)
      prev = idx
    }
  })
})
