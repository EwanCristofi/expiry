/**
 * Tests du moteur pur de rétention (Audit 11-E — étape A).
 * Dates fixes uniquement — aucun réseau, aucun env.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  ageDays,
  assertSafetyInvariants,
  classifyAge,
  computeRetentionPlan,
  isoWeekKey,
  newer,
  parseBackupName,
  yearMonthKey,
} from './backupRetention.js'

/** asOf fixe : 2026-11-29T23:59:00.000Z (après les backups du jour) */
const AS_OF = Date.UTC(2026, 10, 29, 23, 59, 0)
const MS = 86_400_000

function nameAt(y, m, d, hh = 3, mm = 0) {
  const Y = String(y).padStart(4, '0')
  const M = String(m).padStart(2, '0')
  const D = String(d).padStart(2, '0')
  const H = String(hh).padStart(2, '0')
  const Min = String(mm).padStart(2, '0')
  return `backup_expiry_${Y}-${M}-${D}_${H}-${Min}.sql.gz`
}

function file(id, y, m, d, hh = 3, mm = 0) {
  return { id, name: nameAt(y, m, d, hh, mm) }
}

function ids(list) {
  return list.map((f) => f.id).sort()
}

describe('parseBackupName', () => {
  it('accepte un nom valide', () => {
    const parsed = parseBackupName('backup_expiry_2026-11-29_19-44.sql.gz')
    assert.deepEqual(parsed, {
      utcDate: '2026-11-29',
      instant: Date.UTC(2026, 10, 29, 19, 44, 0, 0),
    })
  })

  it('rejette les noms mal formés', () => {
    assert.equal(parseBackupName('backup_expiry_2026-11-29.sql.gz'), null)
    assert.equal(parseBackupName('backup_2026-11-29_19-44.sql.gz'), null)
    assert.equal(parseBackupName('backup_expiry_2026-11-29_19-44.sql'), null)
    assert.equal(parseBackupName(''), null)
    assert.equal(parseBackupName(null), null)
    assert.equal(parseBackupName(42), null)
  })

  it('rejette les dates calendaires impossibles', () => {
    assert.equal(parseBackupName(nameAt(2025, 2, 29)), null) // non bissextile
    assert.equal(parseBackupName(nameAt(2026, 4, 31)), null)
    assert.equal(parseBackupName(nameAt(2026, 13, 1)), null)
    assert.equal(parseBackupName(nameAt(2026, 0, 10)), null)
    assert.equal(parseBackupName('backup_expiry_2026-11-29_24-00.sql.gz'), null)
    assert.equal(parseBackupName('backup_expiry_2026-11-29_12-60.sql.gz'), null)
  })

  it('accepte le 29 février d’une année bissextile', () => {
    const parsed = parseBackupName(nameAt(2024, 2, 29, 10, 15))
    assert.ok(parsed)
    assert.equal(parsed.utcDate, '2024-02-29')
    assert.equal(parsed.instant, Date.UTC(2024, 1, 29, 10, 15, 0, 0))
  })
})

describe('ageDays', () => {
  it('calcule des jours entiers UTC', () => {
    const t0 = Date.UTC(2026, 10, 29, 0, 0, 0)
    const t1 = Date.UTC(2026, 10, 28, 0, 0, 0)
    assert.equal(ageDays(t1, t0), 1)
    assert.equal(ageDays(t0, t0), 0)
  })

  it('retourne un âge négatif pour un fichier futur', () => {
    const future = Date.UTC(2026, 11, 1, 0, 0, 0)
    assert.ok(ageDays(future, AS_OF) < 0)
  })

  it('utilise un floor sur la différence de timestamps', () => {
    const asOf = Date.UTC(2026, 10, 29, 12, 0, 0)
    const instant = Date.UTC(2026, 10, 28, 18, 0, 0) // 18h avant → < 24h → âge 0
    assert.equal(ageDays(instant, asOf), 0)
    const almostTwo = Date.UTC(2026, 10, 27, 11, 0, 0) // > 48h avant → âge 2
    assert.equal(ageDays(almostTwo, asOf), 2)
  })
})

describe('isoWeekKey', () => {
  it('produit une clé ISO pour une date ordinaire', () => {
    // 2026-11-29 = dimanche → semaine ISO 48 de 2026
    assert.equal(isoWeekKey(Date.UTC(2026, 10, 29)), '2026-W48')
  })

  it('gère une semaine ISO à cheval sur deux années civiles', () => {
    // 2025-12-29 (lundi) appartient à la semaine ISO 1 de 2026
    assert.equal(isoWeekKey(Date.UTC(2025, 11, 29)), '2026-W01')
    // 2026-01-01 (jeudi) aussi W01 2026
    assert.equal(isoWeekKey(Date.UTC(2026, 0, 1)), '2026-W01')
    // 2021-01-01 (vendredi) → semaine 53 de 2020
    assert.equal(isoWeekKey(Date.UTC(2021, 0, 1)), '2020-W53')
  })
})

describe('yearMonthKey', () => {
  it('formate YYYY-MM en UTC', () => {
    assert.equal(yearMonthKey(Date.UTC(2026, 1, 1)), '2026-02')
    assert.equal(yearMonthKey(Date.UTC(2025, 11, 31, 23, 59)), '2025-12')
  })
})

describe('classifyAge', () => {
  it('classe les bornes 30/31, 90/91, 365/366', () => {
    assert.equal(classifyAge(0), 'keep_all')
    assert.equal(classifyAge(30), 'keep_all')
    assert.equal(classifyAge(31), 'weekly')
    assert.equal(classifyAge(90), 'weekly')
    assert.equal(classifyAge(91), 'monthly')
    assert.equal(classifyAge(365), 'monthly')
    assert.equal(classifyAge(366), 'trash_candidate')
  })

  it('retourne invalid pour négatif ou non fini', () => {
    assert.equal(classifyAge(-1), 'invalid')
    assert.equal(classifyAge(Number.NaN), 'invalid')
    assert.equal(classifyAge(Infinity), 'invalid')
    assert.equal(classifyAge('0'), 'invalid')
    assert.equal(classifyAge(null), 'invalid')
  })
})

describe('newer', () => {
  it('choisit le timestamp le plus récent', () => {
    const a = { id: 'b', T: 100 }
    const b = { id: 'a', T: 200 }
    assert.equal(newer(a, b), b)
  })

  it('en cas d’égalité, choisit l’id lexicographiquement croissant', () => {
    const a = { id: 'file-b', T: 100 }
    const b = { id: 'file-a', T: 100 }
    assert.equal(newer(a, b).id, 'file-a')
  })

  it('gère les arguments nullish', () => {
    const a = { id: 'x', T: 1 }
    assert.equal(newer(null, a), a)
    assert.equal(newer(a, undefined), a)
    assert.equal(newer(null, null), null)
    assert.equal(newer(undefined, undefined), null)
  })
})

describe('computeRetentionPlan', () => {
  it('conserve tous les fichiers de 0 à 30 jours, y compris plusieurs le même jour', () => {
    const files = [
      file('d0a', 2026, 11, 29, 3, 0),
      file('d0b', 2026, 11, 29, 19, 44),
      file('d10', 2026, 11, 19, 3, 0),
      file('d30', 2026, 10, 30, 12, 0), // ageDays = 30 vs AS_OF 2026-11-29T23:59Z
    ]
    const plan = computeRetentionPlan(files, AS_OF)
    assert.deepEqual(ids(plan.toKeep), ['d0a', 'd0b', 'd10', 'd30'])
    assert.deepEqual(plan.toTrash, [])
    assert.deepEqual(plan.ignored, [])
  })

  it('applique la rétention hebdomadaire ISO entre 31 et 90 jours', () => {
    // age 35: 2026-10-25 ; age 37: 2026-10-23 — same ISO week?
    // Use controlled week: Mon 2026-09-28 and Wed 2026-09-30 (both W40)
    // asOf 2026-11-29 → age of 2026-09-28 = 62 days (weekly)
    // age of 2026-09-30 = 60 days (weekly)
    const older = file('w-old', 2026, 9, 28, 3, 0)
    const newerFile = file('w-new', 2026, 9, 30, 15, 0)
    // another week: 2026-09-21 (W39)
    const otherWeek = file('w-other', 2026, 9, 21, 3, 0)

    const plan = computeRetentionPlan([older, newerFile, otherWeek], AS_OF)
    assert.deepEqual(ids(plan.toKeep), ['w-new', 'w-other'])
    assert.deepEqual(ids(plan.toTrash), ['w-old'])
  })

  it('conserve le plus récent par semaine ISO à cheval sur deux années', () => {
    // Both in ISO week 2026-W01, ages in weekly band relative to a custom asOf
    // asOf = 2026-03-15 → Dec 29 2025 age ≈ 76 days, Jan 1 2026 age ≈ 73 days
    const asOf = Date.UTC(2026, 2, 15, 12, 0, 0)
    const a = file('iso-a', 2025, 12, 29, 3, 0)
    const b = file('iso-b', 2026, 1, 1, 8, 0)
    assert.equal(isoWeekKey(parseBackupName(a.name).instant), '2026-W01')
    assert.equal(isoWeekKey(parseBackupName(b.name).instant), '2026-W01')
    assert.equal(classifyAge(ageDays(parseBackupName(a.name).instant, asOf)), 'weekly')
    assert.equal(classifyAge(ageDays(parseBackupName(b.name).instant, asOf)), 'weekly')

    const plan = computeRetentionPlan([a, b], asOf)
    assert.deepEqual(ids(plan.toKeep), ['iso-b'])
    assert.deepEqual(ids(plan.toTrash), ['iso-a'])
  })

  it('applique la rétention mensuelle entre 91 et 365 jours (changement mois/année)', () => {
    const asOf = Date.UTC(2026, 10, 29, 12, 0, 0)
    // ~120 days: 2026-07-31 → monthly July
    const julOld = file('jul-old', 2026, 7, 1, 3, 0)
    const julNew = file('jul-new', 2026, 7, 31, 3, 0)
    // ~200 days: 2026-05-10 → May
    const may = file('may', 2026, 5, 10, 3, 0)
    // previous year month Dec 2025 ~330 days
    const dec = file('dec', 2025, 12, 15, 3, 0)

    for (const f of [julOld, julNew, may, dec]) {
      const age = ageDays(parseBackupName(f.name).instant, asOf)
      assert.equal(classifyAge(age), 'monthly', `${f.id} age=${age}`)
    }

    const plan = computeRetentionPlan([julOld, julNew, may, dec], asOf)
    assert.deepEqual(ids(plan.toKeep), ['dec', 'jul-new', 'may'])
    assert.deepEqual(ids(plan.toTrash), ['jul-old'])
  })

  it('met en trash_candidate les fichiers ≥ 366 jours', () => {
    const ancient = file('old', 2025, 11, 28, 12, 0) // age 366 from AS_OF
    assert.equal(
      ageDays(parseBackupName(ancient.name).instant, AS_OF),
      366,
    )
    const plan = computeRetentionPlan([ancient, file('cur', 2026, 11, 29)], AS_OF)
    assert.ok(plan.toKeep.some((f) => f.id === 'cur'))
    assert.deepEqual(ids(plan.toTrash), ['old'])
  })

  it('gère les trous de sauvegarde sans inventer de fichiers', () => {
    const files = [
      file('a', 2026, 11, 29),
      file('b', 2026, 11, 20),
      // gap
      file('c', 2026, 9, 1), // weekly/monthly depending age
    ]
    const plan = computeRetentionPlan(files, AS_OF)
    assert.equal(plan.toKeep.length + plan.toTrash.length, 3)
    assert.equal(plan.ignored.length, 0)
  })

  it('ignore les noms invalides, dates impossibles et fichiers futurs', () => {
    const files = [
      file('ok', 2026, 11, 29),
      { id: 'bad-name', name: 'random.txt' },
      { id: 'bad-date', name: nameAt(2025, 2, 29) },
      { id: 'future', name: nameAt(2026, 12, 5) },
    ]
    const plan = computeRetentionPlan(files, AS_OF)
    assert.deepEqual(ids(plan.toKeep), ['ok'])
    assert.deepEqual(plan.toTrash, [])
    assert.deepEqual(ids(plan.ignored), ['bad-date', 'bad-name', 'future'])
    for (const ign of plan.ignored) {
      assert.ok(!plan.toTrash.some((t) => t.id === ign.id))
    }
  })

  it('tie-break par id à timestamp égal dans une semaine', () => {
    const asOf = Date.UTC(2026, 2, 15, 12, 0, 0)
    const a = { id: 'z-id', name: nameAt(2025, 12, 29, 3, 0) }
    const b = { id: 'a-id', name: nameAt(2025, 12, 29, 3, 0) }
    const plan = computeRetentionPlan([a, b], asOf)
    assert.deepEqual(ids(plan.toKeep), ['a-id'])
    assert.deepEqual(ids(plan.toTrash), ['z-id'])
  })

  it('ne mute pas les objets d’entrée', () => {
    const f = file('x', 2026, 11, 29)
    const frozen = Object.freeze({ ...f })
    const files = Object.freeze([frozen])
    const before = JSON.stringify(files)
    computeRetentionPlan(files, AS_OF)
    assert.equal(JSON.stringify(files), before)
    assert.equal(Object.keys(frozen).sort().join(','), 'id,name')
  })

  it('refuse deux fichiers éligibles avec le même ID', () => {
    const a = file('dup', 2026, 11, 29, 3, 0)
    const b = file('dup', 2026, 11, 28, 3, 0)
    assert.throws(
      () => computeRetentionPlan([a, b], AS_OF),
      /identifiant éligible dupliqué: dup/,
    )
  })

  it('place un ID vide hors éligibilité (ignored)', () => {
    const plan = computeRetentionPlan(
      [{ id: '', name: nameAt(2026, 11, 29) }, file('ok', 2026, 11, 29)],
      AS_OF,
    )
    assert.deepEqual(ids(plan.toKeep), ['ok'])
    assert.deepEqual(plan.toTrash, [])
    assert.equal(plan.ignored.length, 1)
    assert.equal(plan.ignored[0].id, '')
  })

  it('place un ID absent hors éligibilité (ignored)', () => {
    const plan = computeRetentionPlan(
      [{ name: nameAt(2026, 11, 29) }, file('ok', 2026, 11, 29)],
      AS_OF,
    )
    assert.deepEqual(ids(plan.toKeep), ['ok'])
    assert.equal(plan.ignored.length, 1)
    assert.equal(plan.ignored[0].id, '')
  })

  it('place un ID non-string hors éligibilité (ignored)', () => {
    const plan = computeRetentionPlan(
      [
        { id: 42, name: nameAt(2026, 11, 29) },
        file('ok', 2026, 11, 29),
      ],
      AS_OF,
    )
    assert.deepEqual(ids(plan.toKeep), ['ok'])
    assert.equal(plan.ignored.length, 1)
    assert.equal(plan.ignored[0].id, '')
  })

  it('autorise deux fichiers ignored avec ID vide', () => {
    const plan = computeRetentionPlan(
      [
        { id: '', name: 'nope-a.txt' },
        { id: '', name: 'nope-b.txt' },
        file('ok', 2026, 11, 29),
      ],
      AS_OF,
    )
    assert.deepEqual(ids(plan.toKeep), ['ok'])
    assert.equal(plan.ignored.length, 2)
    assert.equal(plan.ignored[0].id, '')
    assert.equal(plan.ignored[1].id, '')
    assert.doesNotThrow(() => assertSafetyInvariants(plan, { id: 'ok' }))
  })

  it('refuse un ignored et un éligible partageant le même ID', () => {
    assert.throws(
      () =>
        computeRetentionPlan(
          [
            file('shared', 2026, 11, 29),
            { id: 'shared', name: 'random.txt' },
          ],
          AS_OF,
        ),
      /ignored et éligible: shared/,
    )
  })

  it('respecte les bornes 30/31 et 90/91 dans le plan', () => {
    // Construct exact ages via known instants relative to AS_OF
    const d30 = new Date(AS_OF - 30 * MS)
    const d31 = new Date(AS_OF - 31 * MS)
    const d90 = new Date(AS_OF - 90 * MS)
    const d91 = new Date(AS_OF - 91 * MS)

    const f30 = {
      id: 'age30',
      name: nameAt(
        d30.getUTCFullYear(),
        d30.getUTCMonth() + 1,
        d30.getUTCDate(),
        d30.getUTCHours(),
        d30.getUTCMinutes(),
      ),
    }
    const f31 = {
      id: 'age31',
      name: nameAt(
        d31.getUTCFullYear(),
        d31.getUTCMonth() + 1,
        d31.getUTCDate(),
        d31.getUTCHours(),
        d31.getUTCMinutes(),
      ),
    }
    const f90 = {
      id: 'age90',
      name: nameAt(
        d90.getUTCFullYear(),
        d90.getUTCMonth() + 1,
        d90.getUTCDate(),
        d90.getUTCHours(),
        d90.getUTCMinutes(),
      ),
    }
    const f91 = {
      id: 'age91',
      name: nameAt(
        d91.getUTCFullYear(),
        d91.getUTCMonth() + 1,
        d91.getUTCDate(),
        d91.getUTCHours(),
        d91.getUTCMinutes(),
      ),
    }

    assert.equal(ageDays(parseBackupName(f30.name).instant, AS_OF), 30)
    assert.equal(ageDays(parseBackupName(f31.name).instant, AS_OF), 31)
    assert.equal(ageDays(parseBackupName(f90.name).instant, AS_OF), 90)
    assert.equal(ageDays(parseBackupName(f91.name).instant, AS_OF), 91)

    const plan = computeRetentionPlan([f30, f31, f90, f91], AS_OF)
    assert.ok(plan.toKeep.some((f) => f.id === 'age30'))
    assert.ok(plan.toKeep.some((f) => f.id === 'age31')) // weekly winner of its week
    assert.ok(plan.toKeep.some((f) => f.id === 'age90'))
    assert.ok(plan.toKeep.some((f) => f.id === 'age91')) // monthly winner
    assert.equal(plan.toTrash.length, 0)
  })
})

describe('assertSafetyInvariants', () => {
  it('accepte un plan cohérent avec le fichier courant', () => {
    const current = file('cur', 2026, 11, 29)
    const plan = computeRetentionPlan([current, file('old', 2025, 11, 28)], AS_OF)
    assert.doesNotThrow(() => assertSafetyInvariants(plan, current))
  })

  it('échoue si le fichier courant est absent de toKeep', () => {
    const plan = computeRetentionPlan([file('a', 2026, 11, 29)], AS_OF)
    assert.throws(
      () => assertSafetyInvariants(plan, { id: 'missing' }),
      /absent de toKeep/,
    )
  })

  it('échoue si le fichier courant est aussi dans toTrash', () => {
    const keepRow = {
      id: 'keep',
      name: nameAt(2026, 11, 29),
      instant: Date.UTC(2026, 10, 29),
      ageDays: 0,
      utcDate: '2026-11-29',
    }
    const evil = {
      toKeep: [keepRow],
      toTrash: [{ ...keepRow }],
      ignored: [],
    }
    assert.throws(
      () => assertSafetyInvariants(evil, { id: 'keep' }),
      /toKeep et toTrash|présent dans toTrash/,
    )
  })

  it('échoue si un ignored apparaît dans toTrash', () => {
    const plan = {
      toKeep: [{ id: 'k', name: nameAt(2026, 11, 29), instant: 1, ageDays: 0, utcDate: '2026-11-29' }],
      toTrash: [{ id: 'bad', name: 'x', instant: 1, ageDays: 400, utcDate: '2025-01-01' }],
      ignored: [{ id: 'bad', name: 'x' }],
    }
    assert.throws(
      () => assertSafetyInvariants(plan, { id: 'k' }),
      /ignored présent dans toTrash/,
    )
  })

  it('échoue si un ignored apparaît dans toKeep', () => {
    const plan = {
      toKeep: [
        {
          id: 'k',
          name: nameAt(2026, 11, 29),
          instant: 1,
          ageDays: 0,
          utcDate: '2026-11-29',
        },
        {
          id: 'ignored-collide',
          name: 'readme.txt',
          instant: 1,
          ageDays: 0,
          utcDate: '2026-11-29',
        },
      ],
      toTrash: [],
      ignored: [{ id: 'ignored-collide', name: 'readme.txt' }],
    }
    assert.throws(
      () => assertSafetyInvariants(plan, { id: 'k' }),
      /toKeep et ignored/,
    )
  })

  it('échoue sur les ids dupliqués dans toKeep', () => {
    const row = {
      id: 'dup',
      name: nameAt(2026, 11, 29),
      instant: 1,
      ageDays: 0,
      utcDate: '2026-11-29',
    }
    const plan = { toKeep: [row, { ...row }], toTrash: [], ignored: [] }
    assert.throws(() => assertSafetyInvariants(plan, { id: 'dup' }), /dupliqué/)
  })

  it('échoue sur un id vide dans toTrash', () => {
    const plan = {
      toKeep: [
        {
          id: 'k',
          name: nameAt(2026, 11, 29),
          instant: 1,
          ageDays: 0,
          utcDate: '2026-11-29',
        },
      ],
      toTrash: [{ id: '', name: 'x', instant: 1, ageDays: 400, utcDate: '2025-01-01' }],
      ignored: [],
    }
    assert.throws(() => assertSafetyInvariants(plan, { id: 'k' }), /id vide/)
  })

  it('échoue si ignored et toTrash partagent un id vide', () => {
    const plan = {
      toKeep: [
        {
          id: 'k',
          name: nameAt(2026, 11, 29),
          instant: 1,
          ageDays: 0,
          utcDate: '2026-11-29',
        },
      ],
      toTrash: [{ id: '', name: 'x', instant: 1, ageDays: 400, utcDate: '2025-01-01' }],
      ignored: [{ id: '', name: 'y' }],
    }
    assert.throws(
      () => assertSafetyInvariants(plan, { id: 'k' }),
      /id vide|ignored présent dans toTrash/,
    )
  })
})
