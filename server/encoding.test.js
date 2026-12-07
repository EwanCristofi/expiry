/**
 * Décodage d’import : UTF-8 strict (+ BOM), repli Windows-1252, NFC.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import iconv from 'iconv-lite'
import { decodeBdpmBuffer, decodeImportBuffer } from './encoding.js'

/** Accents FR + caractères spéciaux demandés : é è à ç œ ’ */
const SAMPLE = 'Crème d’été à l’œillet — ça s’achète'

describe('decodeImportBuffer / decodeBdpmBuffer', () => {
  it('expose le même décodeur sous les deux noms', () => {
    assert.equal(decodeBdpmBuffer, decodeImportBuffer)
  })

  it('décode l’UTF-8 valide en NFC sans \\uFFFD', () => {
    const bytes = Buffer.from(SAMPLE, 'utf8')
    const text = decodeImportBuffer(bytes)
    assert.equal(text, SAMPLE.normalize('NFC'))
    assert.equal(text.includes('\uFFFD'), false)
    assert.match(text, /é/)
    assert.match(text, /è/)
    assert.match(text, /à/)
    assert.match(text, /ç/)
    assert.match(text, /œ/)
    assert.match(text, /’/)
  })

  it('retire le BOM UTF-8 (EF BB BF) avant décodage', () => {
    const withBom = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(SAMPLE, 'utf8'),
    ])
    const text = decodeImportBuffer(withBom)
    assert.equal(text.charCodeAt(0), SAMPLE.normalize('NFC').charCodeAt(0))
    assert.notEqual(text.charCodeAt(0), 0xfeff)
    assert.equal(text, SAMPLE.normalize('NFC'))
    assert.equal(text.includes('\uFFFD'), false)
  })

  it('bascule sur Windows-1252 si octets invalides en UTF-8', () => {
    const winBytes = iconv.encode(SAMPLE, 'win1252')
    // Confirmation : un décodage UTF-8 laxiste produirait bien des \\uFFFD
    assert.equal(winBytes.toString('utf8').includes('\uFFFD'), true)

    const text = decodeImportBuffer(winBytes)
    assert.equal(text, SAMPLE.normalize('NFC'))
    assert.equal(text.includes('\uFFFD'), false)
    assert.match(text, /é|è|à|ç|œ|’/)
  })

  it('accepte ArrayBuffer / Uint8Array comme Buffer', () => {
    const utf8 = Buffer.from(SAMPLE, 'utf8')
    assert.equal(
      decodeImportBuffer(utf8.buffer.slice(utf8.byteOffset, utf8.byteOffset + utf8.byteLength)),
      SAMPLE.normalize('NFC'),
    )
    assert.equal(decodeImportBuffer(new Uint8Array(utf8)), SAMPLE.normalize('NFC'))
  })

  it('normalise en NFC les séquences UTF-8 décomposées (NFD)', () => {
    // « é » = e + combining acute (U+0301)
    const nfd = 'e\u0301te\u0301'
    const bytes = Buffer.from(nfd, 'utf8')
    const text = decodeImportBuffer(bytes)
    assert.equal(text, nfd.normalize('NFC'))
    assert.equal(text, 'été')
  })
})
