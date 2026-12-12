/**
 * Admin laboratoires M029 — génériques / non classés / set_generique.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { after, afterEach, before, beforeEach, describe, it } from 'node:test'
import {
  LABORATOIRES_OFFSET_TOO_LARGE_MESSAGE,
  getAdminLaboratoireGenerique,
  listAdminLaboratoiresGeneriques,
  listAdminLaboratoiresUnclassified,
  mapLaboratoireSqlError,
  normalizeLaboratoiresPagination,
  parseLaboratoiresSearchQuery,
  setAdminLaboratoireGenerique,
  setAdminLaboratoiresSqlFactoryForTests,
  unwrapJsonbResult,
} from './adminLaboratoires.js'
import { HttpError } from './httpError.js'

const ROW_A = '11111111-1111-4111-8111-111111111111'
const ROW_B = '22222222-2222-4222-8222-222222222222'

function makeSqlMock(store) {
  const calls = []
  async function sql(strings, ...values) {
    const text = String.raw({ raw: strings }, ...values.map(() => '$'))
    calls.push({ text, values })

    if (/admin_laboratoires_generiques_list\(/.test(text)) {
      const q = values[0]
      let items = [...store.generiques]
      if (q) {
        const lit = String(q).toLowerCase()
        items = items.filter((g) =>
          String(g.nom_generique).toLowerCase().includes(lit),
        )
      }
      return [
        {
          result: {
            total: items.length,
            limit: values[1],
            offset: values[2],
            items,
          },
        },
      ]
    }

    if (/admin_laboratoires_unclassified_list\(/.test(text)) {
      const q = values[0]
      let items = store.rows.filter((r) => r.nom_generique == null)
      if (q) {
        const lit = String(q).toLowerCase()
        items = items.filter((r) =>
          String(r.nom_laboratoire).toLowerCase().includes(lit),
        )
      }
      return [
        {
          result: {
            total: items.length,
            limit: values[1],
            offset: values[2],
            items,
          },
        },
      ]
    }

    if (/admin_laboratoire_generique_get\(/.test(text)) {
      const nom = String(values[0])
      const rows = store.rows.filter((r) => r.nom_generique === nom)
      if (rows.length === 0) {
        const err = new Error('expiry:not_found')
        err.code = 'P0404'
        throw err
      }
      return [{ result: { nom_generique: nom, rows } }]
    }

    if (/admin_laboratoire_set_generique\(/.test(text)) {
      const id = String(values[0])
      const nom = values[1] == null ? null : String(values[1])
      const row = store.rows.find((r) => r.id === id)
      if (!row) {
        const err = new Error('expiry:not_found')
        err.code = 'P0404'
        throw err
      }
      row.nom_generique = nom
      row.updated_at = '2026-03-12T10:00:00.000Z'
      return [{ result: { ok: true, row } }]
    }

    throw new Error(`SQL inattendue: ${text}`)
  }
  sql.calls = calls
  return sql
}

describe('adminLaboratoires — helpers', () => {
  it('pagination et q', () => {
    assert.deepEqual(normalizeLaboratoiresPagination(null, null), {
      limit: 50,
      offset: 0,
    })
    assert.throws(
      () => normalizeLaboratoiresPagination(10, 10001),
      (err) =>
        err instanceof HttpError &&
        err.message === LABORATOIRES_OFFSET_TOO_LARGE_MESSAGE,
    )
    assert.equal(parseLaboratoiresSearchQuery('  Pfizer '), 'Pfizer')
    assert.equal(parseLaboratoiresSearchQuery(''), null)
  })

  it('unwrapJsonbResult + mapLaboratoireSqlError', () => {
    assert.deepEqual(unwrapJsonbResult([{ result: { ok: true } }]), {
      ok: true,
    })
    assert.throws(
      () => mapLaboratoireSqlError({ code: 'P0404', message: 'x' }),
      (err) => err instanceof HttpError && err.status === 404,
    )
  })
})

describe('adminLaboratoires — service', () => {
  /** @type {{ generiques: any[], rows: any[] }} */
  let store

  beforeEach(() => {
    store = {
      generiques: [
        { nom_generique: 'Pfizer', nb_noms: 2 },
        { nom_generique: 'Sanofi', nb_noms: 1 },
      ],
      rows: [
        {
          id: ROW_A,
          nom_generique: 'Pfizer',
          nom_laboratoire: 'PFIZER FRANCE',
          table_source: 'medicaments_ref',
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
        },
        {
          id: ROW_B,
          nom_generique: null,
          nom_laboratoire: 'CODIFRA',
          table_source: 'parapharma_ref',
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
        },
      ],
    }
    setAdminLaboratoiresSqlFactoryForTests(() => makeSqlMock(store))
  })

  afterEach(() => {
    setAdminLaboratoiresSqlFactoryForTests(null)
  })

  it('liste génériques + filtre', async () => {
    const all = await listAdminLaboratoiresGeneriques(null, 50, 0)
    assert.equal(all.total, 2)
    const filtered = await listAdminLaboratoiresGeneriques('san', 50, 0)
    assert.equal(filtered.items[0].nom_generique, 'Sanofi')
  })

  it('détail générique + 404', async () => {
    const detail = await getAdminLaboratoireGenerique('Pfizer')
    assert.equal(detail.rows.length, 1)
    assert.equal(detail.rows[0].table_source, 'medicaments_ref')
    await assert.rejects(
      () => getAdminLaboratoireGenerique('Inconnu'),
      (err) => err instanceof HttpError && err.status === 404,
    )
  })

  it('non classés + set_generique', async () => {
    const list = await listAdminLaboratoiresUnclassified(null, 50, 0)
    assert.equal(list.total, 1)
    assert.equal(list.items[0].nom_laboratoire, 'CODIFRA')

    const updated = await setAdminLaboratoireGenerique(ROW_B, 'Codifra')
    assert.equal(updated.nom_generique, 'Codifra')
    assert.equal(store.rows.find((r) => r.id === ROW_B)?.nom_generique, 'Codifra')
  })

  it('refuse table_source hors allowlist renvoyé par SQL', async () => {
    store.rows[0].table_source = 'evil'
    await assert.rejects(
      () => getAdminLaboratoireGenerique('Pfizer'),
      (err) =>
        err instanceof HttpError &&
        err.status === 500 &&
        /table_source/i.test(String(err.cause?.message ?? '')),
    )
  })

  it('service n’appelle que les DEFINER M029', () => {
    const src = readFileSync(new URL('./adminLaboratoires.js', import.meta.url), 'utf8')
    assert.match(src, /admin_laboratoires_generiques_list/)
    assert.match(src, /admin_laboratoire_set_generique/)
    assert.doesNotMatch(src, /admin_laboratoire_alias_create/)
    assert.doesNotMatch(src, /nom_canonique/)
    assert.doesNotMatch(src, /laboratoires_aliases/)
  })
})

describe('adminLaboratoires — routes source', () => {
  const appSrc = readFileSync(new URL('./app.js', import.meta.url), 'utf8')

  it('routes M029 présentes ; aliases absents', () => {
    assert.match(appSrc, /\/api\/admin\/laboratoires\/unclassified/)
    assert.match(appSrc, /\/api\/admin\/laboratoires\/generique/)
    assert.match(appSrc, /\/api\/admin\/laboratoires\/rows\/:id/)
    assert.doesNotMatch(appSrc, /\/api\/admin\/laboratoires\/:id\/aliases/)
    for (const path of [
      '/api/admin/laboratoires',
      '/api/admin/laboratoires/unclassified',
      '/api/admin/laboratoires/generique',
      '/api/admin/laboratoires/rows/:id',
    ]) {
      const idx = appSrc.indexOf(`'${path}'`)
      assert.ok(idx > 0, `route ${path} manquante`)
      const window = appSrc.slice(Math.max(0, idx - 120), idx + 80)
      assert.match(window, /requireAuth/)
      assert.match(window, /requirePlatformAdmin/)
    }
  })
})

describe('adminLaboratoires — HTTP authz', () => {
  const JWT_SECRET = 'test-jwt-secret-admin-labs-m029'
  const USER_PLATFORM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const USER_STAFF = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const PHARMACY_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

  const ORIGINAL = {
    NODE_ENV: process.env.NODE_ENV,
    JWT_SECRET: process.env.JWT_SECRET,
    ADMIN_EMAIL: process.env.ADMIN_EMAIL,
    ADMIN_USER_ID: process.env.ADMIN_USER_ID,
    DATABASE_URL: process.env.DATABASE_URL,
  }

  /** @type {typeof import('./app.js').default} */
  let app
  /** @type {typeof import('./auth.js').signToken} */
  let signToken
  /** @type {typeof import('./auth.js').setAuthUserFinderForTests} */
  let setAuthUserFinderForTests
  /** @type {typeof import('./trial.js').setPharmacyTrialFinderForTests} */
  let setPharmacyTrialFinderForTests

  function restoreEnv() {
    for (const [key, value] of Object.entries(ORIGINAL)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }

  before(async () => {
    process.env.NODE_ENV = 'test'
    process.env.JWT_SECRET = JWT_SECRET
    delete process.env.ADMIN_EMAIL
    process.env.ADMIN_USER_ID = USER_PLATFORM
    process.env.DATABASE_URL = 'postgres://mock:mock@localhost/mock'
    app = (await import(`./app.js?adminLabsM029=${Date.now()}`)).default
    ;({ signToken, setAuthUserFinderForTests } = await import('./auth.js'))
    ;({ setPharmacyTrialFinderForTests } = await import('./trial.js'))
  })

  after(() => {
    restoreEnv()
    setAdminLaboratoiresSqlFactoryForTests(null)
    setAuthUserFinderForTests?.(null)
    setPharmacyTrialFinderForTests?.(null)
  })

  beforeEach(() => {
    const store = {
      generiques: [{ nom_generique: 'Pfizer', nb_noms: 1 }],
      rows: [
        {
          id: ROW_A,
          nom_generique: 'Pfizer',
          nom_laboratoire: 'PFIZER FRANCE',
          table_source: 'medicaments_ref',
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
        },
      ],
    }
    setAdminLaboratoiresSqlFactoryForTests(() => makeSqlMock(store))
    setPharmacyTrialFinderForTests(async () => ({
      id: PHARMACY_A,
      status: 'ACTIVE',
      trial_ends_at: null,
      trialExpired: false,
      suspended: false,
      accessBlocked: false,
    }))
  })

  afterEach(() => {
    setAdminLaboratoiresSqlFactoryForTests(null)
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

  it('401 sans auth ; 403 non plateforme', async () => {
    const noAuth = await app.request('http://localhost/api/admin/laboratoires')
    assert.equal(noAuth.status, 401)

    const token = await tokenFor(USER_STAFF, 'staff@test.local')
    const forbidden = await app.request(
      'http://localhost/api/admin/laboratoires',
      { headers: { Authorization: `Bearer ${token}` } },
    )
    assert.equal(forbidden.status, 403)
  })

  it('200 liste + PATCH set_generique pour platform admin', async () => {
    const token = await tokenFor(USER_PLATFORM, 'platform@test.local')
    const list = await app.request('http://localhost/api/admin/laboratoires', {
      headers: { Authorization: `Bearer ${token}` },
    })
    assert.equal(list.status, 200)
    const body = await list.json()
    assert.equal(body.items[0].nom_generique, 'Pfizer')

    const patch = await app.request(
      `http://localhost/api/admin/laboratoires/rows/${ROW_A}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ nom_generique: 'Pfizer Group' }),
      },
    )
    assert.equal(patch.status, 200)
    const patched = await patch.json()
    assert.equal(patched.row.nom_generique, 'Pfizer Group')
  })
})
