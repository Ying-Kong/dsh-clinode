/**
 * Remember the tab strip across restarts.
 *
 * What is stored is deliberately tiny: a session id per tab and which tab was
 * focused. The transcript itself already lives in DSH's session log — copying
 * messages here would create a second, stale truth. On boot the ids are adopted
 * and the visible history is replayed from the log.
 *
 * The file lives under `$DSH_HOME/clinode/`, next to the state of the other
 * plugins, and every failure is non-fatal: a corrupt file must cost you a fresh
 * tab, never a failed launch.
 *
 * @module dsh-clinode/dsh/session-state
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

/** Format version; a bump means the reader must ignore older files. */
const VERSION = 1

/**
 * Where the tab strip is remembered.
 * @returns {string} absolute path.
 */
export function statePath() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'clinode', 'tabs.json')
}

/**
 * Read the remembered tabs.
 * @param {string} [path] - override for tests.
 * @returns {Promise<{active: number, tabs: {sessionId?: string}[]}|null>} state or null.
 */
export async function loadState(path = statePath()) {
  try {
    const raw = await readFile(path, 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed?.v !== VERSION || !Array.isArray(parsed.tabs)) return null
    return {
      active: Number.isInteger(parsed.active) ? parsed.active : 0,
      tabs: parsed.tabs.filter((tab) => tab !== null && typeof tab === 'object'),
    }
  } catch {
    // Missing, unreadable or malformed: start clean.
    return null
  }
}

/**
 * Write the tab strip atomically.
 * @param {object} state - {active, tabs}.
 * @param {string} [path] - override for tests.
 * @returns {Promise<void>} resolves once the rename is committed.
 */
export async function saveState(state, path = statePath()) {
  const payload = JSON.stringify({ v: VERSION, active: state.active ?? 0, tabs: state.tabs ?? [] }, null, 2)
  const temporary = `${path}.${String(process.pid)}.tmp`
  await mkdir(dirname(path), { recursive: true })
  await writeFile(temporary, payload, 'utf8')
  await rename(temporary, path)
}

/**
 * Extract the text of one session message event.
 * @param {object} event - a durable session event.
 * @returns {string} joined text blocks ('' when the event carries none).
 */
export function textOfEvent(event) {
  // A user message carries its content at data.content; an assistant message
  // nests it under data.message. Both shapes appear in the same log.
  const content = event?.data?.message?.content ?? event?.data?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
}

/**
 * Read a session's durable events.
 *
 * The raw log is the only complete record; a transcript built from it must be
 * able to see tool calls, results and turn boundaries, not just message text.
 * @param {object} query - `ctx.get('sessionQuery')`.
 * @param {string} sessionId - logical session id.
 * @returns {Promise<object[]>} the events, oldest first (empty when unreadable).
 */
export async function readSessionEvents(query, sessionId) {
  const record = await query.readSession(sessionId)
  return Array.isArray(record?.events) ? record.events : []
}

/**
 * Rebuild the visible transcript of one session from its log.
 * @param {object} query - `ctx.get('sessionQuery')`.
 * @param {string} sessionId - logical session id.
 * @param {number} [limit] - how many recent turns to show.
 * @returns {Promise<{role: string, text: string}[]>} entries, oldest first.
 */
export async function replayTranscript(query, sessionId, limit = 30) {
  const record = await query.readSession(sessionId)
  const entries = []
  for (const event of record.events ?? []) {
    const role = event?.type === 'user/message' ? 'user' : event?.type === 'assistant/message' ? 'assistant' : null
    if (role === null) continue
    const text = textOfEvent(event)
    if (text === '') continue
    // The host injects a runtime-context user message every turn; replaying it
    // would put the machine's own preamble in the transcript.
    if (role === 'user' && text.startsWith('Current runtime context.')) continue
    entries.push({ role, text })
  }
  return entries.slice(-limit)
}
