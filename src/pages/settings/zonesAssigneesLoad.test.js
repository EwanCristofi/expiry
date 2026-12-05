/**
 * Chargement affectations UI : échec ≠ zone partagée silencieuse.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { fetchAssigneesByZone } from './zonesAssigneesLoad.js'

describe('fetchAssigneesByZone', () => {
  it('succès → map par zone', async () => {
    const result = await fetchAssigneesByZone(
      [{ id: 1 }, { id: 2 }],
      async (zoneId) => (zoneId === 1 ? ['u-a'] : []),
    )
    assert.equal(result.ok, true)
    if (result.ok) {
      assert.deepEqual(result.assigneesByZone, {
        '1': ['u-a'],
        '2': [],
      })
    }
  })

  it('affectation vide conservée (zone partagée réelle)', async () => {
    const result = await fetchAssigneesByZone([{ id: 9 }], async () => [])
    assert.equal(result.ok, true)
    if (result.ok) {
      assert.deepEqual(result.assigneesByZone, { '9': [] })
      assert.ok('9' in result.assigneesByZone)
    }
  })

  it('échec listZoneAssignees → erreur explicite, pas de [] silencieux', async () => {
    const result = await fetchAssigneesByZone(
      [{ id: 1 }, { id: 2 }],
      async (zoneId) => {
        if (zoneId === 2) throw new Error('Zone introuvable')
        return ['u-a']
      },
    )
    assert.equal(result.ok, false)
    if (!result.ok) {
      assert.match(result.error, /Zone introuvable/)
    }
  })

  it('liste vide de zones → succès sans appel', async () => {
    let called = false
    const result = await fetchAssigneesByZone([], async () => {
      called = true
      return []
    })
    assert.equal(result.ok, true)
    if (result.ok) assert.deepEqual(result.assigneesByZone, {})
    assert.equal(called, false)
  })
})
