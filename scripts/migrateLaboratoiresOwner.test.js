/**
 * Tests du runner migrateLaboratoiresOwner (M027) — sans connexion Neon.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CliSafeError, formatCliFailure } from './cliSafeError.js'
import {
  ALLOWED_CLONE_DATABASE,
  ALLOWED_CLONE_HOSTNAME,
  CONFIRM_VALUE,
  DEFAULT_SQL_FILE,
  FORBIDDEN_PRODUCTION_HOSTNAME,
  REQUIRED_DATABASE_URL_ENV,
  assertAllowedCloneTarget,
  parseDatabaseTarget,
  requireDatabaseUrlClone,
  requireMigrationConfirm,
  runLaboratoiresOwnerMigration,
  splitSqlStatements,
} from './migrateLaboratoiresOwner.js'

const CLONE_URL = `postgresql://u:secret@${ALLOWED_CLONE_HOSTNAME}/${ALLOWED_CLONE_DATABASE}`
const PRODUCTION_URL = `postgresql://u:secret@${FORBIDDEN_PRODUCTION_HOSTNAME}/${ALLOWED_CLONE_DATABASE}`

describe('migrateLaboratoiresOwner — garde-fous runner (CLONE test_labo)', () => {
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
        runLaboratoiresOwnerMigration({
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

  it('exige CONFIRM=LABORATOIRES_OWNER', () => {
    assert.throws(() => requireMigrationConfirm({}), /Confirmation refusée/)
    assert.throws(
      () => requireMigrationConfirm({ CONFIRM: 'LABORATOIRES_REF' }),
      /Confirmation refusée/,
    )
    assert.doesNotThrow(() =>
      requireMigrationConfirm({ CONFIRM: CONFIRM_VALUE }),
    )
    assert.equal(CONFIRM_VALUE, 'LABORATOIRES_OWNER')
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
    const result = await runLaboratoiresOwnerMigration({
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
    assert.ok(logs.some((l) => /CLONE test_labo/.test(l)))
    assert.ok(!logs.some((l) => /secret|PASSWORD|postgresql:\/\//i.test(l)))
  })

  it('refuse hostname Production (aucune connexion SQL)', async () => {
    let clientBuilt = false
    let transactions = 0
    await assert.rejects(
      () =>
        runLaboratoiresOwnerMigration({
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
        /Production interdit|CLONE test_labo/.test(err.message),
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
        runLaboratoiresOwnerMigration({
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
        runLaboratoiresOwnerMigration({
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
        runLaboratoiresOwnerMigration({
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

  it('refuse sans confirmation (aucune requête)', async () => {
    let clientBuilt = false
    await assert.rejects(
      () =>
        runLaboratoiresOwnerMigration({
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

  it('refuse confirmation incorrecte (aucune connexion SQL)', async () => {
    let clientBuilt = false
    await assert.rejects(
      () =>
        runLaboratoiresOwnerMigration({
          env: {
            DATABASE_URL_CLONE: CLONE_URL,
            CONFIRM: 'WRONG',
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
    const result = await runLaboratoiresOwnerMigration({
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
        runLaboratoiresOwnerMigration({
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
          script: 'migrateLaboratoiresOwner',
          err,
        })
        assert.doesNotMatch(out, /PASSWORD/)
        return true
      },
    )
  })
})

describe('migrateLaboratoiresOwner — contrat SQL 027 (texte)', () => {
  const raw = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')

  it('pointe DEFAULT_SQL_FILE vers sql/027_laboratoires_owner.sql', () => {
    assert.match(DEFAULT_SQL_FILE, /sql[/\\]027_laboratoires_owner\.sql$/)
    assert.equal(fs.existsSync(DEFAULT_SQL_FILE), true)
  })

  it('découpe le fichier 027 (dollar-quotes)', () => {
    const stmts = splitSqlStatements(raw)
    assert.ok(stmts.length >= 5)
    assert.ok(stmts.some((s) => /\$m027_guard\$/i.test(s)))
    assert.ok(stmts.some((s) => /\$m027_post\$/i.test(s)))
  })

  it('crée le rôle NOLOGIN avec attributs restrictifs', () => {
    assert.match(raw, /CREATE ROLE expiry_laboratoires_owner/)
    assert.match(raw, /NOLOGIN/)
    assert.match(raw, /NOINHERIT/)
    assert.match(raw, /NOSUPERUSER/)
    assert.match(raw, /NOBYPASSRLS/)
    assert.match(raw, /NOCREATEDB/)
    assert.match(raw, /NOCREATEROLE/)
  })

  it('membership A obligatoire + bootstrap B toléré (contrat M014/M016/M018)', () => {
    assert.match(
      raw,
      /GRANT %I TO %I WITH INHERIT FALSE, SET TRUE, ADMIN FALSE/,
    )
    assert.match(
      raw,
      /grantor=session_user or bootstrap SET FALSE\/INHERIT FALSE\/ADMIN TRUE grantor=cloud_admin/,
    )
    assert.match(raw, /g\.rolname IS NOT DISTINCT FROM v_session_name/)
    assert.match(raw, /g\.rolname IS NOT DISTINCT FROM 'cloud_admin'/)
    assert.match(raw, /Jamais de REVOKE B|jamais de REVOKE du bootstrap/i)
    assert.doesNotMatch(raw, /expiry\.m027_owner_created/)
    assert.doesNotMatch(raw, /REVOKE %I FROM %I GRANTED BY %I/)
    assert.doesNotMatch(raw, /EXECUTE\s+format\(\s*'REVOKE\b/i)
  })

  it('interdit membership runtime/app', () => {
    assert.match(raw, /forbidden membership between expiry_laboratoires_owner and %/)
    assert.match(raw, /'expiry_runtime'/)
    assert.match(raw, /'expiry_app'/)
  })

  it('post : exclusivité + A obligatoire + A ou A+B', () => {
    const post = raw.slice(raw.indexOf('$m027_post$'))
    assert.match(
      post,
      /unexpected member\(s\) of expiry_laboratoires_owner/,
    )
    assert.match(post, /only session_user=% allowed/)
    assert.match(post, /refusing silent repair/)
    assert.match(
      post,
      /must have exactly one operational membership on expiry_laboratoires_owner/,
    )
    assert.match(post, /expected A or A\+B only/)
    assert.match(
      post,
      /u\.rolname IS DISTINCT FROM v_session_name/,
    )
    assert.match(
      post,
      /disallowed membership option\(s\)\/grantor\(s\) on expiry_laboratoires_owner/,
    )
    assert.match(raw, /'expiry_runtime'/)
    assert.match(raw, /'expiry_dashboard_owner'/)
    assert.doesNotMatch(post, /^\s*REVOKE\b/im)
    assert.doesNotMatch(post, /EXECUTE\s+format\(\s*'REVOKE\b/i)
    assert.doesNotMatch(post, /still has ADMIN TRUE/)
    assert.doesNotMatch(post, /exactly one pg_auth_members row/)
  })

  it('documente le non-rejeu après succès (M-02)', () => {
    assert.match(raw, /NON-REJEU/)
    assert.match(raw, /n’est PAS rejouable|n'est PAS rejouable/i)
    assert.match(raw, /aucune réparation silencieuse|audit manuel/i)
  })

  it('GRANT USAGE + SELECT/INSERT ref/aliases uniquement', () => {
    assert.match(
      raw,
      /GRANT USAGE ON SCHEMA public TO expiry_laboratoires_owner/,
    )
    assert.match(
      raw,
      /GRANT SELECT, INSERT ON TABLE public\.laboratoires_ref TO expiry_laboratoires_owner/,
    )
    assert.match(
      raw,
      /GRANT SELECT, INSERT ON TABLE public\.laboratoires_aliases TO expiry_laboratoires_owner/,
    )
    assert.doesNotMatch(
      raw,
      /GRANT\s+(SELECT|INSERT|UPDATE|DELETE|TRUNCATE)[^;]*laboratoires_medicaments/i,
    )
    assert.doesNotMatch(
      raw,
      /GRANT\s+(SELECT|INSERT|UPDATE|DELETE|TRUNCATE)[^;]*laboratoires_parapharma/i,
    )
    assert.doesNotMatch(raw, /GRANT\s+(UPDATE|DELETE|TRUNCATE)\b/i)
    assert.doesNotMatch(raw, /OWNER TO expiry_laboratoires_owner/i)
  })

  it('post : runtime/app sans privilege table M026 ; pas UPDATE/DELETE owner', () => {
    const post = raw.slice(raw.indexOf('$m027_post$'))
    assert.match(post, /expiry_runtime\/expiry_app have table privilege/)
    assert.match(post, /must not have % on public\.%/)
    assert.match(post, /must not be owned by expiry_laboratoires_owner/)
    assert.match(post, /still has CREATE|must not have CREATE/i)
  })

  it('pas de GRANT table à expiry_runtime / expiry_app', () => {
    assert.doesNotMatch(
      raw,
      /GRANT\s+(SELECT|INSERT|UPDATE|DELETE).+TO\s+expiry_runtime/i,
    )
    assert.doesNotMatch(
      raw,
      /GRANT\s+(SELECT|INSERT|UPDATE|DELETE).+TO\s+expiry_app/i,
    )
  })

  it('aucun REVOKE membership / aucun marqueur m027_owner_created', () => {
    const mem = raw.slice(raw.indexOf('$m027_mem$'), raw.indexOf('$m027_forbid$'))
    assert.doesNotMatch(raw, /expiry\.m027_owner_created/)
    assert.doesNotMatch(mem, /EXECUTE\s+format\(\s*'REVOKE\b/i)
    assert.doesNotMatch(raw, /REVOKE %I FROM %I GRANTED BY %I/)
    assert.doesNotMatch(raw, /GRANTED BY %I/)
    const post = raw.slice(raw.indexOf('$m027_post$'))
    assert.doesNotMatch(post, /EXECUTE\s+format\(\s*'REVOKE\b/i)
  })

  it('preexist : refuse ACL table et colonne (attacl) sans réparation', () => {
    const pre = raw.slice(
      raw.indexOf('$m027_preexist$'),
      raw.indexOf('$m027_post$'),
    )
    assert.match(pre, /already has explicit table privilege\(s\)/)
    assert.match(pre, /already has explicit column privilege\(s\)/)
    assert.match(pre, /pg_catalog\.pg_attribute/)
    assert.match(pre, /a\.attacl/)
    assert.match(pre, /aclexplode\(a\.attacl\)/)
    assert.doesNotMatch(pre, /aclexplode\(COALESCE\(a\.attacl/)
    assert.match(pre, /a\.attacl IS NOT NULL/)
    assert.match(pre, /x\.grantee = v_owner_oid/)
    assert.match(pre, /laboratoires_medicaments/)
    assert.match(pre, /laboratoires_parapharma/)
    assert.doesNotMatch(pre, /REVOKE\b/)
  })
})

/**
 * Simulateur aligné sur phases mem + post membership de sql/027 (contrat A+B).
 * @param {{
 *   sessionUser: string,
 *   rows: Array<{
 *     member: string,
 *     grantor: string,
 *     set: boolean,
 *     inherit: boolean,
 *     admin: boolean,
 *   }>,
 * }} input
 */
function simulateM027MembershipPhases(input) {
  const sessionUser = input.sessionUser
  /** @type {typeof input.rows} */
  const rows = input.rows.map((r) => ({ ...r }))
  let grantIssued = false
  let revokeIssued = false
  /** @type {string | null} */
  let error = null
  let phase = 'mem'

  const sessionRows = () => rows.filter((r) => r.member === sessionUser)

  const isOperational = (r) =>
    r.set === true &&
    r.inherit === false &&
    r.admin === false &&
    r.grantor === sessionUser

  const isBootstrap = (r) =>
    r.admin === true &&
    r.set === false &&
    r.inherit === false &&
    r.grantor === 'cloud_admin'

  const isAllowed = (r) => isOperational(r) || isBootstrap(r)

  // --- Phase mem ---
  if (sessionRows().some((r) => !isAllowed(r))) {
    error =
      'M027: membership expiry_laboratoires_owner → session has a pg_auth_members row outside allowed (operational SET TRUE/INHERIT FALSE/ADMIN FALSE grantor=session_user or bootstrap SET FALSE/INHERIT FALSE/ADMIN TRUE grantor=cloud_admin); refusing silent repair'
  } else {
    const ops = sessionRows().filter(isOperational)
    const boots = sessionRows().filter(isBootstrap)
    if (ops.length > 1) {
      error =
        'M027: session_user has multiple operational membership rows on expiry_laboratoires_owner (expected 0 or 1); refusing duplicate/unexpected grantor rows'
    } else if (boots.length > 1) {
      error =
        'M027: session_user has multiple bootstrap membership rows on expiry_laboratoires_owner (expected 0 or 1); refusing duplicate/unexpected grantor rows'
    } else if (rows.some((r) => r.member !== sessionUser)) {
      error =
        'M027: expiry_laboratoires_owner has unexpected member(s) besides session_user; refusing silent repair'
    } else if (ops.length === 0) {
      rows.push({
        member: sessionUser,
        grantor: sessionUser,
        set: true,
        inherit: false,
        admin: false,
      })
      grantIssued = true
    }

    if (error == null) {
      const opsAfter = sessionRows().filter(isOperational)
      const bootsAfter = sessionRows().filter(isBootstrap)
      if (
        opsAfter.length !== 1 ||
        bootsAfter.length > 1 ||
        sessionRows().length !== opsAfter.length + bootsAfter.length ||
        rows.length !== sessionRows().length
      ) {
        error =
          'M027: after membership phase, expected exactly one operational row plus at most one bootstrap row; refusing'
      }
    }
  }

  // --- Phase post (uniquement si mem OK) ---
  if (error == null) {
    phase = 'post'
    const ops = sessionRows().filter(isOperational)
    const boots = sessionRows().filter(isBootstrap)
    if (ops.length !== 1) {
      error =
        'M027 post: session_user must have exactly one operational membership on expiry_laboratoires_owner; refusing silent repair'
    } else if (boots.length > 1) {
      error =
        'M027 post: session_user has multiple bootstrap membership rows; refusing silent repair'
    } else if (sessionRows().some((r) => !isAllowed(r))) {
      error =
        'M027 post: session_user has disallowed membership option(s) on expiry_laboratoires_owner; refusing silent repair'
    } else {
      const unexpected = rows
        .filter((r) => r.member !== sessionUser)
        .map((r) => r.member)
      if (unexpected.length > 0) {
        error = `M027 post: unexpected member(s) of expiry_laboratoires_owner: ${unexpected.join(', ')} (only session_user allowed); refusing silent repair`
      } else if (
        sessionRows().length !== ops.length + boots.length ||
        rows.length !== sessionRows().length ||
        sessionRows().length < 1 ||
        sessionRows().length > 2
      ) {
        error =
          'M027 post: expiry_laboratoires_owner membership shape invalid; expected A or A+B only; refusing silent repair'
      }
    }
  }

  const ok = error == null
  return {
    ok,
    error,
    phase: ok ? 'post' : phase,
    rows,
    grantIssued,
    revokeIssued,
    wouldCommit: ok,
  }
}

describe('migrateLaboratoiresOwner — simulateur membership A+B', () => {
  const SESSION = 'neondb_owner'

  it('création rôle : bootstrap B seul → GRANT A, coexistence A+B, pas de REVOKE', () => {
    const result = simulateM027MembershipPhases({
      sessionUser: SESSION,
      rows: [
        {
          member: SESSION,
          grantor: 'cloud_admin',
          set: false,
          inherit: false,
          admin: true,
        },
      ],
    })
    assert.equal(result.ok, true)
    assert.equal(result.wouldCommit, true)
    assert.equal(result.grantIssued, true)
    assert.equal(result.revokeIssued, false)
    assert.equal(result.rows.length, 2)
    assert.ok(result.rows.some((r) => r.admin === true && r.set === false))
    assert.ok(result.rows.some((r) => r.admin === false && r.set === true))
    assert.ok(result.rows.some((r) => r.grantor === 'cloud_admin'))
  })

  it('état initial vide → GRANT A seul, commit', () => {
    const result = simulateM027MembershipPhases({
      sessionUser: SESSION,
      rows: [],
    })
    assert.equal(result.ok, true)
    assert.equal(result.grantIssued, true)
    assert.equal(result.revokeIssued, false)
    assert.equal(result.rows.length, 1)
    assert.deepEqual(result.rows[0], {
      member: SESSION,
      grantor: SESSION,
      set: true,
      inherit: false,
      admin: false,
    })
  })

  it('rôle préexistant avec A+B → pas de GRANT, commit', () => {
    const result = simulateM027MembershipPhases({
      sessionUser: SESSION,
      rows: [
        {
          member: SESSION,
          grantor: 'cloud_admin',
          set: false,
          inherit: false,
          admin: true,
        },
        {
          member: SESSION,
          grantor: SESSION,
          set: true,
          inherit: false,
          admin: false,
        },
      ],
    })
    assert.equal(result.ok, true)
    assert.equal(result.grantIssued, false)
    assert.equal(result.revokeIssued, false)
    assert.equal(result.rows.length, 2)
    assert.equal(result.wouldCommit, true)
  })

  it('rôle préexistant avec A seul → pas de GRANT, commit', () => {
    const result = simulateM027MembershipPhases({
      sessionUser: SESSION,
      rows: [
        {
          member: SESSION,
          grantor: SESSION,
          set: true,
          inherit: false,
          admin: false,
        },
      ],
    })
    assert.equal(result.ok, true)
    assert.equal(result.grantIssued, false)
    assert.equal(result.revokeIssued, false)
    assert.equal(result.rows.length, 1)
  })

  it('B seul → ajout de A, pas de REVOKE du bootstrap', () => {
    const result = simulateM027MembershipPhases({
      sessionUser: SESSION,
      rows: [
        {
          member: SESSION,
          grantor: 'cloud_admin',
          set: false,
          inherit: false,
          admin: true,
        },
      ],
    })
    assert.equal(result.ok, true)
    assert.equal(result.grantIssued, true)
    assert.equal(result.revokeIssued, false)
    assert.ok(result.rows.some((r) => r.grantor === 'cloud_admin' && r.admin))
  })

  it('bootstrap B options incorrectes → abort, pas de GRANT/REVOKE', () => {
    const result = simulateM027MembershipPhases({
      sessionUser: SESSION,
      rows: [
        {
          member: SESSION,
          grantor: 'cloud_admin',
          set: true,
          inherit: false,
          admin: true,
        },
      ],
    })
    assert.equal(result.ok, false)
    assert.equal(result.grantIssued, false)
    assert.equal(result.revokeIssued, false)
    assert.equal(result.phase, 'mem')
    assert.match(result.error ?? '', /outside allowed/)
  })

  it('membership opérationnelle options incorrectes → abort', () => {
    const result = simulateM027MembershipPhases({
      sessionUser: SESSION,
      rows: [
        {
          member: SESSION,
          grantor: SESSION,
          set: true,
          inherit: true,
          admin: false,
        },
      ],
    })
    assert.equal(result.ok, false)
    assert.equal(result.grantIssued, false)
    assert.equal(result.revokeIssued, false)
    assert.match(result.error ?? '', /outside allowed/)
  })

  it('membre supplémentaire → abort, pas de REVOKE', () => {
    const result = simulateM027MembershipPhases({
      sessionUser: SESSION,
      rows: [
        {
          member: SESSION,
          grantor: SESSION,
          set: true,
          inherit: false,
          admin: false,
        },
        {
          member: 'expiry_runtime',
          grantor: SESSION,
          set: true,
          inherit: false,
          admin: false,
        },
      ],
    })
    assert.equal(result.ok, false)
    assert.equal(result.revokeIssued, false)
    assert.match(result.error ?? '', /unexpected member/)
  })

  it('A avec grantor inattendu → refus, pas de GRANT/REVOKE', () => {
    const result = simulateM027MembershipPhases({
      sessionUser: SESSION,
      rows: [
        {
          member: SESSION,
          grantor: 'other_admin',
          set: true,
          inherit: false,
          admin: false,
        },
      ],
    })
    assert.equal(result.ok, false)
    assert.equal(result.grantIssued, false)
    assert.equal(result.revokeIssued, false)
    assert.equal(result.phase, 'mem')
    assert.match(result.error ?? '', /outside allowed/)
    assert.match(result.error ?? '', /grantor=session_user|grantor=cloud_admin/)
  })

  it('B avec grantor inattendu → refus, pas de GRANT/REVOKE', () => {
    const result = simulateM027MembershipPhases({
      sessionUser: SESSION,
      rows: [
        {
          member: SESSION,
          grantor: SESSION,
          set: false,
          inherit: false,
          admin: true,
        },
      ],
    })
    assert.equal(result.ok, false)
    assert.equal(result.grantIssued, false)
    assert.equal(result.revokeIssued, false)
    assert.equal(result.phase, 'mem')
    assert.match(result.error ?? '', /outside allowed/)
    assert.match(result.error ?? '', /grantor=cloud_admin/)
  })

  it('grantor inattendu (A valide + seconde A autre grantor) → abort', () => {
    const result = simulateM027MembershipPhases({
      sessionUser: SESSION,
      rows: [
        {
          member: SESSION,
          grantor: SESSION,
          set: true,
          inherit: false,
          admin: false,
        },
        {
          member: SESSION,
          grantor: 'other_admin',
          set: true,
          inherit: false,
          admin: false,
        },
      ],
    })
    assert.equal(result.ok, false)
    assert.equal(result.grantIssued, false)
    assert.equal(result.revokeIssued, false)
    assert.match(result.error ?? '', /outside allowed/)
  })

  it('deux bootstraps B (dont grantor hors cloud_admin) → abort', () => {
    const result = simulateM027MembershipPhases({
      sessionUser: SESSION,
      rows: [
        {
          member: SESSION,
          grantor: 'cloud_admin',
          set: false,
          inherit: false,
          admin: true,
        },
        {
          member: SESSION,
          grantor: 'other_admin',
          set: false,
          inherit: false,
          admin: true,
        },
      ],
    })
    assert.equal(result.ok, false)
    assert.equal(result.revokeIssued, false)
    assert.match(result.error ?? '', /outside allowed/)
  })

  it('SQL : contrats mem/post A+B avec grantors stricts, sans REVOKE ni marqueur', () => {
    const sql = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')
    const mem = sql.slice(sql.indexOf('$m027_mem$'), sql.indexOf('$m027_forbid$'))
    const post = sql.slice(sql.indexOf('$m027_post$'))

    assert.doesNotMatch(sql, /expiry\.m027_owner_created/)
    assert.match(mem, /GRANT %I TO %I WITH INHERIT FALSE, SET TRUE, ADMIN FALSE/)
    assert.match(mem, /grantor=session_user/)
    assert.match(mem, /grantor=cloud_admin/)
    assert.match(mem, /g\.rolname IS NOT DISTINCT FROM v_session_name/)
    assert.match(mem, /g\.rolname IS NOT DISTINCT FROM 'cloud_admin'/)
    assert.match(mem, /after GRANT, membership/)
    assert.doesNotMatch(mem, /EXECUTE\s+format\(\s*'REVOKE\b/i)
    assert.doesNotMatch(sql, /REVOKE %I FROM %I GRANTED BY %I/)

    assert.match(post, /exactly one operational membership/)
    assert.match(post, /grantor=session_user/)
    assert.match(post, /grantor=cloud_admin/)
    assert.match(post, /expected A or A\+B only/)
    assert.doesNotMatch(post, /still has ADMIN TRUE/)
    assert.doesNotMatch(post, /EXECUTE\s+format\(\s*'REVOKE\b/i)
  })
})

describe('migrateLaboratoiresOwner — runner simulé : échec sans commit', () => {
  it('échec transaction : aucune validation', async () => {
    let transactionCalls = 0
    let committed = false
    const statementsSeen = []

    await assert.rejects(
      () =>
        runLaboratoiresOwnerMigration({
          env: { DATABASE_URL_CLONE: CLONE_URL, CONFIRM: CONFIRM_VALUE },
          createClient: () => ({
            query: (s) => {
              statementsSeen.push(String(s))
              return { __stmt: String(s) }
            },
            transaction: async () => {
              transactionCalls += 1
              throw Object.assign(new Error('M027: outside allowed'), {
                code: 'P0001',
              })
            },
          }),
          readSqlFile: () => fs.readFileSync(DEFAULT_SQL_FILE, 'utf8'),
          log: () => {},
        }),
      (err) =>
        err instanceof CliSafeError &&
        err.code === 'MIGRATION_TRANSACTION_FAILED',
    )

    assert.equal(transactionCalls, 1)
    assert.equal(committed, false)
    const joined = statementsSeen.join('\n')
    assert.match(joined, /outside allowed \(operational/)
    assert.match(joined, /grantor=session_user/)
    assert.match(joined, /grantor=cloud_admin/)
    assert.doesNotMatch(joined, /REVOKE %I FROM %I GRANTED BY %I/)
    assert.doesNotMatch(joined, /expiry\.m027_owner_created/)
  })

  it('succès transaction unique : commit logique une fois, aucun REVOKE bootstrap', async () => {
    let transactionCalls = 0
    /** @type {unknown[] | null} */
    let lastBatch = null
    const result = await runLaboratoiresOwnerMigration({
      env: { DATABASE_URL_CLONE: CLONE_URL, CONFIRM: CONFIRM_VALUE },
      createClient: () => ({
        query: (s) => ({ __stmt: String(s) }),
        transaction: async (queries) => {
          transactionCalls += 1
          lastBatch = queries
        },
      }),
      readSqlFile: () => fs.readFileSync(DEFAULT_SQL_FILE, 'utf8'),
      log: () => {},
    })
    assert.equal(result.ok, true)
    assert.equal(transactionCalls, 1)
    assert.ok(Array.isArray(lastBatch) && lastBatch.length >= 5)
    const sqlText = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')
    assert.doesNotMatch(sqlText, /REVOKE %I FROM %I GRANTED BY %I/)
    assert.doesNotMatch(sqlText, /EXECUTE\s+format\(\s*'REVOKE\b/i)
    assert.doesNotMatch(sqlText, /expiry\.m027_owner_created/)
    assert.match(
      sqlText,
      /GRANT %I TO %I WITH INHERIT FALSE, SET TRUE, ADMIN FALSE/,
    )
  })
})

describe('docs — protocole clone M026–M028', () => {
  it('documente psql --single-transaction et garde-fous', () => {
    const docPath = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      'docs',
      'LABORATOIRES_M026_M028_CLONE.md',
    )
    assert.equal(fs.existsSync(docPath), true)
    const doc = fs.readFileSync(docPath, 'utf8')
    assert.match(
      doc,
      /psql "\$DATABASE_URL_CLONE" -X -v ON_ERROR_STOP=1 --single-transaction -f sql\/026_laboratoires_ref\.sql/,
    )
    assert.match(doc, /sql\/027_laboratoires_owner\.sql/)
    assert.match(doc, /sql\/028_laboratoires_definer\.sql/)
    assert.match(doc, /Runners M027 \/ M028 = clone-only/i)
    assert.match(doc, /Ne jamais les pointer vers Production/i)
    assert.match(doc, /Ne jamais.*M028 en autocommit|autocommit/i)
    assert.match(doc, /ne\s+\*{0,2}pas\*{0,2}\s+rejouer aveuglément/i)
    assert.match(doc, /console Neon/i)
    assert.match(doc, /transaction indépendante par migration/i)
  })
})
