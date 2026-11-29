/**
 * F-07 — Helpers pagination UI (plafond offset, refill, sync).
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  EXPIRY_CHECKS_MAX_OFFSET,
  EXPIRY_CHECKS_PAGE_SIZE,
  EXPIRY_CHECKS_RESULTS_CAPPED_MESSAGE,
  applyExpiryChecksPageResult,
  expiryChecksMaxAccessible,
  getExpiryChecksPaginationMeta,
  shouldReloadListAfterVerify,
} from './expiryChecksPagination.js'

describe('F-07 — meta pagination UI', () => {
  it('message explicite lorsque des résultats sont inaccessibles', () => {
    const meta = getExpiryChecksPaginationMeta({
      total: 15_000,
      offset: 0,
    })
    assert.equal(meta.truncated, true)
    assert.equal(meta.cappedMessage, EXPIRY_CHECKS_RESULTS_CAPPED_MESSAGE)
    assert.match(meta.cappedMessage, /zone/i)
    assert.equal(meta.accessibleTotal, expiryChecksMaxAccessible())
    assert.ok(meta.accessibleTotal < 15_000)
  })

  it('navigation désactivée au plafond d’offset', () => {
    const atCap = getExpiryChecksPaginationMeta({
      total: 20_000,
      offset: EXPIRY_CHECKS_MAX_OFFSET,
      pageSize: EXPIRY_CHECKS_PAGE_SIZE,
    })
    assert.equal(atCap.hasNextPage, false)
    assert.equal(atCap.hasPrevPage, true)
    assert.equal(
      atCap.pageCount,
      Math.ceil(expiryChecksMaxAccessible() / EXPIRY_CHECKS_PAGE_SIZE),
    )

    const beforeCap = getExpiryChecksPaginationMeta({
      total: 20_000,
      offset: EXPIRY_CHECKS_MAX_OFFSET - EXPIRY_CHECKS_PAGE_SIZE,
    })
    assert.equal(beforeCap.hasNextPage, true)
  })

  it('nombre de pages cohérent avec les résultats accessibles', () => {
    const meta = getExpiryChecksPaginationMeta({
      total: 15_000,
      offset: 0,
    })
    assert.equal(
      meta.pageCount,
      Math.ceil(meta.accessibleTotal / EXPIRY_CHECKS_PAGE_SIZE),
    )
    assert.notEqual(meta.pageCount, Math.ceil(15_000 / EXPIRY_CHECKS_PAGE_SIZE))
  })

  it('sans dépassement : pas de message, navigation normale', () => {
    const meta = getExpiryChecksPaginationMeta({
      total: 250,
      offset: 100,
    })
    assert.equal(meta.truncated, false)
    assert.equal(meta.cappedMessage, null)
    assert.equal(meta.accessibleTotal, 250)
    assert.equal(meta.hasNextPage, true)
    assert.equal(meta.hasPrevPage, true)
    assert.equal(meta.pageCount, 3)
  })
})

describe('F-07 — sync offset / page vide', () => {
  it('resynchronise l’offset renvoyé par le serveur', () => {
    const applied = applyExpiryChecksPageResult(
      {
        items: [{ id: 'a' }],
        total: 500,
        offset: 200,
      },
      999,
      100,
    )
    assert.equal(applied.offset, 200)
    assert.equal(applied.listTotal, 500)
    assert.equal(applied.items.length, 1)
  })

  it('page devenue vide + offset > 0 → recul d’une page', () => {
    const applied = applyExpiryChecksPageResult(
      { items: [], total: 100, offset: 100 },
      100,
      100,
    )
    assert.equal(applied.offset, 0)
    assert.deepEqual(applied.items, [])
    assert.equal(applied.listTotal, 100)
  })

  it('dernière page non vide : offset inchangé', () => {
    const applied = applyExpiryChecksPageResult(
      {
        items: [{ id: 'last' }],
        total: 101,
        offset: 100,
      },
      100,
      100,
    )
    assert.equal(applied.offset, 100)
    assert.equal(applied.items.length, 1)
  })
})

describe('F-07 — refill après marquage vérifié', () => {
  it('recharge la page lorsque le produit quitte la liste', () => {
    assert.equal(
      shouldReloadListAfterVerify({
        showVerified: false,
        nextVerified: true,
      }),
      true,
    )
  })

  it('ne recharge pas la liste si contrôlés visibles', () => {
    assert.equal(
      shouldReloadListAfterVerify({
        showVerified: true,
        nextVerified: true,
      }),
      false,
    )
  })

  it('ne recharge pas lors d’un dé-marquage', () => {
    assert.equal(
      shouldReloadListAfterVerify({
        showVerified: false,
        nextVerified: false,
      }),
      false,
    )
  })

  it('remplissage : après retrait, reload au même offset récupère le suivant', () => {
    // Simule le serveur qui renvoie une page pleine après verify (refill).
    const before = [
      { id: '1' },
      { id: '2' },
      { id: '3' },
    ]
    const afterOptimistic = before.filter((r) => r.id !== '1')
    assert.equal(afterOptimistic.length, 2)

    const reloaded = applyExpiryChecksPageResult(
      {
        items: [{ id: '2' }, { id: '3' }, { id: '4' }],
        total: 3,
        offset: 0,
      },
      0,
      100,
    )
    assert.equal(reloaded.items.length, 3)
    assert.deepEqual(
      reloaded.items.map((i) => i.id),
      ['2', '3', '4'],
    )
    assert.equal(new Set(reloaded.items.map((i) => i.id)).size, 3)
  })
})
