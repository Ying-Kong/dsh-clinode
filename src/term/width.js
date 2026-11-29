/**
 * Display width for terminal layout — now ANSI-aware.
 *
 * The workspace is CJK-first: every box border, every column, every truncation
 * has to agree with the terminal's own idea of cell width or the panes shear.
 * A hand-rolled table keeps this package dependency-free; it covers the ranges
 * that appear in practice (East Asian Wide/Fullwidth, emoji, combining marks).
 *
 * Syntax highlighting writes SGR escapes into the transcript, so width math has
 * to ignore them: an escape occupies zero cells. Every helper here treats them
 * as zero-width and copies them through unbroken.
 *
 * @module dsh-clinode/term/width
 */

/** Code point ranges rendered as two cells (East Asian Wide / Fullwidth). */
const WIDE = [
  [0x1100, 0x115f], // Hangul Jamo init
  [0x2e80, 0x303e], // CJK radicals, Kangxi, CJK symbols
  [0x3041, 0x33ff], // Hiragana, Katakana, Bopomofo, compat, CJK compat
  [0x3400, 0x4dbf], // CJK ext A
  [0x4e00, 0x9fff], // CJK unified
  [0xa000, 0xa4cf], // Yi
  [0xac00, 0xd7a3], // Hangul syllables
  [0xf900, 0xfaff], // CJK compat ideographs
  [0xfe30, 0xfe6f], // CJK compat forms, small forms
  [0xff00, 0xff60], // Fullwidth forms
  [0xffe0, 0xffe6], // Fullwidth signs
  [0x1f000, 0x1f02f], // mahjong tiles
  [0x1f0a0, 0x1f0ff], // playing cards
  [0x1f100, 0x1f1ad], // enclosed alphanumerics
  [0x1f200, 0x1f2ff], // enclosed ideographic supplement
  [0x1f300, 0x1f6ff], // emoji, transport, symbols
  [0x1f900, 0x1faff], // supplemental symbols, extended-A
  [0x20000, 0x3fffd], // CJK ext B+
]

/** Code point ranges that render as zero cells (combining, joiners). */
const ZERO = [
  [0x0300, 0x036f],
  [0x200b, 0x200f],
  [0xfe00, 0xfe0f],
  [0xfe20, 0xfe2f],
]

/** Reset every attribute. Every styled line must end with it. */
export const RESET = '\x1b[0m'

/** @param {number} code - code point. @returns {0|1|2} cell width. */
export function codeWidth(code) {
  if (code === 0) return 0
  if (code < 32 || (code >= 0x7f && code < 0xa0)) return 0
  for (const [lo, hi] of ZERO) if (code >= lo && code <= hi) return 0
  for (const [lo, hi] of WIDE) if (code >= lo && code <= hi) return 2
  return 1
}

/**
 * Index just past the escape sequence starting at `i`, or `i` when none does.
 * Handles CSI (`ESC [ … final`) and the two-byte forms already used here.
 * @param {string} text - the string.
 * @param {number} i - index of a possible ESC.
 * @returns {number} end index.
 */
export function ansiEnd(text, i) {
  if (text.charCodeAt(i) !== 0x1b) return i
  const next = text[i + 1]
  if (next === '[') {
    let j = i + 2
    while (j < text.length) {
      const code = text.charCodeAt(j)
      if (code >= 0x40 && code <= 0x7e) return j + 1
      j += 1
    }
    return text.length
  }
  return i + 2
}

/**
 * Remove every escape sequence.
 * @param {string} text - any string.
 * @returns {string} the printable text.
 */
export function stripAnsi(text) {
  const raw = String(text ?? '')
  if (!raw.includes('\x1b')) return raw
  let out = ''
  for (let i = 0; i < raw.length;) {
    if (raw.charCodeAt(i) === 0x1b) {
      i = ansiEnd(raw, i)
      continue
    }
    out += raw[i]
    i += 1
  }
  return out
}

/** @param {string} text - any string. @returns {number} cells it occupies. */
export function stringWidth(text) {
  const raw = String(text ?? '')
  let width = 0
  for (let i = 0; i < raw.length;) {
    if (raw.charCodeAt(i) === 0x1b) {
      const end = ansiEnd(raw, i)
      if (end > i) {
        i = end
        continue
      }
    }
    const code = raw.codePointAt(i)
    width += codeWidth(code)
    i += code > 0xffff ? 2 : 1
  }
  return width
}

/**
 * Cut text to at most `max` cells, appending `ellipsis` when it does not fit.
 * Wide characters never split, and escape sequences are copied whole — a cut
 * line still carries the colours of the part that survived.
 */
export function truncate(text, max, ellipsis = '…') {
  const raw = String(text ?? '')
  if (max <= 0) return ''
  if (stringWidth(raw) <= max) return raw
  const budget = max - stringWidth(ellipsis)
  if (budget <= 0) {
    // No room even for the ellipsis. Cutting by code unit here would split a
    // wide character (and report one cell while occupying two), so take whole
    // cells only: at max=1 a CJK lead character yields nothing rather than
    // overflowing the column it was asked to fit.
    let used = 0
    let cut = ''
    for (let i = 0; i < raw.length;) {
      if (raw.charCodeAt(i) === 0x1b) {
        const end = ansiEnd(raw, i)
        cut += raw.slice(i, end)
        i = end
        continue
      }
      const code = raw.codePointAt(i)
      const width = codeWidth(code)
      if (used + width > max) break
      used += width
      cut += String.fromCodePoint(code)
      i += code > 0xffff ? 2 : 1
    }
    return cut
  }
  let used = 0
  let out = ''
  for (let i = 0; i < raw.length;) {
    if (raw.charCodeAt(i) === 0x1b) {
      const end = ansiEnd(raw, i)
      out += raw.slice(i, end)
      i = end
      continue
    }
    const code = raw.codePointAt(i)
    const width = codeWidth(code)
    if (used + width > budget) break
    used += width
    out += String.fromCodePoint(code)
    i += code > 0xffff ? 2 : 1
  }
  return out + RESET + ellipsis
}

/** Pad `text` with spaces to exactly `width` cells (truncating first). */
export function pad(text, width) {
  const cut = truncate(text, width, '')
  return cut + ' '.repeat(Math.max(0, width - stringWidth(cut)))
}

/** Pad on the left instead of the right. */
export function padStart(text, width) {
  const cut = truncate(text, width, '')
  return ' '.repeat(Math.max(0, width - stringWidth(cut))) + cut
}

/**
 * Greedy wrap by visible cells, breaking after the last space that fits.
 *
 * Each emitted line ends with a reset so a colour started on one row can never
 * bleed into the pane below it — the whole frame is repainted from these rows.
 * @param {string} text - possibly styled single logical line.
 * @param {number} width - columns available.
 * @returns {string[]} wrapped rows.
 */
export function wrapAnsi(text, width) {
  const limit = Math.max(1, width)
  const sourceText = String(text ?? '')
  // A hard newline is a row break, not a character: control codes measure as
  // zero cells, so leaving one inside a "line" makes the terminal do the break
  // itself — mid-row, at column 1, straight through the pane divider.
  if (sourceText.includes('\n')) {
    return sourceText.split('\n').flatMap((line) => wrapAnsi(line, limit))
  }
  let rest = sourceText
  const lines = []
  let guard = 0
  while (stringWidth(rest) > limit && guard < 5000) {
    guard += 1
    let used = 0
    let cut = 0
    let space = -1
    let i = 0
    while (i < rest.length) {
      if (rest.charCodeAt(i) === 0x1b) {
        i = ansiEnd(rest, i)
        continue
      }
      const code = rest.codePointAt(i)
      const w = codeWidth(code)
      if (used + w > limit) break
      used += w
      const step = code > 0xffff ? 2 : 1
      if (code === 0x20) space = i + step
      i += step
      cut = i
    }
    if (cut <= 0) {
      // Nothing fits: at limit 1 a two-cell character has no room anywhere.
      // Emit the ellipsis (it is one cell) and drop that character, so the
      // frame never grows past its column and the loop still makes progress.
      // The alternative — letting the wide character overflow — shears every
      // pane to its right, which is the failure this whole module exists to
      // prevent.
      lines.push(truncate('…', limit))
      // Skip the escapes, then drop exactly one code point: consuming only the
      // escape would emit one ellipsis per ANSI prefix for a single character.
      let head = 0
      while (head < rest.length && rest.charCodeAt(head) === 0x1b) head = ansiEnd(rest, head)
      const code = rest.codePointAt(head) ?? 0
      const step = code > 0xffff ? 2 : 1
      rest = rest.slice(head + step).replace(/^ +/u, '')
      continue
    }
    const at = space > 0 && space < cut ? space : cut
    lines.push(`${rest.slice(0, at).replace(/\s+$/u, '')}${RESET}`)
    rest = rest.slice(at).replace(/^ +/u, '')
  }
  lines.push(rest)
  return lines
}
