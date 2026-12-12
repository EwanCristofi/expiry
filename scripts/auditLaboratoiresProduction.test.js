/**
 * Tests auditLaboratoiresProduction — gardes cible, SQL lecture seule, interprétation.
 * Aucune connexion Neon.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { CliSafeError } from './cliSafeError.js'
import {
  ALLOWED_PRODUCTION_DATABASE,
  ALLOWED_PRODUCTION_HOSTNAME,
  AUDIT_TRANSACTION_OPTIONS,
  CATALOG_RESULT_COUNT,
  EXPECTED_SCHEMA_PRIVILEGES,
  EXPECTED_SESSION_USER,
  M026_TABLES,
  M028_FUNCTIONS,
  TABLE_PRIVILEGES_CHECKED,
  assertAllowedM026Table,
  assertAllowedProductionTarget,
  assertConnectedOwnerRole,
  assertReadOnlySql,
  buildAuditCatalogQueries,
  buildCountQueries,
  computeAuditOk,
  firstRow,
  interpretAuditResults,
  interpretDefaultAclPublic,
  interpretFocusMemberships,
  interpretFunctionAcl,
  interpretFunctionEffective,
  interpretM026TableOwners,
  interpretOwnerMembership,
  interpretSchemaNspacl,
  isBootstrapMembership,
  isOperationalMembership,
  isRuntimeAppMembership,
  requireDatabaseUrlProduction,
  runLaboratoiresProductionAudit,
} from './auditLaboratoiresProduction.js'

const PROD_URL = `postgresql://neondb_owner:secret@${ALLOWED_PRODUCTION_HOSTNAME}/${ALLOWED_PRODUCTION_DATABASE}`

function catalogFixture(overrides = {}) {
  const identity = {
    database: 'neondb',
    session_user: 'neondb_owner',
    current_user: 'neondb_owner',
    transaction_read_only: 'on',
    ...(overrides.identity ?? {}),
  }
  const tables =
    overrides.tables ??
    M026_TABLES.map((table_name) => ({ table_name, present: false }))
  const roles = overrides.roles ?? [
    { rolname: 'expiry_app', rolcanlogin: false, rolinherit: false },
    {
      rolname: 'expiry_laboratoires_owner',
      rolcanlogin: false,
      rolinherit: false,
      rolsuper: false,
      rolbypassrls: false,
      rolcreatedb: false,
      rolcreaterole: false,
    },
    { rolname: 'expiry_runtime', rolcanlogin: true, rolinherit: false },
  ]
  const membership = overrides.membership ?? [
    {
      member: 'neondb_owner',
      role: 'expiry_laboratoires_owner',
      set_option: true,
      inherit_option: false,
      admin_option: false,
      grantor: 'neondb_owner',
    },
    {
      member: 'expiry_runtime',
      role: 'expiry_app',
      set_option: true,
      inherit_option: false,
      admin_option: false,
      grantor: 'neondb_owner',
    },
  ]
  const functions = overrides.functions ?? [
    {
      identity: 'admin_laboratoire_alias_create(uuid,text)',
      present: false,
    },
    { identity: 'admin_laboratoire_create(text)', present: false },
    { identity: 'admin_laboratoire_get(uuid)', present: false },
    {
      identity: 'admin_laboratoires_list(text,integer,integer)',
      present: false,
    },
  ]
  const fnAcl = overrides.fnAcl ?? []
  const fnEffective = overrides.fnEffective ?? []
  const tableAcls = overrides.tableAcls ?? []
  const tableEffective = overrides.tableEffective ?? []
  const schema = overrides.schema ?? [
    { rolname: 'expiry_app', usage: true, create_priv: false },
    {
      rolname: 'expiry_laboratoires_owner',
      usage: true,
      create_priv: false,
    },
    { rolname: 'expiry_runtime', usage: true, create_priv: false },
  ]
  const nspacl =
    overrides.nspacl ??
    [
      {
        schema_name: 'public',
        acl_is_null: false,
        grantee: 'expiry_app',
        privilege: 'USAGE',
        grantable: false,
        grantor: 'neondb_owner',
      },
      {
        schema_name: 'public',
        acl_is_null: false,
        grantee: 'expiry_laboratoires_owner',
        privilege: 'USAGE',
        grantable: false,
        grantor: 'neondb_owner',
      },
      {
        schema_name: 'public',
        acl_is_null: false,
        grantee: 'expiry_runtime',
        privilege: 'USAGE',
        grantable: false,
        grantor: 'neondb_owner',
      },
    ]
  const defaultAcl = overrides.defaultAcl ?? []
  const tableOwners =
    overrides.tableOwners ??
    M026_TABLES.map((table_name) => ({
      table_name,
      schema_name: null,
      owner: null,
      present: false,
    }))

  return [
    [identity],
    tables,
    roles,
    membership,
    functions,
    fnAcl,
    fnEffective,
    tableAcls,
    tableEffective,
    schema,
    nspacl,
    defaultAcl,
    tableOwners,
  ]
}

function ownerSelectInsertAcls(grantable = false) {
  /** @type {any[]} */
  const rows = []
  for (const table of ['laboratoires_ref', 'laboratoires_aliases']) {
    for (const privilege of ['SELECT', 'INSERT']) {
      rows.push({
        table_name: table,
        role_name: 'expiry_laboratoires_owner',
        privilege,
        allowed: true,
        grantable,
      })
    }
  }
  return rows
}

describe('auditLaboratoiresProduction — config', () => {
  it('exige DATABASE_URL_PRODUCTION exclusivement', () => {
    assert.throws(
      () => requireDatabaseUrlProduction({}),
      (err) =>
        err instanceof CliSafeError &&
        err.code === 'MISSING_DATABASE_URL_PRODUCTION',
    )
    assert.throws(
      () =>
        requireDatabaseUrlProduction({
          DATABASE_URL: PROD_URL,
          DATABASE_URL_CLONE: PROD_URL,
        }),
      (err) => err.code === 'MISSING_DATABASE_URL_PRODUCTION',
    )
    assert.equal(
      requireDatabaseUrlProduction({ DATABASE_URL_PRODUCTION: PROD_URL }),
      PROD_URL,
    )
  })

  it('refuse host / base / user URL hors Production avant connexion', () => {
    assert.throws(
      () =>
        assertAllowedProductionTarget({
          hostname:
            'ep-billowing-tree-b9rg951n-pooler.c-7.eu-central-1.aws.neon.tech',
          database: 'neondb',
          username: 'neondb_owner',
        }),
      (err) => err.code === 'TARGET_NOT_ALLOWED',
    )
    assert.throws(
      () =>
        assertAllowedProductionTarget({
          hostname: ALLOWED_PRODUCTION_HOSTNAME,
          database: 'neondb',
          username: 'expiry_runtime',
        }),
      (err) => err.code === 'ROLE_NOT_ALLOWED',
    )
    assert.doesNotThrow(() =>
      assertAllowedProductionTarget({
        hostname: ALLOWED_PRODUCTION_HOSTNAME,
        database: ALLOWED_PRODUCTION_DATABASE,
        username: EXPECTED_SESSION_USER,
      }),
    )
  })
})

describe('auditLaboratoiresProduction — session role', () => {
  it('échoue proprement si session_user ou current_user ≠ neondb_owner', () => {
    assert.throws(
      () =>
        assertConnectedOwnerRole({
          session_user: 'expiry_runtime',
          current_user: 'expiry_runtime',
        }),
      (err) =>
        err instanceof CliSafeError && err.code === 'SESSION_ROLE_MISMATCH',
    )
    assert.doesNotThrow(() =>
      assertConnectedOwnerRole({
        session_user: 'neondb_owner',
        current_user: 'neondb_owner',
      }),
    )
  })

  it('interpretAuditResults throw si rôle session inattendu', () => {
    const catalog = catalogFixture({
      identity: { session_user: 'somebody', current_user: 'somebody' },
    })
    assert.throws(
      () =>
        interpretAuditResults(catalog, {
          hostname: ALLOWED_PRODUCTION_HOSTNAME,
          database: 'neondb',
        }),
      (err) => err.code === 'SESSION_ROLE_MISMATCH',
    )
  })
})

describe('auditLaboratoiresProduction — SQL lecture seule', () => {
  it('bloque les mots-clés d’écriture', () => {
    assert.throws(
      () => assertReadOnlySql('INSERT INTO public.laboratoires_ref DEFAULT VALUES'),
      (err) => err.code === 'AUDIT_WRITE_ATTEMPT',
    )
    assert.doesNotThrow(() =>
      assertReadOnlySql(
        `SELECT has_schema_privilege(r.rolname, 'public', 'CREATE') FROM t`,
      ),
    )
  })

  it('buildAuditCatalogQueries : 13 SELECT, MAINTAIN, nspacl, default_acl, owners', () => {
    /** @type {string[]} */
    const texts = []
    const sql = {
      query: (text) => {
        texts.push(text)
        return text
      },
    }
    const queries = buildAuditCatalogQueries(sql)
    assert.equal(queries.length, CATALOG_RESULT_COUNT)
    assert.equal(CATALOG_RESULT_COUNT, 13)
    assert.ok(texts.every((t) => /^\s*SELECT/i.test(t)))
    assert.ok(
      texts.every((t) => {
        try {
          assertReadOnlySql(t)
          return true
        } catch {
          return false
        }
      }),
    )
    assert.ok(TABLE_PRIVILEGES_CHECKED.includes('MAINTAIN'))
    assert.ok(texts.some((t) => /'MAINTAIN'/.test(t) || /MAINTAIN/.test(t)))
    const fnAcl = texts.find(
      (t) => /aclexplode/i.test(t) && /proacl|acldefault\('f'/i.test(t),
    )
    assert.ok(fnAcl)
    assert.match(fnAcl, /is_grantable/)
    const tableAcl = texts.find(
      (t) => /aclexplode/i.test(t) && /relacl/i.test(t),
    )
    assert.ok(tableAcl)
    assert.match(tableAcl, /x\.is_grantable\s+AS\s+grantable/i)
    assert.ok(texts.some((t) => /has_function_privilege/i.test(t)))
    assert.ok(texts.some((t) => /has_table_privilege/i.test(t)))
    assert.ok(
      texts.some((t) => /pg_auth_members/i.test(t) && /ANY \(\$1/i.test(t)),
    )
    assert.ok(texts.some((t) => /nspacl/i.test(t) && /aclexplode/i.test(t)))
    const nspaclSql = texts.find((t) => /nspacl/i.test(t) && /aclexplode/i.test(t))
    assert.ok(nspaclSql)
    assert.match(nspaclSql, /x\.grantor/)
    assert.match(nspaclSql, /#oid:' \|\| x\.grantor::text/)
    assert.ok(texts.some((t) => /pg_default_acl/i.test(t)))
    assert.ok(texts.some((t) => /relowner/i.test(t)))
    assert.doesNotMatch(texts.join('\n'), /\bCALL\b/i)
  })

  it('buildCountQueries : allowlist', () => {
    const texts = []
    const sql = {
      query: (text) => {
        texts.push(text)
        return text
      },
    }
    assert.equal(buildCountQueries(sql, ['laboratoires_ref']).length, 1)
    assert.throws(
      () => assertAllowedM026Table('users'),
      (err) => err.code === 'TABLE_NOT_ALLOWED',
    )
    assert.equal(AUDIT_TRANSACTION_OPTIONS.readOnly, true)
  })
})

describe('auditLaboratoiresProduction — membership', () => {
  it('formes A/B et runtime∈app', () => {
    assert.equal(
      isOperationalMembership({
        member: 'neondb_owner',
        set_option: true,
        inherit_option: false,
        admin_option: false,
        grantor: 'neondb_owner',
      }),
      true,
    )
    assert.equal(
      isBootstrapMembership({
        member: 'neondb_owner',
        set_option: false,
        inherit_option: false,
        admin_option: true,
        grantor: 'cloud_admin',
      }),
      true,
    )
    assert.equal(
      isRuntimeAppMembership({
        member: 'expiry_runtime',
        role: 'expiry_app',
        set_option: true,
        inherit_option: false,
        admin_option: false,
      }),
      true,
    )
    assert.equal(
      isRuntimeAppMembership({
        member: 'expiry_runtime',
        role: 'expiry_app',
        set_option: true,
        inherit_option: true,
        admin_option: false,
      }),
      false,
    )
  })

  it('détecte owner↔runtime interdit et INHERIT TRUE risqué', () => {
    const findings = interpretFocusMemberships(
      [
        {
          member: 'neondb_owner',
          role: 'expiry_laboratoires_owner',
          set_option: true,
          inherit_option: false,
          admin_option: false,
          grantor: 'neondb_owner',
        },
        {
          member: 'expiry_runtime',
          role: 'expiry_laboratoires_owner',
          set_option: true,
          inherit_option: false,
          admin_option: false,
          grantor: 'neondb_owner',
        },
        {
          member: 'expiry_runtime',
          role: 'expiry_app',
          set_option: true,
          inherit_option: true,
          admin_option: false,
          grantor: 'neondb_owner',
        },
      ],
      { ownerPresent: true, runtimePresent: true, appPresent: true },
    )
    assert.equal(
      findings.find((f) => f.check === 'm027.membership.forbidden_owner_peer')
        ?.status,
      'INATTENDU',
    )
    assert.equal(
      findings.find((f) => f.check === 'm014.membership.inherit_risk')?.status,
      'INATTENDU',
    )
    assert.equal(
      findings.find((f) => f.check === 'm014.membership.runtime_in_app')
        ?.status,
      'INATTENDU',
    )
  })

  it('interpretOwnerMembership A / vide', () => {
    assert.equal(interpretOwnerMembership([], true).status, 'INATTENDU')
    assert.equal(interpretOwnerMembership([], false).status, 'ABSENT')
  })
})

describe('auditLaboratoiresProduction — fonctions EXECUTE', () => {
  it('ACL : runtime ok ; PUBLIC/app/grantable/unexpected → INATTENDU', () => {
    const id = 'admin_laboratoires_list(text,integer,integer)'
    assert.equal(
      interpretFunctionAcl(
        id,
        [
          { grantee: 'expiry_runtime', grantable: false },
          { grantee: 'neondb_owner', grantable: false },
        ],
        true,
      ).status,
      'OK',
    )
    assert.equal(
      interpretFunctionAcl(
        id,
        [
          { grantee: 'expiry_runtime', grantable: false },
          { grantee: 'PUBLIC', grantable: false },
        ],
        true,
      ).status,
      'INATTENDU',
    )
    assert.equal(
      interpretFunctionAcl(
        id,
        [
          { grantee: 'expiry_runtime', grantable: false },
          { grantee: 'expiry_app', grantable: false },
        ],
        true,
      ).status,
      'INATTENDU',
    )
    assert.match(
      interpretFunctionAcl(
        id,
        [{ grantee: 'expiry_runtime', grantable: true }],
        true,
      ).detail,
      /grantable_unexpected/,
    )
    assert.match(
      interpretFunctionAcl(
        id,
        [
          { grantee: 'expiry_runtime', grantable: false },
          { grantee: 'random_role', grantable: false },
        ],
        true,
      ).detail,
      /unexpected=\[random_role\]/,
    )
  })

  it('effectif : runtime true / app false', () => {
    const id = 'admin_laboratoire_get(uuid)'
    assert.equal(
      interpretFunctionEffective(
        id,
        new Map([
          ['expiry_runtime', true],
          ['expiry_app', false],
        ]),
        true,
      ).status,
      'OK',
    )
    assert.equal(
      interpretFunctionEffective(
        id,
        new Map([
          ['expiry_runtime', true],
          ['expiry_app', true],
        ]),
        true,
      ).status,
      'INATTENDU',
    )
  })
})

describe('auditLaboratoiresProduction — ACL tables / MAINTAIN', () => {
  it('MAINTAIN dans les privilèges contrôlés', () => {
    assert.ok(TABLE_PRIVILEGES_CHECKED.includes('MAINTAIN'))
  })

  it('MAINTAIN direct inattendu → INATTENDU', () => {
    const catalog = catalogFixture({
      tables: M026_TABLES.map((table_name) => ({
        table_name,
        present: true,
      })),
      tableAcls: [
        ...ownerSelectInsertAcls(false),
        {
          table_name: 'laboratoires_ref',
          role_name: 'expiry_laboratoires_owner',
          privilege: 'MAINTAIN',
          allowed: true,
          grantable: false,
        },
      ],
      tableEffective: [],
    })
    const findings = interpretAuditResults(
      catalog,
      { hostname: ALLOWED_PRODUCTION_HOSTNAME, database: 'neondb' },
      M026_TABLES.map((table_name) => ({ table_name, row_count: 0 })),
    )
    assert.equal(
      findings.find(
        (f) => f.check === 'acl.direct.expiry_laboratoires_owner.laboratoires_ref',
      )?.status,
      'INATTENDU',
    )
  })

  it('grantable true / false sur owner SELECT', () => {
    const okCatalog = catalogFixture({
      tables: M026_TABLES.map((t) => ({ table_name: t, present: true })),
      tableAcls: ownerSelectInsertAcls(false),
    })
    const okFindings = interpretAuditResults(
      okCatalog,
      { hostname: ALLOWED_PRODUCTION_HOSTNAME, database: 'neondb' },
      M026_TABLES.map((table_name) => ({ table_name, row_count: 0 })),
    )
    assert.equal(
      okFindings.find(
        (f) => f.check === 'acl.direct.expiry_laboratoires_owner.laboratoires_ref',
      )?.status,
      'OK',
    )

    const badCatalog = catalogFixture({
      tables: M026_TABLES.map((t) => ({ table_name: t, present: true })),
      tableAcls: ownerSelectInsertAcls(true),
    })
    const badFindings = interpretAuditResults(
      badCatalog,
      { hostname: ALLOWED_PRODUCTION_HOSTNAME, database: 'neondb' },
      M026_TABLES.map((table_name) => ({ table_name, row_count: 0 })),
    )
    assert.equal(
      badFindings.find(
        (f) => f.check === 'acl.direct.expiry_laboratoires_owner.laboratoires_ref',
      )?.status,
      'INATTENDU',
    )
  })

  it('distingue droit direct vs effectif hérité', () => {
    const catalog = catalogFixture({
      tables: M026_TABLES.map((t) => ({ table_name: t, present: true })),
      tableAcls: [],
      tableEffective: [
        {
          table_name: 'laboratoires_ref',
          role_name: 'expiry_runtime',
          privilege: 'SELECT',
          effective: true,
          maintain_na: false,
        },
      ],
    })
    const findings = interpretAuditResults(
      catalog,
      { hostname: ALLOWED_PRODUCTION_HOSTNAME, database: 'neondb' },
      M026_TABLES.map((table_name) => ({ table_name, row_count: 0 })),
    )
    assert.equal(
      findings.find((f) => f.check === 'acl.direct.expiry_runtime.laboratoires_ref')
        ?.status,
      'OK',
    )
    const eff = findings.find(
      (f) => f.check === 'acl.effective.expiry_runtime.laboratoires_ref',
    )
    assert.equal(eff?.status, 'INATTENDU')
    assert.match(eff?.detail ?? '', /inherited_unexpected=\[SELECT\]/)
  })

  it('compte ABSENT si table absente', () => {
    const findings = interpretAuditResults(
      catalogFixture({
        tables: [
          { table_name: 'laboratoires_ref', present: true },
          { table_name: 'laboratoires_aliases', present: false },
          { table_name: 'laboratoires_medicaments', present: false },
          { table_name: 'laboratoires_parapharma', present: false },
        ],
      }),
      { hostname: ALLOWED_PRODUCTION_HOSTNAME, database: 'neondb' },
      [{ table_name: 'laboratoires_ref', row_count: 2 }],
    )
    assert.equal(
      findings.find((f) => f.check === 'm026.count.laboratoires_ref')?.status,
      'OK',
    )
    assert.equal(
      findings.find((f) => f.check === 'm026.count.laboratoires_aliases')
        ?.status,
      'ABSENT',
    )
  })
})

describe('auditLaboratoiresProduction — ok global / schéma', () => {
  it('computeAuditOk : false si tout ABSENT', () => {
    const findings = interpretAuditResults(
      catalogFixture({
        roles: [
          { rolname: 'expiry_app' },
          { rolname: 'expiry_laboratoires_owner' },
          { rolname: 'expiry_runtime' },
        ],
        membership: [],
        schema: [
          { rolname: 'expiry_app' },
          { rolname: 'expiry_laboratoires_owner' },
          { rolname: 'expiry_runtime' },
        ],
      }),
      { hostname: ALLOWED_PRODUCTION_HOSTNAME, database: 'neondb' },
      [],
    )
    assert.ok(findings.some((f) => f.status === 'ABSENT'))
    assert.equal(computeAuditOk(findings), false)
  })

  it('computeAuditOk strict OK only', () => {
    assert.equal(computeAuditOk([]), false)
    assert.equal(computeAuditOk([{ status: 'OK' }, { status: 'ABSENT' }]), false)
    assert.equal(computeAuditOk([{ status: 'OK' }, { status: 'OK' }]), true)
  })

  it('schéma USAGE+CREATE pour les 3 rôles', () => {
    assert.deepEqual(EXPECTED_SCHEMA_PRIVILEGES.expiry_laboratoires_owner, {
      usage: true,
      create: false,
    })
    assert.deepEqual(EXPECTED_SCHEMA_PRIVILEGES.expiry_runtime, {
      usage: true,
      create: false,
    })
    assert.deepEqual(EXPECTED_SCHEMA_PRIVILEGES.expiry_app, {
      usage: true,
      create: false,
    })
    const findings = interpretAuditResults(
      catalogFixture(),
      { hostname: ALLOWED_PRODUCTION_HOSTNAME, database: 'neondb' },
      [],
    )
    for (const role of Object.keys(EXPECTED_SCHEMA_PRIVILEGES)) {
      assert.equal(
        findings.find((f) => f.check === `acl.schema.${role}`)?.status,
        'OK',
      )
    }
    const bad = interpretAuditResults(
      catalogFixture({
        schema: [
          { rolname: 'expiry_app', usage: true, create_priv: true },
          {
            rolname: 'expiry_laboratoires_owner',
            usage: true,
            create_priv: false,
          },
          { rolname: 'expiry_runtime', usage: false, create_priv: false },
        ],
      }),
      { hostname: ALLOWED_PRODUCTION_HOSTNAME, database: 'neondb' },
      [],
    )
    assert.equal(
      bad.find((f) => f.check === 'acl.schema.expiry_app')?.status,
      'INATTENDU',
    )
    assert.equal(
      bad.find((f) => f.check === 'acl.schema.expiry_runtime')?.status,
      'INATTENDU',
    )
  })
})

describe('auditLaboratoiresProduction — nspacl / default_acl / owners', () => {
  it('nspacl NULL : pas d’inférence PUBLIC', () => {
    const findings = interpretSchemaNspacl(
      [
        {
          schema_name: 'public',
          acl_is_null: true,
          grantee: null,
          privilege: null,
          grantable: null,
          grantor: null,
        },
      ],
      new Map([['expiry_runtime', { usage: true, create_priv: false }]]),
    )
    const nsp = findings.find((f) => f.check === 'acl.schema.nspacl.public')
    assert.equal(nsp?.status, 'OK')
    assert.match(nsp?.detail ?? '', /nspacl=NULL/)
    assert.doesNotMatch(nsp?.detail ?? '', /entries=\[/)
    assert.doesNotMatch(nsp?.detail ?? '', /@/)
    const src = findings.find(
      (f) => f.check === 'acl.schema.usage_source.expiry_runtime',
    )
    assert.equal(src?.status, 'OK')
    assert.match(src?.detail ?? '', /source=none_in_nspacl/)
    assert.match(src?.detail ?? '', /public_usage=false/)
    assert.match(src?.detail ?? '', /direct=false/)
  })

  it('nspacl : USAGE via PUBLIC explicite', () => {
    const findings = interpretSchemaNspacl(
      [
        {
          schema_name: 'public',
          acl_is_null: false,
          grantee: 'PUBLIC',
          privilege: 'USAGE',
          grantable: false,
          grantor: 'cloud_admin',
        },
      ],
      new Map([['expiry_runtime', { usage: true, create_priv: false }]]),
    )
    assert.match(
      findings.find((f) => f.check === 'acl.schema.usage_source.expiry_runtime')
        ?.detail ?? '',
      /source=via_PUBLIC/,
    )
  })

  it('nspacl : attribution directe expiry_runtime', () => {
    const findings = interpretSchemaNspacl(
      [
        {
          schema_name: 'public',
          acl_is_null: false,
          grantee: 'expiry_runtime',
          privilege: 'USAGE',
          grantable: false,
          grantor: 'neondb_owner',
        },
      ],
      new Map([['expiry_runtime', { usage: true, create_priv: false }]]),
    )
    assert.match(
      findings.find((f) => f.check === 'acl.schema.usage_source.expiry_runtime')
        ?.detail ?? '',
      /source=direct/,
    )
  })

  it('nspacl : grantor tracé pour USAGE direct et PUBLIC (grantors distincts)', () => {
    const findings = interpretSchemaNspacl(
      [
        {
          schema_name: 'public',
          acl_is_null: false,
          grantee: 'expiry_runtime',
          privilege: 'USAGE',
          grantable: false,
          grantor: 'neondb_owner',
        },
        {
          schema_name: 'public',
          acl_is_null: false,
          grantee: 'PUBLIC',
          privilege: 'USAGE',
          grantable: false,
          grantor: 'cloud_admin',
        },
      ],
      new Map([['expiry_runtime', { usage: true, create_priv: false }]]),
    )
    const nsp = findings.find((f) => f.check === 'acl.schema.nspacl.public')
    assert.equal(nsp?.status, 'OK')
    assert.match(nsp?.detail ?? '', /expiry_runtime:USAGE@neondb_owner/)
    assert.match(nsp?.detail ?? '', /PUBLIC:USAGE@cloud_admin/)
    assert.match(
      findings.find((f) => f.check === 'acl.schema.usage_source.expiry_runtime')
        ?.detail ?? '',
      /source=via_PUBLIC\+direct/,
    )
  })

  it('nspacl : grantor #oid fallback dans le détail', () => {
    const findings = interpretSchemaNspacl(
      [
        {
          schema_name: 'public',
          acl_is_null: false,
          grantee: 'expiry_runtime',
          privilege: 'USAGE',
          grantable: false,
          grantor: '#oid:12345',
        },
      ],
      new Map([['expiry_runtime', { usage: true, create_priv: false }]]),
    )
    assert.match(
      findings.find((f) => f.check === 'acl.schema.nspacl.public')?.detail ?? '',
      /expiry_runtime:USAGE@#oid:12345/,
    )
    assert.match(
      findings.find((f) => f.check === 'acl.schema.usage_source.expiry_runtime')
        ?.detail ?? '',
      /source=direct/,
    )
  })

  it('nspacl : absence de USAGE effectif', () => {
    const findings = interpretSchemaNspacl(
      [
        {
          schema_name: 'public',
          acl_is_null: false,
          grantee: 'expiry_app',
          privilege: 'USAGE',
          grantable: false,
        },
      ],
      new Map([['expiry_runtime', { usage: false, create_priv: false }]]),
    )
    assert.match(
      findings.find((f) => f.check === 'acl.schema.usage_source.expiry_runtime')
        ?.detail ?? '',
      /source=absent_effectif/,
    )
  })

  it('ne déduit pas USAGE depuis membership (contrat interpréteur)', () => {
    // Même sans ligne nspacl runtime, source ≠ membership : none_in_nspacl si effectif true.
    const findings = interpretSchemaNspacl(
      [
        {
          schema_name: 'public',
          acl_is_null: false,
          grantee: 'expiry_app',
          privilege: 'USAGE',
          grantable: false,
        },
      ],
      new Map([['expiry_runtime', { usage: true, create_priv: false }]]),
    )
    const detail =
      findings.find((f) => f.check === 'acl.schema.usage_source.expiry_runtime')
        ?.detail ?? ''
    assert.match(detail, /source=none_in_nspacl/)
    assert.doesNotMatch(detail, /membership|expiry_app→|inherit/i)
  })

  it('pg_default_acl vide → OK informatif', () => {
    const f = interpretDefaultAclPublic([])
    assert.equal(f.status, 'OK')
    assert.match(f.detail, /aucun pg_default_acl/)
  })

  it('pg_default_acl non vide reste informatif (pas source USAGE)', () => {
    const f = interpretDefaultAclPublic([
      {
        role_name: 'neondb_owner',
        schema_name: 'public',
        objtype: 'r',
        grantee: 'expiry_runtime',
        privilege: 'SELECT',
        grantable: false,
      },
    ])
    assert.equal(f.status, 'OK')
    assert.match(f.detail, /informatif/)
    assert.doesNotMatch(f.check, /usage_source/)
  })

  it('propriétaires des quatre tables M026', () => {
    const absent = interpretM026TableOwners([])
    assert.equal(absent.length, 4)
    assert.ok(absent.every((f) => f.status === 'ABSENT'))

    const present = interpretM026TableOwners(
      M026_TABLES.map((table_name) => ({
        table_name,
        schema_name: 'public',
        owner: 'neondb_owner',
        present: true,
      })),
    )
    assert.equal(present.length, 4)
    for (const table of M026_TABLES) {
      const f = present.find((x) => x.check === `m026.owner.${table}`)
      assert.equal(f?.status, 'OK')
      assert.match(f?.detail ?? '', /owner=neondb_owner/)
      assert.match(f?.detail ?? '', /schema=public/)
    }
  })

  it('owner absent → ACL/schéma ABSENT NON APPLICABLE (pas INATTENDU)', () => {
    const findings = interpretAuditResults(
      catalogFixture({
        roles: [
          { rolname: 'expiry_app', rolcanlogin: false, rolinherit: false },
          { rolname: 'expiry_runtime', rolcanlogin: true, rolinherit: false },
        ],
        membership: [
          {
            member: 'expiry_runtime',
            role: 'expiry_app',
            set_option: true,
            inherit_option: false,
            admin_option: false,
            grantor: 'neondb_owner',
          },
        ],
        tables: M026_TABLES.map((table_name) => ({
          table_name,
          present: true,
        })),
        schema: [
          { rolname: 'expiry_app', usage: true, create_priv: false },
          { rolname: 'expiry_runtime', usage: true, create_priv: false },
        ],
        tableOwners: M026_TABLES.map((table_name) => ({
          table_name,
          schema_name: 'public',
          owner: 'neondb_owner',
          present: true,
        })),
      }),
      { hostname: ALLOWED_PRODUCTION_HOSTNAME, database: 'neondb' },
      M026_TABLES.map((table_name) => ({ table_name, row_count: 0 })),
    )

    assert.equal(
      findings.find((f) => f.check === 'm027.role.expiry_laboratoires_owner')
        ?.status,
      'ABSENT',
    )
    assert.equal(
      findings.find((f) => f.check === 'acl.schema.expiry_laboratoires_owner')
        ?.status,
      'ABSENT',
    )
    assert.match(
      findings.find((f) => f.check === 'acl.schema.expiry_laboratoires_owner')
        ?.detail ?? '',
      /NON APPLICABLE/,
    )
    assert.equal(
      findings.find(
        (f) =>
          f.check === 'acl.direct.expiry_laboratoires_owner.laboratoires_ref',
      )?.status,
      'ABSENT',
    )
    assert.match(
      findings.find(
        (f) =>
          f.check === 'acl.direct.expiry_laboratoires_owner.laboratoires_ref',
      )?.detail ?? '',
      /NON APPLICABLE/,
    )
    assert.equal(
      findings.find(
        (f) =>
          f.check ===
          'acl.effective.expiry_laboratoires_owner.laboratoires_ref',
      )?.status,
      'ABSENT',
    )
    // Contrôles runtime/app restent stricts
    assert.equal(
      findings.find((f) => f.check === 'acl.schema.expiry_runtime')?.status,
      'OK',
    )
    assert.equal(computeAuditOk(findings), false)
  })

  it('owner présent + ACL incorrectes → INATTENDU (contrôles M027 stricts)', () => {
    const findings = interpretAuditResults(
      catalogFixture({
        tables: M026_TABLES.map((table_name) => ({
          table_name,
          present: true,
        })),
        tableAcls: [],
        tableOwners: M026_TABLES.map((table_name) => ({
          table_name,
          schema_name: 'public',
          owner: 'neondb_owner',
          present: true,
        })),
      }),
      { hostname: ALLOWED_PRODUCTION_HOSTNAME, database: 'neondb' },
      M026_TABLES.map((table_name) => ({ table_name, row_count: 0 })),
    )
    assert.equal(
      findings.find((f) => f.check === 'm027.role.expiry_laboratoires_owner')
        ?.status,
      'OK',
    )
    assert.equal(
      findings.find(
        (f) =>
          f.check === 'acl.direct.expiry_laboratoires_owner.laboratoires_ref',
      )?.status,
      'INATTENDU',
    )
    assert.equal(
      findings.find((f) => f.check === 'acl.schema.expiry_laboratoires_owner')
        ?.status,
      'OK',
    )
  })
})

describe('auditLaboratoiresProduction — run mock', () => {
  it('refuse clone sans transaction', async () => {
    let transactions = 0
    await assert.rejects(
      () =>
        runLaboratoiresProductionAudit({
          env: {
            DATABASE_URL_PRODUCTION: `postgresql://neondb_owner:x@ep-billowing-tree-b9rg951n-pooler.c-7.eu-central-1.aws.neon.tech/neondb`,
          },
          createClient: () => ({
            query: () => ({}),
            transaction: async () => {
              transactions += 1
              return []
            },
          }),
          log: () => {},
        }),
      (err) => err.code === 'TARGET_NOT_ALLOWED',
    )
    assert.equal(transactions, 0)
  })

  it('interrompt si identity ≠ neondb_owner', async () => {
    let transactions = 0
    await assert.rejects(
      () =>
        runLaboratoiresProductionAudit({
          env: { DATABASE_URL_PRODUCTION: PROD_URL },
          createClient: () => ({
            query: (text, params) => ({ text, params }),
            transaction: async () => {
              transactions += 1
              return catalogFixture({
                identity: {
                  session_user: 'cloud_admin',
                  current_user: 'cloud_admin',
                },
              })
            },
          }),
          log: () => {},
        }),
      (err) => err.code === 'SESSION_ROLE_MISMATCH',
    )
    assert.equal(transactions, 1)
  })

  it('deux transactions READ ONLY catalogue puis COUNT', async () => {
    const txnOpts = []
    const result = await runLaboratoiresProductionAudit({
      env: { DATABASE_URL_PRODUCTION: PROD_URL },
      createClient: () => ({
        query: (text, params) => ({ text, params }),
        transaction: async (queries, opts) => {
          txnOpts.push(opts)
          if (txnOpts.length === 1) {
            assert.equal(queries.length, CATALOG_RESULT_COUNT)
            return catalogFixture({
              tables: [
                { table_name: 'laboratoires_aliases', present: false },
                { table_name: 'laboratoires_medicaments', present: false },
                { table_name: 'laboratoires_parapharma', present: true },
                { table_name: 'laboratoires_ref', present: true },
              ],
            })
          }
          return [
            [{ table_name: 'laboratoires_parapharma', row_count: 3 }],
            [{ table_name: 'laboratoires_ref', row_count: 7 }],
          ]
        },
      }),
      log: () => {},
    })
    assert.equal(txnOpts.length, 2)
    assert.ok(txnOpts.every((o) => o?.readOnly === true))
    assert.equal(
      result.findings.find((f) => f.check === 'm026.count.laboratoires_ref')
        ?.detail,
      'rows=7',
    )
    assert.equal(result.ok, false)
    assert.equal(firstRow([{ a: 1 }])?.a, 1)
    assert.equal(M028_FUNCTIONS.length, 4)
  })
})
