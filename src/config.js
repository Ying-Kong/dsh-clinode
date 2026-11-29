/**
 * The one config file, deliberately small.
 *
 * Everything here is either a *binding* or a *limit*: the mode grammar (i / : /
 * Enter / Esc / Ctrl-C) stays fixed, because a vim-style shell whose "insert"
 * key is configurable is a shell nobody can teach. What is configurable is the
 * set of commands that have no natural key, plus the two layout numbers that
 * people actually argue about.
 *
 * Unknown keys and bad values never fail the launch: they warn, keep the
 * default, and the warnings land in the transcript (`:log` shows the rest).
 *
 * @module dsh-clinode/config
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Key names, as written in the file, with their defaults. */
export const DEFAULT_KEY_NAMES = {
  rail: 'w',
  newTab: 'ctrl-n',
  nextTab: 'ctrl-p',
  scrollUp: 'ctrl-u',
  scrollDown: 'ctrl-d',
  scrollUpLine: 'ctrl-e',
  scrollDownLine: 'ctrl-y',
}

/** Layout defaults. */
export const DEFAULT_UI = { maxInputRows: 6, railOnStart: true, hostLog: true, replayTurns: 20, followMs: 0, bridge: true, bridgePath: '' }

/** Rows the input box may occupy, so the transcript always keeps some. */
const MAX_INPUT_ROWS_LIMIT = 12

/**
 * Where the file lives.
 * @returns {string} absolute path.
 */
export function configPath() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'clinode', 'config.json')
}

/**
 * Turn a key name into the character the terminal sends.
 *
 * Accepted: `ctrl-a`..`ctrl-z`, `esc`, or a single character. Anything else is
 * `undefined` and the caller keeps its default — silently ignoring a typo
 * would leave the user pressing a key that does nothing.
 * @param {string} name - from the config file.
 * @returns {string|undefined} the key, or undefined when unknown.
 */
export function resolveKey(name) {
  const text = String(name ?? '')
  if (text.length === 1) return text
  const control = /^ctrl-([a-z])$/u.exec(text)
  if (control !== null) return String.fromCharCode(control[1].charCodeAt(0) - 96)
  if (text === 'esc' || text === 'escape') return '\x1b'
  if (text === 'tab') return '\t'
  if (text === 'enter' || text === 'return') return '\r'
  if (text === 'space') return ' '
  return undefined
}

/** Resolve the default names once, for callers that need characters. */
export const DEFAULT_KEYS = Object.fromEntries(
  Object.entries(DEFAULT_KEY_NAMES).map(([action, name]) => [action, resolveKey(name)]),
)

/**
 * Parse and validate config text.
 * @param {string} text - file contents; '{}' or '' gives the defaults.
 * @returns {{config: {keys: object, maxInputRows: number, railOnStart: boolean}, warnings: string[]}}
 *   the resolved config and everything that had to be ignored.
 */
export function parseConfig(text) {
  const warnings = []
  const config = {
    keys: { ...DEFAULT_KEYS },
    maxInputRows: DEFAULT_UI.maxInputRows,
    railOnStart: DEFAULT_UI.railOnStart,
    hostLog: DEFAULT_UI.hostLog,
    replayTurns: DEFAULT_UI.replayTurns,
    followMs: DEFAULT_UI.followMs,
    bridge: DEFAULT_UI.bridge,
    bridgePath: DEFAULT_UI.bridgePath,
  }
  let raw
  try {
    raw = JSON.parse(String(text ?? '').trim() === '' ? '{}' : String(text))
  } catch (error) {
    warnings.push(`配置不是合法 JSON，已全部使用默认值：${error?.message ?? String(error)}`)
    return { config, warnings }
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push('配置顶层必须是对象，已全部使用默认值')
    return { config, warnings }
  }

  const keys = raw.keys
  if (keys !== undefined) {
    if (keys === null || typeof keys !== 'object' || Array.isArray(keys)) {
      warnings.push('keys 必须是对象，键位保持默认')
    } else {
      for (const [action, name] of Object.entries(keys)) {
        if (!(action in DEFAULT_KEY_NAMES)) {
          warnings.push(`未知键位项 keys.${action}（可用：${Object.keys(DEFAULT_KEY_NAMES).join(', ')}）`)
          continue
        }
        const resolved = resolveKey(name)
        if (resolved === undefined) {
          warnings.push(`keys.${action} 的值无法识别：${JSON.stringify(name)}（保持默认）`)
          continue
        }
        config.keys[action] = resolved
      }
    }
  }

  const ui = raw.ui
  if (ui !== undefined) {
    if (ui === null || typeof ui !== 'object' || Array.isArray(ui)) {
      warnings.push('ui 必须是对象，布局保持默认')
    } else {
      const rows = ui.maxInputRows
      if (rows !== undefined) {
        if (Number.isInteger(rows) && rows >= 1 && rows <= MAX_INPUT_ROWS_LIMIT) config.maxInputRows = rows
        else warnings.push(`ui.maxInputRows 需要 1..${String(MAX_INPUT_ROWS_LIMIT)} 的整数（保持默认）`)
      }
      const rail = ui.railOnStart
      if (rail !== undefined) {
        if (typeof rail === 'boolean') config.railOnStart = rail
        else warnings.push('ui.railOnStart 需要布尔值（保持默认）')
      }
      const log = ui.hostLog
      if (log !== undefined) {
        if (typeof log === 'boolean') config.hostLog = log
        else warnings.push('ui.hostLog 需要布尔值（保持默认）')
      }
      const turns = ui.replayTurns
      if (turns !== undefined) {
        if (Number.isInteger(turns) && turns >= 1 && turns <= 200) config.replayTurns = turns
        else warnings.push('ui.replayTurns 需要 1..200 的整数（保持默认）')
      }
      const follow = ui.followMs
      if (follow !== undefined) {
        if (Number.isInteger(follow) && follow >= 0 && follow <= 60000) config.followMs = follow
        else warnings.push('ui.followMs 需要 0..60000 的整数（保持默认）')
      }
      const bridge = ui.bridge
      if (bridge !== undefined) {
        if (typeof bridge === 'boolean') config.bridge = bridge
        else warnings.push('ui.bridge 需要布尔值（保持默认）')
      }
      const bridgePath = ui.bridgePath
      if (bridgePath !== undefined) {
        if (typeof bridgePath === 'string') config.bridgePath = bridgePath
        else warnings.push('ui.bridgePath 需要字符串（保持默认）')
      }
    }
  }

  return { config, warnings }
}

/**
 * Read the config file.
 *
 * A missing file is the normal case (defaults, no warning); an unreadable or
 * malformed one costs the overrides, never the launch.
 * @param {string} [path] - override for tests.
 * @returns {Promise<{config: object, warnings: string[]}>} resolved config.
 */
export async function loadConfig(path = configPath()) {
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return parseConfig('{}')
    const { config } = parseConfig('{}')
    return { config, warnings: [`配置文件读取失败：${error?.message ?? String(error)}（用默认值）`] }
  }
  return parseConfig(text)
}
