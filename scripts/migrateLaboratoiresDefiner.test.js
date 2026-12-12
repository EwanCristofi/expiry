/**
 * Tests du runner migrateLaboratoiresDefiner (M028) — sans connexion Neon.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import fs from 'node:fs'
import { CliSafeError, formatCliFailure } from './cliSafeError.js'
import {
  ALLOWED_CLONE_DATABASE,
  ALLOWED_CLONE_HOSTNAME,
  CONFIRM_VALUE,
  DEFAULT_SQL_FILE,
  FORBIDDEN_PRODUCTION_HOSTNAME,
  REQUIRED_DATABASE_URL_ENV,
  assertAllowedCloneTarget,
  extractFunctionSql,
  parseDatabaseTarget,
  requireDatabaseUrlClone,
  requireMigrationConfirm,
  runLaboratoiresDefinerMigration,
  splitSqlStatements,
} from './migrateLaboratoiresDefiner.js'

const CLONE_URL = `postgresql://u:secret@${ALLOWED_CLONE_HOSTNAME}/${ALLOWED_CLONE_DATABASE}`
const PRODUCTION_URL = `postgresql://u:secret@${FORBIDDEN_PRODUCTION_HOSTNAME}/${ALLOWED_CLONE_DATABASE}`

describe('migrateLaboratoiresDefiner — garde-fous runner (CLONE test_labo)', () => {
  it('exige DATABASE_URL_CLONE', () => {
    assert.throws(
      () => requireDatabaseUrlClone({}),
      /DATABASE_URL_CLONE manquante/,
    )
    assert.equal(REQUIRED_DATABASE_URL_ENV, 'DATABASE_URL_CLONE')
  })

  it('refuse DATABASE_URL seule même Production-valide (aucune lecture fallback)', async () => {
    let clientBuilt = false
    await assert.rejects(
      () =>
        runLaboratoiresDefinerMigration({
          env: { DATABASE_URL: PRODUCTION_URL, CONFIRM: CONFIRM_VALUE },
          createClient: () => {
            clientBuilt = true
            return { query: () => {}, transaction: async () => {} }
          },
          log: () => {},
        }),
      (err) =>
        err instanceof CliSafeError &&
        err.code === 'MISSING_DATABASE_URL_CLONE',
    )
    assert.equal(clientBuilt, false)
  })

  it('exige CONFIRM=LABORATOIRES_DEFINER', () => {
    assert.throws(() => requireMigrationConfirm({}), /Confirmation refusée/)
    assert.throws(
      () => requireMigrationConfirm({ CONFIRM: 'LABORATOIRES_OWNER' }),
      /Confirmation refusée/,
    )
    assert.doesNotThrow(() =>
      requireMigrationConfirm({ CONFIRM: CONFIRM_VALUE }),
    )
    assert.equal(CONFIRM_VALUE, 'LABORATOIRES_DEFINER')
  })

  it('parse la cible clone sans secrets', () => {
    const target = parseDatabaseTarget(CLONE_URL)
    assert.equal(target.hostname, ALLOWED_CLONE_HOSTNAME)
    assert.equal(target.database, ALLOWED_CLONE_DATABASE)
    assert.doesNotMatch(JSON.stringify(target), /secret/)
    assertAllowedCloneTarget(target)
  })

  it('clone exact + confirmation → accepté (client mock, une transaction)', async () => {
    /** @type {unknown[][]} */
    const transactions = []
    const logs = []
    const result = await runLaboratoiresDefinerMigration({
      env: { DATABASE_URL_CLONE: CLONE_URL, CONFIRM: CONFIRM_VALUE },
      createClient: () => ({
        query: (s) => ({ __stmt: String(s) }),
        transaction: async (queries) => {
          transactions.push(queries)
        },
      }),
      readSqlFile: () => 'SELECT 1;\nSELECT 2;',
      log: (...args) => {
        logs.push(args.map(String).join(' '))
      },
    })
    assert.equal(result.ok, true)
    assert.equal(result.statementCount, 2)
    assert.equal(transactions.length, 1)
    assert.equal(result.target.hostname, ALLOWED_CLONE_HOSTNAME)
    assert.equal(result.target.database, ALLOWED_CLONE_DATABASE)
    assert.ok(logs.some((l) => /CLONE test_labo/.test(l)))
    assert.ok(!logs.some((l) => /secret|PASSWORD|postgresql:\/\//i.test(l)))
  })

  it('refuse hostname Production (aucune connexion SQL)', async () => {
    let clientBuilt = false
    let transactions = 0
    await assert.rejects(
      () =>
        runLaboratoiresDefinerMigration({
          env: { DATABASE_URL_CLONE: PRODUCTION_URL, CONFIRM: CONFIRM_VALUE },
          createClient: () => {
            clientBuilt = true
            return {
              query: () => {},
              transaction: async () => {
                transactions += 1
              },
            }
          },
          log: () => {},
        }),
      (err) =>
        err instanceof CliSafeError &&
        err.code === 'TARGET_NOT_ALLOWED' &&
        /Production interdit/.test(err.message),
    )
    assert.equal(clientBuilt, false)
    assert.equal(transactions, 0)
  })

  it('refuse host différent (aucune connexion SQL / transaction)', async () => {
    let clientBuilt = false
    let transactions = 0
    const badUrl = `postgresql://u:secret@ep-other-host.eu-central-1.aws.neon.tech/${ALLOWED_CLONE_DATABASE}`
    await assert.rejects(
      () =>
        runLaboratoiresDefinerMigration({
          env: { DATABASE_URL_CLONE: badUrl, CONFIRM: CONFIRM_VALUE },
          createClient: () => {
            clientBuilt = true
            return {
              query: () => {},
              transaction: async () => {
                transactions += 1
              },
            }
          },
          log: () => {},
        }),
      (err) =>
        err instanceof CliSafeError &&
        err.code === 'TARGET_NOT_ALLOWED' &&
        /Cible refusée/.test(err.message),
    )
    assert.equal(clientBuilt, false)
    assert.equal(transactions, 0)
  })

  it('refuse database différente de neondb (aucune connexion SQL)', async () => {
    let clientBuilt = false
    const badUrl = `postgresql://u:secret@${ALLOWED_CLONE_HOSTNAME}/otherdb`
    await assert.rejects(
      () =>
        runLaboratoiresDefinerMigration({
          env: { DATABASE_URL_CLONE: badUrl, CONFIRM: CONFIRM_VALUE },
          createClient: () => {
            clientBuilt = true
            return { query: () => {}, transaction: async () => {} }
          },
          log: () => {},
        }),
      (err) =>
        err instanceof CliSafeError && err.code === 'TARGET_NOT_ALLOWED',
    )
    assert.equal(clientBuilt, false)
  })

  it('refuse URL malformée (aucune connexion SQL)', async () => {
    let clientBuilt = false
    await assert.rejects(
      () =>
        runLaboratoiresDefinerMigration({
          env: { DATABASE_URL_CLONE: 'not-a-url', CONFIRM: CONFIRM_VALUE },
          createClient: () => {
            clientBuilt = true
            return { query: () => {}, transaction: async () => {} }
          },
          log: () => {},
        }),
      (err) =>
        err instanceof CliSafeError && err.code === 'INVALID_DATABASE_URL',
    )
    assert.equal(clientBuilt, false)
  })

  it('refuse sans confirmation', async () => {
    let clientBuilt = false
    await assert.rejects(
      () =>
        runLaboratoiresDefinerMigration({
          env: { DATABASE_URL_CLONE: CLONE_URL },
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
    const result = await runLaboratoiresDefinerMigration({
      env: { DATABASE_URL_CLONE: CLONE_URL, CONFIRM: CONFIRM_VALUE },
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
        runLaboratoiresDefinerMigration({
          env: { DATABASE_URL_CLONE: CLONE_URL, CONFIRM: CONFIRM_VALUE },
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
          script: 'migrateLaboratoiresDefiner',
          err,
        })
        assert.doesNotMatch(out, /PASSWORD/)
        return true
      },
    )
  })
})

describe('migrateLaboratoiresDefiner — contrat SQL 028 (texte)', () => {
  const raw = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')
  const listSql = extractFunctionSql(raw, 'admin_laboratoires_list')
  const getSql = extractFunctionSql(raw, 'admin_laboratoire_get')
  const createSql = extractFunctionSql(raw, 'admin_laboratoire_create')
  const aliasSql = extractFunctionSql(raw, 'admin_laboratoire_alias_create')

  it('pointe DEFAULT_SQL_FILE vers sql/028_laboratoires_definer.sql', () => {
    assert.match(DEFAULT_SQL_FILE, /sql[/\\]028_laboratoires_definer\.sql$/)
    assert.equal(fs.existsSync(DEFAULT_SQL_FILE), true)
  })

  it('découpe le fichier 028 (dollar-quotes)', () => {
    const stmts = splitSqlStatements(raw)
    assert.ok(stmts.length >= 5)
    assert.ok(stmts.some((s) => /\$m028_guard\$/i.test(s)))
    assert.ok(stmts.some((s) => /\$m028_post\$/i.test(s)))
    assert.ok(listSql && getSql && createSql && aliasSql)
  })

  it('créée sous SET LOCAL ROLE expiry_laboratoires_owner', () => {
    assert.match(raw, /SET LOCAL ROLE expiry_laboratoires_owner/)
    assert.match(raw, /RESET ROLE/)
    assert.match(raw, /GRANT CREATE ON SCHEMA public TO expiry_laboratoires_owner/)
    assert.match(
      raw,
      /REVOKE CREATE ON SCHEMA public FROM expiry_laboratoires_owner/,
    )
  })

  it('signatures, DEFINER, search_path, volatilité', () => {
    assert.match(
      listSql,
      /CREATE FUNCTION public\.admin_laboratoires_list\(\s*p_q text,\s*p_limit integer,\s*p_offset integer\s*\)\s*RETURNS jsonb/,
    )
    assert.match(listSql, /SECURITY DEFINER/)
    assert.match(listSql, /\bSTABLE\b/)
    assert.match(listSql, /SET search_path = pg_catalog/)

    assert.match(
      getSql,
      /CREATE FUNCTION public\.admin_laboratoire_get\(\s*p_id uuid\s*\)\s*RETURNS jsonb/,
    )
    assert.match(getSql, /\bSTABLE\b/)

    assert.match(
      createSql,
      /CREATE FUNCTION public\.admin_laboratoire_create\(\s*p_nom_canonique text\s*\)\s*RETURNS jsonb/,
    )
    assert.match(createSql, /\bVOLATILE\b/)

    assert.match(
      aliasSql,
      /CREATE FUNCTION public\.admin_laboratoire_alias_create\(\s*p_laboratoire_id uuid,\s*p_alias text\s*\)\s*RETURNS jsonb/,
    )
    assert.match(aliasSql, /\bVOLATILE\b/)
    assert.match(aliasSql, /'manuel'/)
  })

  it('conflits encapsulés (ok false + codes métier)', () => {
    assert.match(createSql, /LABORATOIRE_NOM_CONFLICT/)
    assert.match(createSql, /laboratoires_ref_nom_normalise_key/)
    assert.match(createSql, /'ok', false/)
    assert.match(aliasSql, /LABORATOIRE_ALIAS_CONFLICT/)
    assert.match(aliasSql, /laboratoires_aliases_alias_normalise_key/)
    assert.match(aliasSql, /existing_alias/)
  })

  it('FK 23503 laboratoire_id → P0404 ; autres FK re-raise', () => {
    assert.match(aliasSql, /WHEN foreign_key_violation THEN/)
    assert.match(
      aliasSql,
      /laboratoires_aliases_laboratoire_id_fkey/,
    )
    assert.match(
      aliasSql,
      /v_constraint IS DISTINCT FROM 'laboratoires_aliases_laboratoire_id_fkey'/,
    )
    // Après filtre FK exacte → not_found métier
    assert.match(aliasSql, /ERRCODE = 'P0404'/)
    assert.match(aliasSql, /expiry:not_found/)
    // Re-raise explicite si contrainte FK inattendue
    assert.match(
      aliasSql,
      /WHEN foreign_key_violation THEN[\s\S]*IF v_constraint IS DISTINCT FROM[\s\S]*RAISE;/,
    )
  })

  it('SQLSTATE métier not_found / bad_param', () => {
    assert.match(getSql, /ERRCODE = 'P0404'/)
    assert.match(getSql, /expiry:not_found/)
    assert.match(listSql, /expiry:offset_too_large|expiry:bad_param/)
    assert.match(createSql, /ERRCODE = '22023'/)
    assert.match(aliasSql, /ERRCODE = 'P0404'/)
  })

  it('REVOKE PUBLIC + GRANT EXECUTE runtime uniquement (pas expiry_app)', () => {
    assert.match(
      raw,
      /REVOKE ALL ON FUNCTION public\.admin_laboratoires_list\(text, integer, integer\) FROM PUBLIC/,
    )
    assert.match(
      raw,
      /GRANT EXECUTE ON FUNCTION public\.admin_laboratoires_list\(text, integer, integer\) TO expiry_runtime/,
    )
    assert.match(
      raw,
      /GRANT EXECUTE ON FUNCTION public\.admin_laboratoire_get\(uuid\) TO expiry_runtime/,
    )
    assert.match(
      raw,
      /GRANT EXECUTE ON FUNCTION public\.admin_laboratoire_create\(text\) TO expiry_runtime/,
    )
    assert.match(
      raw,
      /GRANT EXECUTE ON FUNCTION public\.admin_laboratoire_alias_create\(uuid, text\) TO expiry_runtime/,
    )
    assert.doesNotMatch(
      raw,
      /GRANT EXECUTE[\s\S]*TO expiry_app/,
    )
  })

  it('post : owner DEFINER, search_path, pas CREATE résiduel, pas privilege table runtime', () => {
    const post = raw.slice(raw.indexOf('$m028_post$'))
    assert.match(post, /expected expiry_laboratoires_owner/)
    assert.match(post, /is not SECURITY DEFINER/)
    assert.match(post, /search_path=pg_catalog/)
    assert.match(post, /still has CREATE on schema public/)
    assert.match(post, /expiry_runtime\/expiry_app have table privilege/)
    assert.match(post, /expiry_runtime lacks USAGE on schema public/)
  })

  it('objets public. qualifiés ; pas de tables de liaison', () => {
    assert.match(listSql, /FROM public\.laboratoires_ref/)
    assert.match(getSql, /FROM public\.laboratoires_aliases/)
    assert.doesNotMatch(listSql, /laboratoires_medicaments/)
    assert.doesNotMatch(getSql, /laboratoires_parapharma/)
    assert.doesNotMatch(createSql, /laboratoires_medicaments/)
    assert.doesNotMatch(aliasSql, /laboratoires_parapharma/)
  })
})
