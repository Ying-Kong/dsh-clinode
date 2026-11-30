/**
 * Install the rail onto an existing Workspace class — without editing it.
 *
 * The workspace (file tree, chat pane, modes, keys) keeps running exactly as
 * written. This module wraps two prototype methods:
 *
 * - `render` — paints the rail over the LEFT column only while the rail is
 *   open; when it is closed the frame is returned untouched, byte for byte.
 * - `handleKey` — routes keys to the rail while it is open, and hands every
 *   other key (and Ctrl-C) to the original implementation.
 *
 * Resume goes through the app's own `pickSession` intent, so selecting a
 * session uses the same code path `:session` already uses — no second Agent,
 * no duplicated conversation logic.
 *
 * @module dsh-clinode/rail/install
 */

import { treeWidth } from '../ui/workspace.js'
import { pad, truncate } from '../term/width.js'
import { sanitizeLine } from '../term/sanitize.js'
import { buildGroups, flatten } from './model.js'
import { clampCursor, railCommand } from './keys.js'
import { renderRows, splitCells } from './view.js'

/** How many session titles one batch may ask for, and how many calls may fly. */
const TITLE_BATCH = 4
const TITLE_IN_FLIGHT = 1
/** Folding a title reads and decompresses that session's log (~167ms each). */
const TITLE_TTL = 5 * 60 * 1000
/** Let the frame paint (and keystrokes drain) before folding anything. */
const TITLE_DEBOUNCE = 500

/** Status line shown while the rail owns the left column. */
const HINT = 'RAIL · j/k 移动  Enter 打开  o 切文件树  O 回启动目录  r 刷新  t/Tab 回对话'

/** Shared state: one rail per process, because one workspace owns the screen. */
export const state = {
  installed: false,
  active: false,
  cursor: 0,
  groups: [],
  loading: true,
  loadedAt: 0,
  /**
   * The root the current `groups` were grouped against.
   *
   * `refresh()` used to assume the process cwd was the open workspace. It is
   * not: when `dsh clinode` starts in `$HOME` the app re-roots the tree at the
   * most recent project, so every group was built against `$HOME` — no `*`
   * marker, and (because `expanded` compares the same path) every group folded.
   */
  loadedCwd: '',
  error: '',
  notice: '',
  instance: null,
}

/** @type {{loadData?: Function, reroot?: Function, loadTitles?: Function}|null} */
let deps = null

/** Pending title-folding timer; repainted frames keep pushing it back. */
let titleTimer = null

/**
 * Ask for titles after the screen has settled.
 * @param {object[]} items - rows currently in the viewport.
 */
function scheduleTitles(items) {
  if (titleTimer !== null) clearTimeout(titleTimer)
  titleTimer = setTimeout(() => {
    titleTimer = null
    ensureTitles(items)
  }, TITLE_DEBOUNCE)
  titleTimer.unref?.()
}

/**
 * session id → when its title was folded.
 *
 * A Set would be wrong in both directions: clearing it on every rail open
 * re-read the whole corpus (several seconds of blocked input), and never
 * clearing it would freeze a title forever.
 */
const asked = new Map()
let flying = 0

/**
 * Fill in titles for the rows about to be drawn, one small batch at a time.
 *
 * The list itself never waits for this: folding a title reads that session's
 * log (~167ms each), which on a real corpus is tens of seconds for 62 sessions.
 * @param {object[]} items - the rows in the viewport.
 */
function ensureTitles(items) {
  if (deps?.loadTitles === undefined || flying >= TITLE_IN_FLIGHT) return
  const wanted = []
  for (const item of items) {
    if (item.kind !== 'session') continue
    const session = item.session
    if (session.title !== session.id) continue
    const at = asked.get(session.id)
    if (at !== undefined && Date.now() - at < TITLE_TTL) continue
    asked.set(session.id, Date.now())
    wanted.push(session.id)
    if (wanted.length >= TITLE_BATCH) break
  }
  if (wanted.length === 0) return
  flying += 1
  Promise.resolve(deps.loadTitles(wanted))
    .then((titles) => {
      if (titles === undefined || titles.size === 0) return
      for (const group of state.groups) {
        for (const session of group.sessions) {
          const title = titles.get(session.id)
          if (title !== undefined && session.title === session.id) session.title = title
        }
      }
    })
    .catch(() => {
      // Titles are decoration; a failed fold leaves the id in place.
    })
    .finally(() => {
      flying -= 1
    })
}

/**
 * Fetch workspaces + sessions and rebuild the groups.
 * @returns {Promise<void>} resolves once the rail has data or an error to show.
 */
export async function refresh() {
  if (deps?.loadData === undefined) return
  state.loading = true
  try {
    const data = await deps.loadData()
    state.groups = buildGroups(data)
    state.loadedCwd = String(data?.cwd ?? '')
    state.error = ''
  } catch (error) {
    state.groups = []
    state.error = `读取失败：${error?.message ?? String(error)}`
  } finally {
    state.loading = false
    state.loadedAt = Date.now()
    state.cursor = clampCursor(state.cursor, flatten(state.groups).length)
  }
}

/**
 * Wrap the class in place.
 * @param {Function} WorkspaceClass - the class the app instantiates.
 * @param {object} options - {loadData, reroot}.
 * @returns {() => void} uninstall, for tests.
 */
export function installRail(WorkspaceClass, options = {}) {
  if (state.installed === true) return () => {}
  state.installed = true
  deps = options

  const originalRender = WorkspaceClass.prototype.render
  const originalKeys = WorkspaceClass.prototype.handleKey

  WorkspaceClass.prototype.render = function patchedRender(size) {
    const frame = originalRender.call(this, size)
    // Closed rail must be invisible: same rows, same cursor, nothing added.
    if (state.active !== true) return frame
    state.instance = this

    const width = treeWidth(size.columns)
    // The workspace owns the row split (the input box grows for a paste); the
    // rail only replaces the left column, so it must ask for the same body.
    const bodyHeight = typeof this.geometry === 'function' ? this.geometry(size).bodyHeight : Math.max(1, size.rows - 3)
    const items = flatten(state.groups)
    // Never fold on the paint path: a fold blocks the event loop, and a frame
    // that arrives 1.7s late is indistinguishable from a hang.
    scheduleTitles(items.slice(Math.max(0, state.cursor - bodyHeight), state.cursor + bodyHeight))
    const rows = renderRows({
      items,
      cursor: state.cursor,
      width,
      height: bodyHeight,
      loading: state.loading,
      error: state.error,
      counts: {
        workspaces: state.groups.length,
        sessions: state.groups.reduce((sum, group) => sum + group.sessions.length, 0),
      },
    })

    const lines = frame.lines.slice()
    for (let index = 0; index < bodyHeight; index += 1) {
      const source = lines[index + 1] ?? ''
      const { right } = splitCells(source, width)
      lines[index + 1] = `${pad(rows[index] ?? '', width)}${right}`
    }
    const statusIndex = size.rows - 1
    // A notice from the workspace (a failure, the pipe fallback reason) outranks
    // the rail's own hint: a hint is decoration, a notice is why something did
    // not work. Overwriting it made every error invisible while the sidebar was
    // open — which is the default view.
    const own = typeof this.notice === 'string' ? this.notice : ''
    // The approval hint on the status line is a safety signal: do not replace
    // it with the rail's key hints while a decision is pending.
    if (own === '' && this.approval === null) {
      // The rail owns the last row, but ownership must not hide a tag that says
      // the session is read-only: a viewer who cannot send needs to see why.
      const tags = []
      if (this.readOnly !== null) tags.push(this.bridge === 'connected' ? '只读·跟随' : '只读')
      const status = state.notice !== '' ? `RAIL · ${state.notice}` : HINT
      const suffix = tags.length === 0 ? '' : `  ${tags.join(' ')}`
      lines[statusIndex] = truncate(sanitizeLine(`${status}${suffix}`), size.columns)
    }
    return { lines, cursor: frame.cursor }
  }

  WorkspaceClass.prototype.handleKey = function patchedKeys(key, intents) {
    if (state.active !== true) {
      // `w` was unbound in NORMAL mode, so it is free real estate: it opens the
      // rail only where nothing else could have used the key.
      const toggleKey = deps?.toggleKey ?? 'w'
      if (key === toggleKey && this.mode === 'NORMAL' && this.buffer === null && this.picker === null && this.approval === null) {
        state.instance = this
        openRail()
        return null
      }
      return originalKeys.call(this, key, intents)
    }
    state.instance = this
    state.notice = ''
    // A pending approval outranks the sidebar: close it and let the decision
    // through. Without this, y/a/n are swallowed by the rail (railCommand has no
    // mapping for them) and Esc only closes the rail, leaving the request stuck.
    if (this.approval !== null) {
      state.active = false
      return originalKeys.call(this, key, intents)
    }
    // Quitting is never the rail's business.
    if (key === '\x03') return originalKeys.call(this, key, intents)

    const command = railCommand(key)
    if (command === null) {
      // The rail owns the left column, not the keyboard. `i` and `:` mean
      // "talk to the app" in every mode, so they close the rail and fall
      // through instead of being swallowed — otherwise a workspace-first
      // screen would be a screen you cannot type on.
      if (key === 'i' || key === ':') {
        state.active = false
        return originalKeys.call(this, key, intents)
      }
      return null
    }
    if (command === 'close') {
      state.active = false
      // Tab is the app's focus switch. Closing the rail with it should land in
      // the conversation — that is where the user was trying to go — instead of
      // leaving the tree focused and making the next Tab feel inverted.
      if (key === '\t') this.focus = 'chat'
      return null
    }
    const items = flatten(state.groups)
    if (command === 'up' || command === 'left') {
      state.cursor = clampCursor(state.cursor - 1, items.length)
      return null
    }
    if (command === 'down' || command === 'right') {
      state.cursor = clampCursor(state.cursor + 1, items.length)
      return null
    }
    if (command === 'refresh') {
      void refresh()
      return null
    }

    const item = items[state.cursor]
    if (item === undefined) return null

    if (command === 'activate') {
      if (item.kind === 'workspace') {
        item.group.expanded = item.group.expanded !== true
        return null
      }
      // The app's own resume path: it clears the pane and adopts the log.
      state.active = false
      intents?.pickSession?.({ id: item.session.id, title: item.session.title, cwd: item.session.cwd })
      return null
    }

    if (command === 'restore') {
      const path = deps?.restore?.(this)
      state.notice = path === null || path === undefined ? '没有可恢复的启动目录' : `已回到 ${String(path)}`
      return null
    }

    if (command === 'open' && item.kind === 'workspace') {
      const group = item.group
      if (deps?.reroot === undefined) {
        state.notice = '本终端不支持切换文件树'
        return null
      }
      Promise.resolve(deps.reroot(this, group))
        .then((name) => {
          state.notice = `文件树已切到 ${String(name)}（O 或 :root 回启动目录；agent 仍在启动目录）`
        })
        .catch((error) => {
          state.notice = `无法切换：${error?.message ?? String(error)}`
        })
      return null
    }

    // Everything else is swallowed: an open rail owns the keyboard.
    return null
  }

  return () => {
    WorkspaceClass.prototype.render = originalRender
    WorkspaceClass.prototype.handleKey = originalKeys
    state.installed = false
    state.active = false
  }
}

/** Open the rail at the current workspace. */
export function openRail() {
  state.active = true
  state.cursor = 0
  state.notice = ''
  // Fresh is fresh: reload only when there is nothing yet, when the tree moved
  // to a root this list was not built for, or when the view is stale — so
  // opening never races a test or a slow registry with a surprise reset.
  // An unknown `loadedCwd` is not evidence of a move: a caller (or a preview
  // tool) may have installed the groups directly.
  const root = String(state.instance?.cwd ?? '')
  const moved = root !== '' && state.loadedCwd !== '' && root !== state.loadedCwd
  if (state.groups.length === 0 || moved || Date.now() - state.loadedAt > 30000) void refresh()
}

/** True when the rail currently owns the left column. */
export function isOpen() {
  return state.active === true
}

/** The instance the rail last painted, for callers that need the tree. */
export function instance() {
  return state.instance
}
