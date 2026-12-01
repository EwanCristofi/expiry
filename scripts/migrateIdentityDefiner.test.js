/**
 * Tests M017 identity DEFINER — sans connexion Neon.
 * Les assertions SQL sont des contrats de texte / registre structuré ;
 * elles ne prouvent pas l’exécution PostgreSQL réelle.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { describe, it } from 'node:test'
import {
  CONFIRM_VALUE,
  DEFAULT_SQL_FILE,
  IDENTITY_DEFINER_CONTRACTS as C,
  extractFunctionSql,
  parseDatabaseTarget,
  requireDatabaseUrl,
  requireMigrationConfirm,
  runIdentityDefinerMigration,
  splitSqlStatements,
} from './migrateIdentityDefiner.js'

const raw = fs.readFileSync(DEFAULT_SQL_FILE, 'utf8')

describe('migrateIdentityDefiner — garde-fous runner', () => {
  it('exige DATABASE_URL', () => {
    assert.throws(() => requireDatabaseUrl({}), /DATABASE_URL manquante/)
    assert.throws(
      () => requireDatabaseUrl({ VITE_DATABASE_URL: 'postgresql://u:p@h/db' }),
      /DATABASE_URL manquante/,
    )
  })

  it('exige CONFIRM=IDENTITY_DEFINER', () => {
    assert.throws(() => requireMigrationConfirm({}), /Confirmation refusée/)
    assert.throws(
      () => requireMigrationConfirm({ CONFIRM: 'IDENTITY_OWNER' }),
      /Confirmation refusée/,
    )
    assert.doesNotThrow(() =>
      requireMigrationConfirm({ CONFIRM: CONFIRM_VALUE }),
    )
    assert.equal(CONFIRM_VALUE, 'IDENTITY_DEFINER')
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

  it('refuse sans confirmation (aucun client Neon)', async () => {
    let clientBuilt = false
    await assert.rejects(
      () =>
        runIdentityDefinerMigration({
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
    const result = await runIdentityDefinerMigration({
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
      log: () => {},
    })
    assert.equal(transactions.length, 1)
    assert.ok(transactions[0].length >= 20)
    assert.equal(result.ok, true)
    assert.equal(result.statementCount, transactions[0].length)
  })

  it('propage l’échec transaction en CliSafeError', async () => {
    await assert.rejects(
      () =>
        runIdentityDefinerMigration({
          env: {
            DATABASE_URL:
              'postgresql://u:p@ep-x.eu-central-1.aws.neon.tech/neondb',
            CONFIRM: CONFIRM_VALUE,
          },
          createClient: () => ({
            query: (s) => s,
            transaction: async () => {
              throw Object.assign(new Error('boom'), { code: 'P0001' })
            },
          }),
          log: () => {},
        }),
      (err) =>
        err?.code === 'MIGRATION_TRANSACTION_FAILED' &&
        /Migration échouée/.test(String(err.message)),
    )
  })

  it('splitSqlStatements conserve les corps $body$ / DO', () => {
    const stmts = splitSqlStatements(raw)
    assert.ok(stmts.length >= 30)
    assert.ok(stmts.some((s) => s.includes('CREATE FUNCTION public.team_member_create')))
    assert.ok(stmts.some((s) => s.includes('$m017_post$')))
    assert.ok(
      stmts.every((s) => !s.trimStart().startsWith('--')),
    )
  })
})

describe('migrateIdentityDefiner — registre de contrats structurés', () => {
  it('expose 17 fonctions et 8 types', () => {
    assert.equal(C.functions.length, 17)
    assert.equal(C.types.length, 8)
  })

  it('une seule fonction retourne password_hash', () => {
    const withHash = C.functions.filter((f) => f.returnsPasswordHash === true)
    assert.deepEqual(
      withHash.map((f) => f.name),
      ['auth_find_user_by_email'],
    )
    for (const f of C.functions) {
      if (f.returnsPasswordHash === false) {
        assert.notEqual(f.name, 'auth_find_user_by_email')
      }
    }
  })

  it('asymétrie last-admin : delete=all, update/set_active=active', () => {
    const del = C.functions.find((f) => f.name === 'team_member_delete')
    const upd = C.functions.find((f) => f.name === 'team_member_update')
    const set = C.functions.find((f) => f.name === 'team_member_set_active')
    assert.equal(del.lastAdmin, 'all')
    assert.equal(upd.lastAdmin, 'active')
    assert.equal(set.lastAdmin, 'active')
    assert.equal(set.idempotent, true)
  })

  it('writers team + pharmacy_set_status déclarent le lock pharmacy', () => {
    for (const name of [
      'team_member_create',
      'team_member_update',
      'team_member_set_active',
      'team_member_delete',
      'pharmacy_set_status',
    ]) {
      const fn = C.functions.find((f) => f.name === name)
      assert.equal(fn.locksPharmacy, true, name)
    }
  })

  it('tokens et SQLSTATE verrouillés', () => {
    assert.ok(C.errorTokens.includes('expiry:not_found'))
    assert.ok(C.errorTokens.includes('expiry:last_admin'))
    assert.ok(C.errorTokens.includes('expiry:last_admin_active'))
    assert.equal(C.sqlstates.not_found, 'P0404')
    assert.equal(C.sqlstates.conflict, 'P0409')
    assert.equal(C.sqlstates.reset_invalid, 'P0400')
    assert.equal(C.sqlstates.bad_param, '22023')
    assert.equal(C.sqlstates.unique, '23505')
  })

  it('grants tables minimaux sans DELETE pharmacies', () => {
    assert.deepEqual(C.tableGrants.pharmacies, ['SELECT', 'INSERT', 'UPDATE'])
    assert.deepEqual(C.tableGrants.users, [
      'SELECT',
      'INSERT',
      'UPDATE',
      'DELETE',
    ])
  })
})

describe('migrateIdentityDefiner — alignement SQL ↔ contrats', () => {
  it('crée chaque type composite du registre', () => {
    for (const t of C.types) {
      assert.match(raw, new RegExp(`CREATE TYPE public\\.${t} AS`))
    }
  })

  it('crée chaque fonction avec signature, DEFINER, VOLATILE, search_path', () => {
    for (const fn of C.functions) {
      const body = extractFunctionSql(raw, fn.name)
      assert.ok(body, `missing function ${fn.name}`)
      assert.match(body, /SECURITY DEFINER/)
      assert.match(body, /VOLATILE/)
      assert.match(body, /SET search_path = pg_catalog/)
      assert.match(
        body,
        new RegExp(
          `CREATE FUNCTION public\\.${fn.name}\\s*\\(`,
        ),
      )
      // args order (normalized, ignore whitespace)
      const argPart = body
        .match(
          new RegExp(
            `CREATE FUNCTION public\\.${fn.name}\\s*\\(([\\s\\S]*?)\\)\\s*RETURNS`,
          ),
        )?.[1]
      assert.ok(argPart, fn.name)
      const typesOnly = argPart
        .replace(/--[^\n]*/g, '')
        .split(',')
        .map((p) => {
          const m = p.trim().toLowerCase().match(/\b(uuid|text|boolean|timestamptz|integer)\b/)
          return m ? m[1] : ''
        })
        .join(',')
      const expected = fn.args.replace(/\s+/g, '')
      assert.equal(
        typesOnly,
        expected,
        `${fn.name} args mismatch: got ${typesOnly}`,
      )
    }
  })

  it('seul auth_find_user_by_email référence password_hash en retour', () => {
    const login = extractFunctionSql(raw, 'auth_find_user_by_email')
    assert.match(login, /RETURNS public\.auth_login_row/)
    assert.match(login, /u\.password_hash/)

    for (const name of [
      'auth_find_user_by_id',
      'auth_get_user_profile',
      'auth_find_email_id',
      'password_reset_find_by_hash',
      'team_member_list',
      'team_member_find',
    ]) {
      const body = extractFunctionSql(raw, name)
      assert.ok(body, name)
      assert.doesNotMatch(body, /password_hash/)
    }
  })

  it('auth_login_row contient password_hash ; autres types auth non', () => {
    assert.match(
      raw,
      /CREATE TYPE public\.auth_login_row AS \([\s\S]*?password_hash text/,
    )
    for (const t of [
      'auth_user_row',
      'auth_profile_row',
      'auth_register_row',
      'team_member_public',
      'team_member_internal',
    ]) {
      const block = raw.match(
        new RegExp(`CREATE TYPE public\\.${t} AS \\([\\s\\S]*?\\);`),
      )?.[0]
      assert.ok(block, t)
      assert.doesNotMatch(block, /password_hash/)
    }
  })
})

describe('migrateIdentityDefiner — verrouillage / last-admin / audit', () => {
  it('writers team verrouillent pharmacies FOR UPDATE avant mutation users', () => {
    for (const name of [
      'team_member_create',
      'team_member_update',
      'team_member_set_active',
      'team_member_delete',
    ]) {
      const body = extractFunctionSql(raw, name)
      const lockIdx = body.indexOf('FOR UPDATE')
      const usersMutIdx = Math.min(
        ...['INSERT INTO public.users', 'UPDATE public.users', 'DELETE FROM public.users']
          .map((s) => body.indexOf(s))
          .filter((i) => i >= 0),
      )
      assert.ok(lockIdx >= 0, `${name} missing FOR UPDATE`)
      assert.ok(body.includes('FROM public.pharmacies'), name)
      assert.ok(usersMutIdx > lockIdx, `${name} mutation before pharmacy lock`)
    }
  })

  it('delete compte tous les admins ; set_active/update comptent actifs', () => {
    const del = extractFunctionSql(raw, 'team_member_delete')
    const delCount = del.match(
      /INTO v_admin_count[\s\S]*?FROM public\.users AS u[\s\S]*?;/,
    )?.[0]
    assert.ok(delCount)
    assert.match(delCount, /u\.role = 'admin'/)
    assert.doesNotMatch(delCount, /is_active/)
    assert.match(del, /MESSAGE = 'expiry:last_admin'/)
    assert.doesNotMatch(del, /expiry:last_admin_active/)

    const set = extractFunctionSql(raw, 'team_member_set_active')
    assert.match(set, /u\.role = 'admin'\s+AND u\.is_active IS TRUE/)
    assert.match(set, /MESSAGE = 'expiry:last_admin_active'/)

    const upd = extractFunctionSql(raw, 'team_member_update')
    assert.match(upd, /u\.role = 'admin'\s+AND u\.is_active IS TRUE/)
    assert.match(upd, /MESSAGE = 'expiry:last_admin_active'/)
    assert.match(upd, /v_eff_role/)
    assert.match(upd, /v_eff_active/)
  })

  it('set_active idempotent : retour anticipé sans audit', () => {
    const set = extractFunctionSql(raw, 'team_member_set_active')
    const idempotentIdx = set.indexOf('IS NOT DISTINCT FROM p_next_active')
    const auditIdx = set.indexOf('security_audit_log_append')
    assert.ok(idempotentIdx >= 0)
    assert.ok(auditIdx > idempotentIdx)
    assert.match(set, /RETURN \(v_target\.id/)
  })

  it('pharmacy_set_status ACTIVE→ACTIVE / SUSPENDED→SUSPENDED : no-op sans audit ni UPDATE', () => {
    const body = extractFunctionSql(raw, 'pharmacy_set_status')
    const fn = C.functions.find((f) => f.name === 'pharmacy_set_status')
    assert.equal(fn.idempotent, true)

    assert.match(body, /FROM public\.pharmacies AS p[\s\S]*FOR UPDATE/)
    assert.match(
      body,
      /v_prev := upper\(btrim\(COALESCE\(v_row\.status, ''\)\)\)/,
    )
    assert.match(body, /v_prev IS NOT DISTINCT FROM v_status/)

    const noopIdx = body.indexOf('v_prev IS NOT DISTINCT FROM v_status')
    const updateIdx = body.indexOf('UPDATE public.pharmacies')
    const bumpIdx = body.indexOf('session_version = u.session_version + 1')
    const auditIdx = body.indexOf('security_audit_log_append')
    assert.ok(noopIdx >= 0, 'missing no-op guard')
    assert.ok(updateIdx > noopIdx, 'UPDATE must follow no-op guard')
    assert.ok(bumpIdx > updateIdx, 'bump must follow real UPDATE')
    assert.ok(auditIdx > updateIdx, 'audit must follow real UPDATE')

    // Early return of current row before any mutation/audit
    const earlyReturn = body.slice(noopIdx, updateIdx)
    assert.match(earlyReturn, /RETURN v_row/)
    assert.doesNotMatch(earlyReturn, /security_audit_log_append/)
    assert.doesNotMatch(earlyReturn, /UPDATE public\.pharmacies/)
    assert.doesNotMatch(earlyReturn, /session_version/)
  })

  it('pharmacy_set_status ACTIVE→SUSPENDED : UPDATE + bump + audit', () => {
    const body = extractFunctionSql(raw, 'pharmacy_set_status')
    assert.match(body, /UPDATE public\.pharmacies AS p/)
    assert.match(body, /SET status = v_status/)
    assert.match(
      body,
      /v_prev IS DISTINCT FROM 'SUSPENDED'\s+AND v_status = 'SUSPENDED'/,
    )
    assert.match(body, /session_version = u\.session_version \+ 1/)
    assert.match(body, /'pharmacy_suspended'/)
    assert.match(body, /public\.security_audit_log_append/)

    const bumpBlock = body.match(
      /IF v_prev IS DISTINCT FROM 'SUSPENDED'[\s\S]*?END IF;/,
    )?.[0]
    assert.ok(bumpBlock)
    assert.match(bumpBlock, /UPDATE public\.users AS u/)
    assert.match(bumpBlock, /u\.pharmacy_id = p_pharmacy_id/)
  })

  it('pharmacy_set_status SUSPENDED→ACTIVE : UPDATE + audit sans bump', () => {
    const body = extractFunctionSql(raw, 'pharmacy_set_status')
    assert.match(body, /'pharmacy_reactivated'/)
    assert.match(
      body,
      /v_action := CASE\s+WHEN v_status = 'SUSPENDED' THEN 'pharmacy_suspended'\s+ELSE 'pharmacy_reactivated'\s+END/,
    )

    // Bump strictly gated on transition into SUSPENDED — not on reactivation
    const bumpGate = body.match(
      /IF v_prev IS DISTINCT FROM 'SUSPENDED'\s+AND v_status = 'SUSPENDED'/,
    )
    assert.ok(bumpGate)
    assert.doesNotMatch(
      body,
      /v_status = 'ACTIVE'[\s\S]{0,80}session_version = u\.session_version \+ 1/,
    )

    const updateIdx = body.indexOf('UPDATE public.pharmacies')
    const auditIdx = body.indexOf('security_audit_log_append')
    assert.ok(updateIdx >= 0 && auditIdx > updateIdx)
  })

  it('audits via security_audit_log_append dans les writers', () => {
    for (const fn of C.functions) {
      if (!fn.audits) continue
      const body = extractFunctionSql(raw, fn.name)
      for (const action of fn.audits) {
        assert.match(body, new RegExp(`'${action}'`))
      }
      assert.match(body, /public\.security_audit_log_append/)
    }
  })

  it('password_reset_consume : WHERE hash+expires puis audit atomique', () => {
    const body = extractFunctionSql(raw, 'password_reset_consume')
    assert.match(body, /u\.reset_token = p_token_hash/)
    assert.match(body, /u\.reset_token_expires > p_now/)
    assert.match(body, /session_version = u\.session_version \+ 1/)
    const updateIdx = body.indexOf('UPDATE public.users')
    const auditIdx = body.indexOf('security_audit_log_append')
    assert.ok(updateIdx >= 0 && auditIdx > updateIdx)
    assert.match(body, /RETURN false/)
    assert.match(body, /RETURN true/)
  })
})

describe('migrateIdentityDefiner — ACL / owner / hors périmètre', () => {
  it('GRANT tables exacts + USAGE schema ; pas OWNER tables', () => {
    assert.match(
      raw,
      /GRANT SELECT, INSERT, UPDATE ON TABLE public\.pharmacies TO expiry_identity_owner/,
    )
    assert.match(
      raw,
      /GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public\.users TO expiry_identity_owner/,
    )
    assert.match(raw, /GRANT USAGE ON SCHEMA public TO expiry_identity_owner/)
    assert.doesNotMatch(raw, /ALTER TABLE public\.(users|pharmacies)\s+OWNER TO/i)
    assert.doesNotMatch(
      raw,
      /GRANT\s+(SELECT|INSERT|UPDATE|DELETE)[\s\S]{0,60}ON TABLE public\.(scans|zones_stockage|security_audit_logs)/i,
    )
  })

  it('GRANT EXECUTE append → identity ; conserve runtime ; refuse app/PUBLIC dans post', () => {
    assert.match(
      raw,
      /GRANT EXECUTE ON FUNCTION public\.security_audit_log_append\(uuid, uuid, text, uuid, text, jsonb\)\s+TO expiry_identity_owner/,
    )
    assert.match(
      raw,
      /expiry_runtime EXECUTE on append must be preserved \(transition\)/,
    )
    assert.match(raw, /expiry_app has EXECUTE on security_audit_log_append/)
    assert.match(raw, /PUBLIC has EXECUTE on security_audit_log_append/)
  })

  it('REVOKE PUBLIC + GRANT EXECUTE runtime sur chaque fonction', () => {
    for (const fn of C.functions) {
      assert.match(
        raw,
        new RegExp(
          `REVOKE ALL ON FUNCTION public\\.${fn.name}\\([^)]*\\) FROM PUBLIC`,
        ),
      )
      assert.match(
        raw,
        new RegExp(
          `GRANT EXECUTE ON FUNCTION public\\.${fn.name}\\([^)]*\\) TO expiry_runtime`,
        ),
      )
    }
    assert.match(raw, /GRANT EXECUTE ON FUNCTION %s TO %I/)
    assert.match(raw, /expiry_app has EXECUTE on %/)
  })

  it('huit types : ownership identity_owner + ACL USAGE runtime/migrateur sans PUBLIC', () => {
    for (const t of C.types) {
      assert.match(
        raw,
        new RegExp(`REVOKE ALL ON TYPE public\\.${t} FROM PUBLIC`),
      )
      assert.match(
        raw,
        new RegExp(`GRANT USAGE ON TYPE public\\.${t} TO expiry_runtime`),
      )
    }
    assert.match(raw, /GRANT USAGE ON TYPE public\.%I TO %I/)
    assert.match(raw, /type public\.% owner oid=%; expected expiry_identity_owner/)
    assert.match(raw, /typacl IS NULL \(would imply PUBLIC USAGE\)/)
    assert.match(raw, /PUBLIC has USAGE on type public\.%/)
    assert.match(raw, /expiry_runtime lacks USAGE on type public\.%/)
    assert.match(raw, /SESSION_USER lacks USAGE on type public\.%/)
    assert.match(raw, /aclexplode\(v_typacl\)/)
    // Do not revoke inherent owner rights on the type itself
    assert.doesNotMatch(
      raw,
      /REVOKE\s+(ALL|USAGE)\s+ON TYPE[\s\S]{0,80}FROM expiry_identity_owner/i,
    )
  })

  it('CREATE schema temporaire puis REVOKE ; post refuse CREATE résiduel', () => {
    const grantIdx = raw.indexOf(
      'GRANT CREATE ON SCHEMA public TO expiry_identity_owner',
    )
    const revokeIdx = raw.indexOf(
      'REVOKE CREATE ON SCHEMA public FROM expiry_identity_owner',
    )
    assert.ok(grantIdx >= 0 && revokeIdx > grantIdx)
    assert.match(
      raw,
      /expiry_identity_owner still has explicit CREATE on schema public/,
    )
    assert.match(
      raw,
      /expiry_identity_owner still has effective CREATE on schema public/,
    )
  })

  it('postconditions : DEFINER / search_path / owner / proacl / typacl', () => {
    assert.match(raw, /not SECURITY DEFINER/)
    assert.match(raw, /expected \{search_path=pg_catalog\}/)
    assert.match(raw, /expected expiry_identity_owner/)
    assert.match(raw, /would imply PUBLIC EXECUTE/)
    assert.match(raw, /would imply PUBLIC USAGE/)
    assert.match(raw, /aclexplode/)
    assert.match(raw, /aclexplode\(v_typacl\)/)
    assert.match(raw, /aclexplode\(v_proacl\)/)
  })

  it('hors périmètre : pas de dashboard / parapharma / cleanup / RLS policy', () => {
    assert.doesNotMatch(raw, /admin_dashboard_snapshot/)
    assert.doesNotMatch(raw, /try_create_parapharma_ref/)
    assert.doesNotMatch(raw, /cleanupExpired/)
    assert.doesNotMatch(raw, /CREATE POLICY/i)
    assert.doesNotMatch(raw, /ALTER DATABASE\b/i)
    assert.match(raw, /Pas de bascule DATABASE_URL/)
  })

  it('tokens d’erreur et SQLSTATE présents dans le SQL', () => {
    for (const token of C.errorTokens) {
      if (token === 'expiry:forbidden' || token === 'expiry:reset_invalid') {
        // reserved in registry ; may be unused in SQL bodies (JS-mapped / future)
        continue
      }
      assert.match(raw, new RegExp(token.replace(':', '\\:')))
    }
    assert.match(raw, /ERRCODE = 'P0404'/)
    assert.match(raw, /ERRCODE = 'P0409'/)
    assert.match(raw, /ERRCODE = '22023'/)
    // 23505 must not be swallowed — no EXCEPTION WHEN unique_violation handler
    assert.doesNotMatch(raw, /EXCEPTION[\s\S]{0,80}unique_violation/)
    assert.doesNotMatch(raw, /WHEN SQLSTATE '23505'/)
  })

  it('préexistence refusée ; pas de CREATE OR REPLACE silencieux', () => {
    assert.match(raw, /identity DEFINER objects already present/)
    assert.doesNotMatch(raw, /CREATE OR REPLACE FUNCTION/i)
    assert.doesNotMatch(raw, /CREATE OR REPLACE TYPE/i)
  })

  it('SET LOCAL ROLE identity pour CREATE ; audit_owner pour GRANT append', () => {
    assert.match(raw, /SET LOCAL ROLE expiry_identity_owner/)
    assert.match(raw, /SET LOCAL ROLE expiry_audit_owner/)
    const auditGrant = raw.indexOf('SET LOCAL ROLE expiry_audit_owner')
    const appendGrant = raw.indexOf(
      'GRANT EXECUTE ON FUNCTION public.security_audit_log_append',
    )
    const identitySet = raw.indexOf('SET LOCAL ROLE expiry_identity_owner')
    assert.ok(auditGrant < appendGrant)
    assert.ok(appendGrant < identitySet)
  })
})
