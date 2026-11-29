/**
 * The on-disk half of the stdout quarantine.
 *
 * The in-memory ring (`:log`) is enough while the process is alive, but a host
 * that aborts — an uncaught exception in an adapter, an OOM kill — takes the
 * ring with it. Neither `exit` nor a SIGINT hook runs on SIGKILL, so the only
 * record that survives is one written *as it happens*.
 *
 * Rules: one file per run (truncated at open), a hard byte cap, and every
 * failure is silent — a read-only `$DSH_HOME` must cost the log, not the app.
 *
 * @module dsh-clinode/dsh/host-log
 */

import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { cutUtf8, utf8Bytes } from '../term/bytes.js'

/** How much of one session's host output is kept. */
export const HOST_LOG_LIMIT = 256 * 1024

/**
 * Where the log lives.
 * @returns {string} absolute path.
 */
export function hostLogPath() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'clinode', 'host.log')
}

/**
 * A log that does nothing, for when the feature is off or the disk refused.
 * @param {string} [reason] - why it is off.
 * @param {string} [path] - the path it would have used.
 * @returns {object} the no-op logger.
 */
export function noopHostLog(reason = '', path = '') {
  return {
    append() {},
    close() {},
    status: () => ({ enabled: false, path, bytes: 0, limit: 0, truncated: false, error: reason }),
  }
}

/**
 * Open the session log.
 *
 * Truncates on open: the point is this run's crash evidence, not history.
 * @param {string} [path] - override for tests.
 * @param {object} [options] - {limit} in bytes.
 * @returns {{append: (text: string) => void, close: () => void, status: () => object}}
 *   a logger whose every method is safe to call in any order.
 */
export function openHostLog(path = hostLogPath(), { limit = HOST_LOG_LIMIT } = {}) {
  const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : HOST_LOG_LIMIT
  const state = { enabled: true, path, bytes: 0, limit: cap, truncated: false, error: '' }
  let fd
  try {
    mkdirSync(dirname(path), { recursive: true })
    fd = openSync(path, 'w')
  } catch (error) {
    return noopHostLog(`打开失败：${error?.message ?? String(error)}`, path)
  }

  const append = (text) => {
    if (fd === undefined || state.truncated) return
    try {
      const chunk = String(text ?? '')
      if (chunk === '') return
      const size = utf8Bytes(chunk)
      const room = cap - state.bytes
      if (size > room) {
        if (room > 0) writeSync(fd, cutUtf8(chunk, room))
        state.bytes = cap
        state.truncated = true
        return
      }
      writeSync(fd, chunk)
      state.bytes += size
    } catch (error) {
      state.enabled = false
      state.error = error?.message ?? String(error)
      fd = undefined
    }
  }

  const close = () => {
    if (fd === undefined) return
    try {
      closeSync(fd)
    } catch {
      // Closing a log is never worth an exception on the way out.
    }
    fd = undefined
  }

  return { append, close, status: () => ({ ...state }) }
}
