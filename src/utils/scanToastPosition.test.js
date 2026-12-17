/**
 * Position du toast de scan : haut + safe-area sur mobile, bas conservé en sm+.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { SCAN_TOAST_POSITION_CLASS } from './scanToastPosition.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

describe('scan toast position', () => {
  it('mobile en haut avec safe-area ; desktop conserve bottom-6', () => {
    assert.match(SCAN_TOAST_POSITION_CLASS, /\bfixed\b/)
    assert.match(
      SCAN_TOAST_POSITION_CLASS,
      /top-\[calc\(1\.5rem\+env\(safe-area-inset-top,0px\)\)\]/,
    )
    assert.match(SCAN_TOAST_POSITION_CLASS, /\bsm:top-auto\b/)
    assert.match(SCAN_TOAST_POSITION_CLASS, /\bsm:bottom-6\b/)
    assert.doesNotMatch(
      SCAN_TOAST_POSITION_CLASS,
      /(?:^|\s)bottom-6\b/,
      'bottom-6 ne doit s’appliquer qu’à partir de sm:',
    )
  })

  it('App utilise la classe ; toasts admin non modifiés', () => {
    const appSrc = fs.readFileSync(path.join(ROOT, 'src/App.jsx'), 'utf8')
    assert.match(appSrc, /SCAN_TOAST_POSITION_CLASS/)
    assert.match(appSrc, /from '\.\/utils\/scanToastPosition\.js'/)

    for (const rel of [
      'src/pages/admin/LaboratoiresPage.jsx',
      'src/pages/admin/AdminDashboardPage.jsx',
    ]) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8')
      assert.doesNotMatch(src, /SCAN_TOAST_POSITION_CLASS|safe-area-inset-top/)
      assert.match(src, /\bfixed bottom-6\b/)
    }
  })

  it('viewport-fit=cover pour activer safe-area-inset-top', () => {
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')
    assert.match(html, /viewport-fit=cover/)
  })
})
