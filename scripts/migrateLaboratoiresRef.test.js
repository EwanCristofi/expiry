/**
 * Tests du runner migrateLaboratoiresRef (M026) —
 * sans connexion Neon. Ne lit jamais une DATABASE_URL réelle.
 *
 * Limite documentée : aucun PostgreSQL local disponible sur cette machine
 * (psql / pg_isready absents). Les contraintes SQL, ON DELETE, privilèges
 * effectifs et le rollback transactionnel ne sont donc pas exécutés contre
 * une base réelle ici ; le contrat SQL est vérifié par analyse du fichier
 * et les post-conditions runtime échoueront en Production en cas d’écart.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import fs from 'node:fs'
import { CliSafeError, formatCliFailure } from './cliSafeError.js'
import {
  ALLOWED_PRODUCTION_DATABASE,
  ALLOWED_PRODUCTION_HOSTNAME,
  CONFIRM_VALUE,
  DEFAULT_SQL_FILE,
  assertAllowedProductionTarget,
  parseDatabaseTarget,
  requireDatabaseUrl,
  requireMigrationConfirm,
  runLaboratoiresRefMigration,
  splitSqlStatements,
} from './migrateLaboratoiresRef.js'

const STAGING_HOSTNAME =
  'ep-winter-unit-b9z0h1g3-pooler.c-7.eu-central-1.aws.neon.tech'
const PRODUCTION_URL = `postgresql://u:p@${ALLOWED_PRODUCTION_HOSTNAME}/${ALLOWED_PRODUCTION_DATABASE}`

describe('migrateLaboratoiresRef — garde-fous runner', () => {
  it('exige DATABASE_URL', () => {
    assert.throws(() => requireDatabaseUrl({}), /DATABASE_URL manquante/)
    assert.throws(
      () => requireDatabaseUrl({ DATABASE_URL: '   ' }),
      /DATABASE_URL manquante/,
    )
  })

  it('exige CONFIRM=LABORATOIRES_REF exact', () => {
    assert.throws(() => requireMigrationConfirm({}), /Confirmation refusée/)
    assert.throws(
      () => requireMigrationConfirm({ CONFIRM: 'YES' }),
      /Confirmation refusée/,
    )
    assert.throws(
      () => requireMigrationConfirm({ CONFIRM: 'WRONG' }),
      (err) =>
        err instanceof CliSafeError && err.code === 'CONFIRM_REQUIRED',
    )
    assert.throws(
      () => requireMigrationConfirm({ CONFIRM: 'laboratoires_ref' }),
      /Confirmation refusée/,
    )
    assert.doesNotThrow(() =>
      requireMigrationConfirm({ CONFIRM: CONFIRM_VALUE }),
    )
    assert.equal(CONFIRM_VALUE, 'LABORATOIRES_REF')
  })

  it('parse la cible sans secrets', () => {
    const target = parseDatabaseTarget(
      `postgresql://u:secret@${ALLOWED_PRODUCTION_HOSTNAME}/${ALLOWED_PRODUCTION_DATABASE}?sslmode=require`,
    )
    assert.equal(target.hostname, ALLOWED_PRODUCTION_HOSTNAME)
    assert.equal(target.database, ALLOWED_PRODUCTION_DATABASE)
    assert.doesNotMatch(JSON.stringify(target), /secret/)
  })

  it('refuse URL malformée', () => {
    assert.throws(
      () => parseDatabaseTarget('not-a-url'),
      (err) =>
        err instanceof CliSafeError && err.code === 'INVALID_DATABASE_URL',
    )
    assert.throws(
      () => parseDatabaseTarget('https://example.com/neondb'),
      (err) =>
        err instanceof CliSafeError && err.code === 'INVALID_DATABASE_URL',
    )
    assert.throws(
      () => parseDatabaseTarget('postgresql://u:p@/neondb'),
      (err) =>
        err instanceof CliSafeError && err.code === 'INVALID_DATABASE_URL',
    )
  })

  it('cible Production exacte acceptée (hôte + base)', () => {
    assert.doesNotThrow(() =>
      assertAllowedProductionTarget({
        hostname: ALLOWED_PRODUCTION_HOSTNAME,
        database: ALLOWED_PRODUCTION_DATABASE,
      }),
    )
    assert.equal(
      ALLOWED_PRODUCTION_HOSTNAME,
      'ep-crimson-unit-b9zox3wx-pooler.c-7.eu-central-1.aws.neon.tech',
    )
    assert.equal(ALLOWED_PRODUCTION_DATABASE, 'neondb')
  })

  it('hôte staging refusé', () => {
    assert.throws(
      () =>
        assertAllowedProductionTarget({
          hostname: STAGING_HOSTNAME,
          database: 'neondb',
        }),
      (err) => {
        assert.ok(err instanceof CliSafeError)
        assert.equal(err.code, 'TARGET_NOT_ALLOWED')
        assert.match(err.message, /n’est pas le Neon Production autorisé/)
        assert.match(err.message, new RegExp(`host=${STAGING_HOSTNAME}`))
        assert.match(err.message, /database=neondb/)
        assert.doesNotMatch(err.message, /postgresql:\/\//)
        return true
      },
    )
  })

  it('hôte proche mais différent refusé', () => {
    assert.throws(
      () =>
        assertAllowedProductionTarget({
          hostname:
            'ep-crimson-unit-b9zox3wx-pooler.c-7.eu-central-1.aws.neon.tech.evil',
          database: 'neondb',
        }),
      (err) => err instanceof CliSafeError && err.code === 'TARGET_NOT_ALLOWED',
    )
    assert.throws(
      () =>
        assertAllowedProductionTarget({
          hostname:
            'ep-crimson-unit-b9zox3wy-pooler.c-7.eu-central-1.aws.neon.tech',
          database: 'neondb',
        }),
      (err) => err instanceof CliSafeError && err.code === 'TARGET_NOT_ALLOWED',
    )
  })

  it('sous-domaine malveillant refusé', () => {
    assert.throws(
      () =>
        assertAllowedProductionTarget({
          hostname: `evil.${ALLOWED_PRODUCTION_HOSTNAME}`,
          database: 'neondb',
        }),
      (err) => err instanceof CliSafeError && err.code === 'TARGET_NOT_ALLOWED',
    )
  })

  it('suffixe frauduleux refusé', () => {
    assert.throws(
      () =>
        assertAllowedProductionTarget({
          hostname: `${ALLOWED_PRODUCTION_HOSTNAME}.extra`,
          database: 'neondb',
        }),
      (err) => err instanceof CliSafeError && err.code === 'TARGET_NOT_ALLOWED',
    )
  })

  it('mauvaise base refusée (hôte Production exact)', () => {
    assert.throws(
      () =>
        assertAllowedProductionTarget({
          hostname: ALLOWED_PRODUCTION_HOSTNAME,
          database: 'otherdb',
        }),
      (err) => {
        assert.ok(err instanceof CliSafeError)
        assert.equal(err.code, 'TARGET_NOT_ALLOWED')
        assert.match(err.message, /database=otherdb/)
        assert.match(
          err.message,
          new RegExp(`host=${ALLOWED_PRODUCTION_HOSTNAME}`),
        )
        return true
      },
    )
  })

  it('cible refusée : createClient jamais appelé', async () => {
    let clientBuilt = false
    let queryCalled = false
    let transactionCalled = false
    await assert.rejects(
      () =>
        runLaboratoiresRefMigration({
          env: {
            DATABASE_URL: `postgresql://u:secret@${STAGING_HOSTNAME}/neondb`,
            CONFIRM: CONFIRM_VALUE,
          },
          createClient: () => {
            clientBuilt = true
            return {
              query: () => {
                queryCalled = true
              },
              transaction: async () => {
                transactionCalled = true
              },
            }
          },
          log: () => {},
        }),
      (err) => err instanceof CliSafeError && err.code === 'TARGET_NOT_ALLOWED',
    )
    assert.equal(clientBuilt, false)
    assert.equal(queryCalled, false)
    assert.equal(transactionCalled, false)
  })

  it('mauvaise base : createClient jamais appelé', async () => {
    let clientBuilt = false
    await assert.rejects(
      () =>
        runLaboratoiresRefMigration({
          env: {
            DATABASE_URL: `postgresql://u:secret@${ALLOWED_PRODUCTION_HOSTNAME}/wrongdb`,
            CONFIRM: CONFIRM_VALUE,
          },
          createClient: () => {
            clientBuilt = true
            return { query: () => {}, transaction: async () => {} }
          },
          log: () => {},
        }),
      (err) => err instanceof CliSafeError && err.code === 'TARGET_NOT_ALLOWED',
    )
    assert.equal(clientBuilt, false)
  })

  it('refuse sans confirmation (client jamais créé)', async () => {
    let clientBuilt = false
    await assert.rejects(
      () =>
        runLaboratoiresRefMigration({
          env: { DATABASE_URL: PRODUCTION_URL },
          createClient: () => {
            clientBuilt = true
            return { query: () => {}, transaction: async () => {} }
          },
          log: () => {},
        }),
      (err) =>
        err instanceof CliSafeError && err.code === 'CONFIRM_REQUIRED',
    )
    assert.equal(clientBuilt, false)
  })

  it('refuse confirmation incorrecte (client jamais créé)', async () => {
    let clientBuilt = false
    await assert.rejects(
      () =>
        runLaboratoiresRefMigration({
          env: {
            DATABASE_URL: PRODUCTION_URL,
            CONFIRM: 'ZONE_USER_ASSIGNMENTS',
          },
          createClient: () => {
            clientBuilt = true
            return { query: () => {}, transaction: async () => {} }
          },
          log: () => {},
        }),
      (err) =>
        err instanceof CliSafeError && err.code === 'CONFIRM_REQUIRED',
    )
    assert.equal(clientBuilt, false)
  })

  it('exécute une seule transaction (client mock) sur Production', async () => {
    /** @type {unknown[][]} */
    const transactions = []
    const result = await runLaboratoiresRefMigration({
      env: {
        DATABASE_URL: PRODUCTION_URL,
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
    assert.equal(result.target.hostname, ALLOWED_PRODUCTION_HOSTNAME)
    assert.equal(result.target.database, ALLOWED_PRODUCTION_DATABASE)
  })

  it('échec transaction : CliSafeError sans fuite', async () => {
    const cause = new Error('fail postgresql://user:PASSWORD@host/db')
    await assert.rejects(
      () =>
        runLaboratoiresRefMigration({
          env: {
            DATABASE_URL: PRODUCTION_URL,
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
          script: 'migrateLaboratoiresRef',
          err,
        })
        assert.doesNotMatch(out, /PASSWORD/)
        return true
      },
    )
  })
})

describe('migrateLaboratoiresRef — SQL M026 contrat', () => {
  it('pointe DEFAULT_SQL_FILE vers sql/026_laboratoires_ref.sql', () => {
    assert.match(DEFAULT_SQL_FILE, /sql[/\\]026_laboratoires_ref\.sql$/)
    assert.equal(fs.existsSync(DEFAULT_SQL_FILE), true)
  })

  it('découpe le fichier 026 réel (dollar-quotes gardes/post)', () => {
    const raw = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')
    const stmts = splitSqlStatements(raw)
    assert.ok(stmts.length >= 8)
    assert.ok(stmts.some((s) => /\$m026_guard\$/i.test(s)))
    assert.ok(stmts.some((s) => /\$m026_post\$/i.test(s)))
    assert.ok(
      stmts.some((s) =>
        /CREATE TABLE IF NOT EXISTS public\.laboratoires_ref/i.test(s),
      ),
    )
  })

  it('crée les quatre tables avec types et UNIQUE normalisés', () => {
    const raw = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')
    assert.match(raw, /CREATE TABLE IF NOT EXISTS public\.laboratoires_ref/i)
    assert.match(raw, /CREATE TABLE IF NOT EXISTS public\.laboratoires_aliases/i)
    assert.match(
      raw,
      /CREATE TABLE IF NOT EXISTS public\.laboratoires_medicaments/i,
    )
    assert.match(
      raw,
      /CREATE TABLE IF NOT EXISTS public\.laboratoires_parapharma/i,
    )

    assert.match(raw, /laboratoires_ref_nom_canonique_key\s+UNIQUE/i)
    assert.match(raw, /laboratoires_ref_nom_normalise_key\s+UNIQUE/i)
    assert.match(raw, /laboratoires_aliases_alias_key\s+UNIQUE/i)
    assert.match(raw, /laboratoires_aliases_alias_normalise_key\s+UNIQUE/i)

    assert.match(
      raw,
      /cip13\s+character varying\(13\)\s+PRIMARY KEY/i,
    )
    assert.match(
      raw,
      /gtin\s+character varying\(14\)\s+PRIMARY KEY/i,
    )
    assert.match(raw, /linked_by\s+uuid\s+NULL/i)
  })

  it('CHECK nonempty + garde users.id uuid', () => {
    const raw = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')
    assert.match(raw, /laboratoires_ref_nom_canonique_nonempty/i)
    assert.match(raw, /laboratoires_ref_nom_normalise_nonempty/i)
    assert.match(raw, /laboratoires_aliases_alias_nonempty/i)
    assert.match(raw, /laboratoires_aliases_alias_normalise_nonempty/i)
    assert.match(
      raw,
      /users\.id must be uuid for linked_by FK/i,
    )
    assert.match(raw, /lower\(btrim\(nom_canonique\)\)/i)
    assert.doesNotMatch(raw, /replace\s*\(\s*lower/i)
    assert.doesNotMatch(raw, /regexp_replace/i)
  })

  it('ON DELETE : CASCADE alias/produit, RESTRICT labo, SET NULL linked_by', () => {
    const raw = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')

    assert.match(
      raw,
      /REFERENCES public\.laboratoires_ref \(id\)\s+ON UPDATE NO ACTION\s+ON DELETE CASCADE/i,
    )
    assert.match(
      raw,
      /REFERENCES public\.medicaments_ref \(cip13\)\s+ON UPDATE NO ACTION\s+ON DELETE CASCADE/i,
    )
    assert.match(
      raw,
      /REFERENCES public\.parapharma_ref \(gtin\)\s+ON UPDATE NO ACTION\s+ON DELETE CASCADE/i,
    )
    assert.match(
      raw,
      /REFERENCES public\.laboratoires_ref \(id\)\s+ON UPDATE NO ACTION\s+ON DELETE RESTRICT/i,
    )
    assert.match(
      raw,
      /REFERENCES public\.users \(id\)\s+ON UPDATE NO ACTION\s+ON DELETE SET NULL/i,
    )
  })

  it('post-conditions : colonnes, owner, CHECK, FK, index, privileges effectifs', () => {
    const raw = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')
    const post = raw.slice(raw.indexOf('$m026_post$'))

    assert.match(post, /information_schema\.columns/i)
    assert.match(post, /column_name = x\.col/i)
    assert.match(post, /c\.data_type = x\.dtype/i)
    assert.match(post, /c\.is_nullable = x\.nullable/i)
    assert.match(post, /character_maximum_length = x\.char_len/i)
    assert.match(post, /linked_by.*YES/i)

    assert.match(post, /pg_get_userbyid\(c\.relowner\)/i)
    assert.match(post, /expected session_user/i)
    assert.match(post, /must not be owned by expiry_app/i)

    assert.match(post, /contype = 'c'/i)
    assert.match(post, /laboratoires_ref_nom_canonique_nonempty/i)
    assert.match(post, /laboratoires_aliases_source_nonempty/i)

    assert.match(post, /confupdtype = x\.updtype/i)
    assert.match(post, /confdeltype = x\.deltype/i)
    assert.match(post, /laboratoires_medicaments_cip13_fkey/i)
    assert.match(post, /laboratoires_parapharma_linked_by_fkey/i)

    assert.match(post, /laboratoires_aliases_laboratoire_id_idx/i)
    assert.match(post, /laboratoires_aliases_source_idx/i)
    assert.match(post, /laboratoires_medicaments_laboratoire_id_idx/i)
    assert.match(post, /laboratoires_parapharma_laboratoire_id_idx/i)

    assert.match(post, /has_table_privilege/i)
    assert.match(post, /expiry_app has effective privilege/i)
    assert.match(post, /unexpected PUBLIC\/expiry_app privilege/i)
  })

  it('permissions : REVOKE PUBLIC + expiry_app, aucun GRANT SELECT expiry_app', () => {
    const raw = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')
    assert.match(
      raw,
      /REVOKE ALL ON TABLE public\.laboratoires_ref FROM PUBLIC/i,
    )
    assert.match(
      raw,
      /REVOKE ALL ON TABLE public\.laboratoires_aliases FROM PUBLIC/i,
    )
    assert.match(
      raw,
      /REVOKE ALL ON TABLE public\.laboratoires_medicaments FROM PUBLIC/i,
    )
    assert.match(
      raw,
      /REVOKE ALL ON TABLE public\.laboratoires_parapharma FROM PUBLIC/i,
    )
    assert.match(
      raw,
      /REVOKE ALL ON TABLE public\.laboratoires_ref FROM expiry_app/i,
    )
    assert.match(
      raw,
      /REVOKE ALL ON TABLE public\.laboratoires_aliases FROM expiry_app/i,
    )
    assert.match(
      raw,
      /REVOKE ALL ON TABLE public\.laboratoires_medicaments FROM expiry_app/i,
    )
    assert.match(
      raw,
      /REVOKE ALL ON TABLE public\.laboratoires_parapharma FROM expiry_app/i,
    )
    assert.doesNotMatch(
      raw,
      /GRANT\s+[^;]*\s+ON\s+TABLE\s+public\.laboratoires_[^;]*TO\s+expiry_app/i,
    )
    assert.doesNotMatch(
      raw,
      /GRANT\s+SELECT\s+ON\s+TABLE\s+public\.laboratoires_/i,
    )
  })

  it('pas d’index B-tree redondant sur nom_canonique', () => {
    const raw = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')
    assert.doesNotMatch(
      raw,
      /CREATE INDEX[^;]*ON public\.laboratoires_ref\s*\(\s*nom_canonique\s*\)/i,
    )
  })

  it('aucune modification catalogues / scan / création manuelle / backfill', () => {
    const raw = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')
    assert.doesNotMatch(raw, /ALTER TABLE\s+(public\.)?medicaments_ref/i)
    assert.doesNotMatch(raw, /ALTER TABLE\s+(public\.)?parapharma_ref/i)
    assert.doesNotMatch(raw, /ALTER TABLE\s+(public\.)?scans\b/i)
    assert.doesNotMatch(
      raw,
      /ALTER TABLE\s+(public\.)?parapharma_ref_creations/i,
    )
    assert.doesNotMatch(
      raw,
      /(INSERT|UPDATE|DELETE)\s+(INTO|FROM|)\s*(public\.)?scans\b/i,
    )
    assert.doesNotMatch(
      raw,
      /(INSERT|UPDATE|DELETE)\s+(INTO|FROM|)\s*(public\.)?parapharma_ref_creations/i,
    )
    assert.doesNotMatch(
      raw,
      /CREATE\s+OR\s+REPLACE\s+FUNCTION[\s\S]*try_create_parapharma_ref/i,
    )
    assert.doesNotMatch(raw, /\bsaveScan\b/)
    assert.doesNotMatch(
      raw,
      /INSERT\s+INTO\s+public\.laboratoires_(ref|aliases|medicaments|parapharma)/i,
    )
    assert.doesNotMatch(raw, /UPDATE\s+(public\.)?medicaments_ref/i)
    assert.doesNotMatch(raw, /UPDATE\s+(public\.)?parapharma_ref/i)
    assert.doesNotMatch(raw, /SET\s+LOCAL\s+ROLE/i)
    // Messages d’erreur peuvent citer « SET ROLE » ; aucune instruction exécutable.
    assert.doesNotMatch(raw, /^\s*SET\s+ROLE\b/im)
    assert.doesNotMatch(raw, /;\s*SET\s+ROLE\b/i)
  })

  it('garde session_user = current_user', () => {
    const raw = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')
    assert.match(
      raw,
      /current_user IS DISTINCT FROM session_user/i,
    )
    assert.match(raw, /refuse SET ROLE before migration/i)
  })

  it('documente l’absence de tests SQL contre PostgreSQL local', () => {
    // Garde-fou de revue : si un PG local apparaît un jour, ce test rappelle
    // que les assertions runtime DB ne sont pas encore branchées ici.
    assert.equal(
      process.env.M026_LOCAL_PG_URL ?? '',
      '',
      'M026_LOCAL_PG_URL défini mais aucun harness DB local n’est branché ; retirer ce test ou ajouter des tests d’intégration',
    )
  })
})
