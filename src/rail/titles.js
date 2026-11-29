/**
 * Session titles, folded in one batch.
 *
 * A SessionRecord's header does not carry the title: titles are `session/title`
 * events folded out of the log, so a rail built from headers alone shows raw
 * session ids. `sessionQuery.readTitleSnapshots` folds them in one cancellable
 * corpus observation — that is the cheap path, and it degrades quietly: a
 * session whose fold fails keeps its id.
 *
 * @module dsh-clinode/rail/titles
 */

/**
 * @param {object} query - the sessionQuery service.
 * @param {object[]} sessions - SessionRecords.
 * @returns {Promise<Map<string, string>>} session id → title, missing when unknown.
 */
export async function readTitlesFor(query, ids) {
  const titles = new Map()
  const wanted = (ids ?? []).filter((id) => typeof id === 'string' && id !== '')
  if (typeof query?.readTitleSnapshots !== 'function' || wanted.length === 0) return titles
  try {
    const results = await query.readTitleSnapshots(wanted)
    for (const result of results ?? []) {
      const folded = result?.status === 'fulfilled' ? result.value?.title?.title : undefined
      if (typeof folded === 'string' && folded !== '') titles.set(String(result.sessionId), folded)
    }
  } catch {
    // A title is decoration: losing it must never cost the rail its list.
  }
  return titles
}

/**
 * Ask for titles of the records that still need one.
 *
 * Folding costs ~167ms PER SESSION (it reads and decompresses that session's
 * log), so this is never called with a whole corpus: the rail asks only for the
 * rows it is about to draw.
 * @param {object} query - the sessionQuery service.
 * @param {object[]} sessions - SessionRecords.
 * @param {number} [limit] - hard cap on how many ids one call may ask for.
 * @returns {Promise<Map<string, string>>} session id → title.
 */
export async function readTitles(query, sessions, limit = Number.POSITIVE_INFINITY) {
  const ids = []
  for (const record of sessions ?? []) {
    const id = record?.header?.id
    if (typeof id === 'string' && id !== '' && record?.header?.title == null) ids.push(id)
    if (ids.length >= limit) break
  }
  return readTitlesFor(query, ids)
}

/**
 * Apply folded titles onto records without mutating them.
 * @param {object[]} sessions - SessionRecords.
 * @param {Map<string, string>} titles - from {@link readTitles}.
 * @returns {object[]} records with `header.title` filled in.
 */
export function withTitles(sessions, titles) {
  if (titles.size === 0) return sessions
  return (sessions ?? []).map((record) => {
    const id = String(record?.header?.id ?? '')
    const folded = titles.get(id)
    // A title the header already carries always wins: folded titles are a
    // fallback, never a correction.
    if (folded === undefined || record?.header?.title != null) return record
    return { ...record, header: { ...record.header, title: folded } }
  })
}
