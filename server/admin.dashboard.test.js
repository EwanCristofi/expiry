/**
 * F09 — Dashboard Admin (M019) : équivalence mapping + contrats source.
 * Les mocks ne prouvent pas le comportement PostgreSQL réel.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, afterEach, before, beforeEach, describe, it } from 'node:test'
import {
  getAdminDashboard,
  setAdminSqlFactoryForTests,
} from './admin.js'
import {
  setAuthUserFinderForTests,
  signToken,
} from './auth.js'
import { setPharmacyTrialFinderForTests } from './trial.js'

const PHARMACY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PHARMACY_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const USER_PLATFORM = '11111111-1111-4111-8111-111111111111'
const USER_STAFF = '22222222-2222-4222-8222-222222222222'
const JWT_SECRET = 'test-jwt-secret-16chars-min'

const ORIGINAL_ENV = {
  NODE_ENV: process.env.NODE_ENV,
  JWT_SECRET: process.env.JWT_SECRET,
  ADMIN_USER_ID: process.env.ADMIN_USER_ID,
  ADMIN_EMAIL: process.env.ADMIN_EMAIL,
}

const adminSrc = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'admin.js'),
  'utf8',
)
const m018Src = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'sql', '018_dashboard_owner.sql'),
  'utf8',
)
const m019Src = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'sql', '019_dashboard_definer.sql'),
  'utf8',
)

function restoreEnv() {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

/**
 * @param {unknown} snapshot
 */
function mockSnapshotSql(snapshot) {
  setAdminSqlFactoryForTests(() => {
    /** @param {TemplateStringsArray} strings */
    function sql(strings) {
      const text = Array.from(strings).join(' ')
      assert.match(text, /admin_dashboard_snapshot\(/)
      assert.equal((text.match(/admin_dashboard_snapshot\(/g) || []).length, 1)
      return Promise.resolve([{ snapshot }])
    }
    return sql
  })
}

describe('F09 — getAdminDashboard contrats source', () => {
  it('délègue à public.admin_dashboard_snapshot ; pas de lecture table directe', () => {
    const start = adminSrc.indexOf('export async function getAdminDashboard')
    assert.ok(start >= 0)
    let depth = 0
    let end = adminSrc.indexOf('{', start)
    for (; end < adminSrc.length; end += 1) {
      if (adminSrc[end] === '{') depth += 1
      else if (adminSrc[end] === '}') {
        depth -= 1
        if (depth === 0) {
          end += 1
          break
        }
      }
    }
    const body = adminSrc.slice(start, end)
    assert.match(body, /public\.admin_dashboard_snapshot\(/)
    assert.equal((body.match(/await sql`/g) || []).length, 1)
    assert.doesNotMatch(body, /FROM\s+pharmacies\b/i)
    assert.doesNotMatch(body, /FROM\s+users\b/i)
    assert.doesNotMatch(body, /FROM\s+scans\b/i)
    assert.doesNotMatch(body, /FROM\s+zones_stockage\b/i)
    assert.match(body, /getSql\(\)/)
  })

  it('M018 : pas de SELECT password_hash/reset ; policies dashboard', () => {
    assert.match(m018Src, /scans_dashboard_owner_select/)
    assert.match(m018Src, /zones_dashboard_owner_select/)
    assert.doesNotMatch(
      m018Src,
      /GRANT SELECT[^\n]*password_hash[^\n]*users/i,
    )
    assert.match(m018Src, /'password_hash'/)
    assert.match(m018Src, /'reset_token'/)
  })

  it('M019 : EXECUTE runtime ; pas expiry_app / PUBLIC', () => {
    assert.match(
      m019Src,
      /GRANT EXECUTE ON FUNCTION public\.admin_dashboard_snapshot\(\) TO expiry_runtime/,
    )
    assert.match(
      m019Src,
      /REVOKE ALL ON FUNCTION public\.admin_dashboard_snapshot\(\) FROM PUBLIC/,
    )
    assert.doesNotMatch(
      m019Src,
      /GRANT EXECUTE ON FUNCTION public\.admin_dashboard_snapshot\(\) TO expiry_app/,
    )
    assert.match(m019Src, /expiry_app must not have EXECUTE/)
  })
})

describe('F09 — getAdminDashboard mapping', () => {
  afterEach(() => {
    setAdminSqlFactoryForTests(null)
  })

  it('mapping complet des trois blocs + arrondis + ISO', async () => {
    mockSnapshotSql({
      kpis: {
        pharmacies_active_7d: 2,
        pharmacies_total: 3,
        scans_7d: 10,
        active_lines: 7,
        active_lines_avg_per_pharmacy: 2.3,
        manual_entries: 1,
        scans_total: 10,
        manual_rate_pct: 10.0,
      },
      pharmacies: [
        {
          id: PHARMACY_A,
          nom: 'Alpha',
          code_client: 'A1',
          contact_email: 'admin@a.local',
          status: 'trial',
          created_at: '2024-06-01T10:00:00.000Z',
          trial_ends_at: '2024-06-08T10:00:00.000Z',
          last_activity_at: '2024-06-07T12:00:00.000Z',
          scans_7d: 4,
          scans_30d: 9,
          active_lines: 5,
          due_90d: 2,
        },
        {
          id: PHARMACY_B,
          nom: 'Beta',
          code_client: 'B1',
          contact_email: null,
          status: 'ACTIVE',
          created_at: '2024-05-01T10:00:00.000Z',
          trial_ends_at: null,
          last_activity_at: null,
          scans_7d: 0,
          scans_30d: 0,
          active_lines: 0,
          due_90d: 0,
        },
      ],
      health: {
        oldest_expiry_date: '2023-01-15',
        oldest_scan_at: '2023-02-01T08:30:00.000Z',
        table_counts: {
          pharmacies: 3,
          users: 5,
          zones_stockage: 8,
          scans: 10,
        },
      },
    })

    const dash = await getAdminDashboard()
    assert.deepEqual(dash.kpis, {
      pharmacies_active_7d: 2,
      pharmacies_total: 3,
      scans_7d: 10,
      active_lines: 7,
      active_lines_avg_per_pharmacy: 2.3,
      manual_entries: 1,
      scans_total: 10,
      manual_rate_pct: 10,
    })
    assert.equal(dash.pharmacies.length, 2)
    assert.equal(dash.pharmacies[0].status, 'TRIAL')
    assert.equal(dash.pharmacies[0].status_label, 'Essai')
    assert.equal(dash.pharmacies[0].contact_email, 'admin@a.local')
    assert.equal(dash.pharmacies[0].created_at, '2024-06-01T10:00:00.000Z')
    assert.equal(dash.pharmacies[1].contact_email, null)
    assert.equal(dash.pharmacies[1].last_activity_at, null)
    assert.equal(dash.pharmacies[1].status, 'ACTIVE')
    assert.equal(dash.pharmacies[1].status_label, 'Actif')
    assert.equal(dash.health.oldest_expiry_date, '2023-01-15')
    assert.equal(dash.health.oldest_scan_at, '2023-02-01T08:30:00.000Z')
    assert.deepEqual(dash.health.table_counts, {
      pharmacies: 3,
      users: 5,
      zones_stockage: 8,
      scans: 10,
    })
  })

  it('manual_rate_pct null si aucun scan ; pharmacies [] ; dates null', async () => {
    mockSnapshotSql({
      kpis: {
        pharmacies_active_7d: 0,
        pharmacies_total: 0,
        scans_7d: 0,
        active_lines: 0,
        active_lines_avg_per_pharmacy: 0,
        manual_entries: 0,
        scans_total: 0,
        manual_rate_pct: null,
      },
      pharmacies: [],
      health: {
        oldest_expiry_date: null,
        oldest_scan_at: null,
        table_counts: {
          pharmacies: 0,
          users: 0,
          zones_stockage: 0,
          scans: 0,
        },
      },
    })

    const dash = await getAdminDashboard()
    assert.equal(dash.kpis.manual_rate_pct, null)
    assert.deepEqual(dash.pharmacies, [])
    assert.equal(dash.health.oldest_expiry_date, null)
    assert.equal(dash.health.oldest_scan_at, null)
  })

  it('conserve l’ordre des pharmacies renvoyé par SQL', async () => {
    mockSnapshotSql({
      kpis: {
        pharmacies_active_7d: 0,
        pharmacies_total: 2,
        scans_7d: 0,
        active_lines: 0,
        active_lines_avg_per_pharmacy: 0,
        manual_entries: 0,
        scans_total: 0,
        manual_rate_pct: null,
      },
      pharmacies: [
        { id: PHARMACY_B, nom: 'B', code_client: 'B', status: 'ACTIVE' },
        { id: PHARMACY_A, nom: 'A', code_client: 'A', status: 'SUSPENDED' },
      ],
      health: {
        oldest_expiry_date: null,
        oldest_scan_at: null,
        table_counts: {
          pharmacies: 2,
          users: 0,
          zones_stockage: 0,
          scans: 0,
        },
      },
    })
    const dash = await getAdminDashboard()
    assert.deepEqual(
      dash.pharmacies.map((p) => p.id),
      [PHARMACY_B, PHARMACY_A],
    )
    assert.equal(dash.pharmacies[1].status_label, 'Suspendu')
  })

  it('snapshot absent / malformé → défauts zéro sans throw', async () => {
    mockSnapshotSql(null)
    const dash = await getAdminDashboard()
    assert.equal(dash.kpis.pharmacies_total, 0)
    assert.equal(dash.kpis.manual_rate_pct, null)
    assert.deepEqual(dash.pharmacies, [])
    assert.equal(dash.health.table_counts.scans, 0)
  })
})

describe('F09 — HTTP /api/admin/dashboard authz', () => {
  /** @type {typeof import('./app.js').default} */
  let app

  before(async () => {
    process.env.NODE_ENV = 'test'
    process.env.JWT_SECRET = JWT_SECRET
    delete process.env.ADMIN_EMAIL
    process.env.ADMIN_USER_ID = USER_PLATFORM
    app = (await import(`./app.js?adminDashboard=${Date.now()}`)).default
  })

  after(() => {
    restoreEnv()
    setAdminSqlFactoryForTests(null)
    setAuthUserFinderForTests(null)
    setPharmacyTrialFinderForTests(null)
  })

  beforeEach(() => {
    setPharmacyTrialFinderForTests(async () => ({
      id: PHARMACY_A,
      status: 'ACTIVE',
      trial_ends_at: null,
      trialExpired: false,
      suspended: false,
      accessBlocked: false,
    }))
    mockSnapshotSql({
      kpis: {
        pharmacies_active_7d: 1,
        pharmacies_total: 1,
        scans_7d: 1,
        active_lines: 1,
        active_lines_avg_per_pharmacy: 1,
        manual_entries: 0,
        scans_total: 1,
        manual_rate_pct: 0,
      },
      pharmacies: [],
      health: {
        oldest_expiry_date: null,
        oldest_scan_at: null,
        table_counts: {
          pharmacies: 1,
          users: 1,
          zones_stockage: 0,
          scans: 1,
        },
      },
    })
  })

  afterEach(() => {
    setAdminSqlFactoryForTests(null)
    setAuthUserFinderForTests(null)
  })

  async function tokenFor(userId, email, role = 'admin') {
    setAuthUserFinderForTests(async () => ({
      id: userId,
      email,
      role,
      pharmacy_id: PHARMACY_A,
      session_version: 0,
      is_active: true,
    }))
    return signToken({
      id: userId,
      email,
      role,
      pharmacy_id: PHARMACY_A,
      session_version: 0,
    })
  }

  it('401 sans authentification', async () => {
    const res = await app.request('http://localhost/api/admin/dashboard')
    assert.equal(res.status, 401)
  })

  it('403 pour un utilisateur non plateforme', async () => {
    const token = await tokenFor(USER_STAFF, 'staff@test.local')
    const res = await app.request('http://localhost/api/admin/dashboard', {
      headers: { Authorization: `Bearer ${token}` },
    })
    assert.equal(res.status, 403)
  })

  it('200 pour un administrateur plateforme + contrat JSON', async () => {
    const token = await tokenFor(USER_PLATFORM, 'platform@test.local')
    const res = await app.request('http://localhost/api/admin/dashboard', {
      headers: { Authorization: `Bearer ${token}` },
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.ok(body.kpis)
    assert.ok(Array.isArray(body.pharmacies))
    assert.ok(body.health?.table_counts)
    assert.equal(body.kpis.pharmacies_total, 1)
    assert.equal(body.kpis.manual_rate_pct, 0)
  })
})
