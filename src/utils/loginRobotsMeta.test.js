/**
 * noindex,follow réservé à /login — meta DOM + en-tête Vercel, hors sitemap/robots Disallow.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  LOGIN_ROBOTS_CONTENT,
  LOGIN_ROBOTS_META_MARKER,
  applyLoginRobotsMeta,
  removeLoginRobotsMeta,
} from './loginRobotsMeta.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

/**
 * Document minimal pour tester sans jsdom.
 * @returns {{ head: { children: object[], querySelector: Function, querySelectorAll: Function, appendChild: Function }, createElement: Function }}
 */
function createFakeDocument() {
  /** @type {Array<{ name?: string, content?: string, getAttribute: Function, setAttribute: Function, remove: Function }>} */
  const children = []

  function createMeta() {
    /** @type {Record<string, string>} */
    const attrs = {}
    const el = {
      getAttribute(name) {
        return attrs[name] ?? null
      },
      setAttribute(name, value) {
        attrs[name] = String(value)
        if (name === 'name') el.name = String(value)
        if (name === 'content') el.content = String(value)
      },
      remove() {
        const idx = children.indexOf(el)
        if (idx >= 0) children.splice(idx, 1)
      },
    }
    return el
  }

  const head = {
    children,
    appendChild(el) {
      children.push(el)
      return el
    },
    querySelector(selector) {
      if (selector === `meta[${LOGIN_ROBOTS_META_MARKER}]`) {
        return (
          children.find((el) => el.getAttribute(LOGIN_ROBOTS_META_MARKER) === '1') ??
          null
        )
      }
      return null
    },
    querySelectorAll(selector) {
      if (selector === `meta[${LOGIN_ROBOTS_META_MARKER}]`) {
        return children.filter(
          (el) => el.getAttribute(LOGIN_ROBOTS_META_MARKER) === '1',
        )
      }
      return []
    },
  }

  return {
    head,
    createElement(tag) {
      assert.equal(tag, 'meta')
      return createMeta()
    },
  }
}

describe('login robots — noindex, follow uniquement /login', () => {
  it('applique et retire meta robots noindex, follow', () => {
    const doc = createFakeDocument()
    const meta = applyLoginRobotsMeta(doc)
    assert.ok(meta)
    assert.equal(meta.getAttribute('name'), 'robots')
    assert.equal(meta.getAttribute('content'), LOGIN_ROBOTS_CONTENT)
    assert.equal(LOGIN_ROBOTS_CONTENT, 'noindex, follow')
    assert.equal(meta.getAttribute(LOGIN_ROBOTS_META_MARKER), '1')
    assert.equal(doc.head.children.length, 1)

    applyLoginRobotsMeta(doc)
    assert.equal(doc.head.children.length, 1, 'idempotent — une seule meta')

    removeLoginRobotsMeta(doc)
    assert.equal(doc.head.children.length, 0)
  })

  it('LoginForm pose la meta ; Register / ResetPassword non', () => {
    const loginSrc = fs.readFileSync(
      path.join(ROOT, 'src/components/LoginForm.jsx'),
      'utf8',
    )
    assert.match(loginSrc, /applyLoginRobotsMeta/)
    assert.match(loginSrc, /removeLoginRobotsMeta/)

    for (const rel of ['src/pages/Register.jsx', 'src/pages/ResetPassword.jsx']) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8')
      assert.doesNotMatch(src, /applyLoginRobotsMeta|loginRobotsMeta|noindex/)
    }

    const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')
    assert.doesNotMatch(
      indexHtml,
      /noindex/,
      'index.html global ne doit pas noindex toute l’app',
    )
  })

  it('vercel.json : X-Robots-Tag noindex,follow uniquement sur /login', () => {
    const vercel = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'),
    )
    const robotHeaders = (vercel.headers ?? []).filter((block) =>
      (block.headers ?? []).some((h) => h.key === 'X-Robots-Tag'),
    )
    assert.equal(robotHeaders.length, 1)
    assert.equal(robotHeaders[0].source, '/login')
    const tag = robotHeaders[0].headers.find((h) => h.key === 'X-Robots-Tag')
    assert.equal(tag.value, 'noindex, follow')

    const catchAll = (vercel.headers ?? []).find((b) => b.source === '/(.*)')
    assert.ok(catchAll)
    assert.equal(
      (catchAll.headers ?? []).some((h) => h.key === 'X-Robots-Tag'),
      false,
      'le catch-all ne doit pas noindex toute l’app',
    )
  })

  it('/login absent des sitemaps ; robots.txt ne Disallow pas /login', () => {
    const sitemapFiles = []
    for (const dir of ['public', 'dist', '.']) {
      const abs = path.join(ROOT, dir)
      if (!fs.existsSync(abs)) continue
      for (const name of fs.readdirSync(abs)) {
        if (/^sitemap.*\.(xml|txt)$/i.test(name)) {
          sitemapFiles.push(path.join(abs, name))
        }
      }
    }
    for (const file of sitemapFiles) {
      const body = fs.readFileSync(file, 'utf8')
      assert.doesNotMatch(
        body,
        /\/login\b/,
        `${path.relative(ROOT, file)} ne doit pas lister /login`,
      )
    }

    const robotsPath = path.join(ROOT, 'public/robots.txt')
    if (fs.existsSync(robotsPath)) {
      const robots = fs.readFileSync(robotsPath, 'utf8')
      assert.doesNotMatch(
        robots,
        /disallow\s*:\s*\/login\b/i,
        'robots.txt ne doit pas Disallow /login (Google doit lire noindex)',
      )
    }
  })
})
