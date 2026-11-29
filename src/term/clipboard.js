/**
 * Clipboard without a clipboard: OSC 52.
 *
 * A terminal has no clipboard API, but it can relay one: `ESC ] 52 ; c ; <b64>
 * BEL` asks the terminal emulator to put the payload on the *local* clipboard.
 * Over SSH that is the only way to copy without X11 forwarding, and inside tmux
 * it works as long as the terminal passes the sequence through.
 *
 * Three rules this module keeps:
 *
 * - the payload is base64 of UTF-8, and it is cut on a character boundary;
 * - oversized payloads are truncated and reported, never silently dropped;
 * - an empty entry produces no sequence at all, so `y` on a blank row cannot
 *   clear the user's clipboard by accident.
 *
 * @module dsh-clinode/term/clipboard
 */

import { cutUtf8, utf8Bytes } from './bytes.js'

/** Marker that introduces an OSC 52 clipboard set for the `c` selection. */
export const OSC52_PREFIX = '\u001b]52;c;'
/** Terminator. BEL is the most portable of the two accepted forms. */
export const OSC52_SUFFIX = '\u0007'

/** Default cap: generous for a code block, far below anything a terminal drops. */
export const CLIPBOARD_LIMIT = 100 * 1024

/**
 * Build the escape sequence for one piece of text.
 * @param {string} text - what to copy.
 * @param {object} [options] - {limit} in bytes.
 * @returns {{sequence: string, text: string, bytes: number, truncated: boolean}}
 *   `sequence` is '' when there is nothing to copy.
 */
export function clipboardSequence(text, { limit = CLIPBOARD_LIMIT } = {}) {
  const source = String(text ?? '')
  if (source === '') return { sequence: '', text: '', bytes: 0, truncated: false }
  const kept = cutUtf8(source, limit)
  if (kept === '') return { sequence: '', text: '', bytes: 0, truncated: true }
  const bytes = utf8Bytes(kept)
  return {
    sequence: `${OSC52_PREFIX}${Buffer.from(kept, 'utf8').toString('base64')}${OSC52_SUFFIX}`,
    text: kept,
    bytes,
    truncated: kept !== source,
  }
}

/**
 * What `y` copies for one chat entry.
 *
 * Assistant text is kept as the model wrote it — raw markdown with its fences —
 * because that is what the user pastes into an editor. A tool block copies its
 * full detail (arguments plus complete output) rather than the folded summary.
 * @param {object} entry - a chat entry ({role, text, detail}).
 * @returns {{role: string, text: string}|null} the source, or null when empty.
 */
export function yankSource(entry) {
  if (entry === null || entry === undefined || typeof entry !== 'object') return null
  const role = String(entry.role ?? '')
  const detail = typeof entry.detail === 'string' ? entry.detail : ''
  const text = typeof entry.text === 'string' ? entry.text : ''
  if (role === 'tool' && detail !== '') return { role, text: detail }
  if (text === '') return null
  return { role, text }
}

/**
 * Human label for the confirmation line.
 * @param {string} role - chat role.
 * @returns {string} a short Chinese label.
 */
export function yankLabel(role) {
  switch (String(role ?? '')) {
    case 'user': return '你的消息'
    case 'assistant': return '助手回答'
    case 'tool': return '工具块'
    case 'reasoning': return '推理片段'
    default: return '系统消息'
  }
}
