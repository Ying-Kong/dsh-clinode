/**
 * The rail's key map, kept separate so it can be tested without a terminal.
 *
 * Every key the rail understands is listed here; anything else returns null and
 * the caller swallows it, so a stray `i` cannot leak into the message box while
 * the rail is open (the same rule the session picker follows).
 *
 * @module dsh-clinode/rail/keys
 */

/** Arrow keys arrive as full escape sequences from decodeKeys. */
const UP = '\x1b[A'
const DOWN = '\x1b[B'
const LEFT = '\x1b[D'
const RIGHT = '\x1b[C'

/**
 * @param {string} key - one decoded key.
 * @returns {'up'|'down'|'left'|'right'|'activate'|'open'|'refresh'|'close'|null}
 *   the command, or null when the key means nothing here.
 */
export function railCommand(key) {
  switch (key) {
    case 'k':
    case UP:
      return 'up'
    case 'j':
    case DOWN:
      return 'down'
    case 'h':
    case LEFT:
      return 'left'
    case 'l':
    case RIGHT:
      return 'right'
    case '\r':
    case '\n':
      return 'activate'
    case 'o':
      return 'open'
    case 'O':
      return 'restore'
    case 'r':
      return 'refresh'
    case 't':
    case 'w':
    case '\t':
    case '\x1b':
      return 'close'
    default:
      return null
  }
}

/**
 * Clamp a cursor into range; an empty list parks it at 0.
 * @param {number} cursor - requested index.
 * @param {number} length - item count.
 * @returns {number} a valid index.
 */
export function clampCursor(cursor, length) {
  if (length <= 0) return 0
  return Math.max(0, Math.min(length - 1, Number(cursor) || 0))
}
