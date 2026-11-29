/**
 * The standalone bridge plugin.
 *
 * A profile that runs a DSH host of its own (notably `web`) adds this row to
 * publish its sessions to the local relay:
 *
 * ```yaml
 * - id: clinode-bridge
 *   name: 'dsh-clinode/bridge'
 * ```
 *
 * It injects nothing: both event streams it needs are host-level. It is
 * deliberately tiny — all the logic (ring, limits, slow-consumer policy) lives
 * in `server.js` and is tested there.
 *
 * @module dsh-clinode/bridge/plugin
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { bridgePath, startBridge } from './runtime.js'

export const name = 'clinode-bridge'
export const inject = []

/**
 * Mount the relay for this process.
 * @param {object} ctx - host context.
 * @param {object} [config] - plugin config: {enabled?, path?}.
 * @returns {Promise<void>} resolves once listening (or after a logged failure).
 */
export async function apply(ctx, config = {}) {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const path = typeof config.path === 'string' && config.path !== '' ? config.path : bridgePath(home)
  const enabled = config.enabled !== false
  const handle = await startBridge(ctx, { path, enabled, log: (line) => ctx.logger?.info?.(line) })
  if (handle.ok) {
    ctx.effect(() => () => {
      void handle.stop()
    }, 'clinode-bridge.relay')
  }
}
