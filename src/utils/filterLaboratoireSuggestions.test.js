import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  filterLaboratoireSuggestions,
  normalizeLaboratoireSearchKey,
} from './filterLaboratoireSuggestions.js'

describe('filterLaboratoireSuggestions', () => {
  const names = [
    'ABBVie',
    'Sanofi',
    '3M',
    'Pfizer',
    'Laboratoire Expérimental',
    'Ménarini',
  ]

  it('filtre dès la première lettre (insensible à la casse)', () => {
    assert.deepEqual(filterLaboratoireSuggestions(names, '3'), ['3M'])
    assert.deepEqual(filterLaboratoireSuggestions(names, 'PFI'), ['Pfizer'])
    assert.ok(filterLaboratoireSuggestions(names, 'a').includes('ABBVie'))
  })

  it('correspondance partielle et tri alphabétique', () => {
    const result = filterLaboratoireSuggestions(
      ['Zeta', 'Alpha', 'Alpine', 'Beta'],
      'al',
    )
    assert.deepEqual(result, ['Alpha', 'Alpine'])
  })

  it('ignore accents (é ↔ e)', () => {
    assert.deepEqual(filterLaboratoireSuggestions(names, 'menarini'), [
      'Ménarini',
    ])
    assert.deepEqual(filterLaboratoireSuggestions(names, 'experimental'), [
      'Laboratoire Expérimental',
    ])
    assert.equal(normalizeLaboratoireSearchKey('Été'), 'ete')
  })

  it('limite le nombre de suggestions', () => {
    const many = Array.from({ length: 30 }, (_, i) => `Lab ${String(i).padStart(2, '0')}`)
    const result = filterLaboratoireSuggestions(many, 'lab', { limit: 5 })
    assert.equal(result.length, 5)
  })

  it('ne propose rien sans saisie', () => {
    assert.deepEqual(filterLaboratoireSuggestions(names, ''), [])
    assert.deepEqual(filterLaboratoireSuggestions(names, '   '), [])
  })
})
