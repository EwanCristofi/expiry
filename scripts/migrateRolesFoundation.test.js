/**
 * Tests du runner migrateRolesFoundation (sans connexion Neon).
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
  runRolesFoundationMigration,
  splitSqlStatements,
} from './migrateRolesFoundation.js'

describe('migrateRolesFoundation — garde-fous runner', () => {
  it('exige DATABASE_URL', () => {
    assert.throws(() => requireDatabaseUrl({}), /DATABASE_URL manquante/)
    assert.throws(
      () => requireDatabaseUrl({ VITE_DATABASE_URL: 'postgresql://u:p@h/db' }),
      /DATABASE_URL manquante/,
    )
  })

  it('exige CONFIRM=ROLES_FOUNDATION (absent ou incorrect)', () => {
    assert.throws(
      () => requireMigrationConfirm({}),
      /Confirmation refusée/,
    )
    assert.throws(
      () => requireMigrationConfirm({ CONFIRM: 'YES' }),
      /Confirmation refusée/,
    )
    assert.throws(
      () => requireMigrationConfirm({ CONFIRM: 'SECURITY_AUDIT_LOGS' }),
      /Confirmation refusée/,
    )
    assert.doesNotThrow(() =>
      requireMigrationConfirm({ CONFIRM: CONFIRM_VALUE }),
    )
    assert.equal(CONFIRM_VALUE, 'ROLES_FOUNDATION')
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
    let queried = false
    await assert.rejects(
      () =>
        runRolesFoundationMigration({
          env: {
            DATABASE_URL:
              'postgresql://u:p@ep-x.eu-central-1.aws.neon.tech/neondb',
          },
          createClient: () => ({
            query: () => {
              queried = true
            },
            transaction: async () => {
              queried = true
            },
          }),
          log: () => {},
          error: () => {},
        }),
      /Confirmation refusée/,
    )
    assert.equal(queried, false)
  })

  it('exécute avec CONFIRM (client mock)', async () => {
    /** @type {string[]} */
    const executed = []
    const result = await runRolesFoundationMigration({
      env: {
        DATABASE_URL:
          'postgresql://u:p@ep-x.eu-central-1.aws.neon.tech/neondb',
        CONFIRM: CONFIRM_VALUE,
      },
      createClient: () => ({
        query: (s) => s,
        transaction: async (queries) => {
          for (const q of queries) executed.push(String(q))
        },
      }),
      readSqlFile: () =>
        "DO $x$ BEGIN RAISE NOTICE 'ok'; END $x$;\nCOMMENT ON ROLE expiry_runtime IS 'x';",
      log: () => {},
      error: () => {},
    })
    assert.equal(result.ok, true)
    assert.equal(result.statementCount, 2)
    assert.equal(executed.length, 2)
  })

  it('échec transaction : CliSafeError sans fuite sentinelle', async () => {
    const cause = new Error(
      "CREATE ROLE fail postgresql://user:PASSWORD@host/db DATABASE_URL=secret Bearer tok_live_xxx",
    )
    cause.name = 'NeonDbError'
    cause.code = '42501'

    await assert.rejects(
      () =>
        runRolesFoundationMigration({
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
          script: 'migrateRolesFoundation',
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

describe('migrateRolesFoundation — contrat SQL 014 (texte)', () => {
  const raw = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')

  it('découpe le fichier 014 en instructions (dollar-quotes)', () => {
    const stmts = splitSqlStatements(raw)
    assert.ok(stmts.length >= 8)
    assert.ok(stmts.some((s) => /\$guard\$/i.test(s)))
    assert.ok(stmts.some((s) => /\$app\$/i.test(s)))
    assert.ok(stmts.some((s) => /\$nsu\$/i.test(s)))
  })

  it('exige PostgreSQL >= 16', () => {
    assert.match(raw, /server_version_num/)
    assert.match(raw, /160000/)
    assert.match(raw, /requires PostgreSQL 16\+/)
  })

  it('exige current_user = session_user', () => {
    assert.match(
      raw,
      /current_user IS DISTINCT FROM session_user/,
    )
    assert.match(raw, /refuse SET ROLE before role foundation/)
  })

  it('probe CREATE ROLE temporaire unique puis DROP', () => {
    assert.match(raw, /expiry_m014_probe_/)
    assert.match(raw, /CREATE ROLE %I NOLOGIN/)
    assert.match(raw, /DROP ROLE %I/)
    assert.match(raw, /cannot CREATE ROLE/)
    assert.match(raw, /CREATEROLE capability probe failed/)
    assert.doesNotMatch(
      raw,
      /pg_has_role\s*\(\s*current_user\s*,\s*'neon_superuser'\s*,\s*'MEMBER'\s*\)\s*[\s\S]*?CREATE ROLE expiry_runtime/i,
    )
  })

  it('ne traite pas neon_superuser MEMBER comme preuve CREATEROLE', () => {
    assert.match(
      raw,
      /Ne repose PAS sur une appartenance à neon_superuser/i,
    )
    assert.doesNotMatch(
      raw,
      /IF NOT pg_catalog\.pg_has_role\(\s*current_user\s*,\s*'neon_superuser'/i,
    )
  })

  it('expiry_app absent → exception (pas de création)', () => {
    assert.match(
      raw,
      /role expiry_app is missing; sql\/001_multi_tenant\.sql is a hard prerequisite/,
    )
    assert.doesNotMatch(
      raw,
      /CREATE ROLE expiry_app\b/,
    )
  })

  it('attributs incorrects de expiry_app → exception (pas d’ALTER silencieux)', () => {
    assert.match(
      raw,
      /role expiry_app exists with unexpected attributes/,
    )
    assert.match(raw, /refusing silent ALTER ROLE/)
    assert.doesNotMatch(raw, /ALTER ROLE expiry_app\b/)
  })

  it('ADMIN OPTION requis sur expiry_app avant GRANT à expiry_runtime', () => {
    assert.match(raw, /lacks ADMIN OPTION on expiry_app/)
    assert.match(raw, /m\.admin_option IS TRUE/)
    assert.match(
      raw,
      /Historical M001 membership \(SET only\) is insufficient/,
    )
    const adminIdx = raw.indexOf('lacks ADMIN OPTION on expiry_app')
    const grantIdx = raw.indexOf(
      'GRANT expiry_app TO expiry_runtime WITH INHERIT FALSE, SET TRUE, ADMIN FALSE',
    )
    assert.ok(adminIdx > 0)
    assert.ok(grantIdx > adminIdx)
  })

  it('crée les cinq rôles avec attributs exacts', () => {
    assert.match(
      raw,
      /CREATE ROLE expiry_runtime\s+LOGIN\s+NOINHERIT\s+NOSUPERUSER\s+NOBYPASSRLS\s+NOCREATEDB\s+NOCREATEROLE/,
    )
    for (const name of [
      'expiry_audit_owner',
      'expiry_cleanup_owner',
      'expiry_parapharma_owner',
      'expiry_dashboard_owner',
    ]) {
      assert.match(
        raw,
        new RegExp(
          `CREATE ROLE %I NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE[\\s\\S]*?${name}|'${name}'[\\s\\S]*?CREATE ROLE %I NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`,
        ),
      )
      assert.match(raw, new RegExp(`'${name}'`))
    }
    assert.match(
      raw,
      /role expiry_runtime exists with unexpected attributes/,
    )
    assert.match(raw, /refusing silent repair/)
  })

  it('membership runtime : opérationnel exact / options incorrectes (fail)', () => {
    assert.match(
      raw,
      /membership expiry_runtime ∈ expiry_app exists with non-target INHERIT\/SET\/ADMIN; refusing silent GRANT repair/,
    )
    assert.match(
      raw,
      /GRANT expiry_app TO expiry_runtime WITH INHERIT FALSE, SET TRUE, ADMIN FALSE/,
    )
  })

  function memOwnersBlock() {
    const start = raw.indexOf('-- 5) Memberships opérationnels')
    const end = raw.indexOf('$mem_owners$;') + '$mem_owners$;'.length
    assert.ok(start >= 0 && end > start)
    return raw.slice(start, end)
  }

  it('owners : membership opérationnel exact reconnu (SET TRUE/INHERIT FALSE/ADMIN FALSE)', () => {
    const block = memOwnersBlock()
    assert.match(
      block,
      /m\.set_option IS TRUE\s+AND m\.inherit_option IS FALSE\s+AND m\.admin_option IS FALSE/,
    )
    assert.match(block, /INTO has_operational/)
    assert.match(
      block,
      /IF NOT has_operational THEN[\s\S]*GRANT %I TO %I WITH INHERIT FALSE, SET TRUE, ADMIN FALSE/,
    )
  })

  it('owners : bootstrap exact reconnu et accepté (SET FALSE/INHERIT FALSE/ADMIN TRUE)', () => {
    const block = memOwnersBlock()
    assert.match(
      block,
      /m\.set_option IS FALSE\s+AND m\.inherit_option IS FALSE\s+AND m\.admin_option IS TRUE/,
    )
    assert.match(block, /bootstrap exact/i)
    assert.doesNotMatch(block, /REVOKE\s+%I\s+FROM/i)
    assert.doesNotMatch(raw, /REVOKE\s+expiry_audit_owner\s+FROM/i)
  })

  it('owners : bootstrap seul → ajout du membership opérationnel (contrat texte)', () => {
    const block = memOwnersBlock()
    assert.match(
      block,
      /uniquement bootstrap[\s\S]*ajouter|Bootstrap accepté mais insuffisant seul/i,
    )
    assert.match(
      block,
      /IF NOT has_operational THEN[\s\S]*GRANT %I TO %I WITH INHERIT FALSE, SET TRUE, ADMIN FALSE/,
    )
  })

  it('owners : refuse ADMIN TRUE + SET TRUE (hors A/B)', () => {
    const block = memOwnersBlock()
    assert.match(block, /INTO has_disallowed/)
    assert.match(
      block,
      /outside allowed \(operational SET TRUE\/INHERIT FALSE\/ADMIN FALSE or bootstrap SET FALSE\/INHERIT FALSE\/ADMIN TRUE\)/,
    )
    // ADMIN TRUE n'est autorisé que combiné à SET FALSE (bootstrap), pas à SET TRUE.
    assert.match(
      block,
      /\(m\.set_option IS FALSE\s+AND m\.inherit_option IS FALSE\s+AND m\.admin_option IS TRUE\)/,
    )
  })

  it('owners : refuse INHERIT TRUE et SET FALSE non-bootstrap (contrat texte)', () => {
    const block = memOwnersBlock()
    // Seules A et B passent le filtre NOT (A OR B) ; INHERIT TRUE ou SET FALSE/ADMIN FALSE sont hors A/B.
    assert.match(block, /has_disallowed/)
    assert.match(block, /refusing silent repair of incorrect membership rows/)
  })

  it('owners : toute ligne incorrecte parmi plusieurs refuse ; pas de GRANT correctif', () => {
    const block = memOwnersBlock()
    assert.match(block, /aucune n'est ignorée|Toute ligne hors/i)
    // has_disallowed est évalué AVANT tout GRANT
    const disallowedIdx = block.indexOf('INTO has_disallowed')
    const raiseIdx = block.indexOf('IF has_disallowed THEN')
    const grantIdx = block.indexOf('IF NOT has_operational THEN')
    assert.ok(disallowedIdx > 0)
    assert.ok(raiseIdx > disallowedIdx)
    assert.ok(grantIdx > raiseIdx)
    assert.match(
      block,
      /IF has_disallowed THEN[\s\S]*RAISE EXCEPTION[\s\S]*IF NOT has_operational THEN/,
    )
    // Pas d'instruction correctrice exécutable (les commentaires peuvent mentionner REVOKE/ALTER).
    assert.doesNotMatch(block, /^\s*ALTER\s+ROLE\b/im)
    assert.doesNotMatch(block, /^\s*REVOKE\b/im)
    assert.doesNotMatch(block, /EXECUTE format\(\s*'REVOKE/i)
    assert.doesNotMatch(block, /EXECUTE format\(\s*'ALTER/i)
    assert.match(
      block,
      /Toute autre combinaison → EXCEPTION \(pas de GRANT\/REVOKE\/ALTER correctif\)/,
    )
  })

  it('refuse memberships interdits vers rôles propriétaires', () => {
    assert.match(
      raw,
      /forbidden membership: expiry_runtime member of an owner role/,
    )
    assert.match(
      raw,
      /forbidden membership: expiry_app member of an owner role/,
    )
    assert.match(
      raw,
      /forbidden membership between owner roles/,
    )
  })

  it('refuse appartenance directe ou indirecte à neon_superuser', () => {
    assert.match(
      raw,
      /pg_has_role\(r\.oid, 'neon_superuser'::regrole, 'MEMBER'\)/,
    )
    assert.match(
      raw,
      /must not be member of neon_superuser \(direct or indirect\)/,
    )
    for (const name of [
      'expiry_runtime',
      'expiry_app',
      'expiry_audit_owner',
      'expiry_cleanup_owner',
      'expiry_parapharma_owner',
      'expiry_dashboard_owner',
    ]) {
      assert.match(raw, new RegExp(`\\('${name}'\\)`))
    }
  })

  it('absence de mot de passe et de GRANT CREATE ON SCHEMA public', () => {
    // Contrat anti-secret : aucune clause SQL PASSWORD / WITH PASSWORD.
    assert.doesNotMatch(raw, /\bWITH\s+PASSWORD\b/i)
    assert.doesNotMatch(raw, /\bPASSWORD\s+'/i)
    assert.doesNotMatch(raw, /\bPASSWORD\s+"/i)
    assert.doesNotMatch(raw, /GRANT\s+CREATE\s+ON\s+SCHEMA\s+public/i)
    assert.match(raw, /Aucun secret d'auth/i)
  })
})
