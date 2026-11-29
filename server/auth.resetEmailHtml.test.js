/**
 * F08-04 — échappement HTML du template e-mail de réinitialisation.
 */
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import {
  buildPasswordResetEmailHtml,
  buildPasswordResetPath,
  escapeHtml,
  requestPasswordReset,
  resolveAppUrl,
} from './auth.js'

const ORIGINAL_APP_URL = process.env.APP_URL
const ORIGINAL_NODE_ENV = process.env.NODE_ENV

before(() => {
  process.env.NODE_ENV = 'development'
  process.env.APP_URL = 'http://localhost:5173'
})

after(() => {
  if (ORIGINAL_APP_URL === undefined) delete process.env.APP_URL
  else process.env.APP_URL = ORIGINAL_APP_URL
  if (ORIGINAL_NODE_ENV === undefined) delete process.env.NODE_ENV
  else process.env.NODE_ENV = ORIGINAL_NODE_ENV
})

describe('F08-04 — escapeHtml', () => {
  it('échappe & < > " \'', () => {
    assert.equal(
      escapeHtml(`a&b<c>"d"'e`),
      'a&amp;b&lt;c&gt;&quot;d&quot;&#39;e',
    )
  })

  it('laisse une URL normale intacte (pas de caractères réservés HTML)', () => {
    const url =
      'http://localhost:5173/reset-password?token=abc123def456'
    assert.equal(escapeHtml(url), url)
  })
})

describe('F08-04 — buildPasswordResetEmailHtml', () => {
  it('URL normale : href et texte restent exploitables', () => {
    const resetUrl = `${resolveAppUrl()}${buildPasswordResetPath('tok_normal_01')}`
    const html = buildPasswordResetEmailHtml(resetUrl)

    assert.match(
      html,
      new RegExp(
        `href="${resetUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`,
      ),
    )
    assert.match(html, /Réinitialiser mon mot de passe/)
    // Lien texte = même URL (aucun caractère réservé HTML).
    assert.equal(html.includes(resetUrl), true)

    const hrefMatch = html.match(/href="([^"]+)"/)
    assert.ok(hrefMatch)
    assert.equal(hrefMatch[1], resetUrl)
    assert.doesNotThrow(() => new URL(hrefMatch[1]))
  })

  it('caractères HTML dangereux ne peuvent pas injecter de balises', () => {
    const evil =
      'http://localhost:5173/reset-password?token=x"><img src=x onerror=alert(1)>&lt;'
    const html = buildPasswordResetEmailHtml(evil)
    const safe = escapeHtml(evil)

    // Aucune balise <img> réelle ; uniquement la forme échappée.
    assert.equal(/<img\b/i.test(html), false)
    assert.match(html, /&lt;img/)
    assert.match(html, /&quot;/)
    assert.match(html, /&amp;lt;/)
    // Les deux href portent exclusivement la valeur échappée.
    const hrefAttrs = [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1])
    assert.ok(hrefAttrs.length >= 2)
    for (const value of hrefAttrs) {
      assert.equal(value, safe)
    }
    // Texte visible = même échappement (pas de balise brute).
    assert.equal(html.includes(`>${safe}<`), true)
  })

  it('guillemets ne peuvent pas sortir de l’attribut href', () => {
    const evil = 'http://evil.test/" onclick="alert(1)'
    const html = buildPasswordResetEmailHtml(evil)
    const safe = escapeHtml(evil)
    // Un seul couple de guillemets bruts délimite chaque href (pas de break-out).
    const hrefAttrs = [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1])
    assert.ok(hrefAttrs.length >= 2)
    for (const value of hrefAttrs) {
      assert.equal(value.includes('"'), false)
      assert.equal(value, safe)
      assert.match(value, /&quot;/)
    }
    // Aucun attribut onclick= réel : après le href, le prochain attribut est style=.
    assert.match(
      html,
      /href="http:\/\/evil\.test\/&quot; onclick=&quot;alert\(1\)"\s*\n?\s*style="/,
    )
    assert.equal(html.includes('href="http://evil.test/" '), false)
    assert.equal(html.includes('href="http://evil.test/">'), false)
  })

  it('apostrophe échappée dans le template', () => {
    const url = `http://localhost:5173/reset-password?token=a'b`
    const html = buildPasswordResetEmailHtml(url)
    assert.match(html, /&#39;/)
    assert.equal(html.includes("token=a'b"), false)
  })
})

describe('F08-04 — utilisation dans le flux forgot-password', () => {
  it('le resetUrl envoyé au template produit un HTML échappé', async () => {
    /** @type {string | null} */
    let capturedUrl = null
    const store = {
      users: new Map([
        [
          'user-1',
          {
            id: 'user-1',
            email: 'pharma@example.com',
            password_hash: 'x',
            reset_token: null,
            reset_token_expires: null,
            session_version: 0,
          },
        ],
      ]),
      async findUserByEmail(email) {
        if (String(email).toLowerCase() === 'pharma@example.com') {
          return { id: 'user-1', email: 'pharma@example.com' }
        }
        return null
      },
      async saveResetTokenHash() {},
      async clearResetTokenHashIfMatch() {
        return false
      },
      async findUserByResetTokenHash() {
        return null
      },
      async consumeResetToken() {
        return false
      },
    }

    await requestPasswordReset('pharma@example.com', {
      store,
      sendEmail: async ({ resetUrl }) => {
        capturedUrl = resetUrl
      },
    })

    assert.ok(capturedUrl)
    const html = buildPasswordResetEmailHtml(capturedUrl)
    const href = html.match(/href="([^"]+)"/)?.[1]
    assert.ok(href)
    // URL construite via APP_URL + token encodé : parseable et sans injection.
    const parsed = new URL(href)
    assert.equal(parsed.origin, 'http://localhost:5173')
    assert.equal(parsed.pathname, '/reset-password')
    assert.ok(parsed.searchParams.get('token'))
    assert.equal(html.includes('<script'), false)
  })
})
