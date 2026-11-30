/**
 * Turn arbitrary text into something safe to paint on a terminal.
 *
 * The terminal is a command surface, not a text label: `ESC[2J` clears the
 * screen, `ESC]52;c;…BEL` writes the clipboard, and a forged approval box is
 * just characters. Model output, tool results, file contents and file names are
 * all attacker-controlled in a coding agent, so every one of them has to pass
 * through here before it reaches a frame.
 *
 * The sanitizer is deliberately lossy:
 *
 * - every escape sequence (CSI, OSC, DCS, single-character ESC) is removed;
 * - C0/C1 controls except newline are removed; `\r` is removed, not folded into
 *   a row break (a CR would move the caret to column 1 and overwrite the pane);
 * - tabs are expanded to spaces, because a tab is zero cells in the width model
 *   but a terminal advances it to the next tab stop;
 * - newlines are kept: chat rows and wrapped blocks rely on them.
 *
 * Markdown styling is generated *after* this pass by `ui/markdown.js`, so the
 * SGR sequences in a finished frame are all ours and can be trusted.
 *
 * @module dsh-clinode/term/sanitize
 */

import { codeWidth } from './width.js'

const ESC = 0x1b
const BEL = 0x07

/**
 * Index just past a CSI sequence beginning at `start` (which points at ESC).
 * @param {string} text - the source.
 * @param {number} start - index of ESC.
 * @returns {number} end index (text.length when unterminated).
 */
function csiEnd(text, start) {
  let index = start + 2
  while (index < text.length) {
    const code = text.charCodeAt(index)
    // Final byte of a CSI sequence.
    if (code >= 0x40 && code <= 0x7e) return index + 1
    index += 1
  }
  return text.length
}

/**
 * Index just past a string-valued escape (OSC/DCS/SOS/PM/APC), which ends at
 * BEL or ST (`ESC \`). Unterminated strings run to the end: emitting the rest
 * as text would be worse than dropping it.
 * @param {string} text - the source.
 * @param {number} start - index of ESC.
 * @returns {number} end index.
 */
function stringEnd(text, start) {
  let index = start + 2
  while (index < text.length) {
    if (text.charCodeAt(index) === BEL) return index + 1
    if (text.charCodeAt(index) === ESC && text[index + 1] === '\\') return index + 2
    index += 1
  }
  return text.length
}

/**
 * Remove every terminal escape sequence from `text`, keeping ordinary text.
 * @param {string} text - any string.
 * @returns {string} the text with escapes removed.
 */
export function stripTerminalSequences(text) {
  const raw = String(text ?? '')
  if (!raw.includes('\x1b')) return raw
  let out = ''
  for (let index = 0; index < raw.length;) {
    if (raw.charCodeAt(index) !== ESC) {
      const code = raw.codePointAt(index)
      out += raw.slice(index, index + (code > 0xffff ? 2 : 1))
      index += code > 0xffff ? 2 : 1
      continue
    }
    const next = raw[index + 1]
    if (next === '[') {
      index = csiEnd(raw, index)
      continue
    }
    if (next === ']' || next === 'P' || next === 'X' || next === '^' || next === '_') {
      index = stringEnd(raw, index)
      continue
    }
    // Two-byte ESC sequence (ESC c, ESC 7, a stray ESC at EOF): drop it.
    index += next === undefined ? 1 : 2
  }
  return out
}

/**
 * Sanitize text for a terminal frame.
 *
 * @param {string} text - arbitrary text.
 * @param {object} [options] - {tab, tabs, startColumn}.
 * @param {number} [options.tab] - tab stop width (default 4).
 * @param {boolean} [options.tabs] - expand tabs (default true); false keeps
 *   them for callers that store text and expand it at paint time.
 * @param {number} [options.startColumn] - starting cell for the first row.
 * @returns {string} printable text.
 */
export function sanitizeText(text, { tab = 4, tabs = true, startColumn = 0 } = {}) {
  const stop = Number.isInteger(tab) && tab > 0 ? tab : 4
  const raw = stripTerminalSequences(text)
  let out = ''
  let column = Math.max(0, Number.isFinite(startColumn) ? Math.floor(startColumn) : 0)
  for (const char of raw) {
    const code = char.codePointAt(0)
    if (char === '\n') {
      out += '\n'
      column = 0
      continue
    }
    if (char === '\t') {
      if (tabs === false) {
        out += '\t'
      } else {
        const spaces = stop - (column % stop)
        out += ' '.repeat(spaces)
        column += spaces
      }
      continue
    }
    // Control characters, including \r and DEL/C1, can move the caret.
    if (code < 0x20 || (code >= 0x7f && code < 0xa0)) continue
    out += char
    column += codeWidth(code)
  }
  return out
}

/**
 * Sanitize one line of chrome (header, tree label, picker title, status).
 * Newlines become spaces so a filename cannot break the frame.
 * @param {string} text - arbitrary text.
 * @param {object} [options] - passed to {@link sanitizeText}.
 * @returns {string} one printable line.
 */
export function sanitizeLine(text, options = {}) {
  return sanitizeText(text, options).replace(/\n+/gu, ' ')
}
