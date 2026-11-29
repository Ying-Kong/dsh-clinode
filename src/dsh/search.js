/**
 * Cross-session search results, shaped for the session picker.
 *
 * `:find` only walks the transcript in front of you. The host indexes every
 * session it can see (`sessionQuery.searchSessions`), and a terminal user's
 * reflex for "where did I see that" is a search verb, not scrolling — so the
 * hits become picker rows and `Enter` resumes the session they came from.
 *
 * @module dsh-clinode/dsh/search
 */

/** How much of a match excerpt a picker row may carry. */
const SNIPPET_LIMIT = 90

/**
 * One displayable line out of a hit.
 * @param {object} hit - a SessionSearchHit.
 * @returns {{id: string, title: string, cwd: string}} a picker item.
 */
export function pickerItemFrom(hit) {
  const header = hit?.header ?? {}
  const id = String(header.id ?? hit?.sessionId ?? '')
  const name = String(header.title ?? (id === '' ? '(untitled)' : id))
  const snippet = String(hit?.bestMatch?.snippet ?? '').replace(/\s+/gu, ' ').trim()
  return {
    id,
    title: snippet === '' ? name : `${name} — ${snippet.slice(0, SNIPPET_LIMIT)}`,
    cwd: String(header.cwd ?? ''),
  }
}

/**
 * Map a search page to picker items, dropping rows without an identity.
 * @param {object} page - SessionSearchPage from the host.
 * @returns {{id: string, title: string, cwd: string}[]} picker items.
 */
export function pickerItemsFrom(page) {
  const items = Array.isArray(page?.items) ? page.items : []
  return items.map((hit) => pickerItemFrom(hit)).filter((item) => item.id !== '')
}

/**
 * One-line summary for the transcript.
 * @param {string} text - the query as typed.
 * @param {object} page - the host's page.
 * @returns {string} the summary sentence.
 */
export function grepSummary(text, page) {
  const count = pickerItemsFrom(page).length
  if (count === 0) return `没有找到「${text}」（跨会话检索）`
  return `「${text}」命中 ${String(count)} 个会话：j/k 选择，Enter 恢复，Esc 取消`
}
