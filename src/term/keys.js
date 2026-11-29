/**
 * Turn one stdin chunk into individual keys.
 *
 * A terminal is free to deliver "i中文" as a single chunk, so treating a chunk
 * as one key silently drops the mode switch and lets later characters act as
 * NORMAL-mode commands. Escape sequences must stay whole, and every other
 * character — including one CJK code point — is its own key.
 *
 * @module dsh-clinode/term/keys
 */

/** CSI / SS3 final byte range. */
const isFinal = (byte) => byte >= 0x40 && byte <= 0x7e

/**
 * Decode a raw chunk into keys.
 * @param {string} chunk - UTF-8 text as delivered by the stream.
 * @returns {string[]} keys, each one of: a single character, or a full escape sequence.
 */
export function decodeKeys(chunk) {
  const keys = []
  const chars = Array.from(chunk)
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index]
    if (char !== '\x1b') {
      keys.push(char)
      continue
    }
    // ESC [ ... final   or   ESC O final   → one sequence.
    const next = chars[index + 1]
    if (next === '[' || next === 'O') {
      let end = index + 2
      while (end < chars.length && !isFinal(chars[end].charCodeAt(0))) end += 1
      if (end < chars.length) {
        keys.push(chars.slice(index, end + 1).join(''))
        index = end
        continue
      }
      // Unterminated sequence: fall through and treat ESC as alone.
    }
    keys.push('\x1b')
  }
  return keys
}
