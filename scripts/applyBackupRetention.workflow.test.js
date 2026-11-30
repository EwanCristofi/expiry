/**
 * Tests contrat workflow F-02-D (apply-backup-retention.yml).
 * Lecture locale du YAML uniquement — aucun déclenchement Actions, aucun réseau.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseBackupName } from './backupRetention.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.join(here, '..')
const workflowsDir = path.join(repoRoot, '.github', 'workflows')
const applyYamlPath = path.join(workflowsDir, 'apply-backup-retention.yml')
const backupYamlPath = path.join(workflowsDir, 'backup-db.yml')
const inventoryYamlPath = path.join(
  workflowsDir,
  'inventory-drive-backups-temp.yml',
)

const yaml = fs.readFileSync(applyYamlPath, 'utf8')

/** Extrait le bloc env: d'une étape nommée (indentation Actions typique). */
function stepEnvBlock(source, stepName) {
  const marker = `- name: ${stepName}`
  const start = source.indexOf(marker)
  assert.ok(start >= 0, `étape introuvable: ${stepName}`)
  const rest = source.slice(start)
  const nextStep = rest.search(/\n {6}- name: /)
  const chunk = nextStep >= 0 ? rest.slice(0, nextStep) : rest
  const envIdx = chunk.indexOf('\n        env:')
  if (envIdx < 0) return ''
  const afterEnv = chunk.slice(envIdx + '\n        env:'.length)
  const runIdx = afterEnv.search(/\n        run:/)
  return runIdx >= 0 ? afterEnv.slice(0, runIdx) : afterEnv
}

describe('F-02-D workflow — déclencheurs', () => {
  it('n’a que workflow_dispatch (pas de cron / push / schedule / pull_request)', () => {
    assert.match(yaml, /^\s*on:\s*$/m)
    assert.match(yaml, /workflow_dispatch:/)
    assert.doesNotMatch(yaml, /^\s*schedule:\s*$/m)
    assert.doesNotMatch(yaml, /cron:\s*/)
    assert.doesNotMatch(yaml, /^\s*push:\s*$/m)
    assert.doesNotMatch(yaml, /^\s*pull_request:\s*$/m)
    // Un seul déclencheur on: — pas de clé parallèle sous on hors workflow_dispatch
    const onBlock = yaml.match(/\non:\n([\s\S]*?)\n(?=\S)/)
    assert.ok(onBlock, 'bloc on: attendu')
    assert.match(onBlock[1], /workflow_dispatch:/)
    assert.doesNotMatch(onBlock[1], /^\s{2}(push|pull_request|schedule):/m)
  })

  it('n’inclut pas workflow_run, repository_dispatch ni workflow_call', () => {
    assert.doesNotMatch(yaml, /^\s*workflow_run:\s*$/m)
    assert.doesNotMatch(yaml, /^\s*repository_dispatch:\s*$/m)
    assert.doesNotMatch(yaml, /^\s*workflow_call:\s*$/m)
    const onBlock = yaml.match(/\non:\n([\s\S]*?)\n(?=\S)/)
    assert.ok(onBlock, 'bloc on: attendu')
    assert.doesNotMatch(
      onBlock[1],
      /^\s{2}(workflow_run|repository_dispatch|workflow_call):/m,
    )
  })

  it('exige l’input current_backup_name obligatoire sans défaut', () => {
    assert.match(yaml, /current_backup_name:/)
    assert.match(yaml, /required:\s*true/)
    const inputChunk = yaml.slice(
      yaml.indexOf('current_backup_name:'),
      yaml.indexOf('concurrency:'),
    )
    assert.doesNotMatch(inputChunk, /default:/)
  })
})

describe('F-02-D workflow — concurrence', () => {
  it('utilise un groupe concurrency fixe apply-backup-retention', () => {
    assert.match(yaml, /concurrency:/)
    assert.match(yaml, /group:\s*apply-backup-retention\b/)
    assert.doesNotMatch(
      yaml,
      /group:\s*.*\$\{\{\s*inputs\./,
    )
    assert.doesNotMatch(yaml, /group:\s*.*current_backup/)
  })

  it('définit cancel-in-progress: false', () => {
    assert.match(yaml, /cancel-in-progress:\s*false/)
  })

  it('documente la limite hors GitHub Actions', () => {
    assert.match(yaml, /hors GitHub Actions/)
  })
})

describe('F-02-D workflow — Environment GitHub', () => {
  /** Bloc du job apply-retention jusqu’à (hors) la première step. */
  function applyRetentionJobPreamble() {
    const jobMatch = yaml.match(
      /\n  apply-retention:\n([\s\S]*?)\n    steps:\n/,
    )
    assert.ok(jobMatch, 'job apply-retention avec steps attendu')
    return jobMatch[1]
  }

  it('déclare environment sur le job Apply', () => {
    const preamble = applyRetentionJobPreamble()
    assert.match(preamble, /^    environment:\s*$/m)
  })

  it('nomme l’Environment backup-retention-approval', () => {
    const preamble = applyRetentionJobPreamble()
    assert.match(preamble, /^    environment:\s*$/m)
    const nameLine = preamble.match(/^      name:\s*(.+?)\s*$/m)
    assert.ok(nameLine, 'name Environment attendu sous environment:')
    assert.equal(nameLine[1], 'backup-retention-approval')
  })

  it('place environment au niveau du job apply-retention avant steps', () => {
    // Ordre structurel : job → environment → steps (pas sous une step)
    assert.match(
      yaml,
      /\n  apply-retention:\n(?:    .*\n)*?    environment:\n      name:\s*backup-retention-approval\n    steps:\n/,
    )
    // Aucun environment indenté comme propriété d’étape (8 espaces)
    assert.doesNotMatch(yaml, /^        environment:\s*$/m)
    // Aucune step ne précède environment dans le job
    const beforeSteps = yaml.slice(
      yaml.indexOf('\n  apply-retention:\n'),
      yaml.indexOf('\n    steps:\n', yaml.indexOf('\n  apply-retention:\n')),
    )
    assert.doesNotMatch(beforeSteps, /^\s+- name:/m)
    assert.match(beforeSteps, /^    environment:\s*$/m)
  })
})

describe('F-02-D workflow — permissions et artefacts', () => {
  it('accorde contents: read uniquement', () => {
    assert.match(yaml, /permissions:/)
    assert.match(yaml, /contents:\s*read/)
    assert.doesNotMatch(yaml, /contents:\s*write/)
    assert.doesNotMatch(yaml, /packages:\s*write/)
    assert.doesNotMatch(yaml, /id-token:\s*write/)
  })

  it('ne publie aucun artifact et n’accède pas à Neon', () => {
    assert.doesNotMatch(yaml, /upload-artifact/i)
    assert.doesNotMatch(yaml, /NEON_DATABASE_URL/)
    assert.doesNotMatch(yaml, /DATABASE_URL/)
    assert.doesNotMatch(yaml, /pg_dump/)
  })
})

describe('F-02-D workflow — validation du nom', () => {
  it('valide le format avant l’étape Apply', () => {
    assert.match(yaml, /Validate current_backup_name input/)
    assert.match(
      yaml,
      /backup_expiry_\[0-9\]\{4\}-\[0-9\]\{2\}-\[0-9\]\{2\}_\[0-9\]\{2\}-\[0-9\]\{2\}\\\.sql\\\.gz/,
    )
    assert.match(yaml, /\[\[:cntrl:\]\]/)
    const validateIdx = yaml.indexOf('Validate current_backup_name input')
    const applyIdx = yaml.indexOf('Apply backup retention')
    assert.ok(validateIdx > 0 && applyIdx > validateIdx)
  })

  it('refuse une date calendaire impossible via la validation Node finale', () => {
    const impossible = 'backup_expiry_2026-02-30_12-00.sql.gz'
    // Le regex bash du workflow n’est que format — 2026-02-30 passe
    assert.match(
      impossible,
      /^backup_expiry_[0-9]{4}-[0-9]{2}-[0-9]{2}_[0-9]{2}-[0-9]{2}\.sql\.gz$/,
    )
    // parseBackupName (validation Node finale de l’orchestrateur) refuse
    assert.equal(parseBackupName(impossible), null)
  })

  it('transmet CURRENT_BACKUP_NAME depuis l’input, jamais CURRENT_BACKUP_ID', () => {
    assert.match(
      yaml,
      /CURRENT_BACKUP_NAME:\s*\$\{\{\s*inputs\.current_backup_name\s*\}\}/,
    )
    assert.doesNotMatch(yaml, /CURRENT_BACKUP_ID\s*:/)
    assert.doesNotMatch(yaml, /inputs\.current_backup_id/i)
  })
})

describe('F-02-D workflow — double activation et secrets', () => {
  it('place la double activation littérale uniquement sur l’étape Apply', () => {
    const applyEnv = stepEnvBlock(yaml, 'Apply backup retention')
    assert.match(applyEnv, /RETENTION_DRY_RUN:\s*"false"/)
    assert.match(applyEnv, /RETENTION_APPLY:\s*"CONFIRM_TRASH"/)

    // Pas au niveau jobs/workflow global
    const beforeJobs = yaml.slice(0, yaml.indexOf('jobs:'))
    assert.doesNotMatch(beforeJobs, /RETENTION_DRY_RUN/)
    assert.doesNotMatch(beforeJobs, /RETENTION_APPLY/)

    const validateEnv = stepEnvBlock(yaml, 'Validate current_backup_name input')
    assert.doesNotMatch(validateEnv, /RETENTION_DRY_RUN/)
    assert.doesNotMatch(validateEnv, /RETENTION_APPLY/)
    assert.doesNotMatch(validateEnv, /GDRIVE_CLIENT/)
  })

  it('isole les secrets GDRIVE aux étapes Verify et Apply seulement', () => {
    const secretRefs = [
      'secrets.GDRIVE_CLIENT_ID',
      'secrets.GDRIVE_CLIENT_SECRET',
      'secrets.GDRIVE_REFRESH_TOKEN',
      'secrets.GDRIVE_FOLDER_ID',
    ]
    for (const ref of secretRefs) {
      assert.match(yaml, new RegExp(ref.replace(/\./g, '\\.')))
    }

    const checkoutChunk = yaml.slice(
      yaml.indexOf('- name: Checkout repository'),
      yaml.indexOf('- name: Setup Node.js'),
    )
    for (const ref of secretRefs) {
      assert.doesNotMatch(
        checkoutChunk,
        new RegExp(ref.replace(/\./g, '\\.')),
      )
    }

    const validateEnv = stepEnvBlock(yaml, 'Validate current_backup_name input')
    for (const ref of secretRefs) {
      assert.doesNotMatch(validateEnv, new RegExp(ref.replace(/\./g, '\\.')))
    }

    const verifyEnv = stepEnvBlock(
      yaml,
      'Verify Google Drive secrets are present (names only)',
    )
    for (const ref of secretRefs) {
      assert.match(verifyEnv, new RegExp(ref.replace(/\./g, '\\.')))
    }

    const applyEnv = stepEnvBlock(yaml, 'Apply backup retention')
    for (const ref of secretRefs) {
      assert.match(applyEnv, new RegExp(ref.replace(/\./g, '\\.')))
    }
  })

  it('n’expose pas les secrets via printenv / env / set -x', () => {
    assert.doesNotMatch(yaml, /\bprintenv\b/)
    assert.doesNotMatch(yaml, /\benv\b\s*$/m)
    assert.doesNotMatch(yaml, /set\s+-x/)
    assert.doesNotMatch(yaml, /echo\s+"\$\{GDRIVE_/)
    assert.doesNotMatch(yaml, /echo\s+\$GDRIVE_/)
  })

  it('interdit le plafond configurable et les overrides destructifs', () => {
    assert.doesNotMatch(yaml, /RETENTION_MAX_TRASH_PER_RUN\s*:/)
    assert.match(yaml, /Refuse forbidden retention env overrides/)
    assert.match(yaml, /RETENTION_MAX_TRASH_PER_RUN/)
    assert.match(yaml, /CURRENT_BACKUP_ID/)
    const applyEnv = stepEnvBlock(yaml, 'Apply backup retention')
    assert.doesNotMatch(applyEnv, /RETENTION_MAX_TRASH_PER_RUN/)
    assert.doesNotMatch(applyEnv, /RETENTION_AS_OF/)
  })

  it('exécute node scripts/applyBackupRetention.js', () => {
    assert.match(yaml, /node scripts\/applyBackupRetention\.js/)
  })
})

describe('F-02-D — isolation des autres workflows', () => {
  it('aucun autre workflow n’appelle l’orchestrateur apply', () => {
    const files = fs
      .readdirSync(workflowsDir)
      .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
    assert.ok(files.includes('apply-backup-retention.yml'))
    for (const file of files) {
      if (file === 'apply-backup-retention.yml') continue
      const body = fs.readFileSync(path.join(workflowsDir, file), 'utf8')
      assert.doesNotMatch(body, /applyBackupRetention/)
      assert.doesNotMatch(body, /RETENTION_APPLY/)
      assert.doesNotMatch(body, /CONFIRM_TRASH/)
    }
  })

  it('le workflow quotidien ne référence pas l’orchestrateur apply', () => {
    const backupYaml = fs.readFileSync(backupYamlPath, 'utf8')
    assert.doesNotMatch(backupYaml, /applyBackupRetention/)
    assert.doesNotMatch(backupYaml, /apply-backup-retention/)
    assert.doesNotMatch(backupYaml, /RETENTION_APPLY/)
    assert.doesNotMatch(backupYaml, /CONFIRM_TRASH/)
    // Reste dry-run si rétention présente
    if (/RETENTION_DRY_RUN/.test(backupYaml)) {
      assert.match(backupYaml, /RETENTION_DRY_RUN:\s*"true"/)
      assert.doesNotMatch(backupYaml, /RETENTION_DRY_RUN:\s*"false"/)
    }
  })

  it('l’inventaire reste dry-run et n’appelle pas apply', () => {
    const inv = fs.readFileSync(inventoryYamlPath, 'utf8')
    assert.doesNotMatch(inv, /applyBackupRetention/)
    assert.match(inv, /RETENTION_DRY_RUN:\s*"true"/)
    assert.doesNotMatch(inv, /RETENTION_APPLY/)
  })
})

describe('F-02-D — non-exécution pendant les tests', () => {
  it('ne lance pas l’orchestrateur (pas d’import side-effect destructif)', async () => {
    // Import du module orchestrateur uniquement — isDirectRun false sous node --test
    const mod = await import('./applyBackupRetention.js')
    assert.equal(typeof mod.applyBackupRetention, 'function')
    assert.equal(typeof mod.loadApplyRetentionConfig, 'function')
    assert.equal(mod.MAX_TRASH_PER_RUN, 50)
  })

  it('le fichier workflow existe et est lisible localement seulement', () => {
    assert.equal(fs.existsSync(applyYamlPath), true)
    assert.ok(yaml.includes('Apply Backup Retention'))
    // Aucune URL de déclenchement Actions dans le YAML
    assert.doesNotMatch(yaml, /api\.github\.com\/repos\/.*\/actions/)
  })
})
