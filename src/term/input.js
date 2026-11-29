/**
 * Input decoding: keys, escape sequences, and bracketed paste.
 *
 * A terminal cannot tell a fast typist from a paste, so the paste protocol is
 * the only way to know that the `\n` in a chunk is *content* rather than the
 * Enter key. Without it, pasting a stack trace into the message box sent the
 * first line and dropped the rest — the worst kind of loss, because the box
 * looked like it had accepted everything.
 *
 * The decoder is stateful across chunks: a paste marker, its content, and its
 * terminator may each land in a different `data` event.
 *
 * @module dsh-clinode/term/input
 */
import { decodeKeys } from './keys.js'

/** Ask the terminal to wrap pastes, and to stop. */
export const PASTE_ON = '\x1b[?2004h'
export const PASTE_OFF = '\x1b[?2004l'
/** Delimiters the terminal adds around one paste when the mode is on. */
export const PASTE_START = '\x1b[200~'
export const PASTE_END = '\x1b[201~'

/**
 * Longest suffix of `data` that is a proper prefix of `marker`.
 *
 * Only two characters or more are held: a bare ESC is the Esc key, and delaying
 * it would make the most-used key in the app feel broken. ESC plus `[` is
 * either an arrow key or the start of a paste marker, so it is worth holding.
 * @param {string} data - decoded text so far.
 * @param {string} marker - the sequence to protect.
 * @returns {string} the partial suffix to carry into the next chunk.
 */
function partialSuffix(data, marker) {
  const max = Math.min(data.length, marker.length - 1)
  for (let length = max; length >= 2; length -= 1) {
    if (data.endsWith(marker.slice(0, length))) return data.slice(data.length - length)
  }
  return ''
}

/**
 * Create a decoder that survives chunk boundaries.
 * @returns {{push: (chunk: string) => ({type: 'key'|'paste', value: string}[])}}
 *   the decoder; `paste` events carry literal text, `key` events one key each.
 */
export function createInputDecoder() {
  let pasting = false
  let pasted = ''
  let held = ''
  return {
    push(chunk) {
      const events = []
      let data = String(chunk ?? '')

      if (pasting) {
        pasted += data
        const end = pasted.indexOf(PASTE_END)
        if (end === -1) return events
        events.push({ type: 'paste', value: pasted.slice(0, end) })
        pasting = false
        data = pasted.slice(end + PASTE_END.length)
        pasted = ''
      }

      data = held + data
      held = ''
      for (;;) {
        const start = data.indexOf(PASTE_START)
        if (start === -1) {
          const tail = partialSuffix(data, PASTE_START)
          for (const key of decodeKeys(data.slice(0, data.length - tail.length))) {
            events.push({ type: 'key', value: key })
          }
          held = tail
          return events
        }
        for (const key of decodeKeys(data.slice(0, start))) events.push({ type: 'key', value: key })
        data = data.slice(start + PASTE_START.length)
        const end = data.indexOf(PASTE_END)
        if (end === -1) {
          pasting = true
          pasted = data
          return events
        }
        events.push({ type: 'paste', value: data.slice(0, end) })
        data = data.slice(end + PASTE_END.length)
      }
    },
  }
}
