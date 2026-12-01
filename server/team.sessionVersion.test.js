/**
 * Contrats session_version pour updateTeamMember (sans Neon).
 * Vérifie le branchement M017 — ne prouve pas le bump PostgreSQL réel.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

const teamSrc = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'team.js'),
  'utf8',
)

describe('updateTeamMember — session_version (contrat source M017)', () => {
  it('10. bump délégué à team_member_update / set_active (pas de pré-calcul JS)', () => {
    assert.match(teamSrc, /public\.team_member_update\(/)
    assert.match(teamSrc, /public\.team_member_set_active\(/)
    const updateFn = teamSrc.match(
      /export async function updateTeamMember[\s\S]*?^}/m,
    )
    assert.ok(updateFn, 'updateTeamMember introuvable')
    assert.doesNotMatch(updateFn[0], /sessionBump/)
    assert.doesNotMatch(updateFn[0], /deactivating\s*=/)
    assert.doesNotMatch(updateFn[0], /session_version\s*\+/)
  })

  it('11. flags password / active transmis à team_member_update', () => {
    assert.match(
      teamSrc,
      /team_member_update\([\s\S]*hasPasswordChange[\s\S]*passwordHash/,
    )
    assert.match(
      teamSrc,
      /team_member_update\([\s\S]*hasActiveUpdate[\s\S]*nextActive/,
    )
  })

  it('12. mapMember ne fuite pas session_version', () => {
    const mapFn = teamSrc.match(/function mapMember[\s\S]*?^}/m)
    assert.ok(mapFn)
    assert.doesNotMatch(mapFn[0], /session_version/)
  })
})
