/**
 * Audit STRICTEMENT EN LECTURE SEULE — M026 / M027 / M028 en Production Neon.
 *
 * - Variable exclusive : DATABASE_URL_PRODUCTION (jamais DATABASE_URL / VITE_* / CLONE).
 * - Cible exclusive : host Production + database neondb + user URL neondb_owner.
 * - Connexion : @neondatabase/serverless `neon()` + `sql.transaction(..., { readOnly: true })`.
 * - Aucun INSERT/UPDATE/DELETE/CREATE/ALTER/DROP/GRANT/REVOKE.
 * - Aucun appel des fonctions métier admin_laboratoire_*.
 * - N’affiche jamais l’URL, le mot de passe, ni de données personnelles / métier.
 *
 * Transaction READ ONLY :
 *   L’API Neon HTTP garantit `BEGIN … READ ONLY` via l’option `readOnly: true`.
 *   Sur succès, Neon HTTP termine la transaction par COMMIT (pas d’API ROLLBACK
 *   exposée sur le chemin nominal). Avec READ ONLY, ce COMMIT ne peut persister
 *   aucune écriture. Un ROLLBACK explicite après lectures réussies exigerait un
 *   client interactif (WebSocket `Client`) hors convention projet — non utilisé ici.
 *
 * Comptage M026 :
 *   PostgreSQL analyse toutes les branches d’un CASE, donc
 *   `CASE … ELSE (SELECT COUNT(*) FROM public.t)` échoue si `t` est absente.
 *   L’audit fait donc (1) un passage catalogue (présence) puis (2) des COUNT(*)
 *   uniquement pour les tables présentes, identifiants issus d’une allowlist.
 *
 * Usage (URL déjà exportée, ne pas coller le secret dans le chat) :
 *   node scripts/auditLaboratoiresProduction.js
 */

import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { neon } from '@neondatabase/serverless'
import dotenv from 'dotenv'
import { withUtf8ClientEncoding } from '../server/encoding.js'
import { CliSafeError, logCliFailure } from './cliSafeError.js'

const SCRIPT = 'auditLaboratoiresProduction'

export const REQUIRED_DATABASE_URL_ENV = 'DATABASE_URL_PRODUCTION'
export const EXPECTED_SESSION_USER = 'neondb_owner'
export const EXPECTED_OWNER_ROLE = 'expiry_laboratoires_owner'
export const BOOTSTRAP_GRANTOR = 'cloud_admin'

/** Hôte Neon Production autorisé — comparaison exacte uniquement. */
export const ALLOWED_PRODUCTION_HOSTNAME =
  'ep-crimson-unit-b9zox3wx-pooler.c-7.eu-central-1.aws.neon.tech'
/** Base Neon Production autorisée. */
export const ALLOWED_PRODUCTION_DATABASE = 'neondb'

export const M026_TABLES = Object.freeze([
  'laboratoires_ref',
  'laboratoires_aliases',
  'laboratoires_medicaments',
  'laboratoires_parapharma',
])

export const M026_OWNER_WRITE_TABLES = Object.freeze([
  'laboratoires_ref',
  'laboratoires_aliases',
])

export const TABLE_PRIVILEGES_CHECKED = Object.freeze([
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'TRUNCATE',
  'REFERENCES',
  'TRIGGER',
  'MAINTAIN',
])

export const ACL_ROLES_CHECKED = Object.freeze([
  'expiry_laboratoires_owner',
  'expiry_runtime',
  'expiry_app',
])

/** Rôles dont les memberships directes sont inspectées (M014/M027). */
export const MEMBERSHIP_FOCUS_ROLES = Object.freeze([
  'expiry_laboratoires_owner',
  'expiry_runtime',
  'expiry_app',
])

/**
 * Grantees EXECUTE M028 attendus (ACL directe) :
 * - expiry_runtime (GRANT M028)
 * - neondb_owner / session migrator (GRANT dynamique M028)
 * - expiry_laboratoires_owner (OWNER des fonctions DEFINER)
 * PUBLIC et expiry_app interdits.
 */
export const ALLOWED_FUNCTION_EXECUTE_GRANTEES = Object.freeze([
  'expiry_runtime',
  'neondb_owner',
  'expiry_laboratoires_owner',
])

export const M028_FUNCTIONS = Object.freeze([
  {
    name: 'admin_laboratoires_list',
    identity: 'admin_laboratoires_list(text,integer,integer)',
    expectedVolatility: 's', // STABLE
  },
  {
    name: 'admin_laboratoire_get',
    identity: 'admin_laboratoire_get(uuid)',
    expectedVolatility: 's',
  },
  {
    name: 'admin_laboratoire_create',
    identity: 'admin_laboratoire_create(text)',
    expectedVolatility: 'v', // VOLATILE
  },
  {
    name: 'admin_laboratoire_alias_create',
    identity: 'admin_laboratoire_alias_create(uuid,text)',
    expectedVolatility: 'v',
  },
])

export const AUDIT_TRANSACTION_OPTIONS = Object.freeze({
  isolationLevel: 'RepeatableRead',
  readOnly: true,
})

/** Mots-clés d’écriture interdits (défense en profondeur côté client). */
const WRITE_SQL_RE =
  /\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|CREATE|GRANT|REVOKE|COPY|CALL|DO)\b/i

/**
 * Nombre de jeux de résultats attendus du passage catalogue :
 * 0 identity, 1 tables, 2 roles, 3 memberships, 4 fn meta,
 * 5 fn ACL, 6 fn effective, 7 table ACL direct, 8 table effective,
 * 9 schema effectif (has_schema_privilege),
 * 10 nspacl public (aclexplode), 11 pg_default_acl public, 12 owners M026.
 */
export const CATALOG_RESULT_COUNT = 13

/**
 * Contrat schéma public (audit) — références SQL (aucune migration modifiée) :
 *
 * expiry_app USAGE=true :
 *   sql/001_multi_tenant.sql:155 `GRANT USAGE ON SCHEMA public TO expiry_app`
 * expiry_app CREATE=false :
 *   aucun GRANT CREATE dans M001/M014/M027/M028 ; M014:6 déclare GRANT CREATE hors scope.
 *   Point non post-asserté explicitement (« must not have CREATE ») pour expiry_app.
 *
 * expiry_runtime USAGE=true :
 *   sql/028_laboratoires_definer.sql:112-114 (garde) et :698-699 (post).
 *   Aucun `GRANT USAGE … TO expiry_runtime` dans M001/M014/M027/M028 — prérequis M028
 *   sans source de GRANT identifiée dans ces fichiers (peut venir d’un état antérieur /
 *   défaut Neon). Origine ACL = query 10 (nspacl) ; effectif = query 9.
 *   Ne jamais déduire USAGE depuis pg_default_acl ni membership runtime→app (INHERIT FALSE).
 * expiry_runtime CREATE=false :
 *   aucun GRANT CREATE ; M014:6 hors scope. Pas de post-assert « must not CREATE » runtime.
 *
 * expiry_laboratoires_owner USAGE=true :
 *   sql/027_laboratoires_owner.sql:507 GRANT ; :689-690 post.
 *   Si rôle absent → contrôles ACL/schéma owner = ABSENT (NON APPLICABLE), pas INATTENDU.
 * expiry_laboratoires_owner CREATE=false :
 *   sql/027_laboratoires_owner.sql:693-694 post ; sql/028:122 GRANT temporaire puis
 *   :573 REVOKE ; :693-695 post CREATE interdit.
 */

/** @typedef {'OK' | 'ABSENT' | 'INATTENDU' | 'ERREUR'} AuditStatus */

// ---------------------------------------------------------------------------
// Config / cibles (avant toute connexion)
// ---------------------------------------------------------------------------

/**
 * Lit exclusivement DATABASE_URL_PRODUCTION.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function requireDatabaseUrlProduction(env = process.env) {
  const raw = env[REQUIRED_DATABASE_URL_ENV]
  if (raw == null || String(raw).trim() === '') {
    throw new CliSafeError(
      `${REQUIRED_DATABASE_URL_ENV} manquante. Exportez-la vers la Production Neon (jamais via DATABASE_URL, DATABASE_URL_CLONE ni une variable VITE_*).`,
      { code: 'MISSING_DATABASE_URL_PRODUCTION', step: 'config' },
    )
  }
  return String(raw).trim()
}

/**
 * @param {string} databaseUrl
 * @returns {{ hostname: string, database: string, username: string }}
 */
export function parseDatabaseTarget(databaseUrl) {
  let parsed
  try {
    parsed = new URL(String(databaseUrl ?? '').trim())
  } catch {
    throw new CliSafeError(
      `${REQUIRED_DATABASE_URL_ENV} malformée : URL PostgreSQL absolue attendue (postgresql://…).`,
      { code: 'INVALID_DATABASE_URL', step: 'config' },
    )
  }

  const protocol = parsed.protocol.toLowerCase()
  if (protocol !== 'postgres:' && protocol !== 'postgresql:') {
    throw new CliSafeError(
      `${REQUIRED_DATABASE_URL_ENV} malformée : protocole postgres/postgresql attendu.`,
      { code: 'INVALID_DATABASE_URL', step: 'config' },
    )
  }

  const hostname = String(parsed.hostname || '').trim()
  const database = String(parsed.pathname || '')
    .replace(/^\//, '')
    .split('/')[0]
    .trim()
  const username = decodeURIComponent(String(parsed.username || '').trim())

  if (!hostname || !database) {
    throw new CliSafeError(
      `${REQUIRED_DATABASE_URL_ENV} malformée : hostname et nom de base obligatoires.`,
      { code: 'INVALID_DATABASE_URL', step: 'config' },
    )
  }

  return { hostname, database, username }
}

/**
 * Refuse toute cible hors Production exacte + user URL ≠ neondb_owner.
 * @param {{ hostname: string, database: string, username: string }} target
 */
export function assertAllowedProductionTarget(target) {
  const hostname = String(target?.hostname ?? '')
  const database = String(target?.database ?? '')
  const username = String(target?.username ?? '')

  if (
    hostname !== ALLOWED_PRODUCTION_HOSTNAME ||
    database !== ALLOWED_PRODUCTION_DATABASE
  ) {
    throw new CliSafeError(
      `Cible refusée : host=${hostname} database=${database} n’est pas la Production autorisée (attendu host=${ALLOWED_PRODUCTION_HOSTNAME} database=${ALLOWED_PRODUCTION_DATABASE}). Aucune requête SQL n’a été envoyée.`,
      { code: 'TARGET_NOT_ALLOWED', step: 'target' },
    )
  }

  if (username !== EXPECTED_SESSION_USER) {
    throw new CliSafeError(
      `Cible refusée : user URL=${username || '<vide>'} (attendu ${EXPECTED_SESSION_USER}). Aucune requête SQL n’a été envoyée.`,
      { code: 'ROLE_NOT_ALLOWED', step: 'target' },
    )
  }
}

/**
 * Échoue si la session connectée n’est pas neondb_owner.
 * @param {{ session_user?: unknown, current_user?: unknown } | null | undefined} identity
 */
export function assertConnectedOwnerRole(identity) {
  const sessionUser = String(identity?.session_user ?? '')
  const currentUser = String(identity?.current_user ?? '')
  if (
    sessionUser !== EXPECTED_SESSION_USER ||
    currentUser !== EXPECTED_SESSION_USER
  ) {
    throw new CliSafeError(
      `Rôle connecté refusé : session_user=${sessionUser || '<vide>'} current_user=${currentUser || '<vide>'} (attendu ${EXPECTED_SESSION_USER}). Audit interrompu ; aucune écriture effectuée.`,
      { code: 'SESSION_ROLE_MISMATCH', step: 'identity' },
    )
  }
}

/**
 * @param {string} text
 */
export function assertReadOnlySql(text) {
  const stripped = String(text)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    // Ignorer les littéraux SQL pour éviter les faux positifs ('CREATE', 'GRANT', …).
    .replace(/'(?:[^']|'')*'/g, ' ')
  if (WRITE_SQL_RE.test(stripped)) {
    throw new CliSafeError('Requête d’écriture interdite en audit lecture seule', {
      code: 'AUDIT_WRITE_ATTEMPT',
      step: 'audit',
    })
  }
}

/**
 * Valide qu’un identifiant de table M026 est dans l’allowlist (anti-injection).
 * @param {string} tableName
 * @returns {string}
 */
export function assertAllowedM026Table(tableName) {
  const name = String(tableName ?? '')
  if (!M026_TABLES.includes(/** @type {typeof M026_TABLES[number]} */ (name))) {
    throw new CliSafeError(
      `Table hors allowlist M026 refusée pour COUNT : ${name || '<vide>'}`,
      { code: 'TABLE_NOT_ALLOWED', step: 'audit' },
    )
  }
  return name
}

// ---------------------------------------------------------------------------
// Helpers rapport
// ---------------------------------------------------------------------------

/**
 * @param {unknown} result
 * @returns {any[]}
 */
export function rowsOf(result) {
  if (Array.isArray(result)) return result
  if (
    result &&
    typeof result === 'object' &&
    Array.isArray(/** @type {any} */ (result).rows)
  ) {
    return /** @type {any} */ (result).rows
  }
  return []
}

/**
 * @param {unknown} result
 * @returns {any | null}
 */
export function firstRow(result) {
  const rows = rowsOf(result)
  return rows[0] ?? null
}

/**
 * @param {AuditStatus} status
 * @param {string} check
 * @param {string} detail
 */
export function finding(status, check, detail) {
  return { status, check, detail }
}

/**
 * @param {Array<{ status: AuditStatus }>} findings
 * @returns {{ OK: number, ABSENT: number, INATTENDU: number, ERREUR: number }}
 */
export function summarizeFindings(findings) {
  const counts = { OK: 0, ABSENT: 0, INATTENDU: 0, ERREUR: 0 }
  for (const f of findings) {
    if (counts[f.status] != null) counts[f.status] += 1
  }
  return counts
}

/**
 * Succès global : tous les contrôles obligatoires doivent être OK.
 * ABSENT / INATTENDU / ERREUR (y compris M026/M027/M028 manquants) → false.
 * @param {Array<{ status: AuditStatus }>} findings
 * @returns {boolean}
 */
export function computeAuditOk(findings) {
  if (!Array.isArray(findings) || findings.length === 0) return false
  return findings.every((f) => f.status === 'OK')
}

/**
 * Privilèges schéma public attendus (voir commentaire CATALOG_RESULT_COUNT / contrat SQL).
 * Pas de nouveaux GRANT inventés : owner/runtime/app USAGE sans CREATE.
 */
export const EXPECTED_SCHEMA_PRIVILEGES = Object.freeze({
  expiry_laboratoires_owner: Object.freeze({ usage: true, create: false }),
  expiry_runtime: Object.freeze({ usage: true, create: false }),
  expiry_app: Object.freeze({ usage: true, create: false }),
})

/**
 * @param {Array<ReturnType<typeof finding>>} findings
 * @param {(...args: unknown[]) => void} log
 */
export function formatAuditReport(findings, log = console.log) {
  log('')
  log('=== AUDIT laboratoires Production (lecture seule) ===')
  for (const f of findings) {
    log(`[${f.status}] ${f.check} — ${f.detail}`)
  }
  const counts = summarizeFindings(findings)
  log('')
  log(
    `Résumé : OK=${counts.OK} ABSENT=${counts.ABSENT} INATTENDU=${counts.INATTENDU} ERREUR=${counts.ERREUR}`,
  )
  log('Transaction : READ ONLY (Neon HTTP). Aucune écriture effectuée.')
}

/**
 * @param {{
 *   query: (text: string, params?: unknown[]) => any,
 * }} sql
 * @param {(text: string, params?: unknown[]) => any} [wrap]
 */
function makeQuery(sql, wrap) {
  return (text, params = []) => {
    assertReadOnlySql(text)
    return wrap ? wrap(text, params) : sql.query(text, params)
  }
}

// ---------------------------------------------------------------------------
// Requêtes d’audit (SELECT / catalogues uniquement)
// ---------------------------------------------------------------------------

/**
 * Passage 1 — catalogues / ACL / rôles (aucune référence COUNT sur tables métier).
 * @param {{
 *   query: (text: string, params?: unknown[]) => any,
 * }} sql
 */
export function buildAuditCatalogQueries(sql) {
  /** @type {any[]} */
  const queries = []
  const q = makeQuery(sql)

  // 0 — identité session
  queries.push(
    q(`
      SELECT
        current_database()::text AS database,
        session_user::text AS session_user,
        current_user::text AS current_user,
        current_setting('transaction_read_only', true) AS transaction_read_only
    `),
  )

  // 1 — existence tables M026 (catalogues uniquement)
  queries.push(
    q(
      `
      SELECT t.expected AS table_name,
             EXISTS (
               SELECT 1
               FROM pg_catalog.pg_class c
               JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'public'
                 AND c.relname = t.expected
                 AND c.relkind = 'r'
             ) AS present
      FROM unnest($1::text[]) AS t(expected)
      ORDER BY t.expected
    `,
      [M026_TABLES],
    ),
  )

  // 2 — rôles clés
  queries.push(
    q(
      `
      SELECT r.rolname::text AS rolname,
             r.rolcanlogin,
             r.rolinherit,
             r.rolsuper,
             r.rolbypassrls,
             r.rolcreatedb,
             r.rolcreaterole
      FROM unnest($1::text[]) AS wanted(rolname)
      LEFT JOIN pg_catalog.pg_roles r ON r.rolname = wanted.rolname
      ORDER BY wanted.rolname
    `,
      [['expiry_laboratoires_owner', 'expiry_runtime', 'expiry_app']],
    ),
  )

  // 3 — memberships owner / runtime / app (directes) + options PG16+
  queries.push(
    q(
      `
      SELECT
        mem.rolname::text AS member,
        gr.rolname::text AS role,
        m.set_option AS set_option,
        m.inherit_option AS inherit_option,
        m.admin_option AS admin_option,
        g.rolname::text AS grantor
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles gr ON gr.oid = m.roleid
      JOIN pg_catalog.pg_roles mem ON mem.oid = m.member
      JOIN pg_catalog.pg_roles g ON g.oid = m.grantor
      WHERE gr.rolname = ANY ($1::text[])
         OR mem.rolname = ANY ($1::text[])
      ORDER BY mem.rolname, gr.rolname, m.set_option DESC, m.admin_option DESC
    `,
      [MEMBERSHIP_FOCUS_ROLES],
    ),
  )

  // 4 — fonctions M028 (métadonnées uniquement, pas d’exécution)
  queries.push(
    q(
      `
      SELECT f.identity,
             p.proname::text AS proname,
             pg_catalog.pg_get_userbyid(p.proowner)::text AS owner,
             p.prosecdef AS security_definer,
             p.provolatile::text AS provolatile,
             COALESCE(p.proconfig, ARRAY[]::text[]) AS proconfig,
             (to_regprocedure('public.' || f.identity) IS NOT NULL) AS present
      FROM unnest($1::text[]) AS f(identity)
      LEFT JOIN pg_catalog.pg_proc p
        ON p.oid = to_regprocedure('public.' || f.identity)
      ORDER BY f.identity
    `,
      [M028_FUNCTIONS.map((f) => f.identity)],
    ),
  )

  // 5 — ACL EXECUTE complètes (tous grantees + is_grantable)
  queries.push(
    q(
      `
      SELECT
        f.identity,
        CASE
          WHEN x.grantee = 0 THEN 'PUBLIC'
          ELSE COALESCE(r.rolname::text, '#oid:' || x.grantee::text)
        END AS grantee,
        x.is_grantable AS grantable
      FROM unnest($1::text[]) AS f(identity)
      JOIN pg_catalog.pg_proc p
        ON p.oid = to_regprocedure('public.' || f.identity)
      CROSS JOIN LATERAL pg_catalog.aclexplode(
        COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))
      ) AS x
      LEFT JOIN pg_catalog.pg_roles r ON r.oid = x.grantee
      WHERE x.privilege_type = 'EXECUTE'
      ORDER BY f.identity, grantee
    `,
      [M028_FUNCTIONS.map((f) => f.identity)],
    ),
  )

  // 6 — EXECUTE effectif (appartenances incluses) runtime / app
  queries.push(
    q(
      `
      SELECT
        f.identity,
        r.role_name,
        CASE
          WHEN to_regprocedure('public.' || f.identity) IS NULL THEN NULL
          WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r.role_name) THEN NULL
          ELSE has_function_privilege(
            r.role_name,
            'public.' || f.identity,
            'EXECUTE'
          )
        END AS effective
      FROM unnest($1::text[]) AS f(identity)
      CROSS JOIN unnest($2::text[]) AS r(role_name)
      ORDER BY f.identity, r.role_name
    `,
      [M028_FUNCTIONS.map((f) => f.identity), ['expiry_runtime', 'expiry_app']],
    ),
  )

  // 7 — privilèges tables DIRECTS via aclexplode (PUBLIC = grantee 0)
  queries.push(
    q(
      `
      SELECT
        t.table_name,
        CASE
          WHEN x.grantee = 0 THEN 'PUBLIC'
          ELSE r.rolname::text
        END AS role_name,
        x.privilege_type AS privilege,
        true AS allowed,
        x.is_grantable AS grantable
      FROM unnest($1::text[]) AS t(table_name)
      JOIN pg_catalog.pg_class c
        ON c.relname = t.table_name
       AND c.relkind = 'r'
      JOIN pg_catalog.pg_namespace n
        ON n.oid = c.relnamespace
       AND n.nspname = 'public'
      CROSS JOIN LATERAL pg_catalog.aclexplode(
        COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))
      ) AS x
      LEFT JOIN pg_catalog.pg_roles r ON r.oid = x.grantee
      WHERE x.privilege_type = ANY ($2::text[])
        AND (
          x.grantee = 0
          OR r.rolname = ANY ($3::text[])
        )
      ORDER BY t.table_name, role_name, x.privilege_type
    `,
      [M026_TABLES, TABLE_PRIVILEGES_CHECKED, ACL_ROLES_CHECKED],
    ),
  )

  // 8 — privilèges tables EFFECTIFS (has_table_privilege, héritage inclus)
  queries.push(
    q(
      `
      SELECT
        t.table_name,
        r.role_name,
        p.privilege,
        CASE
          WHEN to_regclass('public.' || t.table_name) IS NULL THEN NULL
          WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r.role_name) THEN NULL
          WHEN p.privilege = 'MAINTAIN'
               AND current_setting('server_version_num')::integer < 170000
            THEN false
          ELSE has_table_privilege(
            r.role_name,
            'public.' || t.table_name,
            p.privilege
          )
        END AS effective,
        CASE
          WHEN p.privilege = 'MAINTAIN'
               AND current_setting('server_version_num')::integer < 170000
            THEN true
          ELSE false
        END AS maintain_na
      FROM unnest($1::text[]) AS t(table_name)
      CROSS JOIN unnest($2::text[]) AS r(role_name)
      CROSS JOIN unnest($3::text[]) AS p(privilege)
      ORDER BY t.table_name, r.role_name, p.privilege
    `,
      [M026_TABLES, ACL_ROLES_CHECKED, TABLE_PRIVILEGES_CHECKED],
    ),
  )

  // 9 — USAGE / CREATE schema public EFFECTIFS (has_schema_privilege)
  queries.push(
    q(`
      SELECT r.rolname::text AS rolname,
             CASE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r.rolname)
                  THEN NULL
                  ELSE has_schema_privilege(r.rolname, 'public', 'USAGE')
             END AS usage,
             CASE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r.rolname)
                  THEN NULL
                  ELSE has_schema_privilege(r.rolname, 'public', 'CREATE')
             END AS create_priv
      FROM unnest(ARRAY[
        'expiry_laboratoires_owner',
        'expiry_runtime',
        'expiry_app'
      ]::text[]) AS r(rolname)
    `),
  )

  // 10 — ACL réelle schema public (nspacl / aclexplode) — origine USAGE + grantor
  queries.push(
    q(`
      SELECT
        n.nspname::text AS schema_name,
        (n.nspacl IS NULL) AS acl_is_null,
        CASE
          WHEN x.grantee IS NULL THEN NULL
          WHEN x.grantee = 0 THEN 'PUBLIC'
          ELSE COALESCE(r.rolname::text, '#oid:' || x.grantee::text)
        END AS grantee,
        x.privilege_type::text AS privilege,
        x.is_grantable AS grantable,
        CASE
          WHEN x.grantor IS NULL THEN NULL
          ELSE COALESCE(g.rolname::text, '#oid:' || x.grantor::text)
        END AS grantor
      FROM pg_catalog.pg_namespace n
      LEFT JOIN LATERAL pg_catalog.aclexplode(
        COALESCE(n.nspacl, '{}'::aclitem[])
      ) AS x ON true
      LEFT JOIN pg_catalog.pg_roles r ON r.oid = x.grantee
      LEFT JOIN pg_catalog.pg_roles g ON g.oid = x.grantor
      WHERE n.nspname = 'public'
      ORDER BY grantee NULLS FIRST, privilege NULLS FIRST, grantor NULLS FIRST
    `),
  )

  // 11 — pg_default_acl sur schema public (informatif ; ≠ ACL objets existants / ≠ USAGE schéma)
  queries.push(
    q(`
      SELECT
        pg_catalog.pg_get_userbyid(d.defaclrole)::text AS role_name,
        n.nspname::text AS schema_name,
        d.defaclobjtype::text AS objtype,
        CASE
          WHEN x.grantee = 0 THEN 'PUBLIC'
          ELSE COALESCE(gr.rolname::text, '#oid:' || x.grantee::text)
        END AS grantee,
        x.privilege_type::text AS privilege,
        x.is_grantable AS grantable
      FROM pg_catalog.pg_default_acl d
      JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace
      LEFT JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) AS x ON true
      LEFT JOIN pg_catalog.pg_roles gr ON gr.oid = x.grantee
      WHERE n.nspname = 'public'
      ORDER BY role_name, objtype, grantee, privilege
    `),
  )

  // 12 — propriétaires réels des tables M026 + schéma
  queries.push(
    q(
      `
      SELECT
        t.expected AS table_name,
        CASE
          WHEN c.oid IS NULL THEN NULL
          ELSE n.nspname::text
        END AS schema_name,
        CASE
          WHEN c.oid IS NULL THEN NULL
          ELSE pg_catalog.pg_get_userbyid(c.relowner)::text
        END AS owner,
        (c.oid IS NOT NULL) AS present
      FROM unnest($1::text[]) AS t(expected)
      LEFT JOIN pg_catalog.pg_namespace n
        ON n.nspname = 'public'
      LEFT JOIN pg_catalog.pg_class c
        ON c.relnamespace = n.oid
       AND c.relname = t.expected
       AND c.relkind = 'r'
      ORDER BY t.expected
    `,
      [M026_TABLES],
    ),
  )

  return queries
}

/**
 * Passage 2 — COUNT(*) uniquement pour tables présentes (allowlist M026).
 * Compatible PostgreSQL : aucune référence à une table absente.
 *
 * @param {{
 *   query: (text: string, params?: unknown[]) => any,
 * }} sql
 * @param {string[]} presentTables
 */
export function buildCountQueries(sql, presentTables) {
  const q = makeQuery(sql)
  /** @type {any[]} */
  const queries = []
  const seen = new Set()

  for (const rawName of presentTables ?? []) {
    const tableName = assertAllowedM026Table(rawName)
    if (seen.has(tableName)) continue
    seen.add(tableName)
    // Identifiant issu exclusivement de M026_TABLES (pas d’entrée utilisateur libre).
    queries.push(
      q(
        `SELECT '${tableName}'::text AS table_name, COUNT(*)::bigint AS row_count FROM public.${tableName}`,
      ),
    )
  }

  return queries
}

/**
 * @deprecated Utiliser buildAuditCatalogQueries + buildCountQueries.
 * Conservé pour compatibilité des imports de revue : délègue au catalogue seul.
 */
export function buildAuditQueries(sql) {
  return buildAuditCatalogQueries(sql)
}

/**
 * Forme A (opérationnelle) : SET TRUE / INHERIT FALSE / ADMIN FALSE / grantor = neondb_owner.
 * @param {{ member?: unknown, set_option?: unknown, inherit_option?: unknown, admin_option?: unknown, grantor?: unknown }} row
 */
export function isOperationalMembership(row) {
  return (
    String(row?.member ?? '') === EXPECTED_SESSION_USER &&
    row?.set_option === true &&
    row?.inherit_option === false &&
    row?.admin_option === false &&
    String(row?.grantor ?? '') === EXPECTED_SESSION_USER
  )
}

/**
 * Forme B (bootstrap Neon PG16+) : SET FALSE / INHERIT FALSE / ADMIN TRUE / grantor = cloud_admin.
 * @param {{ member?: unknown, set_option?: unknown, inherit_option?: unknown, admin_option?: unknown, grantor?: unknown }} row
 */
export function isBootstrapMembership(row) {
  return (
    String(row?.member ?? '') === EXPECTED_SESSION_USER &&
    row?.set_option === false &&
    row?.inherit_option === false &&
    row?.admin_option === true &&
    String(row?.grantor ?? '') === BOOTSTRAP_GRANTOR
  )
}

/**
 * @param {any[]} membershipRows rows where role = expiry_laboratoires_owner
 * @param {boolean} ownerRolePresent
 * @returns {ReturnType<typeof finding>}
 */
export function interpretOwnerMembership(membershipRows, ownerRolePresent) {
  if (!ownerRolePresent) {
    return finding(
      'ABSENT',
      'm027.membership.expiry_laboratoires_owner',
      'rôle absent — membership N/A',
    )
  }

  const rows = Array.isArray(membershipRows) ? membershipRows : []
  if (rows.length === 0) {
    return finding(
      'INATTENDU',
      'm027.membership.expiry_laboratoires_owner',
      'aucune membership (attendu A ou A+B pour neondb_owner)',
    )
  }

  const unexpectedMembers = [
    ...new Set(
      rows
        .map((r) => String(r.member ?? ''))
        .filter((m) => m && m !== EXPECTED_SESSION_USER),
    ),
  ]
  const ownerRows = rows.filter(
    (r) => String(r.member ?? '') === EXPECTED_SESSION_USER,
  )
  const hasA = ownerRows.some((r) => isOperationalMembership(r))
  const hasB = ownerRows.some((r) => isBootstrapMembership(r))
  const onlyAllowedForms = ownerRows.every(
    (r) => isOperationalMembership(r) || isBootstrapMembership(r),
  )

  const detail = rows
    .map(
      (r) =>
        `member=${r.member} set=${r.set_option} inherit=${r.inherit_option} admin=${r.admin_option} grantor=${r.grantor}`,
    )
    .join(' | ')

  if (unexpectedMembers.length > 0) {
    return finding(
      'INATTENDU',
      'm027.membership.expiry_laboratoires_owner',
      `membres inattendus=[${unexpectedMembers.join(',')}] ; ${detail}`,
    )
  }
  if (!hasA || !onlyAllowedForms) {
    return finding(
      'INATTENDU',
      'm027.membership.expiry_laboratoires_owner',
      `contrat A/A+B non respecté (hasA=${hasA} hasB=${hasB}) ; ${detail}`,
    )
  }

  return finding(
    'OK',
    'm027.membership.expiry_laboratoires_owner',
    `forme=${hasB ? 'A+B' : 'A'} ; ${detail}`,
  )
}

/**
 * Membership runtime ∈ app attendue (M014) : INHERIT FALSE, SET TRUE, ADMIN FALSE.
 * @param {any} row
 */
export function isRuntimeAppMembership(row) {
  return (
    String(row?.member ?? '') === 'expiry_runtime' &&
    String(row?.role ?? '') === 'expiry_app' &&
    row?.set_option === true &&
    row?.inherit_option === false &&
    row?.admin_option === false
  )
}

/**
 * Inspecte memberships owner/runtime/app : interdits owner↔runtime/app,
 * runtime→app conforme M014, héritages INHERIT TRUE vers rôles à risque.
 * @param {any[]} membershipRows
 * @param {{ ownerPresent: boolean, runtimePresent: boolean, appPresent: boolean }} presence
 * @returns {Array<ReturnType<typeof finding>>}
 */
export function interpretFocusMemberships(membershipRows, presence) {
  /** @type {Array<ReturnType<typeof finding>>} */
  const out = []
  const rows = Array.isArray(membershipRows) ? membershipRows : []

  const ownerAsRole = rows.filter(
    (r) => String(r.role ?? '') === EXPECTED_OWNER_ROLE,
  )
  out.push(interpretOwnerMembership(ownerAsRole, presence.ownerPresent))

  if (!presence.runtimePresent || !presence.appPresent) {
    if (!presence.runtimePresent) {
      out.push(
        finding(
          'ABSENT',
          'm014.membership.expiry_runtime',
          'rôle expiry_runtime absent — membership N/A',
        ),
      )
    }
    if (!presence.appPresent) {
      out.push(
        finding(
          'ABSENT',
          'm014.membership.expiry_app',
          'rôle expiry_app absent — membership N/A',
        ),
      )
    }
  }

  const forbiddenPairs = rows.filter((r) => {
    const member = String(r.member ?? '')
    const role = String(r.role ?? '')
    const touchOwner =
      member === EXPECTED_OWNER_ROLE || role === EXPECTED_OWNER_ROLE
    const touchPeer =
      member === 'expiry_runtime' ||
      member === 'expiry_app' ||
      role === 'expiry_runtime' ||
      role === 'expiry_app'
    return touchOwner && touchPeer
  })
  if (forbiddenPairs.length > 0) {
    out.push(
      finding(
        'INATTENDU',
        'm027.membership.forbidden_owner_peer',
        forbiddenPairs
          .map(
            (r) =>
              `${r.member}∈${r.role}(inherit=${r.inherit_option},set=${r.set_option})`,
          )
          .join(' | '),
      ),
    )
  } else if (presence.ownerPresent && presence.runtimePresent && presence.appPresent) {
    out.push(
      finding(
        'OK',
        'm027.membership.forbidden_owner_peer',
        'aucune membership owner↔runtime/app',
      ),
    )
  }

  if (presence.runtimePresent && presence.appPresent) {
    const runtimeApp = rows.filter(
      (r) =>
        String(r.member ?? '') === 'expiry_runtime' &&
        String(r.role ?? '') === 'expiry_app',
    )
    if (runtimeApp.length === 0) {
      out.push(
        finding(
          'INATTENDU',
          'm014.membership.runtime_in_app',
          'membership expiry_runtime ∈ expiry_app absente (attendu INHERIT FALSE SET TRUE)',
        ),
      )
    } else {
      const ok = runtimeApp.every((r) => isRuntimeAppMembership(r))
      out.push(
        finding(
          ok ? 'OK' : 'INATTENDU',
          'm014.membership.runtime_in_app',
          runtimeApp
            .map(
              (r) =>
                `inherit=${r.inherit_option} set=${r.set_option} admin=${r.admin_option} grantor=${r.grantor}`,
            )
            .join(' | '),
        ),
      )
    }
  }

  // Héritage dangereux : runtime/app membre d’un rôle avec INHERIT TRUE
  // (hors contrat M014 INHERIT FALSE sur app).
  const riskyInherit = rows.filter((r) => {
    const member = String(r.member ?? '')
    if (member !== 'expiry_runtime' && member !== 'expiry_app') return false
    return r.inherit_option === true
  })
  out.push(
    finding(
      riskyInherit.length === 0 ? 'OK' : 'INATTENDU',
      'm014.membership.inherit_risk',
      riskyInherit.length === 0
        ? 'aucun INHERIT TRUE pour runtime/app'
        : riskyInherit
            .map((r) => `${r.member}∈${r.role} inherit=true`)
            .join(' | '),
    ),
  )

  return out
}

/**
 * Interprète ACL EXECUTE directes (grantees + grantable).
 * @param {string} identity
 * @param {any[]} aclRows rows for this identity
 * @param {boolean} fnPresent
 */
export function interpretFunctionAcl(identity, aclRows, fnPresent) {
  const short = identity.replace(/\(.*\)$/, '')
  if (!fnPresent) {
    return finding(
      'ABSENT',
      `m028.execute_acl.${short}`,
      'fonction absente — ACL N/A',
    )
  }
  const rows = Array.isArray(aclRows) ? aclRows : []
  const grantees = rows.map((r) => String(r.grantee ?? ''))
  const hasPublic = grantees.includes('PUBLIC')
  const hasRuntime = grantees.includes('expiry_runtime')
  const hasApp = grantees.includes('expiry_app')
  const unexpected = [
    ...new Set(
      grantees.filter(
        (g) => g && !ALLOWED_FUNCTION_EXECUTE_GRANTEES.includes(g),
      ),
    ),
  ]
  const grantableUnexpected = rows
    .filter((r) => r.grantable === true)
    .map((r) => String(r.grantee ?? ''))
    .sort()
  const ok =
    hasRuntime &&
    !hasPublic &&
    !hasApp &&
    unexpected.length === 0 &&
    grantableUnexpected.length === 0
  return finding(
    ok ? 'OK' : 'INATTENDU',
    `m028.execute_acl.${short}`,
    `grantees=[${[...new Set(grantees)].sort().join(',')}]` +
      (unexpected.length ? ` unexpected=[${unexpected.join(',')}]` : '') +
      (grantableUnexpected.length
        ? ` grantable_unexpected=[${grantableUnexpected.join(',')}]`
        : ''),
  )
}

/**
 * EXECUTE effectif runtime/app (has_function_privilege).
 * @param {string} identity
 * @param {Map<string, boolean|null>} byRole
 * @param {boolean} fnPresent
 */
export function interpretFunctionEffective(identity, byRole, fnPresent) {
  const short = identity.replace(/\(.*\)$/, '')
  if (!fnPresent) {
    return finding(
      'ABSENT',
      `m028.execute_effective.${short}`,
      'fonction absente — effectif N/A',
    )
  }
  const runtime = byRole.get('expiry_runtime')
  const app = byRole.get('expiry_app')
  if (runtime == null || app == null) {
    return finding(
      'ABSENT',
      `m028.execute_effective.${short}`,
      `effectif incomplet runtime=${runtime} app=${app}`,
    )
  }
  const ok = runtime === true && app === false
  return finding(
    ok ? 'OK' : 'INATTENDU',
    `m028.execute_effective.${short}`,
    `expiry_runtime=${runtime} expiry_app=${app}`,
  )
}

/**
 * ACL nspacl du schema public + source USAGE pour expiry_runtime.
 * Ne déduit jamais USAGE depuis membership ni pg_default_acl.
 * Ne attribue jamais USAGE à PUBLIC sans ligne nspacl explicite.
 *
 * @param {any[]} nspaclRows
 * @param {Map<string, { usage?: boolean|null, create_priv?: boolean|null }>} effectiveByRole
 * @returns {Array<ReturnType<typeof finding>>}
 */
export function interpretSchemaNspacl(nspaclRows, effectiveByRole) {
  const rows = Array.isArray(nspaclRows) ? nspaclRows : []
  const privilegeRows = rows.filter(
    (r) => r.grantee != null && r.privilege != null && String(r.privilege) !== '',
  )
  const aclIsNull =
    rows.length === 0 ||
    (privilegeRows.length === 0 && rows.every((r) => r.acl_is_null === true))

  const entries = privilegeRows
    .map((r) => {
      const priv = String(r.privilege)
      const grantable = r.grantable === true ? '*' : ''
      const grantor =
        r.grantor != null && String(r.grantor) !== ''
          ? String(r.grantor)
          : '#unresolved'
      return `${r.grantee}:${priv}${grantable}@${grantor}`
    })
    .sort()

  /** @type {Array<ReturnType<typeof finding>>} */
  const out = [
    finding(
      'OK',
      'acl.schema.nspacl.public',
      aclIsNull
        ? 'nspacl=NULL (aucune entrée explicite — ne pas inférer PUBLIC)'
        : `entries=[${entries.join(',')}]`,
    ),
  ]

  const eff = effectiveByRole?.get?.('expiry_runtime')
  const effectiveUsage =
    eff == null || eff.usage == null ? null : Boolean(eff.usage)

  const isUsage = (r) => String(r.privilege).toUpperCase() === 'USAGE'
  const hasDirect = privilegeRows.some(
    (r) => String(r.grantee) === 'expiry_runtime' && isUsage(r),
  )
  const hasPublic = privilegeRows.some(
    (r) => String(r.grantee) === 'PUBLIC' && isUsage(r),
  )

  /** @type {string} */
  let source
  if (effectiveUsage === false) {
    source = 'absent_effectif'
  } else if (hasDirect && hasPublic) {
    source = 'via_PUBLIC+direct'
  } else if (hasDirect) {
    source = 'direct'
  } else if (hasPublic) {
    source = 'via_PUBLIC'
  } else if (effectiveUsage === true) {
    source = 'none_in_nspacl'
  } else if (effectiveUsage == null) {
    source = 'role_absent'
  } else {
    source = 'absent_effectif'
  }

  out.push(
    finding(
      'OK',
      'acl.schema.usage_source.expiry_runtime',
      `source=${source} nspacl_null=${aclIsNull} direct=${hasDirect} public_usage=${hasPublic} effective_usage=${effectiveUsage}`,
    ),
  )

  return out
}

/**
 * pg_default_acl sur public — informatif uniquement.
 * N’explique ni USAGE schéma ni ACL des objets déjà créés.
 *
 * @param {any[]} defaultAclRows
 * @returns {ReturnType<typeof finding>}
 */
export function interpretDefaultAclPublic(defaultAclRows) {
  const rows = Array.isArray(defaultAclRows) ? defaultAclRows : []
  if (rows.length === 0) {
    return finding(
      'OK',
      'info.default_acl.public',
      'aucun pg_default_acl sur public (informatif ; ≠ nspacl / ≠ ACL objets existants)',
    )
  }
  const entries = rows
    .map((r) => {
      const grantable = r.grantable === true ? '*' : ''
      return `${r.role_name}|${r.objtype}|${r.grantee}:${r.privilege}${grantable}`
    })
    .sort()
  return finding(
    'OK',
    'info.default_acl.public',
    `entries=[${entries.join(',')}] (informatif ; ≠ nspacl / ≠ ACL objets existants)`,
  )
}

/**
 * Propriétaires réels des tables M026.
 * @param {any[]} ownerRows
 * @returns {Array<ReturnType<typeof finding>>}
 */
export function interpretM026TableOwners(ownerRows) {
  const byTable = new Map(
    (Array.isArray(ownerRows) ? ownerRows : []).map((r) => [
      String(r.table_name),
      r,
    ]),
  )
  /** @type {Array<ReturnType<typeof finding>>} */
  const out = []
  for (const table of M026_TABLES) {
    const row = byTable.get(table)
    if (!row || row.present !== true) {
      out.push(
        finding(
          'ABSENT',
          `m026.owner.${table}`,
          'table absente — owner N/A',
        ),
      )
      continue
    }
    out.push(
      finding(
        'OK',
        `m026.owner.${table}`,
        `owner=${row.owner ?? '<null>'} schema=${row.schema_name ?? '<null>'}`,
      ),
    )
  }
  return out
}

/**
 * Interprète les résultats bruts de l’audit.
 * @param {any[]} catalogResults
 * @param {{ hostname: string, database: string }} target
 * @param {Array<{ table_name?: unknown, row_count?: unknown }>} [countRows]
 */
export function interpretAuditResults(catalogResults, target, countRows = []) {
  /** @type {Array<ReturnType<typeof finding>>} */
  const findings = []

  if (
    !Array.isArray(catalogResults) ||
    catalogResults.length < CATALOG_RESULT_COUNT
  ) {
    findings.push(
      finding(
        'ERREUR',
        'transaction',
        `Résultats catalogue incomplets (attendu ${CATALOG_RESULT_COUNT}, reçu ${Array.isArray(catalogResults) ? catalogResults.length : 0})`,
      ),
    )
    return findings
  }

  const identity = firstRow(catalogResults[0])
  if (!identity) {
    findings.push(finding('ERREUR', 'identity', 'Identité session introuvable'))
    return findings
  }

  // Échec dur si rôle session inattendu (également appliqué dans run*).
  assertConnectedOwnerRole(identity)

  const sessionUser = String(identity.session_user ?? '')
  const currentUser = String(identity.current_user ?? '')
  const database = String(identity.database ?? '')
  const txnRo = String(identity.transaction_read_only ?? '')

  findings.push(
    finding(
      database === target.database ? 'OK' : 'INATTENDU',
      'identity.database',
      `current_database=${database} (attendu ${target.database})`,
    ),
  )
  findings.push(
    finding(
      'OK',
      'identity.host',
      `host=${target.hostname} (contrôlé avant connexion)`,
    ),
  )
  findings.push(
    finding(
      'OK',
      'identity.session_user',
      `session_user=${sessionUser} (attendu ${EXPECTED_SESSION_USER})`,
    ),
  )
  findings.push(
    finding(
      'OK',
      'identity.current_user',
      `current_user=${currentUser} (attendu ${EXPECTED_SESSION_USER})`,
    ),
  )
  findings.push(
    finding(
      txnRo === 'on' ? 'OK' : 'INATTENDU',
      'identity.transaction_read_only',
      `transaction_read_only=${txnRo || '<vide>'} (attendu on)`,
    ),
  )

  // Tables
  const tablePresence = new Map(
    rowsOf(catalogResults[1]).map((r) => [
      String(r.table_name),
      Boolean(r.present),
    ]),
  )
  for (const table of M026_TABLES) {
    const present = tablePresence.get(table) === true
    findings.push(
      finding(
        present ? 'OK' : 'ABSENT',
        `m026.table.${table}`,
        present ? 'table présente' : 'table absente',
      ),
    )
  }

  // Counts (passage 2) — absentes → ABSENT sans erreur SQL
  const countByTable = new Map(
    (countRows ?? []).map((r) => [String(r.table_name), r.row_count]),
  )
  for (const table of M026_TABLES) {
    if (tablePresence.get(table) !== true) {
      findings.push(
        finding(
          'ABSENT',
          `m026.count.${table}`,
          'compteur indisponible (table absente)',
        ),
      )
      continue
    }
    if (!countByTable.has(table)) {
      findings.push(
        finding(
          'ERREUR',
          `m026.count.${table}`,
          'table présente mais compteur manquant',
        ),
      )
      continue
    }
    findings.push(
      finding('OK', `m026.count.${table}`, `rows=${countByTable.get(table)}`),
    )
  }

  // Roles
  const roles = new Map(
    rowsOf(catalogResults[2]).map((r) => [String(r.rolname), r]),
  )

  const owner = roles.get('expiry_laboratoires_owner')
  const ownerPresent = Boolean(owner && owner.rolcanlogin != null)
  if (!ownerPresent) {
    findings.push(
      finding('ABSENT', 'm027.role.expiry_laboratoires_owner', 'rôle absent'),
    )
  } else {
    const attrsOk =
      owner.rolcanlogin === false &&
      owner.rolinherit === false &&
      owner.rolsuper === false &&
      owner.rolbypassrls === false &&
      owner.rolcreatedb === false &&
      owner.rolcreaterole === false
    findings.push(
      finding(
        attrsOk ? 'OK' : 'INATTENDU',
        'm027.role.expiry_laboratoires_owner',
        `login=${owner.rolcanlogin} inherit=${owner.rolinherit} super=${owner.rolsuper} bypassrls=${owner.rolbypassrls} createdb=${owner.rolcreatedb} createrole=${owner.rolcreaterole}`,
      ),
    )
  }

  const runtimePresent = Boolean(
    roles.get('expiry_runtime') && roles.get('expiry_runtime').rolcanlogin != null,
  )
  const appPresent = Boolean(
    roles.get('expiry_app') && roles.get('expiry_app').rolcanlogin != null,
  )

  for (const roleName of ['expiry_runtime', 'expiry_app']) {
    const role = roles.get(roleName)
    if (!role || role.rolcanlogin == null) {
      findings.push(finding('ABSENT', `m014.role.${roleName}`, 'rôle absent'))
    } else {
      findings.push(
        finding(
          'OK',
          `m014.role.${roleName}`,
          `présent (login=${role.rolcanlogin} inherit=${role.rolinherit})`,
        ),
      )
    }
  }

  findings.push(
    ...interpretFocusMemberships(rowsOf(catalogResults[3]), {
      ownerPresent,
      runtimePresent,
      appPresent,
    }),
  )

  // Functions metadata
  const fnMeta = new Map(
    rowsOf(catalogResults[4]).map((r) => [String(r.identity), r]),
  )
  const expectedVol = new Map(
    M028_FUNCTIONS.map((f) => [f.identity, f.expectedVolatility]),
  )

  for (const fn of M028_FUNCTIONS) {
    const row = fnMeta.get(fn.identity)
    if (!row || row.present !== true) {
      findings.push(
        finding('ABSENT', `m028.function.${fn.name}`, 'fonction absente'),
      )
      continue
    }

    const ownerName = String(row.owner ?? '')
    const isDefiner = row.security_definer === true
    const config = Array.isArray(row.proconfig) ? row.proconfig.map(String) : []
    const searchPathOk = config.some(
      (c) => /^search_path\s*=\s*pg_catalog$/i.test(c.trim()),
    )
    const vol = String(row.provolatile ?? '')
    const volExpected = expectedVol.get(fn.identity)
    const volOk = volExpected == null || vol === volExpected

    let status = /** @type {AuditStatus} */ ('OK')
    const parts = [
      `owner=${ownerName}`,
      `security_definer=${isDefiner}`,
      `search_path=${searchPathOk ? 'pg_catalog' : config.join(',') || '<unset>'}`,
      `volatility=${vol}`,
    ]
    if (
      ownerName !== 'expiry_laboratoires_owner' ||
      !isDefiner ||
      !searchPathOk ||
      !volOk
    ) {
      status = 'INATTENDU'
    }
    findings.push(finding(status, `m028.function.${fn.name}`, parts.join(' ')))
  }

  // EXECUTE ACL directes (tous grantees + grantable)
  /** @type {Map<string, any[]>} */
  const fnAclByIdentity = new Map()
  for (const row of rowsOf(catalogResults[5])) {
    const id = String(row.identity)
    if (!fnAclByIdentity.has(id)) fnAclByIdentity.set(id, [])
    fnAclByIdentity.get(id)?.push(row)
  }
  for (const fn of M028_FUNCTIONS) {
    const present = fnMeta.get(fn.identity)?.present === true
    findings.push(
      interpretFunctionAcl(
        fn.identity,
        fnAclByIdentity.get(fn.identity) ?? [],
        present,
      ),
    )
  }

  // EXECUTE effectif runtime / app
  /** @type {Map<string, Map<string, boolean|null>>} */
  const fnEffByIdentity = new Map()
  for (const row of rowsOf(catalogResults[6])) {
    const id = String(row.identity)
    if (!fnEffByIdentity.has(id)) fnEffByIdentity.set(id, new Map())
    fnEffByIdentity
      .get(id)
      ?.set(
        String(row.role_name),
        row.effective == null ? null : Boolean(row.effective),
      )
  }
  for (const fn of M028_FUNCTIONS) {
    const present = fnMeta.get(fn.identity)?.present === true
    findings.push(
      interpretFunctionEffective(
        fn.identity,
        fnEffByIdentity.get(fn.identity) ?? new Map(),
        present,
      ),
    )
  }

  // Table privileges DIRECTS (aclexplode + is_grantable)
  /** @type {Map<string, Map<string, { allowed: boolean, grantable: boolean }>>} */
  const privMap = new Map()
  for (const row of rowsOf(catalogResults[7])) {
    const roleName = String(row.role_name ?? '')
    const key = `${row.table_name}|${roleName}`
    if (!privMap.has(key)) privMap.set(key, new Map())
    if (row.allowed == null) continue
    privMap.get(key)?.set(String(row.privilege), {
      allowed: Boolean(row.allowed),
      grantable: row.grantable === true,
    })
  }

  const deniedAll = [...TABLE_PRIVILEGES_CHECKED]
  const ownerDeniedExtra = TABLE_PRIVILEGES_CHECKED.filter(
    (p) => p !== 'SELECT' && p !== 'INSERT',
  )

  /**
   * ACL directe uniquement (pas l’effectif hérité).
   * @param {string} table
   * @param {string} role
   * @param {string[]} expectedYes
   * @param {string[]} expectedNo
   */
  const summarizeDirectPrivs = (table, role, expectedYes, expectedNo) => {
    const key = `${table}|${role}`
    const present = tablePresence.get(table) === true
    if (role === 'expiry_laboratoires_owner' && !ownerPresent) {
      findings.push(
        finding(
          'ABSENT',
          `acl.direct.${role}.${table}`,
          'NON APPLICABLE — rôle M027 absent',
        ),
      )
      return
    }
    if (!present) {
      findings.push(
        finding(
          'ABSENT',
          `acl.direct.${role}.${table}`,
          'table absente — privileges N/A',
        ),
      )
      return
    }
    const map = privMap.get(key) ?? new Map()
    const yesOk = expectedYes.every((p) => {
      const entry = map.get(p)
      return entry?.allowed === true && entry?.grantable !== true
    })
    const noOk = expectedNo.every((p) => map.get(p)?.allowed !== true)
    const unexpectedGrantOption = [...map.entries()]
      .filter(([, v]) => v.allowed === true && v.grantable === true)
      .map(([p]) => p)
      .sort()
    const grantOptionOk = unexpectedGrantOption.length === 0
    const granted = [...map.entries()]
      .filter(([, v]) => v.allowed)
      .map(([p, v]) => (v.grantable ? `${p}*` : p))
      .sort()
    findings.push(
      finding(
        yesOk && noOk && grantOptionOk ? 'OK' : 'INATTENDU',
        `acl.direct.${role}.${table}`,
        `granted=[${granted.join(',')}]` +
          (unexpectedGrantOption.length
            ? ` grantable_unexpected=[${unexpectedGrantOption.join(',')}]`
            : ''),
      ),
    )
  }

  for (const table of M026_OWNER_WRITE_TABLES) {
    summarizeDirectPrivs(
      table,
      'expiry_laboratoires_owner',
      ['SELECT', 'INSERT'],
      ownerDeniedExtra,
    )
  }
  for (const table of [
    'laboratoires_medicaments',
    'laboratoires_parapharma',
  ]) {
    summarizeDirectPrivs(table, 'expiry_laboratoires_owner', [], deniedAll)
  }
  for (const table of M026_TABLES) {
    summarizeDirectPrivs(table, 'expiry_runtime', [], deniedAll)
    summarizeDirectPrivs(table, 'expiry_app', [], deniedAll)
    summarizeDirectPrivs(table, 'PUBLIC', [], deniedAll)
  }

  // Table privileges EFFECTIFS (has_table_privilege — héritage inclus)
  /** @type {Map<string, Map<string, { effective: boolean|null, maintainNa: boolean }>>} */
  const effMap = new Map()
  for (const row of rowsOf(catalogResults[8])) {
    const key = `${row.table_name}|${row.role_name}`
    if (!effMap.has(key)) effMap.set(key, new Map())
    effMap.get(key)?.set(String(row.privilege), {
      effective: row.effective == null ? null : Boolean(row.effective),
      maintainNa: row.maintain_na === true,
    })
  }

  /**
   * @param {string} table
   * @param {string} role
   * @param {string[]} expectedYes
   * @param {string[]} expectedNo
   */
  const summarizeEffectivePrivs = (table, role, expectedYes, expectedNo) => {
    const present = tablePresence.get(table) === true
    if (role === 'expiry_laboratoires_owner' && !ownerPresent) {
      findings.push(
        finding(
          'ABSENT',
          `acl.effective.${role}.${table}`,
          'NON APPLICABLE — rôle M027 absent',
        ),
      )
      return
    }
    if (!present) {
      findings.push(
        finding(
          'ABSENT',
          `acl.effective.${role}.${table}`,
          'table absente — effectif N/A',
        ),
      )
      return
    }
    const map = effMap.get(`${table}|${role}`) ?? new Map()
    const directMap = privMap.get(`${table}|${role}`) ?? new Map()

    const yesOk = expectedYes.every((p) => map.get(p)?.effective === true)
    const noOk = expectedNo.every((p) => {
      const entry = map.get(p)
      if (entry?.maintainNa) return true
      return entry?.effective !== true
    })

    const inheritedUnexpected = expectedNo.filter((p) => {
      const eff = map.get(p)?.effective === true
      const direct = directMap.get(p)?.allowed === true
      return eff && !direct
    })

    const effectiveGranted = [...map.entries()]
      .filter(([, v]) => v.effective === true)
      .map(([p]) => p)
      .sort()
    const directGranted = [...directMap.entries()]
      .filter(([, v]) => v.allowed)
      .map(([p]) => p)
      .sort()

    findings.push(
      finding(
        yesOk && noOk ? 'OK' : 'INATTENDU',
        `acl.effective.${role}.${table}`,
        `effective=[${effectiveGranted.join(',')}] direct=[${directGranted.join(',')}]` +
          (inheritedUnexpected.length
            ? ` inherited_unexpected=[${inheritedUnexpected.join(',')}]`
            : ''),
      ),
    )
  }

  for (const table of M026_OWNER_WRITE_TABLES) {
    summarizeEffectivePrivs(
      table,
      'expiry_laboratoires_owner',
      ['SELECT', 'INSERT'],
      ownerDeniedExtra,
    )
  }
  for (const table of [
    'laboratoires_medicaments',
    'laboratoires_parapharma',
  ]) {
    summarizeEffectivePrivs(table, 'expiry_laboratoires_owner', [], deniedAll)
  }
  for (const table of M026_TABLES) {
    summarizeEffectivePrivs(table, 'expiry_runtime', [], deniedAll)
    summarizeEffectivePrivs(table, 'expiry_app', [], deniedAll)
  }

  // Schema privileges — USAGE et CREATE effectifs (query 9)
  const schemaByRole = new Map(
    rowsOf(catalogResults[9]).map((r) => [String(r.rolname), r]),
  )
  for (const [rolname, expected] of Object.entries(EXPECTED_SCHEMA_PRIVILEGES)) {
    if (rolname === 'expiry_laboratoires_owner' && !ownerPresent) {
      findings.push(
        finding(
          'ABSENT',
          `acl.schema.${rolname}`,
          'NON APPLICABLE — rôle M027 absent',
        ),
      )
      continue
    }
    const row = schemaByRole.get(rolname)
    if (!row || row.usage == null || row.create_priv == null) {
      findings.push(
        finding(
          row == null || row.usage == null ? 'ABSENT' : 'INATTENDU',
          `acl.schema.${rolname}`,
          row == null
            ? 'rôle absent — USAGE/CREATE N/A'
            : `USAGE=${row.usage} CREATE=${row.create_priv} (les deux valeurs sont obligatoires)`,
        ),
      )
      continue
    }
    const usageOk = row.usage === expected.usage
    const createOk = row.create_priv === expected.create
    findings.push(
      finding(
        usageOk && createOk ? 'OK' : 'INATTENDU',
        `acl.schema.${rolname}`,
        `USAGE=${row.usage} (attendu ${expected.usage}) CREATE=${row.create_priv} (attendu ${expected.create})`,
      ),
    )
  }

  // 10 — nspacl public (origine USAGE) ; 11 — default ACL info ; 12 — owners M026
  const effectiveSchemaMap = new Map(
    [...schemaByRole.entries()].map(([rolname, row]) => [
      rolname,
      { usage: row.usage, create_priv: row.create_priv },
    ]),
  )
  findings.push(
    ...interpretSchemaNspacl(rowsOf(catalogResults[10]), effectiveSchemaMap),
  )
  findings.push(interpretDefaultAclPublic(rowsOf(catalogResults[11])))
  findings.push(...interpretM026TableOwners(rowsOf(catalogResults[12])))

  return findings
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

/**
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   createClient?: (databaseUrl: string) => {
 *     query: Function,
 *     transaction: Function,
 *   },
 *   log?: (...args: unknown[]) => void,
 * }} [options]
 */
export async function runLaboratoiresProductionAudit(options = {}) {
  const env = options.env ?? process.env
  const log = options.log ?? console.log

  const databaseUrl = requireDatabaseUrlProduction(env)
  const target = parseDatabaseTarget(databaseUrl)
  assertAllowedProductionTarget(target)

  log('🔍 Audit lecture seule M026/M027/M028 — Production')
  log(`   Cible : host=${target.hostname} database=${target.database}`)
  log(`   User URL attendu : ${EXPECTED_SESSION_USER}`)
  log('   Mode : transaction Neon HTTP READ ONLY (aucune écriture)')

  const createClient =
    options.createClient ??
    ((url) => neon(withUtf8ClientEncoding(url)))
  const sql = createClient(databaseUrl)

  let catalogResults
  try {
    catalogResults = await sql.transaction(
      buildAuditCatalogQueries(sql),
      AUDIT_TRANSACTION_OPTIONS,
    )
  } catch (err) {
    throw new CliSafeError(
      'Audit échoué — transaction catalogue lecture seule interrompue (Neon HTTP)',
      {
        code: 'AUDIT_TRANSACTION_FAILED',
        step: 'audit',
        cause: err,
      },
    )
  }

  const identity = firstRow(catalogResults?.[0])
  assertConnectedOwnerRole(identity)

  const presentTables = rowsOf(catalogResults[1])
    .filter((r) => r.present === true)
    .map((r) => String(r.table_name))

  /** @type {Array<{ table_name?: unknown, row_count?: unknown }>} */
  let countRows = []
  if (presentTables.length > 0) {
    try {
      const countResults = await sql.transaction(
        buildCountQueries(sql, presentTables),
        AUDIT_TRANSACTION_OPTIONS,
      )
      countRows = (Array.isArray(countResults) ? countResults : []).flatMap(
        (part) => rowsOf(part),
      )
    } catch (err) {
      throw new CliSafeError(
        'Audit échoué — transaction compteurs lecture seule interrompue (Neon HTTP)',
        {
          code: 'AUDIT_COUNT_TRANSACTION_FAILED',
          step: 'audit',
          cause: err,
        },
      )
    }
  }

  const findings = interpretAuditResults(
    catalogResults,
    {
      hostname: target.hostname,
      database: target.database,
    },
    countRows,
  )
  formatAuditReport(findings, log)

  return {
    ok: computeAuditOk(findings),
    target: { hostname: target.hostname, database: target.database },
    findings,
    summary: summarizeFindings(findings),
  }
}

function loadEnvFiles() {
  // Charge éventuellement DATABASE_URL_PRODUCTION depuis les fichiers locaux.
  // Ne lit jamais DATABASE_URL / CLONE / VITE_* pour la connexion.
  dotenv.config({ path: '.env.local' })
  dotenv.config({ path: '.env' })
}

async function main() {
  loadEnvFiles()
  try {
    await runLaboratoiresProductionAudit()
  } catch (err) {
    logCliFailure(err, { script: SCRIPT, step: 'main' })
    process.exit(1)
  }
}

const isMain =
  process.argv[1] != null &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href

if (isMain) {
  main()
}
