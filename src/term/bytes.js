/**
 * Byte-level trimming that never splits a code point.
 *
 * Two features need a byte budget — the clipboard payload and the on-disk host
 * log — and both must cut on a character boundary: half a surrogate pair or a
 * broken UTF-8 sequence turns into a replacement character on the other side.
 *
 * @module dsh-clinode/term/bytes
 */

/**
 * Byte length of a string in UTF-8.
 * @param {string} text - any text.
 * @returns {number} bytes.
 */
export function utf8Bytes(text) {
  return Buffer.byteLength(String(text ?? ''), 'utf8')
}

/**
 * Longest prefix of `text` whose UTF-8 encoding fits in `maxBytes`.
 * @param {string} text - any text.
 * @param {number} maxBytes - the budget; values below 1 yield ''.
 * @returns {string} the prefix.
 */
export function cutUtf8(text, maxBytes) {
  const source = String(text ?? '')
  const limit = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0
  if (limit <= 0) return ''
  if (utf8Bytes(source) <= limit) return source
  let used = 0
  let out = ''
  for (const char of source) {
    const size = Buffer.byteLength(char, 'utf8')
    if (used + size > limit) break
    used += size
    out += char
  }
  return out
}
