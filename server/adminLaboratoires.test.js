/**
 * Lot 1 — Admin laboratoires : CRUD + alias (authz, validation, collisions).
 * Mocks SQL injectables — aucune connexion Neon.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, afterEach, before, beforeEach, describe, it } from 'node:test'
import {
  createAdminLaboratoire,
  createAdminLaboratoireAlias,
  escapeLaboratoireLikePattern,
  getAdminLaboratoire,
  LABORATOIRES_DEFAULT_LIMIT,
  LABORATOIRES_MAX_LIMIT,
  LABORATOIRES_MAX_OFFSET,
  LABORATOIRES_OFFSET_TOO_LARGE_MESSAGE,
  listAdminLaboratoires,
  mapLaboratoireSqlError,
  normalizeLaboratoireKey,
  normalizeLaboratoiresPagination,
  setAdminLaboratoiresSqlFactoryForTests,
  unwrapJsonbResult,
} from './adminLaboratoires.js'
import {
  setAuthUserFinderForTests,
  signToken,
} from './auth.js'
import { setPharmacyTrialFinderForTests } from './trial.js'
import { HttpError } from './httpError.js'

const PHARMACY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const USER_PLATFORM = '11111111-1111-4111-8111-111111111111'
const USER_STAFF = '22222222-2222-4222-8222-222222222222'
const LAB_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const LAB_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
const ALIAS_A = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'
const JWT_SECRET = 'test-jwt-secret-16chars-min'

const ORIGINAL_ENV = {
  NODE_ENV: process.env.NODE_ENV,
  JWT_SECRET: process.env.JWT_SECRET,
  ADMIN_USER_ID: process.env.ADMIN_USER_ID,
  ADMIN_EMAIL: process.env.ADMIN_EMAIL,
  DATABASE_URL: process.env.DATABASE_URL,
}

const dir = dirname(fileURLToPath(import.meta.url))
const serviceSrc = readFileSync(join(dir, 'adminLaboratoires.js'), 'utf8')
const appSrc = readFileSync(join(dir, 'app.js'), 'utf8')

function restoreEnv() {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

/**
 * Mock Neon tagged-template pour les 4 fonctions M028 (jsonb AS result).
 * @param {{
 *   labs?: Map<string, object>,
 *   aliases?: Map<string, object>,
 *   failInsert?: { constraint: string, code?: string },
 *   failFk?: { constraint: string, code?: string },
 *   unexpectedError?: Error,
 *   jsonbMode?: 'object' | 'string',
 * }} [opts]
 */
function createMockSql(opts = {}) {
  const labs = opts.labs ?? new Map()
  const aliases = opts.aliases ?? new Map()
  /** @type {string[]} */
  const calls = []

  function labPayload(row) {
    return {
      id: row.id,
      nom_canonique: row.nom_canonique,
      nom_normalise: row.nom_normalise,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }
  }

  function aliasPayload(row) {
    return {
      id: row.id,
      laboratoire_id: row.laboratoire_id,
      alias: row.alias,
      alias_normalise: row.alias_normalise,
      source: row.source,
      created_at: row.created_at,
    }
  }

  function listRows() {
    const byId = new Map()
    for (const r of labs.values()) {
      if (r?.id && typeof r.nom_canonique === 'string' && !byId.has(r.id)) {
        byId.set(r.id, r)
      }
    }
    return [...byId.values()]
  }

  function filterByQ(rows, q) {
    if (q == null || String(q).trim() === '') return rows
    const key = String(q).trim().toLowerCase()
    const escaped = escapeLaboratoireLikePattern(key)
    const literal = escaped.replace(/!(.|$)/g, (_, ch) => ch || '')
    return rows.filter(
      (r) =>
        String(r.nom_normalise).includes(literal) ||
        String(r.nom_canonique).toLowerCase().includes(literal),
    )
  }

  function sql(strings, ...values) {
    const text = strings.join('?').replace(/\s+/g, ' ').trim()
    calls.push(text)

    if (/admin_laboratoire_create\(/.test(text)) {
      if (opts.unexpectedError) {
        return Promise.reject(opts.unexpectedError)
      }
      const nom_canonique = String(values[0])
      const nom_normalise = nom_canonique.trim().toLowerCase()
      if (opts.failInsert) {
        const known = new Set([
          'laboratoires_ref_nom_normalise_key',
          'laboratoires_ref_nom_canonique_key',
        ])
        if (!known.has(opts.failInsert.constraint)) {
          const err = new Error('duplicate key value violates unique constraint')
          err.code = opts.failInsert.code ?? '23505'
          err.constraint = opts.failInsert.constraint
          return Promise.reject(err)
        }
        const existing = labs.get(`norm:${nom_normalise}`) ?? null
        return Promise.resolve([
          {
            result: {
              ok: false,
              code: 'LABORATOIRE_NOM_CONFLICT',
              existing: existing ? labPayload(existing) : null,
            },
          },
        ])
      }
      const row = {
        id: LAB_A,
        nom_canonique,
        nom_normalise,
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
      }
      labs.set(row.id, row)
      labs.set(`norm:${nom_normalise}`, row)
      return Promise.resolve([
        { result: { ok: true, laboratoire: labPayload(row) } },
      ])
    }

    if (/admin_laboratoire_alias_create\(/.test(text)) {
      const laboratoire_id = String(values[0])
      const alias = String(values[1])
      const alias_normalise = alias.trim().toLowerCase()
      if (!labs.get(laboratoire_id)) {
        const err = new Error('expiry:not_found')
        err.code = 'P0404'
        return Promise.reject(err)
      }
      if (opts.failFk) {
        const err = new Error(
          `insert or update on table "laboratoires_aliases" violates foreign key constraint "${opts.failFk.constraint}"`,
        )
        err.code = opts.failFk.code ?? '23503'
        err.constraint = opts.failFk.constraint
        // Simule le DEFINER : seule la FK laboratoire_id → P0404
        if (
          opts.failFk.constraint === 'laboratoires_aliases_laboratoire_id_fkey'
        ) {
          const mapped = new Error('expiry:not_found')
          mapped.code = 'P0404'
          return Promise.reject(mapped)
        }
        return Promise.reject(err)
      }
      if (opts.failInsert) {
        const known = new Set([
          'laboratoires_aliases_alias_normalise_key',
          'laboratoires_aliases_alias_key',
        ])
        if (!known.has(opts.failInsert.constraint)) {
          const err = new Error('duplicate key value violates unique constraint')
          err.code = opts.failInsert.code ?? '23505'
          err.constraint = opts.failInsert.constraint
          return Promise.reject(err)
        }
        const existingAlias = aliases.get(`norm:${alias_normalise}`) ?? null
        const existingLab = existingAlias
          ? labs.get(existingAlias.laboratoire_id) ?? null
          : null
        return Promise.resolve([
          {
            result: {
              ok: false,
              code: 'LABORATOIRE_ALIAS_CONFLICT',
              existing: existingLab ? labPayload(existingLab) : null,
              existing_alias: existingAlias
                ? aliasPayload(existingAlias)
                : null,
            },
          },
        ])
      }
      const row = {
        id: ALIAS_A,
        laboratoire_id,
        alias,
        alias_normalise,
        source: 'manuel',
        created_at: '2024-01-02T00:00:00.000Z',
      }
      aliases.set(row.id, row)
      aliases.set(`norm:${alias_normalise}`, row)
      const payload = { ok: true, alias: aliasPayload(row) }
      if (opts.jsonbMode === 'string') {
        return Promise.resolve([{ result: JSON.stringify(payload) }])
      }
      return Promise.resolve([{ result: payload }])
    }

    if (/admin_laboratoire_get\(/.test(text)) {
      const id = String(values[0])
      const row = labs.get(id)
      if (!row) {
        const err = new Error('expiry:not_found')
        err.code = 'P0404'
        return Promise.reject(err)
      }
      const aliasRows = [...aliases.values()].filter(
        (a) => a.laboratoire_id === id && !String(a.id).startsWith('norm:'),
      )
      aliasRows.sort((a, b) =>
        String(a.alias_normalise).localeCompare(String(b.alias_normalise)),
      )
      return Promise.resolve([
        {
          result: {
            laboratoire: labPayload(row),
            aliases: aliasRows.map(aliasPayload),
          },
        },
      ])
    }

    if (/admin_laboratoires_list\(/.test(text)) {
      const q = values[0]
      const limit = Number(values[1] ?? LABORATOIRES_DEFAULT_LIMIT)
      const offset = Number(values[2] ?? 0)
      let rows = filterByQ(listRows(), q)
      rows.sort((a, b) => {
        const c = String(a.nom_normalise).localeCompare(String(b.nom_normalise))
        return c !== 0 ? c : String(a.id).localeCompare(String(b.id))
      })
      const total = rows.length
      const page = rows.slice(offset, offset + limit).map(labPayload)
      return Promise.resolve([
        {
          result: {
            total,
            limit,
            offset,
            items: page,
          },
        },
      ])
    }

    if (/FROM public\.laboratoires_ref|INSERT INTO public\.laboratoires_/i.test(text)) {
      throw new Error(
        `Requête SQL directe interdite (M028) : ${text.slice(0, 160)}`,
      )
    }

    throw new Error(`Mock SQL non géré : ${text.slice(0, 200)}`)
  }

  sql.calls = calls
  sql.labs = labs
  sql.aliases = aliases
  return sql
}

function seedLab(labs, partial = {}) {
  const row = {
    id: partial.id ?? LAB_A,
    nom_canonique: partial.nom_canonique ?? 'Pfizer',
    nom_normalise: partial.nom_normalise ?? 'pfizer',
    created_at: partial.created_at ?? '2024-01-01T00:00:00.000Z',
    updated_at: partial.updated_at ?? '2024-01-01T00:00:00.000Z',
  }
  labs.set(row.id, row)
  labs.set(`norm:${row.nom_normalise}`, row)
  return row
}

describe('Lot 1 — unwrapJsonbResult (M-04)', () => {
  it('accepte un objet JSONB', () => {
    const out = unwrapJsonbResult([{ result: { ok: true, total: 1 } }])
    assert.equal(out.ok, true)
    assert.equal(out.total, 1)
  })

  it('accepte une chaîne JSON valide', () => {
    const out = unwrapJsonbResult([
      { result: JSON.stringify({ ok: true, items: [] }) },
    ])
    assert.equal(out.ok, true)
    assert.deepEqual(out.items, [])
  })

  it('refuse une chaîne JSON invalide', () => {
    assert.throws(
      () => unwrapJsonbResult([{ result: '{not-json' }]),
      /JSON|Unexpected|laboratoires/i,
    )
  })

  it('refuse null', () => {
    assert.throws(
      () => unwrapJsonbResult([{ result: null }]),
      /Réponse SQL laboratoires vide/,
    )
  })

  it('refuse undefined / rows vides', () => {
    assert.throws(
      () => unwrapJsonbResult([{ result: undefined }]),
      /Réponse SQL laboratoires vide/,
    )
    assert.throws(
      () => unwrapJsonbResult([]),
      /Réponse SQL laboratoires vide/,
    )
    assert.throws(
      () => unwrapJsonbResult(undefined),
      /Réponse SQL laboratoires vide/,
    )
  })

  it('refuse forme inattendue (nombre, tableau)', () => {
    assert.throws(
      () => unwrapJsonbResult([{ result: 42 }]),
      /type inattendu/,
    )
    assert.throws(
      () => unwrapJsonbResult([{ result: [1, 2] }]),
      /type inattendu/,
    )
    assert.throws(
      () => unwrapJsonbResult([{ result: JSON.stringify([1, 2]) }]),
      /JSON invalide/,
    )
  })
})

describe('Lot 1 — mapLaboratoireSqlError (M-05)', () => {
  it('P0404 / expiry:not_found → 404', () => {
    assert.throws(
      () =>
        mapLaboratoireSqlError(
          Object.assign(new Error('expiry:not_found'), { code: 'P0404' }),
        ),
      (err) => err instanceof HttpError && err.status === 404,
    )
  })

  it('expiry:offset_too_large → 400 métier', () => {
    assert.throws(
      () =>
        mapLaboratoireSqlError(
          Object.assign(new Error('expiry:offset_too_large'), {
            code: '22023',
          }),
        ),
      (err) =>
        err instanceof HttpError &&
        err.status === 400 &&
        err.message === LABORATOIRES_OFFSET_TOO_LARGE_MESSAGE,
    )
  })

  it('expiry:bad_param → 400', () => {
    assert.throws(
      () =>
        mapLaboratoireSqlError(
          Object.assign(new Error('expiry:bad_param'), { code: '22023' }),
        ),
      (err) =>
        err instanceof HttpError &&
        err.status === 400 &&
        /Paramètres invalides/.test(err.message),
    )
  })

  it('22023 inattendu n’est PAS masqué en 400', () => {
    const raw = Object.assign(new Error('invalid input value for enum'), {
      code: '22023',
    })
    assert.throws(
      () => mapLaboratoireSqlError(raw),
      (err) => err === raw,
    )
  })
})

describe('Lot 1 — normalisation & pagination', () => {
  it('normalizeLaboratoireKey = lower(btrim)', () => {
    assert.equal(normalizeLaboratoireKey('  Pfizer  '), 'pfizer')
    assert.equal(normalizeLaboratoireKey('SANOFI'), 'sanofi')
  })

  it('escapeLaboratoireLikePattern : %, _ et ! littéraux', () => {
    assert.equal(escapeLaboratoireLikePattern('san'), 'san')
    assert.equal(escapeLaboratoireLikePattern('100%'), '100!%')
    assert.equal(escapeLaboratoireLikePattern('a_b'), 'a!_b')
    assert.equal(escapeLaboratoireLikePattern('a!b%c_d'), 'a!!b!%c!_d')
  })

  it('pagination bornée : défaut, clamp limit, offset max → 400', () => {
    assert.deepEqual(normalizeLaboratoiresPagination(undefined, undefined), {
      limit: LABORATOIRES_DEFAULT_LIMIT,
      offset: 0,
    })
    assert.deepEqual(normalizeLaboratoiresPagination(999, -3), {
      limit: LABORATOIRES_MAX_LIMIT,
      offset: 0,
    })
    assert.throws(
      () => normalizeLaboratoiresPagination(10, LABORATOIRES_MAX_OFFSET + 1),
      (err) =>
        err instanceof HttpError &&
        err.status === 400 &&
        err.message === LABORATOIRES_OFFSET_TOO_LARGE_MESSAGE,
    )
  })
})

describe('Lot 1 — service laboratoires', () => {
  afterEach(() => {
    setAdminLaboratoiresSqlFactoryForTests(null)
  })

  it('création valide', async () => {
    const sql = createMockSql()
    setAdminLaboratoiresSqlFactoryForTests(() => sql)
    const lab = await createAdminLaboratoire('  Pfizer  ')
    assert.equal(lab.nom_canonique, 'Pfizer')
    assert.equal(lab.nom_normalise, 'pfizer')
    assert.equal(lab.id, LAB_A)
  })

  it('nom vide → 400', async () => {
    setAdminLaboratoiresSqlFactoryForTests(() => createMockSql())
    await assert.rejects(
      () => createAdminLaboratoire('   '),
      (err) => err instanceof HttpError && err.status === 400,
    )
  })

  it('nom trop long → 400', async () => {
    setAdminLaboratoiresSqlFactoryForTests(() => createMockSql())
    await assert.rejects(
      () => createAdminLaboratoire('a'.repeat(101)),
      (err) =>
        err instanceof HttpError &&
        err.status === 400 &&
        /100 caractères/.test(err.message),
    )
  })

  it('collision nom normalisé → 409 + existing', async () => {
    const labs = new Map()
    const existing = seedLab(labs, {
      id: LAB_B,
      nom_canonique: 'Pfizer',
      nom_normalise: 'pfizer',
    })
    setAdminLaboratoiresSqlFactoryForTests(() =>
      createMockSql({
        labs,
        failInsert: { constraint: 'laboratoires_ref_nom_normalise_key' },
      }),
    )
    await assert.rejects(
      () => createAdminLaboratoire('PFIZER'),
      (err) => {
        assert.equal(err.status, 409)
        assert.equal(err.code, 'LABORATOIRE_NOM_CONFLICT')
        assert.equal(err.existing?.id, existing.id)
        assert.equal(err.existing?.nom_canonique, 'Pfizer')
        return true
      },
    )
  })

  it('unique hors contrainte labo (re-raise SQL) → 500 interne (pas 409)', async () => {
    setAdminLaboratoiresSqlFactoryForTests(() =>
      createMockSql({
        failInsert: { constraint: 'some_other_unique_key' },
      }),
    )
    await assert.rejects(
      () => createAdminLaboratoire('Autre'),
      (err) => err instanceof HttpError && err.status === 500 && err.expose === false,
    )
  })

  it('get introuvable → 404', async () => {
    setAdminLaboratoiresSqlFactoryForTests(() => createMockSql())
    await assert.rejects(
      () => getAdminLaboratoire(LAB_B),
      (err) =>
        err instanceof HttpError &&
        err.status === 404 &&
        /introuvable/i.test(err.message),
    )
  })

  it('erreur SQL inattendue → 500', async () => {
    setAdminLaboratoiresSqlFactoryForTests(() =>
      createMockSql({
        unexpectedError: Object.assign(new Error('connection reset'), {
          code: '57P01',
        }),
      }),
    )
    await assert.rejects(
      () => createAdminLaboratoire('X'),
      (err) => err instanceof HttpError && err.status === 500 && err.expose === false,
    )
  })

  it('get : laboratoire + aliases ; UUID invalide → 400', async () => {
    const labs = new Map()
    const aliases = new Map()
    seedLab(labs)
    aliases.set(ALIAS_A, {
      id: ALIAS_A,
      laboratoire_id: LAB_A,
      alias: 'Pfizer FR',
      alias_normalise: 'pfizer fr',
      source: 'manuel',
      created_at: '2024-01-02T00:00:00.000Z',
    })
    setAdminLaboratoiresSqlFactoryForTests(() => createMockSql({ labs, aliases }))

    const detail = await getAdminLaboratoire(LAB_A)
    assert.equal(detail.laboratoire.nom_canonique, 'Pfizer')
    assert.equal(detail.aliases.length, 1)
    assert.equal(detail.aliases[0].alias, 'Pfizer FR')

    await assert.rejects(
      () => getAdminLaboratoire('not-a-uuid'),
      (err) => err instanceof HttpError && err.status === 400,
    )
  })

  it('alias valide ; source forcée manuel', async () => {
    const labs = new Map()
    seedLab(labs)
    const sql = createMockSql({ labs })
    setAdminLaboratoiresSqlFactoryForTests(() => sql)
    const alias = await createAdminLaboratoireAlias(LAB_A, '  Pfizer France  ')
    assert.equal(alias.alias, 'Pfizer France')
    assert.equal(alias.alias_normalise, 'pfizer france')
    assert.equal(alias.source, 'manuel')
  })

  it('source non autorisée → 400', async () => {
    const labs = new Map()
    seedLab(labs)
    setAdminLaboratoiresSqlFactoryForTests(() => createMockSql({ labs }))
    await assert.rejects(
      () => createAdminLaboratoireAlias(LAB_A, 'X', 'hack'),
      (err) => err instanceof HttpError && err.status === 400,
    )
    await assert.rejects(
      () => createAdminLaboratoireAlias(LAB_A, 'X', 'lgo'),
      (err) =>
        err instanceof HttpError &&
        err.status === 400 &&
        /manuel/.test(err.message),
    )
  })

  it('collision alias → 409 sans réaffectation', async () => {
    const labs = new Map()
    const aliases = new Map()
    seedLab(labs, { id: LAB_A, nom_canonique: 'A', nom_normalise: 'a' })
    seedLab(labs, { id: LAB_B, nom_canonique: 'B', nom_normalise: 'b' })
    aliases.set(`norm:dup`, {
      id: ALIAS_A,
      laboratoire_id: LAB_B,
      alias: 'Dup',
      alias_normalise: 'dup',
      source: 'csv',
      created_at: '2024-01-01T00:00:00.000Z',
    })
    setAdminLaboratoiresSqlFactoryForTests(() =>
      createMockSql({
        labs,
        aliases,
        failInsert: { constraint: 'laboratoires_aliases_alias_normalise_key' },
      }),
    )
    await assert.rejects(
      () => createAdminLaboratoireAlias(LAB_A, 'DUP'),
      (err) => {
        assert.equal(err.status, 409)
        assert.equal(err.code, 'LABORATOIRE_ALIAS_CONFLICT')
        assert.equal(err.existing?.id, LAB_B)
        assert.equal(err.existing_alias?.laboratoire_id, LAB_B)
        return true
      },
    )
  })

  it('FK laboratoire_id (23503 mappé DEFINER→P0404) → 404', async () => {
    const labs = new Map()
    seedLab(labs)
    setAdminLaboratoiresSqlFactoryForTests(() =>
      createMockSql({
        labs,
        failFk: {
          constraint: 'laboratoires_aliases_laboratoire_id_fkey',
          code: '23503',
        },
      }),
    )
    await assert.rejects(
      () => createAdminLaboratoireAlias(LAB_A, 'Orphelin'),
      (err) =>
        err instanceof HttpError &&
        err.status === 404 &&
        /introuvable/i.test(err.message),
    )
  })

  it('FK autre contrainte (23503 non mappé) → 500 interne', async () => {
    const labs = new Map()
    seedLab(labs)
    setAdminLaboratoiresSqlFactoryForTests(() =>
      createMockSql({
        labs,
        failFk: {
          constraint: 'some_other_fkey',
          code: '23503',
        },
      }),
    )
    await assert.rejects(
      () => createAdminLaboratoireAlias(LAB_A, 'Autre'),
      (err) =>
        err instanceof HttpError && err.status === 500 && err.expose === false,
    )
  })

  it('JSONB string (Neon) déballé correctement', async () => {
    const labs = new Map()
    seedLab(labs)
    setAdminLaboratoiresSqlFactoryForTests(() =>
      createMockSql({ labs, jsonbMode: 'string' }),
    )
    const alias = await createAdminLaboratoireAlias(LAB_A, 'Via String')
    assert.equal(alias.alias, 'Via String')
    assert.equal(alias.source, 'manuel')
  })

  it('22023 inattendu via service → 500 (pas 400)', async () => {
    setAdminLaboratoiresSqlFactoryForTests(() =>
      createMockSql({
        unexpectedError: Object.assign(
          new Error('invalid input value for enum'),
          { code: '22023' },
        ),
      }),
    )
    await assert.rejects(
      () => createAdminLaboratoire('X'),
      (err) =>
        err instanceof HttpError && err.status === 500 && err.expose === false,
    )
  })

  it('liste + recherche ordinaire et littéraux % / _', async () => {
    const labs = new Map()
    seedLab(labs, {
      id: LAB_A,
      nom_canonique: 'Pfizer',
      nom_normalise: 'pfizer',
    })
    seedLab(labs, {
      id: LAB_B,
      nom_canonique: 'Sanofi',
      nom_normalise: 'sanofi',
    })
    seedLab(labs, {
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
      nom_canonique: 'Lab 100%',
      nom_normalise: 'lab 100%',
    })
    seedLab(labs, {
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
      nom_canonique: 'A_B Pharma',
      nom_normalise: 'a_b pharma',
    })
    const sql = createMockSql({ labs })
    setAdminLaboratoiresSqlFactoryForTests(() => sql)

    const all = await listAdminLaboratoires('', 10, 0)
    assert.equal(all.total, 4)
    assert.equal(all.items.length, 4)

    const filtered = await listAdminLaboratoires('san', 10, 0)
    assert.equal(filtered.total, 1)
    assert.equal(filtered.items[0].nom_canonique, 'Sanofi')

    const pct = await listAdminLaboratoires('100%', 10, 0)
    assert.equal(pct.total, 1)
    assert.equal(pct.items[0].nom_canonique, 'Lab 100%')
    assert.ok(
      sql.calls.some((c) => /admin_laboratoires_list\(/.test(c)),
      'liste via admin_laboratoires_list',
    )

    const under = await listAdminLaboratoires('a_b', 10, 0)
    assert.equal(under.total, 1)
    assert.equal(under.items[0].nom_canonique, 'A_B Pharma')

    // Sans échappement, `%` matcherait tout ; ici « % » seul ne matche que s’il figure littéralement.
    const onlyPct = await listAdminLaboratoires('%', 10, 0)
    assert.equal(onlyPct.total, 1)
    assert.equal(onlyPct.items[0].nom_normalise, 'lab 100%')
  })
})

describe('Lot 1 — contrats source (sécurité)', () => {
  it('service : createSql + DEFINER, pas withPharmacy / SQL table direct / expiry_app', () => {
    assert.match(serviceSrc, /createSql/)
    assert.doesNotMatch(serviceSrc, /withPharmacy/)
    assert.doesNotMatch(serviceSrc, /SET LOCAL ROLE/)
    assert.doesNotMatch(serviceSrc, /GRANT[\s\S]*expiry_app/)
    assert.doesNotMatch(serviceSrc, /laboratoires_medicaments/)
    assert.doesNotMatch(serviceSrc, /laboratoires_parapharma/)
    assert.doesNotMatch(serviceSrc, /FROM public\.laboratoires_ref/)
    assert.doesNotMatch(serviceSrc, /INSERT INTO public\.laboratoires_/)
    assert.match(serviceSrc, /admin_laboratoires_list\(/)
    assert.match(serviceSrc, /admin_laboratoire_get\(/)
    assert.match(serviceSrc, /admin_laboratoire_create\(/)
    assert.match(serviceSrc, /admin_laboratoire_alias_create\(/)
    assert.match(serviceSrc, /escapeLaboratoireLikePattern/)
  })

  it('app.js : routes protégées requireAuth + requirePlatformAdmin', () => {
    for (const path of [
      '/api/admin/laboratoires',
      '/api/admin/laboratoires/:id',
      '/api/admin/laboratoires/:id/aliases',
    ]) {
      const idx = appSrc.indexOf(`'${path}'`)
      assert.ok(idx > 0, `route ${path} manquante`)
      const window = appSrc.slice(Math.max(0, idx - 120), idx + 80)
      assert.match(window, /requireAuth/)
      assert.match(window, /requirePlatformAdmin/)
    }
  })
})

describe('Lot 1 — HTTP /api/admin/laboratoires authz', () => {
  /** @type {typeof import('./app.js').default} */
  let app

  before(async () => {
    process.env.NODE_ENV = 'test'
    process.env.JWT_SECRET = JWT_SECRET
    delete process.env.ADMIN_EMAIL
    process.env.ADMIN_USER_ID = USER_PLATFORM
    // Évite createSql réel
    process.env.DATABASE_URL = 'postgres://mock:mock@localhost/mock'
    app = (await import(`./app.js?adminLabs=${Date.now()}`)).default
  })

  after(() => {
    restoreEnv()
    setAdminLaboratoiresSqlFactoryForTests(null)
    setAuthUserFinderForTests(null)
    setPharmacyTrialFinderForTests(null)
  })

  beforeEach(() => {
    const labs = new Map()
    seedLab(labs)
    setAdminLaboratoiresSqlFactoryForTests(() => createMockSql({ labs }))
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

  /**
   * @param {number} expectedStatus
   * @param {string | undefined} token
   */
  async function assertAuthzBlocksHandlers(expectedStatus, token) {
    let sqlInvocations = 0
    setAdminLaboratoiresSqlFactoryForTests(() => {
      function sql() {
        sqlInvocations += 1
        throw new Error('handler SQL must not run when authz fails')
      }
      return sql
    })

    /** @type {{ method?: string, path: string, body?: object }[]} */
    const cases = [
      { method: 'GET', path: '/api/admin/laboratoires' },
      {
        method: 'POST',
        path: '/api/admin/laboratoires',
        body: { nom_canonique: 'X' },
      },
      { method: 'GET', path: `/api/admin/laboratoires/${LAB_A}` },
      {
        method: 'POST',
        path: `/api/admin/laboratoires/${LAB_A}/aliases`,
        body: { alias: 'Y' },
      },
    ]

    for (const c of cases) {
      sqlInvocations = 0
      /** @type {Record<string, string>} */
      const headers = {}
      if (token) headers.Authorization = `Bearer ${token}`
      if (c.body) headers['Content-Type'] = 'application/json'
      const res = await app.request(`http://localhost${c.path}`, {
        method: c.method || 'GET',
        headers,
        body: c.body ? JSON.stringify(c.body) : undefined,
      })
      assert.equal(
        res.status,
        expectedStatus,
        `${c.method || 'GET'} ${c.path} → ${expectedStatus}`,
      )
      assert.equal(
        sqlInvocations,
        0,
        `${c.method || 'GET'} ${c.path} : SQL handler ne doit pas s’exécuter`,
      )
    }
  }

  it('401 sans authentification sur les quatre endpoints (handlers non exécutés)', async () => {
    await assertAuthzBlocksHandlers(401, undefined)
  })

  it('403 non plateforme sur les quatre endpoints (handlers non exécutés)', async () => {
    const token = await tokenFor(USER_STAFF, 'staff@test.local')
    await assertAuthzBlocksHandlers(403, token)
  })

  it('200 liste pour platform admin', async () => {
    const token = await tokenFor(USER_PLATFORM, 'platform@test.local')
    const res = await app.request('http://localhost/api/admin/laboratoires', {
      headers: { Authorization: `Bearer ${token}` },
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.ok(Array.isArray(body.items))
    assert.equal(typeof body.total, 'number')
  })

  it('201 création ; 409 collision avec existing', async () => {
    const token = await tokenFor(USER_PLATFORM, 'platform@test.local')
    const ok = await app.request('http://localhost/api/admin/laboratoires', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ nom_canonique: 'Nouveau Lab' }),
    })
    assert.equal(ok.status, 201)

    const labs = new Map()
    seedLab(labs, {
      id: LAB_B,
      nom_canonique: 'Nouveau Lab',
      nom_normalise: 'nouveau lab',
    })
    setAdminLaboratoiresSqlFactoryForTests(() =>
      createMockSql({
        labs,
        failInsert: { constraint: 'laboratoires_ref_nom_normalise_key' },
      }),
    )

    const conflict = await app.request(
      'http://localhost/api/admin/laboratoires',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ nom_canonique: 'nouveau lab' }),
      },
    )
    assert.equal(conflict.status, 409)
    const body = await conflict.json()
    assert.equal(body.code, 'LABORATOIRE_NOM_CONFLICT')
    assert.equal(body.existing?.id, LAB_B)
  })

  it('GET détail UUID invalide → 400 ; POST alias source lgo → 400', async () => {
    const token = await tokenFor(USER_PLATFORM, 'platform@test.local')
    const bad = await app.request(
      'http://localhost/api/admin/laboratoires/not-uuid',
      { headers: { Authorization: `Bearer ${token}` } },
    )
    assert.equal(bad.status, 400)

    const labs = new Map()
    seedLab(labs)
    setAdminLaboratoiresSqlFactoryForTests(() => createMockSql({ labs }))

    const aliasRes = await app.request(
      `http://localhost/api/admin/laboratoires/${LAB_A}/aliases`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ alias: 'X', source: 'lgo' }),
      },
    )
    assert.equal(aliasRes.status, 400)
  })

  it('POST alias collision → 409 + existing, sans réaffectation', async () => {
    const token = await tokenFor(USER_PLATFORM, 'platform@test.local')
    const labs = new Map()
    const aliases = new Map()
    seedLab(labs, {
      id: LAB_A,
      nom_canonique: 'Alpha',
      nom_normalise: 'alpha',
    })
    seedLab(labs, {
      id: LAB_B,
      nom_canonique: 'Beta',
      nom_normalise: 'beta',
    })
    const existingAlias = {
      id: ALIAS_A,
      laboratoire_id: LAB_B,
      alias: 'Dup',
      alias_normalise: 'dup',
      source: 'csv',
      created_at: '2024-01-01T00:00:00.000Z',
    }
    aliases.set(ALIAS_A, existingAlias)
    aliases.set('norm:dup', existingAlias)

    setAdminLaboratoiresSqlFactoryForTests(() =>
      createMockSql({
        labs,
        aliases,
        failInsert: { constraint: 'laboratoires_aliases_alias_normalise_key' },
      }),
    )

    const conflict = await app.request(
      `http://localhost/api/admin/laboratoires/${LAB_A}/aliases`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ alias: 'DUP' }),
      },
    )
    assert.equal(conflict.status, 409)
    const body = await conflict.json()
    assert.equal(body.code, 'LABORATOIRE_ALIAS_CONFLICT')
    assert.equal(body.error, 'Cet alias est déjà associé à un laboratoire')
    assert.equal(body.existing?.id, LAB_B)
    assert.equal(body.existing?.nom_canonique, 'Beta')
    assert.equal(body.existing_alias?.id, ALIAS_A)
    assert.equal(body.existing_alias?.laboratoire_id, LAB_B)
    assert.equal(body.existing_alias?.alias_normalise, 'dup')
    // Pas de réaffectation : l’alias mock reste rattaché à LAB_B
    assert.equal(aliases.get('norm:dup')?.laboratoire_id, LAB_B)
    assert.equal(aliases.get(ALIAS_A)?.laboratoire_id, LAB_B)
  })

  it('/api/laboratoires (catalogue scan) inchangé — hors admin', async () => {
    assert.match(appSrc, /app\.get\('\/api\/laboratoires'/)
    assert.doesNotMatch(
      appSrc.slice(
        appSrc.indexOf("app.get('/api/laboratoires'"),
        appSrc.indexOf("app.get('/api/laboratoires'") + 400,
      ),
      /listAdminLaboratoires/,
    )
  })
})
