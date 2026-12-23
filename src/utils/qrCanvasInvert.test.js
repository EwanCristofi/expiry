/**
 * Transformations pixel du patch html5-qrcode (QR inversés).
 * Les helpers vivent dans la dépendance patchée : le test vérifie aussi
 * que le patch est bien appliqué.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  invertRgbaInPlace,
  flipRgbaHorizontalInPlace,
} from '../../node_modules/html5-qrcode/esm/qr-canvas-invert.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

function rgba(pixels) {
  return Uint8ClampedArray.from(pixels)
}

describe('html5-qrcode inverted QR patch', () => {
  it('le patch 2.3.8 est appliqué sur l’entrée ESM utilisée par Vite', () => {
    const pkg = JSON.parse(
      fs.readFileSync(
        path.join(ROOT, 'node_modules/html5-qrcode/package.json'),
        'utf8',
      ),
    )
    assert.equal(pkg.version, '2.3.8')
    assert.equal(pkg.module, './esm/index.js')

    const foreverScan = fs.readFileSync(
      path.join(ROOT, 'node_modules/html5-qrcode/esm/html5-qrcode.js'),
      'utf8',
    )
    assert.match(foreverScan, /scanInvertedQrCanvas/)
    assert.match(foreverScan, /decodeRobustlyAsync/)
    const start = foreverScan.indexOf('Html5Qrcode.prototype.foreverScan')
    const end = foreverScan.indexOf('Html5Qrcode.prototype.createVideoConstraints')
    const loop = foreverScan.slice(start, end)
    const classicFirst = loop.indexOf(
      'this.scanContext(qrCodeSuccessCallback, qrCodeErrorCallback)',
    )
    const invertedCall = loop.indexOf('scanInvertedIfNeeded();')
    assert.ok(classicFirst >= 0 && invertedCall > classicFirst)
  })
})

describe('invertRgbaInPlace', () => {
  it('inverse les canaux RGB et conserve alpha et les dimensions', () => {
    const data = rgba([
      0, 10, 255, 255,
      255, 0, 128, 64,
    ])
    invertRgbaInPlace(data)
    assert.deepEqual(Array.from(data), [
      255, 245, 0, 255,
      0, 255, 127, 64,
    ])
    assert.equal(data.length, 8)
  })

  it('une double inversion restitue l’image initiale', () => {
    const original = rgba([
      12, 34, 56, 255,
      78, 90, 12, 200,
      1, 2, 3, 4,
    ])
    const data = Uint8ClampedArray.from(original)
    invertRgbaInPlace(data)
    invertRgbaInPlace(data)
    assert.deepEqual(Array.from(data), Array.from(original))
  })
})

describe('flipRgbaHorizontalInPlace', () => {
  it('miroir horizontal sans changer les dimensions', () => {
    // 2x2 : A B / C D
    const data = rgba([
      1, 0, 0, 255, 2, 0, 0, 255,
      3, 0, 0, 255, 4, 0, 0, 255,
    ])
    flipRgbaHorizontalInPlace(data, 2, 2)
    assert.deepEqual(Array.from(data), [
      2, 0, 0, 255, 1, 0, 0, 255,
      4, 0, 0, 255, 3, 0, 0, 255,
    ])
    assert.equal(data.length, 16)
  })

  it('un double miroir restitue l’image initiale', () => {
    const original = rgba([
      9, 8, 7, 255, 6, 5, 4, 255, 3, 2, 1, 255,
    ])
    const data = Uint8ClampedArray.from(original)
    const scratch = new Uint8ClampedArray(12)
    flipRgbaHorizontalInPlace(data, 3, 1, scratch)
    flipRgbaHorizontalInPlace(data, 3, 1, scratch)
    assert.deepEqual(Array.from(data), Array.from(original))
  })
})

describe('restauration après échec de lecture inversée', () => {
  it('inversion puis miroir puis miroir puis inversion restitue les pixels', () => {
    const original = rgba([
      10, 20, 30, 255, 40, 50, 60, 255,
      70, 80, 90, 255, 11, 22, 33, 255,
    ])
    const data = Uint8ClampedArray.from(original)
    invertRgbaInPlace(data)
    flipRgbaHorizontalInPlace(data, 2, 2)
    flipRgbaHorizontalInPlace(data, 2, 2)
    invertRgbaInPlace(data)
    assert.deepEqual(Array.from(data), Array.from(original))
  })

  it('le chemin normal n’appelle pas l’inversion tant que scanContext réussit', () => {
    const source = fs.readFileSync(
      path.join(ROOT, 'node_modules/html5-qrcode/esm/html5-qrcode.js'),
      'utf8',
    )
    const start = source.indexOf('Html5Qrcode.prototype.foreverScan')
    const end = source.indexOf('Html5Qrcode.prototype.createVideoConstraints')
    const foreverScan = source.slice(start, end)
    assert.match(foreverScan, /if \(isSuccessfull\) \{\s*triggerNextScan\(\);/)
    assert.match(foreverScan, /if \(flippedSuccess\) \{\s*triggerNextScan\(\);/)
    const invertCall = foreverScan.indexOf('scanInvertedIfNeeded();')
    const successReturn = foreverScan.indexOf('if (isSuccessfull)')
    const flippedReturn = foreverScan.indexOf('if (flippedSuccess)')
    assert.ok(successReturn >= 0 && invertCall > successReturn)
    assert.ok(flippedReturn >= 0 && invertCall > flippedReturn)
  })
})
