/**
 * Bridge runtime: one relay per DSH home, started by whichever process owns the
 * Agents.
 *
 * Mounted by the terminal app (so its own sessions are publishable) and, as
 * `dsh-clinode/bridge`, by the web profile (so the browser's process publishes
 * the sessions it owns). The two sides are symmetric: a process publishes what
 * it owns and subscribes to what it does not.
 *
 * @module dsh-clinode/bridge/runtime
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { BridgeServer } from './server.js'

/** Processes that already hold a relay, keyed by socket path. */
const RUNNING = new Map()

/**
 * The socket path for one DSH home.
 * @param {string} home - `$DSH_HOME`.
 * @returns {string} absolute path.
 */
export function bridgePath(home) {
  return join(home, 'clinode', 'bridge.sock')
}

/**
 * The socket path for the current process.
 *
 * Resolution lives here, next to the module that owns the path, so callers never
 * have to import `node:path`/`node:os` just to compute a default.
 * @param {string} [explicit] - `ui.bridgePath`; wins when non-empty.
 * @returns {string} absolute socket path.
 */
export function resolveBridgePath(explicit = '') {
  if (typeof explicit === 'string' && explicit !== '') return explicit
  return bridgePath(process.env.DSH_HOME ?? join(homedir(), '.dsh'))
}

/**
 * Start (or reuse) the relay and tap the two host event streams.
 *
 * `agent/assistant-stream` is the token-level source; `session/event` carries
 * the durable events (tool calls, turn boundaries) the viewer renders around it.
 * @param {object} ctx - host context.
 * @param {object} options - {path, log, enabled}.
 * @returns {Promise<{ok: boolean, code?: string, stop?: Function, server?: object}>} handle.
 */
export async function startBridge(ctx, { path, log = () => {}, enabled = true } = {}) {
  if (!enabled) return { ok: false, code: 'disabled' }
  const existing = RUNNING.get(path)
  if (existing !== undefined) return existing
  const server = new BridgeServer({ path, log })
  const started = await server.start()
  if (!started.ok) return started
  // Tapping is best-effort: a host that scopes its events differently must not
  // turn a viewer feature into a boot failure. Each tap fails independently.
  const tap = (event, listener) => {
    try {
      return ctx.on(event, listener)
    } catch (error) {
      log(`bridge: 无法监听 ${event}（${error instanceof Error ? error.message : String(error)}）`)
      return undefined
    }
  }
  const offStream = tap('agent/assistant-stream', ({ agent, frame }) => {
    const sessionId = agent?.session?.id
    if (typeof sessionId === 'string') server.publishAssistant(sessionId, frame)
  })
  const offEvent = tap('session/event', (session, event) => {
    const sessionId = session?.id
    if (typeof sessionId === 'string') server.publishEvent(sessionId, event)
  })
  const handle = {
    ok: true,
    server,
    /** Detach and close; safe to call twice. */
    async stop() {
      offStream?.()
      offEvent?.()
      await server.stop()
      RUNNING.delete(path)
    },
  }
  RUNNING.set(path, handle)
  return handle
}
