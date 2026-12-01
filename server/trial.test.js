/**
 * F09-B10-B3-D — branchement Trial sur trial_get_pharmacy (M017).
 * Mocks SQL ≠ validation PostgreSQL réelle.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, it } from 'node:test'
import {
  getPharmacyTrial,
  remainingTrialDays,
  setPharmacyTrialFinderForTests,
  setTrialSqlFactoryForTests,
} from './trial.js'

const dir = dirname(fileURLToPath(import.meta.url))
const trialSrc = readFileSync(join(dir, 'trial.js'), 'utf8')
const appSrc = readFileSync(join(dir, 'app.js'), 'utf8')

const PHARMACY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

afterEach(() => {
  setTrialSqlFactoryForTests(null)
  setPharmacyTrialFinderForTests(null)
})

describe('F09-B10-B3-D — contrats source Trial', () => {
  it('délègue à public.trial_get_pharmacy ; pas de lecture directe pharmacies', () => {
    assert.match(trialSrc, /public\.trial_get_pharmacy\(/)
    assert.match(
      trialSrc,
      /FROM\s+public\.trial_get_pharmacy\(\s*\$\{pharmacyId\}::uuid\s*\)/,
    )
    assert.doesNotMatch(trialSrc, /FROM\s+pharmacies\b/i)
    assert.doesNotMatch(trialSrc, /JOIN\s+pharmacies\b/i)
    assert.doesNotMatch(trialSrc, /UPDATE\s+pharmacies\b/i)
    assert.doesNotMatch(trialSrc, /INSERT\s+INTO\s+pharmacies\b/i)
  })

  it('requireActiveTrial : pharmacy_id depuis auth authentifié', () => {
    assert.match(
      appSrc,
      /async function requireActiveTrial[\s\S]*?getPharmacyTrial\(auth\.pharmacyId\)/,
    )
    const fnStart = appSrc.indexOf('async function requireActiveTrial')
    assert.ok(fnStart >= 0)
    const brace = appSrc.indexOf('{', fnStart)
    let depth = 0
    let end = brace
    for (; end < appSrc.length; end += 1) {
      if (appSrc[end] === '{') depth += 1
      else if (appSrc[end] === '}') {
        depth -= 1
        if (depth === 0) {
          end += 1
          break
        }
      }
    }
    const body = appSrc.slice(fnStart, end)
    assert.match(body, /getPharmacyTrial\(auth\.pharmacyId\)/)
    assert.doesNotMatch(body, /c\.req\.(param|query|json)/)
    assert.match(body, /Pharmacie introuvable/)
    assert.match(body, /402/)
    assert.match(body, /403/)
  })
})

describe('getPharmacyTrial — appel M017 mocké', () => {
  it('appelle trial_get_pharmacy avec l’identifiant fourni', async () => {
    /** @type {unknown[][]} */
    const calls = []
    setTrialSqlFactoryForTests(() => {
      function sql(strings, ...values) {
        const text = strings.join(' ')
        assert.match(text, /trial_get_pharmacy\(/)
        assert.doesNotMatch(text, /FROM\s+pharmacies\b/i)
        calls.push([...values])
        return [
          {
            id: PHARMACY_ID,
            status: 'ACTIVE',
            trial_ends_at: null,
          },
        ]
      }
      return sql
    })

    const result = await getPharmacyTrial(PHARMACY_ID)
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0], [PHARMACY_ID])
    assert.equal(result?.id, PHARMACY_ID)
    assert.equal(result?.status, 'ACTIVE')
    assert.equal(result?.trialExpired, false)
    assert.equal(result?.suspended, false)
    assert.equal(result?.accessBlocked, false)
    assert.equal(result?.trial_ends_at, null)
  })

  it('pharmacie absente → null (contrat HTTP 401 côté requireActiveTrial)', async () => {
    setTrialSqlFactoryForTests(() => {
      function sql() {
        return []
      }
      return sql
    })
    assert.equal(await getPharmacyTrial(PHARMACY_ID), null)
  })

  it('TRIAL expiré → trialExpired + accessBlocked', async () => {
    const past = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
    setTrialSqlFactoryForTests(() => {
      function sql() {
        return [{ id: PHARMACY_ID, status: 'TRIAL', trial_ends_at: past }]
      }
      return sql
    })
    const result = await getPharmacyTrial(PHARMACY_ID)
    assert.equal(result?.status, 'TRIAL')
    assert.equal(result?.trialExpired, true)
    assert.equal(result?.suspended, false)
    assert.equal(result?.accessBlocked, true)
    assert.equal(result?.trial_ends_at, new Date(past).toISOString())
  })

  it('SUSPENDED → suspended + accessBlocked', async () => {
    setTrialSqlFactoryForTests(() => {
      function sql() {
        return [
          {
            id: PHARMACY_ID,
            status: 'SUSPENDED',
            trial_ends_at: new Date(Date.now() + 86400000).toISOString(),
          },
        ]
      }
      return sql
    })
    const result = await getPharmacyTrial(PHARMACY_ID)
    assert.equal(result?.suspended, true)
    assert.equal(result?.trialExpired, false)
    assert.equal(result?.accessBlocked, true)
  })

  it('override finder : pas d’appel SQL (tests HTTP existants)', async () => {
    let sqlCalls = 0
    setTrialSqlFactoryForTests(() => {
      function sql() {
        sqlCalls += 1
        return []
      }
      return sql
    })
    setPharmacyTrialFinderForTests(async () => ({
      id: PHARMACY_ID,
      status: 'ACTIVE',
      trial_ends_at: null,
      trialExpired: false,
      suspended: false,
      accessBlocked: false,
    }))
    const result = await getPharmacyTrial(PHARMACY_ID)
    assert.equal(result?.status, 'ACTIVE')
    assert.equal(sqlCalls, 0)
  })
})

describe('remainingTrialDays — inchangé', () => {
  it('retourne 0 si absent / expiré ; >0 si futur', () => {
    assert.equal(remainingTrialDays(null), 0)
    assert.equal(remainingTrialDays(undefined), 0)
    assert.equal(
      remainingTrialDays(new Date(Date.now() - 1000).toISOString()),
      0,
    )
    assert.ok(
      remainingTrialDays(new Date(Date.now() + 48 * 3600 * 1000).toISOString()) >=
        1,
    )
  })
})
