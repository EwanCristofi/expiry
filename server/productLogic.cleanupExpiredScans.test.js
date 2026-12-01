/**
 * Contrats Node pour cleanupExpiredScans (F09-M021) — sans Neon.
 */
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import {
  cleanupExpiredScans,
  setProductLogicDbForTests,
} from './productLogic.js'

afterEach(() => {
  setProductLogicDbForTests(null)
})

/**
 * @param {unknown} result
 */
function mockSql(result) {
  /** @type {{ text: string, values: unknown[] }[]} */
  const calls = []
  const sql = Object.assign(
    async (strings, ...values) => {
      const text = Array.from(strings).join('?')
      calls.push({ text, values })
      if (typeof result === 'function') {
        return result({ text, values })
      }
      return result
    },
    {
      query: (text, values) => ({ text, values }),
    },
  )
  return { sql, calls }
}

describe('cleanupExpiredScans (F09-M021)', () => {
  it('appelle public.cleanup_expired_scans() sans DELETE direct', async () => {
    const { sql, calls } = mockSql([{ deleted: 7 }])
    setProductLogicDbForTests({ sql })

    const out = await cleanupExpiredScans()
    assert.deepEqual(out, { deleted: 7 })
    assert.equal(calls.length, 1)
    assert.match(calls[0].text, /cleanup_expired_scans\s*\(/i)
    assert.match(calls[0].text, /SELECT\s+public\.cleanup_expired_scans\(\)\s+AS\s+deleted/i)
    assert.doesNotMatch(calls[0].text, /DELETE\s+FROM\s+scans/i)
    assert.doesNotMatch(calls[0].text, /RETURNING/i)
  })

  it('absent / null → deleted 0', async () => {
    const { sql } = mockSql([])
    setProductLogicDbForTests({ sql })
    assert.deepEqual(await cleanupExpiredScans(), { deleted: 0 })

    const { sql: sqlNull } = mockSql([{ deleted: null }])
    setProductLogicDbForTests({ sql: sqlNull })
    assert.deepEqual(await cleanupExpiredScans(), { deleted: 0 })
  })

  it('réponse invalide → Error (ne masque pas une erreur SQL)', async () => {
    const { sql } = mockSql([{ deleted: 'not-a-number' }])
    setProductLogicDbForTests({ sql })
    await assert.rejects(
      () => cleanupExpiredScans(),
      /Réponse invalide de cleanup_expired_scans/,
    )

    const { sql: sqlNeg } = mockSql([{ deleted: -1 }])
    setProductLogicDbForTests({ sql: sqlNeg })
    await assert.rejects(
      () => cleanupExpiredScans(),
      /Réponse invalide de cleanup_expired_scans/,
    )
  })

  it('propage les erreurs SQL', async () => {
    const { sql } = mockSql(async () => {
      throw new Error('neon connection refused')
    })
    setProductLogicDbForTests({ sql })
    await assert.rejects(
      () => cleanupExpiredScans(),
      /neon connection refused/,
    )
  })
})
