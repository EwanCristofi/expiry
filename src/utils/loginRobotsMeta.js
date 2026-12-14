/** Contenu robots réservé à la page `/login`. */
export const LOGIN_ROBOTS_CONTENT = 'noindex, follow'

/** Marqueur pour retirer uniquement la meta posée par cette page. */
export const LOGIN_ROBOTS_META_MARKER = 'data-expiry-login-robots'

/**
 * Pose `<meta name="robots" content="noindex, follow">` sur le document.
 * Ne touche pas aux autres metas robots éventuelles.
 *
 * @param {Pick<Document, 'head' | 'createElement'>} doc
 * @returns {HTMLMetaElement | null}
 */
export function applyLoginRobotsMeta(doc) {
  if (!doc?.head || typeof doc.createElement !== 'function') return null

  let meta = doc.head.querySelector(`meta[${LOGIN_ROBOTS_META_MARKER}]`)
  if (!meta) {
    meta = doc.createElement('meta')
    meta.setAttribute('name', 'robots')
    meta.setAttribute(LOGIN_ROBOTS_META_MARKER, '1')
    doc.head.appendChild(meta)
  }
  meta.setAttribute('content', LOGIN_ROBOTS_CONTENT)
  return meta
}

/**
 * Retire la meta robots posée par {@link applyLoginRobotsMeta}.
 * @param {Pick<Document, 'head'>} doc
 */
export function removeLoginRobotsMeta(doc) {
  if (!doc?.head) return
  for (const el of doc.head.querySelectorAll(`meta[${LOGIN_ROBOTS_META_MARKER}]`)) {
    el.remove()
  }
}
