/**
 * The terminal surface: alternate screen, raw input, and dirty-line painting.
 *
 * Every frame is a plain array of strings, one per row. Painting compares that
 * array with the previous one and emits cursor moves only for rows that changed,
 * so a keystroke repaints one or two lines instead of the whole screen — the
 * difference between a usable chat pane and a flickering one.
 *
 * @module dsh-clinode/term/screen
 */

import { RESET, truncate } from './width.js'
import { PASTE_OFF, PASTE_ON } from './input.js'

const ALT_ON = '\x1b[?1049h'
const ALT_OFF = '\x1b[?1049l'
const CURSOR_HIDE = '\x1b[?25l'
const CURSOR_SHOW = '\x1b[?25h'
const CLEAR = '\x1b[2J'

/** Move to 1-based row, column 1. */
const rowTo = (row) => `\x1b[${String(row)};1H`
const ERASE_LINE = '\x1b[K'

export class Screen {
  /**
   * @param {object} [options] - injected streams, for tests.
   * @param {NodeJS.WriteStream} [options.out] - where frames go.
   * @param {NodeJS.ReadStream} [options.input] - where keys come from.
   */
  constructor({ out = process.stdout, input = process.stdin } = {}) {
    this.out = out
    this.input = input
    // An injected input (a re-opened /dev/tty after a pipe) is ours to close.
    this.injected = input !== process.stdin
    this.previous = []
    this.started = false
    this.onKey = () => {}
    this.onResize = () => {}
  }

  /** @returns {{columns: number, rows: number}} current cell size. */
  get size() {
    return {
      columns: Math.max(20, this.out.columns ?? 80),
      rows: Math.max(6, this.out.rows ?? 24),
    }
  }

  /** Enter the alternate screen, hide the cursor, and start decoding keys. */
  start() {
    if (this.started) return
    this.started = true
    // Bracketed paste has to be requested before the terminal will wrap one;
    // without it a pasted multi-line block is indistinguishable from typing.
    this.out.write(`${PASTE_ON}${ALT_ON}${CURSOR_HIDE}${CLEAR}`)
    this.input.setRawMode?.(true)
    this.input.resume?.()
    this.input.setEncoding('utf8')
    this.input.on('data', (chunk) => this.onKey(String(chunk)))
    this.out.on('resize', () => {
      this.previous = []
      this.out.write(CLEAR)
      this.onResize()
    })
  }

  /** Restore the terminal. Safe to call twice, and safe in an exit handler. */
  stop() {
    if (!this.started) return
    this.started = false
    this.out.write(`${CURSOR_SHOW}${PASTE_OFF}${ALT_OFF}`)
    this.input.setRawMode?.(false)
    this.input.pause?.()
    if (this.injected === true) {
      try {
        this.input.destroy?.()
      } catch {
        // A stream that is already gone needs no cleanup.
      }
    }
  }

  /**
   * Draw a frame, emitting only the rows whose text changed.
   * @param {string[]} lines - one entry per row, already clipped to size.
   * @param {{row?: number, column?: number}} [cursor] - where to leave the caret.
   */
  paint(lines, cursor) {
    const { rows, columns } = this.size
    const frame = []
    for (let row = 0; row < rows; row += 1) frame.push(lines[row] ?? '')

    let buffer = ''
    for (let row = 0; row < rows; row += 1) {
      if (frame[row] === this.previous[row]) continue
      // Clip defensively: a stray long line must not wrap into the next row.
      // Styled lines are cut by visible cells (escapes are zero-width), and end
      // with a reset so colour never leaks into the rest of the row.
      const styled = frame[row].includes('\x1b')
      const text = styled
        ? `${truncate(frame[row], columns)}${RESET}`
        : frame[row].slice(0, columns * 4)
      buffer += `${rowTo(row + 1)}${text}${ERASE_LINE}`
    }
    if (cursor !== undefined) {
      const row = Math.min(Math.max(1, (cursor.row ?? 0) + 1), rows)
      const column = Math.min(Math.max(1, (cursor.column ?? 0) + 1), columns)
      buffer += `${CURSOR_SHOW}\x1b[${String(row)};${String(column)}H`
    } else if (buffer !== '') {
      buffer += CURSOR_HIDE
    }
    if (buffer !== '') this.out.write(buffer)
    this.previous = frame
  }
}
