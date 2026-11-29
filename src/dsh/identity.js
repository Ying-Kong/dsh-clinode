/**
 * What a tab's session identity is, and what is allowed to change it.
 *
 * The 1.0.x bug lived here: a failed resume fell back to creating a new session
 * and the tab strip saved that new id, so the conversation the user actually had
 * stayed on disk with nothing pointing at it. The rule now is one line —
 * **only a successful resume, a first successful send, or an explicit `:new`
 * may change the identity** — and it is enforced in one tested place.
 *
 * @module dsh-clinode/dsh/identity
 */

/**
 * The session id a tab should remember.
 * @param {{identity?: string}} tab - the tab (or a `{identity}` shape).
 * @param {string|undefined} liveId - the id of the agent currently live, if any.
 * @returns {string|undefined} the id to persist; undefined means "no tab row".
 */
export function tabSessionId(tab, liveId) {
  const identity = typeof tab?.identity === 'string' ? tab.identity : ''
  if (identity !== '') return identity
  return typeof liveId === 'string' && liveId !== '' ? liveId : undefined
}

/**
 * Apply a resume outcome to a tab without performing any I/O.
 * @param {{identity?: string, readOnly?: object|null}} tab - the tab state.
 * @param {object} input - {id, outcome, allowReadOnly}.
 * @returns {{ok: boolean, kind: string}} what the caller should do next.
 */
export function restoreOutcome(tab, { id, outcome, allowReadOnly = false }) {
  if (outcome?.mode === 'resumed') {
    tab.identity = id
    tab.readOnly = null
    return { ok: true, kind: 'resumed' }
  }
  const kind = String(outcome?.kind ?? 'other')
  // A failed resume never touches the identity: keeping it is what lets the
  // next launch try the same session again instead of a blank replacement.
  tab.readOnly = allowReadOnly ? { id, kind } : null
  return { ok: false, kind }
}

/**
 * The identity after a send: a fresh tab adopts the live session, a restored tab
 * keeps the id it was restored from.
 * @param {string|undefined} identity - current identity.
 * @param {string|undefined} liveId - the live agent's session id.
 * @returns {string|undefined} the identity to keep.
 */
export function identityAfterSend(identity, liveId) {
  if (typeof identity === 'string' && identity !== '') return identity
  return typeof liveId === 'string' && liveId !== '' ? liveId : undefined
}
