/**
 * Stdout quarantine: the pane owns the terminal, not the adapters.
 *
 * A full-screen TUI paints the alternate screen, but services and model
 * adapters still `console.log` to the same file descriptor — one line of
 * `[llm-deepseek-account] model listing … loaded 2 model(s)` lands in the
 * middle of a frame and smears it. So every write that does not come from the
 * painter is captured instead of printed.
 *
 * Two rules this module has to keep:
 *
 * - the painter's own writes pass through untouched (otherwise nothing paints);
 * - a swallowed write still honours the Writable contract. Callers that pass a
 *   callback (or a function as the second argument) await it, and a callback
 *   that never fires hangs them for the life of the process.
 *
 * @module dsh-clinode/term/stdout
 */

import { stripAnsi } from './width.js'

/** How many foreign writes are kept for `:log`. */
export const FOREIGN_LIMIT = 200

/**
 * Take over `process.stdout.write`.
 * @param {object} [options] - {limit} for the ring buffer, and an optional
 *   `sink` that receives every quarantined chunk (the on-disk log).
 * @returns {{out: object, foreign: string[], restore: () => void}} the painter
 *   stream, the ring buffer, and the undo.
 */
export function quarantineStdout({ limit = FOREIGN_LIMIT, sink = null } = {}) {
  // Keep the exact original for `restore`: a bound copy would still write, but
  // it is not the same function, and callers that compare identity (tests, and
  // any code that saved `process.stdout.write` earlier) would be left holding a
  // wrapper.
  const original = process.stdout.write
  const realWrite = original.bind(process.stdout)
  const foreign = []
  let painting = false
  const out = {
    get columns() { return process.stdout.columns },
    get rows() { return process.stdout.rows },
    on: (...args) => process.stdout.on(...args),
    write(text) {
      painting = true
      try {
        return realWrite(text)
      } finally {
        painting = false
      }
    },
  }
  process.stdout.write = (chunk, encoding, callback) => {
    if (painting) return realWrite(chunk, encoding, callback)
    const text = String(chunk)
    foreign.push(text)
    if (foreign.length > limit) foreign.shift()
    // The disk copy is best effort: a failing sink must never break a write.
    if (typeof sink === 'function') {
      try {
        sink(text)
      } catch {
        // Logging is optional; the caller's write is not.
      }
    }
    const done = typeof encoding === 'function' ? encoding : callback
    // Node's contract: the callback runs once the chunk is handled. A
    // suppressed chunk is handled the moment it is buffered.
    if (typeof done === 'function') queueMicrotask(done)
    return true
  }
  return {
    out,
    foreign,
    restore: () => {
      process.stdout.write = original
    },
  }
}

/**
 * Turn the ring buffer into displayable lines.
 *
 * Frames are not involved here, but a log chunk can carry `\r` or control
 * bytes that would move the caret; they are dropped, and blank lines are not
 * worth a transcript row.
 * @param {string[]} foreign - the ring buffer.
 * @param {number} [limit] - how many trailing lines to return.
 * @returns {string[]} the lines, newest last.
 */
export function foreignLines(foreign, limit = 40) {
  const all = []
  for (const chunk of foreign ?? []) {
    // Escapes first, then whatever control bytes remain. Colour is noise here,
    // and a cursor-movement sequence copied into a frame row would move the
    // caret for real — a log viewer must not be able to corrupt the pane.
    const clean = stripAnsi(String(chunk))
      .replace(/\r/g, '')
      .replace(/\t/g, '  ')
      // Keep the row break; drop everything else that can move the caret.
      .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    for (const line of clean.split('\n')) {
      if (line.trim() !== '') all.push(line)
    }
  }
  return all.slice(-limit)
}
