/**
 * F-06 — Parsing CSV zones : taille, lignes, colonnes, cellules, syntaxe.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  detectCsvDelimiter,
  parseCsvRecords,
  parseZonesCsv,
  prepareZonesCsvImport,
} from './parseZonesCsv.js'
import {
  BULK_ZONES_MAX_COUNT,
  ZONE_NAME_MAX_LENGTH,
  ZONES_CSV_MAX_BYTES,
  ZONES_CSV_MAX_COLUMNS,
  ZONES_CSV_TOO_LARGE_MESSAGE,
  assertZonesCsvFileSize,
} from './zoneImportLimits.js'

/**
 * @param {{
 *   size?: number,
 *   name?: string,
 *   type?: string,
 *   text?: () => Promise<string>,
 *   content?: string,
 * }} [overrides]
 */
function fakeFile(overrides = {}) {
  const content = overrides.content ?? 'nom_zone\nFrigo\n'
  let read = false
  const innerText =
    overrides.text ??
    (async () => content)
  const file = {
    size:
      overrides.size ??
      Buffer.byteLength(
        overrides.content ?? (overrides.text ? 'x' : content),
        'utf8',
      ),
    name: overrides.name ?? 'zones.csv',
    type: overrides.type ?? 'text/csv',
    text: async () => {
      read = true
      return innerText()
    },
    wasRead: () => read,
  }
  if (overrides.size == null && overrides.text) {
    file.size = 64
  }
  return file
}

describe('F-06 — constantes', () => {
  it('limites = 256 Kio / 200 lignes / 10 colonnes / 100 caractères', () => {
    assert.equal(ZONES_CSV_MAX_BYTES, 262144)
    assert.equal(BULK_ZONES_MAX_COUNT, 200)
    assert.equal(ZONES_CSV_MAX_COLUMNS, 10)
    assert.equal(ZONE_NAME_MAX_LENGTH, 100)
  })
})

describe('F-06 — taille fichier avant lecture', () => {
  it('accepte un fichier sous 256 Kio', async () => {
    const file = fakeFile({ size: 100 })
    const result = await prepareZonesCsvImport(file)
    assert.equal(result.ok, true)
    assert.equal(file.wasRead(), true)
    if (result.ok) assert.equal(result.zones[0].nom_zone, 'Frigo')
  })

  it('accepte exactement 256 Kio si le contenu est valide', async () => {
    const file = fakeFile({
      size: ZONES_CSV_MAX_BYTES,
      text: async () => 'nom_zone\nCave\n',
    })
    const result = await prepareZonesCsvImport(file)
    assert.equal(result.ok, true)
    if (result.ok) assert.equal(result.zones[0].nom_zone, 'Cave')
  })

  it('rejette size = MAX+1 sans lire le contenu', async () => {
    let read = false
    const file = {
      size: ZONES_CSV_MAX_BYTES + 1,
      name: 'big.csv',
      type: 'text/csv',
      text: async () => {
        read = true
        return 'nom_zone\nA\n'
      },
    }
    const sizeCheck = assertZonesCsvFileSize(file)
    assert.equal(sizeCheck.ok, false)
    if (!sizeCheck.ok) {
      assert.equal(sizeCheck.message, ZONES_CSV_TOO_LARGE_MESSAGE)
    }

    const result = await prepareZonesCsvImport(file)
    assert.equal(result.ok, false)
    assert.equal(read, false)
    if (!result.ok) {
      assert.equal(result.message, ZONES_CSV_TOO_LARGE_MESSAGE)
      assert.deepEqual(result.zones, [])
    }
  })
})

describe('F-06 — nombre de lignes', () => {
  it('accepte 1 ligne de données', () => {
    const { zones, errors } = parseZonesCsv('nom_zone\nFrigo\n')
    assert.deepEqual(errors, [])
    assert.equal(zones.length, 1)
  })

  it('accepte 200 lignes de données (+ en-tête)', () => {
    const lines = ['nom_zone']
    for (let i = 1; i <= 200; i++) lines.push(`Zone ${i}`)
    const { zones, errors } = parseZonesCsv(lines.join('\n'))
    assert.deepEqual(errors, [])
    assert.equal(zones.length, 200)
  })

  it('rejette 201 lignes de données sans zones partielles', () => {
    const lines = ['nom_zone']
    for (let i = 1; i <= 201; i++) lines.push(`Zone ${i}`)
    const { zones, errors } = parseZonesCsv(lines.join('\n'))
    assert.equal(zones.length, 0)
    assert.match(errors[0] ?? '', /200/)
  })

  it('ignore les lignes réellement vides', () => {
    const { zones, errors } = parseZonesCsv('nom_zone\n\nFrigo\n\n\nCave\n')
    assert.deepEqual(errors, [])
    assert.deepEqual(
      zones.map((z) => z.nom_zone),
      ['Frigo', 'Cave'],
    )
  })
})

describe('F-06 — colonnes', () => {
  it('accepte 1 colonne', () => {
    const { zones, errors } = parseZonesCsv('nom_zone\nSeul\n')
    assert.deepEqual(errors, [])
    assert.equal(zones[0].nom_zone, 'Seul')
  })

  it('accepte 10 colonnes (première = nom)', () => {
    const extra = Array.from({ length: 9 }, (_, i) => `c${i + 2}`).join(',')
    const { zones, errors } = parseZonesCsv(
      `nom_zone,${extra}\nFrigo,${extra}\n`,
    )
    assert.deepEqual(errors, [])
    assert.equal(zones[0].nom_zone, 'Frigo')
  })

  it('rejette 11 colonnes', () => {
    const cols = Array.from({ length: 11 }, (_, i) => `c${i + 1}`).join(',')
    const parsed = parseCsvRecords(`${cols}\n`)
    assert.ok('error' in parsed)
    if ('error' in parsed) assert.match(parsed.error, /colonnes|10/)
  })
})

describe('F-06 — longueur des cellules', () => {
  it('accepte 100 caractères', () => {
    const nom = 'a'.repeat(100)
    const { zones, errors } = parseZonesCsv(`nom_zone\n${nom}\n`)
    assert.deepEqual(errors, [])
    assert.equal(zones[0].nom_zone, nom)
  })

  it('rejette 101 caractères (pas de troncature, zones vides)', () => {
    const nom = 'b'.repeat(101)
    const { zones, errors } = parseZonesCsv(`nom_zone\n${nom}\n`)
    assert.equal(zones.length, 0)
    assert.match(errors[0] ?? '', /100/)
  })
})

describe('F-06 — syntaxe CSV', () => {
  it('détecte virgule vs point-virgule', () => {
    assert.equal(detectCsvDelimiter('a,b,c'), ',')
    assert.equal(detectCsvDelimiter('a;b;c'), ';')
  })

  it('virgules dans une cellule entre guillemets', () => {
    const { zones, errors } = parseZonesCsv(
      'nom_zone\n"Frigo, Réserve"\n',
    )
    assert.deepEqual(errors, [])
    assert.equal(zones[0].nom_zone, 'Frigo, Réserve')
  })

  it('guillemets échappés ""', () => {
    const { zones, errors } = parseZonesCsv(
      'nom_zone\n"Rayon ""Promo"""\n',
    )
    assert.deepEqual(errors, [])
    assert.equal(zones[0].nom_zone, 'Rayon "Promo"')
  })

  it('retour à la ligne dans une cellule entre guillemets', () => {
    const { zones, errors } = parseZonesCsv(
      'nom_zone\n"Ligne1\nLigne2"\nCave\n',
    )
    assert.deepEqual(errors, [])
    assert.equal(zones[0].nom_zone, 'Ligne1\nLigne2')
    assert.equal(zones[1].nom_zone, 'Cave')
  })

  it('guillemets non fermés → erreur, pas de zones', () => {
    const { zones, errors } = parseZonesCsv('nom_zone\n"ouvert\n')
    assert.equal(zones.length, 0)
    assert.match(errors[0] ?? '', /guillemets/)
  })

  it('ligne malformée (guillemet au milieu) → erreur', () => {
    const { zones, errors } = parseZonesCsv('nom_zone\nabc"def\n')
    assert.equal(zones.length, 0)
    assert.match(errors[0] ?? '', /guillemets|mal/)
  })

  it('accents et Unicode', () => {
    const { zones, errors } = parseZonesCsv(
      'nom_zone\nRéserve fond\nFrigo 2–8°C\n薬\n',
    )
    assert.deepEqual(errors, [])
    assert.equal(zones[0].nom_zone, 'Réserve fond')
    assert.equal(zones[1].nom_zone, 'Frigo 2–8°C')
    assert.equal(zones[2].nom_zone, '薬')
  })

  it('séparateur point-virgule', () => {
    const { zones, errors } = parseZonesCsv('nom_zone\nRayon A\n')
    assert.deepEqual(errors, [])
    const semi = parseZonesCsv('nom_zone;extra\nCave;x\n')
    assert.deepEqual(semi.errors, [])
    assert.equal(semi.zones[0].nom_zone, 'Cave')
  })

  it('BOM UTF-8 ignoré', () => {
    const { zones, errors } = parseZonesCsv('\uFEFFnom_zone\nFrigo\n')
    assert.deepEqual(errors, [])
    assert.equal(zones[0].nom_zone, 'Frigo')
  })
})

describe('F-06 — intégration prepareZonesCsvImport', () => {
  it('CSV valide → ok + zones (pas d’erreur)', async () => {
    const file = fakeFile({
      text: async () => 'nom_zone\n"Comptoir 1"\nRéserve\n',
    })
    const result = await prepareZonesCsvImport(file)
    assert.equal(result.ok, true)
    if (result.ok) {
      assert.equal(result.zones.length, 2)
      assert.equal(result.zones[0].nom_zone, 'Comptoir 1')
    }
  })

  it('CSV invalide → ok false, zones [], (appelant ne doit pas appeler l’API)', async () => {
    const file = fakeFile({
      text: async () => 'nom_zone\n' + 'x'.repeat(101) + '\n',
    })
    const result = await prepareZonesCsvImport(file)
    assert.equal(result.ok, false)
    assert.deepEqual(result.zones, [])
  })

  it('type MIME clairement invalide → rejet sans lecture', async () => {
    let read = false
    const file = {
      size: 10,
      name: 'photo.png',
      type: 'image/png',
      text: async () => {
        read = true
        return 'nom_zone\nA\n'
      },
    }
    const result = await prepareZonesCsvImport(file)
    assert.equal(result.ok, false)
    assert.equal(read, false)
  })

  it('doublons casse différente dédupliqués (comportement métier)', () => {
    const { zones, errors } = parseZonesCsv(
      'nom_zone\nFrigo\nfrigo\nFRIGO\n',
    )
    assert.deepEqual(errors, [])
    assert.equal(zones.length, 1)
    assert.equal(zones[0].nom_zone, 'Frigo')
  })
})
