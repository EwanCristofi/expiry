/**
 * Tests du chemin Bash réel d'upload (Audit 11-E — correction 11-D-01).
 * Aucun réseau réel : curl mocké via UPLOAD_CURL_BIN.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SCRIPT = path.join(HERE, 'uploadBackupToDrive.sh')
const WORKFLOW = path.join(HERE, '..', '.github', 'workflows', 'backup-db.yml')

const BACKUP_NAME = 'backup_expiry_2026-11-29_03-00.sql.gz'
const VALID_ID = '1AbC_dEf-GhIjKlmNopQrsTuVwXyZ0123'
const FOLDER_ID = 'folder_Drive-Id_01'

/** @type {string[]} */
const tempDirs = []

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-backup-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

/**
 * @param {string} dir
 * @param {{
 *   oauthStatus?: number,
 *   oauthBody?: string,
 *   oauthCurlFail?: boolean,
 *   uploadStatus?: number,
 *   uploadBody?: string,
 *   uploadCurlFail?: boolean,
 * }} scenario
 */
function installMockCurl(dir, scenario) {
  const mockPath = path.join(dir, 'mock-curl')
  const stateFile = path.join(dir, 'curl-state.json')
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      oauthStatus: scenario.oauthStatus ?? 200,
      oauthBody: scenario.oauthBody ?? '{"access_token":"test-access-token-value"}',
      oauthCurlFail: scenario.oauthCurlFail === true,
      uploadStatus: scenario.uploadStatus ?? 200,
      uploadBody:
        scenario.uploadBody ?? JSON.stringify({ id: VALID_ID, name: BACKUP_NAME }),
      uploadCurlFail: scenario.uploadCurlFail === true,
      calls: [],
    }),
  )

  // Mock curl: respects -o BODYFILE and -w %{http_code}; no network.
  const mockJs = path.join(dir, 'mock-curl.mjs')
  fs.writeFileSync(
    mockJs,
    `
import fs from 'node:fs';
const statePath = process.env.MOCK_CURL_STATE;
const args = process.argv.slice(2);
let url = '';
let outFile = '';
let writeFmt = '';
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '-o') outFile = args[++i];
  else if (a === '-w') writeFmt = args[++i];
  else if (/^https?:\\/\\//.test(a)) url = a;
}
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
state.calls = state.calls || [];
state.calls.push(url);
fs.writeFileSync(statePath, JSON.stringify(state));
let kind;
if (url.includes('oauth2.googleapis.com/token')) kind = 'oauth';
else if (url.includes('googleapis.com/upload/drive')) kind = 'upload';
else process.exit(96);
if (state[kind + 'CurlFail']) process.exit(7);
const body = state[kind + 'Body'] ?? '';
const status = String(state[kind + 'Status'] ?? 200);
if (outFile) fs.writeFileSync(outFile, body);
if (writeFmt === '%{http_code}') process.stdout.write(status);
process.exit(0);
`,
  )

  fs.writeFileSync(
    mockPath,
    `#!/usr/bin/env bash
set -euo pipefail
exec node "${mockJs}" "$@"
`,
    { mode: 0o755 },
  )

  return { mockPath, stateFile }
}

/**
 * @param {{
 *   oauthStatus?: number,
 *   oauthBody?: string,
 *   oauthCurlFail?: boolean,
 *   uploadStatus?: number,
 *   uploadBody?: string,
 *   uploadCurlFail?: boolean,
 *   backupName?: string,
 *   folderId?: string,
 *   skipFile?: boolean,
 * }} [opts]
 */
function runUpload(opts = {}) {
  const dir = makeTempDir()
  const backupName = opts.backupName ?? BACKUP_NAME
  const backupPath = path.join(dir, path.basename(backupName))
  // Pour les noms invalides contenant des newlines, on crée quand même un fichier
  // seulement si le basename est utilisable ; sinon skipFile.
  if (opts.skipFile !== true && !backupName.includes('\n') && !backupName.includes('\r')) {
    fs.writeFileSync(backupPath, 'fake-gzip-content')
  }

  const { mockPath, stateFile } = installMockCurl(dir, opts)
  const githubEnv = path.join(dir, 'github.env')
  fs.writeFileSync(githubEnv, '')

  const result = spawnSync('bash', [SCRIPT], {
    cwd: dir,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      BACKUP_FILE: backupName,
      GDRIVE_CLIENT_ID: 'client-id',
      GDRIVE_CLIENT_SECRET: 'client-secret',
      GDRIVE_REFRESH_TOKEN: 'refresh-token',
      GDRIVE_FOLDER_ID: opts.folderId ?? FOLDER_ID,
      GITHUB_ENV: githubEnv,
      UPLOAD_CURL_BIN: mockPath,
      MOCK_CURL_STATE: stateFile,
    },
    encoding: 'utf8',
  })

  const envContent = fs.existsSync(githubEnv)
    ? fs.readFileSync(githubEnv, 'utf8')
    : ''
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))

  return {
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    envContent,
    state,
    dir,
    githubEnv,
  }
}

describe('uploadBackupToDrive.sh — succès', () => {
  it('upload 2xx + id string valide → exporte CURRENT_BACKUP_ID et BACKUP_FILE', () => {
    const result = runUpload()
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.envContent, new RegExp(`CURRENT_BACKUP_ID=${VALID_ID}`))
    assert.match(result.envContent, new RegExp(`BACKUP_FILE=${BACKUP_NAME}`))
    assert.doesNotMatch(
      result.stdout + result.stderr,
      /client-secret|refresh-token|test-access-token/,
    )
    assert.equal(result.state.calls.length, 2)
  })

  it('le nom exporté est exactement celui uploadé', () => {
    const name = 'backup_expiry_2026-01-15_12-30.sql.gz'
    const result = runUpload({
      backupName: name,
      uploadBody: JSON.stringify({ id: VALID_ID, name }),
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(
      result.envContent
        .trim()
        .split('\n')
        .find((l) => l.startsWith('BACKUP_FILE=')),
      `BACKUP_FILE=${name}`,
    )
  })
})

describe('uploadBackupToDrive.sh — D1 erreurs HTTP / transport', () => {
  it('rejette HTTP 401 OAuth sans exporter', () => {
    const result = runUpload({ oauthStatus: 401, oauthBody: '{"error":"unauthorized"}' })
    assert.notEqual(result.status, 0)
    assert.doesNotMatch(result.envContent, /CURRENT_BACKUP_ID=/)
    assert.match(result.stderr, /HTTP 401/)
    assert.doesNotMatch(result.stderr, /unauthorized|access_token|client-secret/)
  })

  it('rejette HTTP 500 upload sans exporter', () => {
    const result = runUpload({
      uploadStatus: 500,
      uploadBody: '{"error":"server"}',
    })
    assert.notEqual(result.status, 0)
    assert.doesNotMatch(result.envContent, /CURRENT_BACKUP_ID=/)
    assert.match(result.stderr, /HTTP 500|échec de l'upload/)
    assert.doesNotMatch(result.stderr, /"error"|server/)
  })

  it('rejette HTTP 302 (redirection) — hors 2xx', () => {
    const result = runUpload({
      uploadStatus: 302,
      uploadBody: '{"id":"' + VALID_ID + '"}',
    })
    assert.notEqual(result.status, 0)
    assert.doesNotMatch(result.envContent, /CURRENT_BACKUP_ID=/)
    assert.match(result.stderr, /HTTP 302/)
  })

  it('rejette HTTP 199, 300, 399, 404', () => {
    for (const code of [199, 300, 399, 404]) {
      const result = runUpload({
        uploadStatus: code,
        uploadBody: '{"id":"' + VALID_ID + '"}',
      })
      assert.notEqual(result.status, 0, `status ${code}`)
      assert.doesNotMatch(result.envContent, /CURRENT_BACKUP_ID=/)
    }
  })

  it('rejette une erreur de transport curl', () => {
    const result = runUpload({ oauthCurlFail: true })
    assert.notEqual(result.status, 0)
    assert.doesNotMatch(result.envContent, /CURRENT_BACKUP_ID=/)
    assert.match(result.stderr, /transport/)
  })

  it('ne dump pas le corps de réponse en cas d’échec', () => {
    const secretish =
      '{"error":"invalid_grant","error_description":"secret-leak-xyz"}'
    const result = runUpload({ oauthStatus: 400, oauthBody: secretish })
    assert.notEqual(result.status, 0)
    assert.doesNotMatch(result.stdout + result.stderr, /secret-leak-xyz|invalid_grant/)
  })
})

describe('uploadBackupToDrive.sh — D2/D3 validation id', () => {
  it('échoue si .id absent', () => {
    const result = runUpload({ uploadBody: '{"name":"x"}' })
    assert.notEqual(result.status, 0)
    assert.doesNotMatch(result.envContent, /CURRENT_BACKUP_ID=/)
  })

  it('échoue si .id est null', () => {
    const result = runUpload({ uploadBody: '{"id":null}' })
    assert.notEqual(result.status, 0)
    assert.doesNotMatch(result.envContent, /CURRENT_BACKUP_ID=/)
  })

  it('échoue si .id est un nombre', () => {
    const result = runUpload({ uploadBody: '{"id":12345}' })
    assert.notEqual(result.status, 0)
    assert.doesNotMatch(result.envContent, /CURRENT_BACKUP_ID=/)
  })

  it('échoue si .id est un booléen', () => {
    const result = runUpload({ uploadBody: '{"id":true}' })
    assert.notEqual(result.status, 0)
    assert.doesNotMatch(result.envContent, /CURRENT_BACKUP_ID=/)
  })

  it('échoue si .id est un objet (anti-injection multiligne)', () => {
    const result = runUpload({ uploadBody: '{"id":{"a":1}}' })
    assert.notEqual(result.status, 0)
    assert.doesNotMatch(result.envContent, /CURRENT_BACKUP_ID=/)
    assert.doesNotMatch(result.envContent, /^a=/m)
  })

  it('échoue si .id est un tableau', () => {
    const result = runUpload({ uploadBody: '{"id":["abc"]}' })
    assert.notEqual(result.status, 0)
    assert.doesNotMatch(result.envContent, /CURRENT_BACKUP_ID=/)
  })

  it('échoue si .id est une chaîne vide', () => {
    const result = runUpload({ uploadBody: '{"id":""}' })
    assert.notEqual(result.status, 0)
    assert.doesNotMatch(result.envContent, /CURRENT_BACKUP_ID=/)
  })

  it('échoue si .id contient un slash (charset)', () => {
    const result = runUpload({ uploadBody: '{"id":"abc/def"}' })
    assert.notEqual(result.status, 0)
    assert.doesNotMatch(result.envContent, /CURRENT_BACKUP_ID=/)
  })

  it('échoue si .id contient un retour à la ligne (injection GITHUB_ENV)', () => {
    const result = runUpload({
      uploadBody: '{"id":"abc\\ndef\\nEVIL=1"}',
    })
    assert.notEqual(result.status, 0)
    assert.doesNotMatch(result.envContent, /CURRENT_BACKUP_ID=/)
    assert.doesNotMatch(result.envContent, /^EVIL=/m)
  })

  it('échoue si la réponse n’est pas du JSON', () => {
    const result = runUpload({ uploadBody: '<html>error</html>' })
    assert.notEqual(result.status, 0)
    assert.doesNotMatch(result.envContent, /CURRENT_BACKUP_ID=/)
    assert.doesNotMatch(result.stderr, /<html>/)
  })

  it('échoue si la réponse est vide', () => {
    const result = runUpload({ uploadBody: '' })
    assert.notEqual(result.status, 0)
    assert.doesNotMatch(result.envContent, /CURRENT_BACKUP_ID=/)
  })
})

describe('uploadBackupToDrive.sh — nom de sauvegarde', () => {
  it('refuse un nom hors format avant tout appel réseau', () => {
    const result = runUpload({ backupName: 'not-a-backup.txt', skipFile: true })
    assert.notEqual(result.status, 0)
    assert.equal(result.state.calls.length, 0)
    assert.doesNotMatch(result.envContent, /CURRENT_BACKUP_ID=/)
  })

  it('refuse un nom sans préfixe backup_expiry_', () => {
    const result = runUpload({
      backupName: 'other_2026-11-29_03-00.sql.gz',
      skipFile: true,
    })
    assert.notEqual(result.status, 0)
    assert.equal(result.state.calls.length, 0)
  })

  it('refuse un nom contenant un retour à la ligne', () => {
    const result = runUpload({
      backupName: 'backup_expiry_2026-11-29_03-00.sql.gz\nINJECT=1',
      skipFile: true,
    })
    assert.notEqual(result.status, 0)
    assert.equal(result.state.calls.length, 0)
    assert.doesNotMatch(result.envContent, /INJECT=/)
  })
})

describe('uploadBackupToDrive.sh — fonctions sourcées', () => {
  it('extract_drive_file_id et append_github_env refusent l’injection', () => {
    const dir = makeTempDir()
    const githubEnv = path.join(dir, 'github.env')
    fs.writeFileSync(githubEnv, '')
    const probe = path.join(dir, 'probe.sh')
    fs.writeFileSync(
      probe,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'UPLOAD_BACKUP_SOURCED=1',
        `source "${SCRIPT}"`,
        `GITHUB_ENV="${githubEnv}"`,
        'if extract_drive_file_id \'{"id":{"x":1}}\' >/dev/null 2>&1; then',
        '  echo "should fail object id" >&2',
        '  exit 2',
        'fi',
        'bad=$\'abc\\ndef\'',
        'if append_github_env CURRENT_BACKUP_ID "$bad" 2>/dev/null; then',
        '  echo "should fail newline" >&2',
        '  exit 3',
        'fi',
        `append_github_env CURRENT_BACKUP_ID "${VALID_ID}"`,
        `append_github_env BACKUP_FILE "${BACKUP_NAME}"`,
      ].join('\n'),
      { mode: 0o755 },
    )

    const result = spawnSync('bash', [probe], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    const env = fs.readFileSync(githubEnv, 'utf8')
    assert.equal(env.trim().split('\n').length, 2)
    assert.match(env, new RegExp(`^CURRENT_BACKUP_ID=${VALID_ID}$`, 'm'))
    assert.doesNotMatch(env, /^x=/m)
  })
})

describe('contrat workflow — chemin Bash réel (D4)', () => {
  const yaml = fs.readFileSync(WORKFLOW, 'utf8')

  it('appelle scripts/uploadBackupToDrive.sh et non un curl inline', () => {
    assert.match(yaml, /bash scripts\/uploadBackupToDrive\.sh/)
    assert.doesNotMatch(yaml, /curl -s -X POST/)
    assert.doesNotMatch(yaml, /jq -r '\.id'/)
  })

  it('conserve ordre gzip → upload script → rétention', () => {
    const gzipIdx = yaml.indexOf('Verify gzip integrity')
    const uploadIdx = yaml.indexOf('Upload to Google Drive')
    const retentionIdx = yaml.indexOf('Retention dry-run')
    assert.ok(gzipIdx > 0 && uploadIdx > gzipIdx && retentionIdx > uploadIdx)
  })

  it('impose RETENTION_DRY_RUN literal true', () => {
    assert.match(yaml, /RETENTION_DRY_RUN:\s*"true"/)
    assert.doesNotMatch(yaml, /RETENTION_DRY_RUN:\s*"false"/)
  })

  it('valide le nom avant export BACKUP_FILE dans le step dump', () => {
    assert.match(yaml, /backup_expiry_\[0-9\]\{4\}/)
    assert.match(yaml, /printf 'BACKUP_FILE=%s\\n'/)
  })
})
