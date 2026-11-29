/**
 * Reading what was piped in, and getting the keyboard back.
 *
 * `git diff | dsh clinode` puts the diff on fd 0 — which is also where keys
 * normally come from. Two things follow:
 *
 * 1. the payload has to be read *and bounded* before the app mounts, because a
 *    terminal cannot be asked for EOF twice;
 * 2. the keyboard has to be re-opened from the controlling terminal, with
 *    `tty.ReadStream` rather than `fs.createReadStream`: only the tty stream has
 *    `setRawMode`, and `Screen` calls it through an optional chain — a plain
 *    ReadStream would silently leave the terminal in cooked mode (arrow keys
 *    become escape garbage, Ctrl-C kills the process instead of the turn).
 *
 * Every path here is defensive: no pipe, no terminal, no permission — all end
 * in a return value, never an exception.
 *
 * @module dsh-clinode/term/stdin
 */

import { closeSync, openSync, readSync } from 'node:fs'
import { ReadStream } from 'node:tty'

/** How much of a pipe is kept as context. */
export const PIPE_LIMIT = 64 * 1024
/** Absolute ceiling we are willing to read, so a runaway producer cannot block forever. */
export const PIPE_MAX_READ = 4 * 1024 * 1024
/** Chunk size for the synchronous drain. */
const CHUNK = 64 * 1024

/**
 * Read a bounded pipe payload from stdin.
 *
 * Returns null when there is nothing to do: a terminal, Windows (no `/dev/tty`
 * fallback), a closed fd, or an empty stream (`</dev/null`), which must keep
 * behaving exactly like the pre-pipe app.
 * @param {object} [options] - injection points for tests.
 * @returns {{text: string, bytes: number, kept: number, truncated: boolean}|null}
 *   the payload, or null.
 */
export function readPipedInput({
  fd = 0,
  isTTY = process.stdin.isTTY === true,
  limit = PIPE_LIMIT,
  maxRead = PIPE_MAX_READ,
  platform = process.platform,
} = {}) {
  if (platform === 'win32') return null
  if (isTTY) return null
  const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : PIPE_LIMIT
  const ceiling = Number.isFinite(maxRead) ? Math.max(0, Math.floor(maxRead)) : PIPE_MAX_READ
  const chunks = []
  const buffer = Buffer.alloc(CHUNK)
  let bytes = 0
  let truncated = false
  for (;;) {
    let read
    try {
      read = readSync(fd, buffer, 0, buffer.length, null)
    } catch {
      // Closed fd, not a pipe, permission: treat as "no payload".
      break
    }
    if (read <= 0) break
    // Keep the slice of this chunk that still fits the budget. Dropping the
    // whole chunk when one read overshoots would return an empty payload for a
    // small cap over a large input — the exact case this bound exists for.
    const room = cap - bytes
    if (room > 0) chunks.push(Buffer.from(buffer.subarray(0, Math.min(read, room))))
    bytes += read
    if (bytes > cap) truncated = true
    if (bytes >= ceiling) {
      truncated = true
      break
    }
  }
  if (bytes === 0) return null
  const keptBytes = Math.min(bytes, cap)
  let text = Buffer.concat(chunks, keptBytes).subarray(0, keptBytes).toString('utf8')
  // A byte cut can land mid-sequence; drop the replacement char it produces.
  if (truncated && text.endsWith('\uFFFD')) text = text.slice(0, -1)
  return { text, bytes, kept: keptBytes, truncated }
}

/**
 * Re-open the keyboard from the controlling terminal.
 *
 * `tty.ReadStream` (not `fs.createReadStream`) is required: only it carries
 * `setRawMode`, which `Screen` needs to take the terminal out of line mode.
 * @param {object} [options] - {device}.
 * @returns {import('node:tty').ReadStream|null} the stream, or null when there
 *   is no controlling terminal (daemon, CI, `setsid`), which is an ENXIO.
 */
export function openTerminalInput({ device = '/dev/tty' } = {}) {
  let fd
  try {
    fd = openSync(device, 'r')
  } catch {
    return null
  }
  try {
    return new ReadStream(fd)
  } catch {
    try {
      closeSync(fd)
    } catch {
      // Already gone; nothing to close.
    }
    return null
  }
}

/**
 * Stage a pipe payload into a workspace as an unsent draft.
 *
 * Kept separate from the plugin because the order matters: the app creates a
 * first Workspace and then replaces it with the opening tab's Workspace, so a
 * prefill applied too early lands on an object nobody ever paints.
 * @param {object} workspace - the live workspace.
 * @param {{text: string, bytes: number, kept: number, truncated: boolean}|null} pipe - payload.
 * @returns {boolean} true when it was staged.
 */
export function stagePipe(workspace, pipe) {
  if (workspace === null || workspace === undefined || pipe === null || pipe === undefined) return false
  workspace.input = String(pipe.text ?? '')
  workspace.mode = 'INSERT'
  workspace.focus = 'chat'
  workspace.notice = pipeNotice(pipe)
  workspace.piped = { bytes: pipe.bytes, kept: pipe.kept, truncated: pipe.truncated }
  return true
}

/** Message shown when a pipe arrived but the keyboard could not be recovered. */
export const PIPE_NO_TTY = '已读入管道输入，但打不开 /dev/tty（当前没有控制终端）：无法接管键盘，请改在真实终端里重跑'

/**
 * Confirmation line for a pipe that was staged into the input box.
 * @param {{bytes: number, kept: number, truncated: boolean}} pipe - from {@link readPipedInput}.
 * @returns {string} the notice.
 */
export function pipeNotice(pipe) {
  if (pipe === null || pipe === undefined) return ''
  const cut = pipe.truncated ? `，超出上限只保留 ${String(pipe.kept)} 字节` : ''
  return `管道输入 ${String(pipe.bytes)} 字节 已预填到输入框${cut}：可直接 Enter 发送，或先删改`
}
