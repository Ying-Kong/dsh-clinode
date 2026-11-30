/**
 * dsh-clinode — the DSH Web surface rebuilt as a vim-style terminal workspace.
 *
 * The bundle row mounts this plugin: it opens the terminal surface, fills the
 * file tree from the workspace registry, and drives one Agent through
 * dsh/conversation.js. Everything below this file is presentation or plumbing.
 *
 * @module dsh-clinode
 */

import { Screen } from './term/screen.js'
import { createInputDecoder } from './term/input.js'
import { Workspace } from './ui/workspace.js'
import { openConversation } from './dsh/conversation.js'
import { eventEntries, liveEntries, replayEntries } from './dsh/replay.js'
import { identityAfterSend, restoreOutcome, tabSessionId } from './dsh/identity.js'
import { BridgeClient } from './bridge/client.js'
import { resolveBridgePath, startBridge } from './bridge/runtime.js'
import { stageFile, toParts, humanSize } from './dsh/attach.js'
import { rowsFrom, writeRow, coerce } from './dsh/settings-client.js'
import { loadState, readSessionEvents, saveState } from './dsh/session-state.js'
import { readTitlesFor } from './rail/titles.js'
import { describeGaps, inspectServices, readHostVersion, versionNote } from './dsh/self-check.js'
import { grepSummary, pickerItemsFrom } from './dsh/search.js'
import { configPath, loadConfig } from './config.js'
import { openHostLog, noopHostLog } from './dsh/host-log.js'
import { clipboardSequence, yankLabel, yankSource } from './term/clipboard.js'
import { PIPE_NO_TTY, openTerminalInput, readPipedInput, stagePipe } from './term/stdin.js'
import { SettingsPanel } from './ui/settings-panel.js'
import { FOREIGN_LIMIT, foreignLines, quarantineStdout } from './term/stdout.js'
import { mountRail, refreshRail, rerootTree, restoreRoot } from './rail/mount.js'

/** Stable Cordis plugin name (must match the row id in cordis.patch.yml). */
export const name = 'clinode'

/** Mount only after these exist. */
export const inject = ['agents', 'sessions', 'agentDefaultModel', 'fs', 'workspaceRegistry', 'llm', 'sessionQuery', 'approval', 'attachments', 'settings']

/**
 * Name a key the way the config file names it.
 * @param {string} key - the character the terminal sends.
 * @returns {string} `ctrl-x`, `esc`, `tab`, `enter`, or the character.
 */
function describeKey(key) {
  if (key === '\x1b') return 'esc'
  if (key === '\t') return 'tab'
  if (key === '\r') return 'enter'
  const code = String(key).charCodeAt(0)
  if (code >= 1 && code <= 26) return `ctrl-${String.fromCharCode(code + 96)}`
  return String(key)
}

/**
 * Read one directory through the sandboxed fs service.
 * @param {object} fs - the fs service.
 * @param {object} target - resolved FsTarget.
 * @returns {Promise<object[]>} nodes sorted directories-first.
 */
async function readChildren(fs, target) {
  const entries = await fs.listDir(target)
  return entries
    .map((entry) => ({
      name: entry.name,
      type: entry.type === 'directory' ? 'directory' : 'file',
      target: entry.target,
      depth: 0,
      expanded: false,
      children: undefined,
    }))
    .sort((a, b) => {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
      return a.name.localeCompare(b.name)
    })
}

/** Re-number depth after a subtree is attached. */
function assignDepths(nodes, depth = 0) {
  for (const node of nodes) {
    node.depth = depth
    if (Array.isArray(node.children)) assignDepths(node.children, depth + 1)
  }
}

export async function apply(ctx) {
  const fs = ctx.get('fs')
  const query = ctx.get('sessionQuery')
  const approval = ctx.get('approval')
  const attachments = ctx.get('attachments')
  const llm = ctx.get('llm')
  const settings = ctx.get('settings')

  // Attachments and approval allowlists belong to a tab, not to the process:
  // staging a file in one tab and sending it from another was a cross-session
  // leak. Both live on the tab record created by openTab().
  const busySessions = new Set()
  // `busySessions` above is deliberately shared: a write lock is host-wide, so
  // one tab learning "another process owns this id" is useful to every tab.

  // One config file, read once: bindings and layout only. The mode grammar
  // (i / : / Enter / Esc / Ctrl-C) is not configurable on purpose.
  const { config, warnings: configWarnings } = await loadConfig()

  // Workspaces first. The rail is part of the app, not a launch flag: a plain
  // `dsh clinode` opens on the three levels the Web UI has
  // (workspace → session → conversation), with the file tree as a view.
  mountRail({
    fs,
    registry: ctx.get('workspaceRegistry'),
    query,
    toggleKey: config.keys.rail,
    openOnStart: config.railOnStart,
  })

  // A pipe on stdin is context, not keys. Read it before anything mounts, then
  // take the keyboard back from the controlling terminal — the two jobs cannot
  // share fd 0.
  const pipe = readPipedInput()
  let keyboard = process.stdin
  let pipeWithoutTty = false
  if (pipe !== null) {
    const terminal = openTerminalInput()
    if (terminal !== null) keyboard = terminal
    else pipeWithoutTty = true
  }

  // The terminal UI owns stdout. Services and adapters log to the console, and
  // a single stray line lands in the middle of a painted frame, so every write
  // that does not come from the painter is quarantined instead of printed —
  // kept readable through `:log`, and mirrored to disk so a crash still leaves
  // evidence (SIGKILL never runs an exit hook).
  const hostLog = config.hostLog === false ? noopHostLog('配置关闭') : openHostLog()
  const { out, foreign, restore: restoreStdout } = quarantineStdout({ sink: (text) => hostLog.append(text) })

  // The relay is what lets another process watch this one's sessions token by
  // token. Binding the socket is best-effort: a second instance finds the first
  // one's socket and simply cannot publish (its sessions are still readable via
  // the snapshot path), so a failure here must never stop the app.
  const relayPath = resolveBridgePath(config.bridgePath)
  const relay = await startBridge(ctx, { path: relayPath, enabled: config.bridge, log: (line) => hostLog.append(`${line}\n`) })

  const screen = new Screen({ out, input: keyboard })
  let workspace = new Workspace({ cwd: process.cwd(), model: '', keys: config.keys, maxInputRows: config.maxInputRows })

  // Node's default for an uncaught exception is to die mid-frame, leaving the
  // alt screen and a half-painted line behind. Restore first, leave the stack in
  // both places, then exit with a code the shell can see.
  const crash = (scope, error) => {
    const text = `clinode 崩溃（${scope}）：${error?.stack ?? String(error)}\n`
    try { hostLog.append(text) } catch { /* logging must not mask the crash */ }
    try { screen.stop() } catch { /* already stopped */ }
    try { restoreStdout() } catch { /* stdout may be gone */ }
    process.stderr.write(text)
    process.exit(1)
  }
  process.on('uncaughtException', (error) => crash('uncaughtException', error))
  // A stray rejection is usually a handled-but-forgotten promise; log it and
  // keep the app alive rather than killing a session over it.
  process.on('unhandledRejection', (reason) => {
    const text = `clinode 未处理的拒绝：${reason?.stack ?? String(reason)}\n`
    try { hostLog.append(text) } catch { /* ignore */ }
    workspace.notice = `内部错误：${reason?.message ?? String(reason)}（详见 host.log）`
    scheduleRender()
  })

  let disposed = false
  let scheduled = false

  const render = () => {
    scheduled = false
    if (disposed) return
    const frame = workspace.render(screen.size)
    screen.paint(frame.lines, frame.cursor)
  }

  const scheduleRender = () => {
    if (scheduled || disposed) return
    scheduled = true
    setTimeout(render, 16)
  }

  const handlersFor = (ws, tab) => ({
    onDelta: (text) => {
      ws.appendStream(text)
      scheduleRender()
    },
    onStreamStart: () => {
      // Block boundaries are already visible through the tool events below;
      // prefixing them put a marker on every streamed chunk.
      scheduleRender()
    },
    onReasoning: (text) => {
      if (process.env.CLINODE_SHOW_REASONING !== '1') return
      ws.appendReasoning(text)
      scheduleRender()
    },
    onEvent: (event) => {
      // Whether the answer is already on screen must be read before endStream
      // closes the block: a streamed message only closes, an unstreamed one is
      // inserted. The live path must not re-add what send() or the stream
      // already drew (that duplication was F1 in the live audit).
      const last = ws.chat.at(-1)
      const streaming = last !== undefined && last.role === 'assistant' && last.streaming === true
      if (event.type === 'assistant/message') ws.endStream()
      // Stream lifecycle is a UI concern (close the open assistant block before
      // a tool starts); the *content* of every event comes from one shared
      // mapping, so a restored transcript looks exactly like a live one.
      if (event.type === 'turn/end') ws.endStream()
      if (event.type === 'tool/call') ws.endReasoning()
      if (String(event.type).startsWith('approval/')) ws.push('system', `⚑ ${event.type}`)
      try {
        ws.applyEntries(liveEntries(event, { streaming }))
      } catch (error) {
        hostLog.append(`[event] ${String(event.type)} -> ${error?.stack ?? String(error)}\n`)
      }
      scheduleRender()
    },
    onApproval: (request, resolve) => {
      const tool = String(request?.toolName ?? request?.tool ?? '')
      // A tool the user answered `a` for is auto-allowed for *this tab's*
      // conversation. The host has no "always" outcome, so the answer each time
      // is still `allowed-once`; the remembering is ours, and it is visible in
      // the status line and `:auto`.
      if (tool !== '' && tab.autoApproved.has(tool)) {
        resolve('allowed-once')
        ws.push('system', `· 自动允许 ${tool}（本会话白名单；:auto 查看）`)
        scheduleRender()
        return true
      }
      ws.approval = { request, resolve }
      ws.push(
        'system',
        `⚑ 审批请求：${String(request.toolName ?? 'tool')} — ${String(request.reason ?? '需要授权')}\ny 允许一次  a 本会话允许 ${String(request.toolName ?? 'tool')}  n 拒绝  Esc 取消`,
      )
      scheduleRender()
      return true
    },
    onState: (state) => {
      ws.busy = state === 'working'
      if (state === 'idle') {
        ws.endStream()
        // A turn is where a session id first exists: that is the moment worth
        // remembering, not every keystroke.
        persist()
      }
      scheduleRender()
    },
  })

  // Tabs: one Workspace + one Conversation each. A background turn keeps
  // streaming into its own transcript — only the active tab is painted, so the
  // cost of another tab is its state, not a second screen.
  const tabs = []
  let active = 0
  let conversation

  /**
   * Tabs worth remembering.
   *
   * A tab with no session has nothing to restore — persisting it grew the strip
   * by one empty tab per run (six runs, six blank tabs). The active index is
   * clamped to the survivors.
   */
  const savedTabs = () => {
    const kept = tabs
      .map((tab) => ({ sessionId: tabSessionId(tab, tab.conversation.sessionId()), root: tab.ws.cwd }))
      .filter((entry) => typeof entry.sessionId === 'string' && entry.sessionId !== '')
    return kept
  }

  /** Label every tab; a single tab shows nothing so the header stays quiet. */
  const labelTabs = () => {
    tabs.forEach((tab, index) => {
      tab.ws.tabsLabel = tabs.length > 1 ? `[${String(index + 1)}${index === active ? '*' : ''}]` : ''
    })
  }

  /**
   * Load the launch-directory tree into a workspace.
   *
   * Tabs used to be created without it: a new tab opened on an empty left pane,
   * because only the first workspace was seeded after mount. Every tab now gets
   * the same starting tree, and `:cd` / `o` move it from there.
   * @param {object} ws - the workspace to seed.
   * @returns {Promise<void>} resolves once the root row has its children.
   */
  const HOME = String(process.env.HOME ?? '').replace(/\/+$/, '')
  const samePath = (a, b) => String(a).replace(/\/+$/, '') === String(b).replace(/\/+$/, '')
  let launchRootCache

  /**
   * Where the tree should start.
   *
   * Launching `dsh clinode` from `~` used to root the tree at `$HOME` — and since
   * `:root` returns to the launch directory, that made the home directory a
   * place you could fall into and never leave. When the launch directory *is*
   * home, start at the most recent project instead and say so.
   * @returns {Promise<{path: string, moved: boolean}>} the root to seed.
   */
  const launchRoot = () => {
    launchRootCache ??= (async () => {
      const here = fs.processPath(await fs.resolve('.'))
      if (HOME === '' || !samePath(here, HOME)) return { path: here, moved: false }
      const records = await query.listSessions().catch(() => [])
      const candidates = records
        .map((record) => ({
          path: String(record?.header?.cwd ?? '').replace(/\/+$/, ''),
          at: Number(record?.header?.updatedAt ?? record?.header?.createdAt ?? 0),
        }))
        .filter((item) => item.path !== '' && !samePath(item.path, HOME))
        .sort((a, b) => b.at - a.at)
      return candidates.length > 0 ? { path: candidates[0].path, moved: true } : { path: here, moved: false }
    })()
    return launchRootCache
  }

  const seedTree = async (ws, rootPath) => {
    const rootTarget = await fs.resolve(rootPath ?? (await launchRoot()).path)
    const cwd = fs.processPath(rootTarget)
    const root = {
      name: cwd.replace(/^\/home\/[^/]+/, '~'),
      type: 'directory',
      target: rootTarget,
      depth: 0,
      expanded: true,
      children: await readChildren(fs, rootTarget),
    }
    assignDepths([root])
    ws.nodes = [root]
    ws.cursor = 0
    ws.cwd = cwd
  }

  /**
   * Load a tree into a tab, reporting failure instead of swallowing it.
   * @param {object} ws - the workspace to seed.
   * @param {string} [root] - root path; the launch root when omitted.
   * @returns {Promise<boolean>} true when the tree loaded.
   */
  const seedTab = async (ws, root) => {
    try {
      await seedTree(ws, root)
      scheduleRender()
      return true
    } catch (error) {
      // An empty pane with no reason is indistinguishable from a bug.
      ws.push('system', `无法加载目录：${error?.message ?? String(error)}`)
      scheduleRender()
      return false
    }
  }

  /**
   * Create a tab and its conversation (not activated).
   * @param {object} [options] - {seed: false} defers the directory listing to the
   *   caller, so a restored tab is listed once instead of twice.
   * @returns {object} the tab.
   */
  const openTab = ({ seed = true } = {}) => {
    // No cwd yet: the header must not flash the launch directory for the few
    // milliseconds before seedTree picks the real root.
    const ws = new Workspace({ cwd: '', model: workspace.model, keys: config.keys, maxInputRows: config.maxInputRows })
    // `identity` is the session this tab *means*, independent of whether a live
    // agent exists right now. A failed resume must not overwrite it.
    // Attachments, the `a` allowlist and the policy cursor are tab state: a
    // file staged here must never be sent from another tab.
    const tab = {
      id: tabs.length + 1,
      ws,
      conversation: null,
      identity: undefined,
      staged: [],
      autoApproved: new Set(),
      policyIndex: 0,
      sendSeq: 0,
    }
    tab.conversation = openConversation(ctx, handlersFor(ws, tab))
    tabs.push(tab)
    // Fire and forget: a slow directory listing must not block Ctrl-N.
    if (seed) void seedTab(ws)
    return tab
  }

  /** Make a tab visible and give it the keyboard. */
  const activate = (index) => {
    if (tabs.length === 0) return
    active = ((index % tabs.length) + tabs.length) % tabs.length
    workspace = tabs[active].ws
    conversation = tabs[active].conversation
    labelTabs()
    persist()
    render()
  }

  /** Stop following a relayed session; safe to call when not following. */
  const stopFollow = (tab) => {
    if (tab?.follow === undefined || tab.follow === null) return
    try {
      tab.follow.client.stop()
    } catch {
      // A dead socket needs no ceremony.
    }
    tab.follow = null
    tab.ws.bridge = null
  }

  /**
   * Apply one relayed token frame.
   * @param {object} tab - the following tab.
   * @param {object} message - {kind, text}.
   */
  const applyRelayedFrame = (tab, message) => {
    const ws = tab.ws
    const kind = String(message.kind ?? '')
    if (kind === 'start') {
      ws.endStream()
      ws.endReasoning()
      tab.follow.streamed = false
    } else if (kind === 'chunk') {
      ws.appendStream(String(message.text ?? ''))
      tab.follow.streamed = true
    } else if (kind === 'reasoning') {
      ws.appendReasoning(String(message.text ?? ''))
    } else if (kind === 'end') {
      ws.endStream()
      ws.endReasoning()
    }
    if (ws === workspace) scheduleRender()
  }

  /**
   * Apply one relayed durable event. The streamed text already reached the
   * screen, so the final `assistant/message` only closes the block.
   * @param {object} tab - the following tab.
   * @param {object} message - {event}.
   */
  const applyRelayedEvent = (tab, message) => {
    const event = message.event
    if (event?.type === 'assistant/message' && tab.follow?.streamed === true) {
      tab.ws.endStream()
      tab.follow.streamed = false
      if (tab.ws === workspace) scheduleRender()
      return
    }
    tab.ws.applyEntries(eventEntries(event))
    if (tab.ws === workspace) scheduleRender()
  }

  /**
   * The relay's ring no longer covers us: take a fresh snapshot.
   * @param {object} tab - the following tab.
   * @param {string} id - session id.
   */
  const resnapshot = (tab, id) => {
    readSessionEvents(query, id)
      .then((events) => {
        tab.ws.applyReplay(replayEntries(events, { turns: config.replayTurns }))
        if (tab.ws === workspace) scheduleRender()
      })
      .catch(() => {
        // A failed re-read leaves the last painted frame in place.
      })
  }

  /**
   * Subscribe to another process's session.
   * @param {object} tab - the tab.
   * @param {string} id - session id.
   */
  const startFollow = (tab, id) => {
    stopFollow(tab)
    if (config.bridge !== true) return
    const path = resolveBridgePath(config.bridgePath)
    const client = new BridgeClient({
      path,
      sessionIds: [id],
      onFrame: (message) => {
        if (tab.follow !== null) applyRelayedFrame(tab, message)
      },
      onEvent: (message) => {
        if (tab.follow !== null) applyRelayedEvent(tab, message)
      },
      onReset: () => resnapshot(tab, id),
      onStatus: (status) => {
        tab.ws.bridge = status.kind === 'connected' ? 'connected' : status.kind
        if (tab.ws === workspace) scheduleRender()
      },
    })
    tab.follow = { client, id, streamed: false }
    client.start()
  }

  /**
   * Read a session, resume it, and paint it into a tab.
   *
   * The order is deliberate: resume first, replay only once we know the outcome.
   * If resume fails, the tab keeps its identity and either shows a read-only
   * view (startup, `r`) or is left completely untouched (an explicit pick while
   * another conversation is live).
   * @param {object} tab - the tab to fill.
   * @param {string} id - session id.
   * @param {object} [options] - {turns, allowReadOnly, announce}.
   * @returns {Promise<{ok: boolean, kind?: string, replay?: object}>} outcome.
   */
  const loadSession = async (tab, id, { turns = config.replayTurns, allowReadOnly = false, announce = true } = {}) => {
    let events = []
    let readError
    try {
      events = await readSessionEvents(query, id)
    } catch (error) {
      readError = error
    }
    const replay = replayEntries(events, { turns })
    const outcome = await tab.conversation.adopt(id)
    const decision = restoreOutcome(tab, { id, outcome, allowReadOnly })
    if (!decision.ok) {
      const reason = String(outcome.error?.message ?? outcome.error ?? '未知原因')
      if (decision.kind === 'busy') busySessions.add(id)
      tab.ws.readOnly = tab.readOnly
      if (allowReadOnly) tab.ws.applyReplay(replay)
      // The session is owned by another process: if that process publishes to
      // the relay, follow it live instead of leaving a frozen snapshot.
      if (decision.kind === 'busy' && allowReadOnly) startFollow(tab, id)
      const text = decision.kind === 'busy'
        ? `⚠ 这条会话正被另一个进程（网页版/另一个终端）占用：${reason}
已保留当前内容，未另建会话；到那边关闭它，或在只读视图里按 r 重试。`
        : decision.kind === 'missing'
          ? `⚠ 找不到这条会话的日志：${reason}
可能已被归档或删除；:session 里可以换一条。`
          : `⚠ 恢复失败：${reason}
已保留当前内容；按 r 重试。`
      tab.ws.push('system', text)
      if (!allowReadOnly) tab.ws.readOnly = null
      return { ok: false, kind: decision.kind, replay }
    }
    tab.ws.readOnly = null
    stopFollow(tab)
    busySessions.delete(id)
    tab.ws.applyReplay(replay)
    if (announce) {
      const tools = replay.entries.filter((entry) => entry.kind === 'tool-start').length
      const shown = Math.min(turns, replay.totalTurns)
      tab.ws.push('system', `── 已恢复 ${id}（最近 ${String(shown)} 轮 / ${String(tools)} 次工具调用${readError === undefined ? '' : '；日志读取失败，仅接续了上下文'}）──`)
    }
    scheduleRender()
    return { ok: true, replay }
  }

  // Tab one is seeded exactly once, by the restore block below: it knows whether
  // a remembered root beats the launch root. Seeding it here too listed the same
  // directory twice on every cold start.
  openTab({ seed: false })
  workspace = tabs[0].ws
  conversation = tabs[0].conversation
  // Stage the pipe only now: the Workspace built above is replaced by the
  // opening tab's, and a draft written before that replacement is never painted.
  if (pipe !== null) stagePipe(workspace, pipe)

  /**
   * Remember the tab strip, debounced: a burst of typing must not become a
   * burst of writes. `finish()` flushes it synchronously.
   */
  let persistTimer = null
  const persist = () => {
    if (persistTimer !== null) clearTimeout(persistTimer)
    persistTimer = setTimeout(() => {
      persistTimer = null
      saveState({ active, tabs: savedTabs() }).catch(() => {
        // Remembering is a convenience; losing it must not break the session.
      })
    }, 250)
  }

  const finish = async (code = 0) => {
    if (disposed) return
    disposed = true
    try {
      await saveState({ active, tabs: savedTabs() })
    } catch {
      // Losing the tab strip on exit is survivable.
    }
    for (const tab of tabs) stopFollow(tab)
    if (relay.ok === true) {
      try {
        await relay.stop()
      } catch {
        // The socket is unlinked on the next successful start anyway.
      }
    }
    for (const tab of tabs) {
      try {
        await tab.conversation.dispose()
      } catch {
        // A failed flush must not strand the terminal.
      }
    }
    screen.stop()
    restoreStdout()
    hostLog.close()
    process.exit(code)
  }

  // ApprovalPolicy is exactly 'ask' | 'never'; anything else throws.
  const POLICIES = ['ask', 'never']

  const intents = {
    quit: () => void finish(0),
    /** Stage one path for the next message. */
    attach: (path) => {
      if (path === '') {
        workspace.notice = '用法：:attach <路径>'
        scheduleRender()
        return
      }
      const tab = tabs[active]
      const ws = tab.ws
      stageFile(path)
        .then((file) => {
          if (!tabs.includes(tab)) return
          tab.staged.push(file)
          ws.attachments = tab.staged.map((item) => `${item.name} ${humanSize(item.size)}`)
          ws.notice = `已加入 ${file.name}（${humanSize(file.size)}），发送时上传`
          scheduleRender()
        })
        .catch((error) => {
          if (!tabs.includes(tab)) return
          ws.notice = `附件失败：${error?.message ?? String(error)}`
          scheduleRender()
        })
    },
    listAttachments: () => {
      const tab = tabs[active]
      if (tab === undefined) return
      if (tab.staged.length === 0) workspace.push('system', '没有待发送的附件')
      else {
        workspace.push('system', `待发送附件（${String(tab.staged.length)}）：`)
        tab.staged.forEach((file, index) => {
          workspace.push('system', `${String(index + 1)}. ${file.name}  ${humanSize(file.size)}  ${file.path}`)
        })
      }
      scheduleRender()
    },
    dropAttachments: (index) => {
      const tab = tabs[active]
      if (tab === undefined) return
      if (index === '') tab.staged = []
      else {
        const at = Number(index) - 1
        if (Number.isInteger(at) && at >= 0 && at < tab.staged.length) tab.staged.splice(at, 1)
      }
      workspace.attachments = tab.staged.map((item) => `${item.name} ${humanSize(item.size)}`)
      workspace.notice = tab.staged.length === 0 ? '附件已清空' : `剩余 ${String(tab.staged.length)} 个附件`
      scheduleRender()
    },
    /** `:model` lists the routes; `:model <model>` / `:model <provider>/<model>` switches. */
    model: (arg) => {
      const tab = tabs[active]
      const ws = tab?.ws ?? workspace
      const conv = tab?.conversation ?? conversation
      const listing = async () => {
        const providers = []
        for (const provider of llm.listProviders()) {
          const id = provider.id ?? provider.name
          let models = []
          try {
            models = await llm.listModels(id)
          } catch {
            models = []
          }
          providers.push(`${String(id)}: ${models.length === 0 ? '(无模型)' : models.map((model) => String(model?.id ?? model?.name ?? model)).join(', ')}`)
        }
        return providers
      }
      if (arg === '') {
        listing()
          .then((providers) => {
            ws.push('system', `当前模型：${ws.model === '' ? '(未定)' : ws.model}`)
            ws.push('system', `可用路由：\n${providers.join('\n')}`)
            ws.push('system', '切换：:model <模型> 或 :model <路由>/<模型>（会开启新会话，旧会话可用 :session 找回）')
            scheduleRender()
          })
          .catch((error) => {
            ws.notice = `读取模型失败：${error?.message ?? String(error)}`
            scheduleRender()
          })
        return
      }
      conv
        .setModel(arg)
        .then((picked) => {
          if (tab === undefined || !tabs.includes(tab)) return
          ws.model = `${picked.provider}/${picked.model}`
          // `setModel` drops the live Agent, so the next send starts a *new*
          // session. Keeping the old identity/transcript here made the tab
          // remember the old id while the user was looking at a new (empty)
          // conversation — the exact orphan this project exists to prevent.
          tab.identity = undefined
          tab.autoApproved.clear()
          tab.policyIndex = 0
          ws.autoApproved = []
          stopFollow(tab)
          ws.readOnly = null
          ws.chat = []
          ws.chatCursor = 0
          ws.scroll = 0
          ws.find = null
          ws.push('system', `已切到 ${picked.provider} / ${picked.model}，下一轮启用（新会话；旧会话可用 :session 找回）`)
          persist()
          scheduleRender()
        })
        .catch((error) => {
          // The route is resolved before the live agent is dropped, so a bad
          // name leaves the current conversation untouched — say that.
          if (tab === undefined || !tabs.includes(tab)) return
          ws.notice = `未切换，当前会话保留：${error?.message ?? String(error)}`
          scheduleRender()
        })
    },
    /** Start over: fresh Agent, fresh Session, empty transcript. */
    newSession: () => {
      const tab = tabs[active]
      const ws = tab?.ws ?? workspace
      const conv = tab?.conversation ?? conversation
      conv
        .restart()
        .then(() => {
          if (tab === undefined || !tabs.includes(tab)) return
          tab.identity = undefined
          tab.autoApproved.clear()
          tab.policyIndex = 0
          stopFollow(tab)
          ws.autoApproved = []
          ws.readOnly = null
          ws.chat = []
          ws.chatCursor = 0
          ws.scroll = 0
          ws.find = null
          ws.push('system', '新会话已开始（旧会话可用 :session 找回）')
          persist()
          scheduleRender()
        })
        .catch((error) => {
          if (tab === undefined || !tabs.includes(tab)) return
          ws.notice = `新会话失败：${error?.message ?? String(error)}`
          scheduleRender()
        })
    },
    /** Search the transcript and report where the hits are. */
    find: (text) => {
      if (text === '') {
        workspace.notice = '用法：:find <文本>'
        scheduleRender()
        return
      }
      const needle = text.toLowerCase()
      const hits = []
      workspace.chat.forEach((entry, index) => {
        const blob = `${entry.text ?? ''}\n${entry.detail ?? ''}`.toLowerCase()
        if (blob.includes(needle)) hits.push({ entry, index })
      })
      if (hits.length === 0) workspace.push('system', `没有找到「${text}」`)
      else {
        workspace.push('system', `「${text}」命中 ${String(hits.length)} 条：`)
        for (const hit of hits.slice(0, 8)) {
          const line = String(hit.entry.text ?? '').replace(/\s+/gu, ' ').slice(0, 80)
          workspace.push('system', `#${String(hit.index + 1)} ${hit.entry.role}: ${line}`)
        }
        if (hits.length > 8) workspace.push('system', `……另有 ${String(hits.length - 8)} 条`)
        // Jump to the most recent hit: a search you cannot land on is a report,
        // not a tool.
        workspace.chatCursor = hits.at(-1).index
        workspace.scroll = 0
        // Keep the hit list so `n` / `N` can walk it and the rows stay marked.
        workspace.find = { query: text, hits: hits.map((hit) => hit.index), at: hits.length - 1 }
      }
      scheduleRender()
    },
    /**
     * Search every session the host indexes, and let Enter resume one.
     *
     * `:find` searches the transcript in front of you; this is the other
     * question — "where did I see that" — and the host already has the index.
     */
    grep: (text) => {
      if (text === '') {
        workspace.notice = '用法：:grep <文本>（跨会话检索）'
        scheduleRender()
        return
      }
      if (typeof query?.searchSessions !== 'function') {
        workspace.push('system', '· 宿主没有提供跨会话检索（sessionQuery.searchSessions 缺失）')
        scheduleRender()
        return
      }
      workspace.push('system', `正在跨会话搜索「${text}」…`)
      scheduleRender()
      query
        .searchSessions({ query: text, limit: 20 })
        .then((page) => {
          const items = pickerItemsFrom(page)
          workspace.push('system', grepSummary(text, page))
          if (items.length > 0) workspace.picker = { items, index: 0 }
          scheduleRender()
        })
        .catch((error) => {
          workspace.notice = `跨会话检索失败：${error?.message ?? String(error)}`
          scheduleRender()
        })
    },
    /**
     * Copy the selected entry to the terminal's clipboard (OSC 52).
     *
     * The escape goes through the painter stream on purpose: `process.stdout`
     * is quarantined, so writing there would swallow the sequence into the log
     * and the clipboard would silently stay empty.
     */
    yank: (entry) => {
      const source = yankSource(entry)
      if (source === null) {
        workspace.notice = '没有可复制的条目：Tab 把焦点切到对话，再用 j/k 选一条'
        scheduleRender()
        return
      }
      const copied = clipboardSequence(source.text)
      if (copied.sequence === '') {
        workspace.notice = '这条是空的，没有可复制的文本'
        scheduleRender()
        return
      }
      screen.out.write(copied.sequence)
      const cut = copied.truncated ? `（已截断到 ${String(copied.bytes)} 字节）` : ''
      workspace.push('system', `· 已推送${yankLabel(source.role)}${cut}到终端剪贴板（OSC 52：终端禁用时无效）`)
      scheduleRender()
    },
    /**
     * Reconnect a session this tab could not own.
     *
     * It is the same resume path as startup, so a session the other process has
     * since closed simply starts working again.
     */
    refreshSession: () => {
      const tab = tabs[active]
      const id = tab?.ws.readOnly?.id ?? tab?.identity
      if (typeof id !== 'string' || id === '') {
        workspace.notice = '这条标签没有可重连的会话 id'
        scheduleRender()
        return
      }
      workspace.notice = `正在重连 ${id} …`
      scheduleRender()
      loadSession(tab, id, { allowReadOnly: true })
        .then((result) => {
          workspace.notice = result.ok
            ? ''
            : result.kind === 'busy' ? '仍被占用：等对方关闭后再按 r' : '重连失败：看对话栏的原因'
          scheduleRender()
        })
        .catch((error) => {
          workspace.notice = `重连失败：${error?.message ?? String(error)}`
          scheduleRender()
        })
    },
    /** `:replay [n|all]`: re-read the session log and repaint the transcript. */
    replaySession: (arg = '') => {
      const tab = tabs[active]
      const id = tab?.identity ?? tab?.conversation.sessionId()
      if (typeof id !== 'string' || id === '') {
        workspace.notice = '这条标签还没有会话可回放'
        scheduleRender()
        return
      }
      const asked = String(arg).trim()
      const turns = asked === 'all'
        ? Number.POSITIVE_INFINITY
        : Number.isInteger(Number(asked)) && Number(asked) > 0
          ? Number(asked)
          : config.replayTurns
      readSessionEvents(query, id)
        .then((events) => {
          const replay = replayEntries(events, { turns })
          tab.ws.applyReplay(replay)
          const tools = replay.entries.filter((entry) => entry.kind === 'tool-start').length
          tab.ws.push('system', `── 回放 ${String(Number.isFinite(turns) ? Math.min(turns, replay.totalTurns) : replay.totalTurns)} 轮 / ${String(tools)} 次工具调用${tab.ws.readOnly === null ? '' : '（只读）'} ──`)
          scheduleRender()
        })
        .catch((error) => {
          workspace.notice = `回放失败：${error?.message ?? String(error)}`
          scheduleRender()
        })
    },
    /** Where the config lives and what is actually in effect. */
    showConfig: () => {
      const bindings = Object.entries(config.keys).map(([action, key]) => `${action}=${describeKey(key)}`)
      workspace.push('system', [
        `配置文件：${configPath()}`,
        configWarnings.length === 0 ? '配置警告：无' : `配置警告：\n${configWarnings.map((w) => `  - ${w}`).join('\n')}`,
        `键位：${bindings.join('  ')}`,
        `布局：maxInputRows=${String(config.maxInputRows)}  railOnStart=${String(config.railOnStart)}`,
        '（i / : / Enter / Esc / Ctrl-C 是模态语法，不通过配置改）',
      ].join('\n'))
      scheduleRender()
    },
    /** The command palette, in the transcript where it can be read. */
    help: () => {
      workspace.push('system', [
        '命令：',
        '  :attach <路径>   把图片/文件加入下一条消息（上传，不显示）',
        '  :att / :drop [n] 查看 / 清空待发送附件',
        '  :model [路由/名字] 查看路由 / 切换模型（新会话）',
        '  :new             开一个新会话',
        '  :session         历史会话列表，Enter 恢复',
        '  :find <文本>     在对话里找',
        '  :grep <文本>     跨会话全文检索（命中后 Enter 恢复该会话）',
        '  :replay [n|all]  按轮重放当前会话（默认最近 ' + String(config.replayTurns) + ' 轮）',
        '  :config          配置文件位置与当前生效值',
        '  :settings        运行时设置面板（j/k 移动 · Enter 编辑 · r 刷新）',
        '  :e <路径>        按路径打开文件缓冲（:w 保存）',
        '  :cd <目录>        文件树切到该目录（不改变 agent 的 cwd）',
        '  :root            文件树回到启动目录（RAIL 里也可按 O）',
        '  :tabnew / :tabclose  新建 / 关闭标签（Ctrl-N 新建 · Ctrl-P 切换）',
        '  :policy [ask|never]  切换审批策略',
        '  :w / :q / :q!    保存 / 关闭 / 强关文件缓冲',
        '  :log             查看被隔离的宿主日志（最近的）',
        '  :auto [clear]     查看 / 清除本会话自动允许的工具',
        '  :help            这份说明',
        '键位：i 输入 · j/k 移动 · l 打开 · y 复制当前条目 · Tab 切栏 · Enter 展开工具 · Ctrl-U/D 滚动 · w 工作区侧栏',
        '只读会话（被网页版/另一终端占用）里：r 重连，发送会被拒绝；:session 列表里带 ⛔ 的即已知被占用',
        '管道：git diff | dsh clinode 会把输入预填进输入框（Enter 才发送）',
        '搜索：:find <文本> 后按 n / N 在命中间跳，命中处反色高亮',
      ].join('\n'))
      scheduleRender()
    },
    /** Open the runtime settings panel (volatile fields only). */
    /**
     * Show what the stdout quarantine swallowed.
     *
     * The quarantine exists so an adapter's stray `console.log` cannot smear a
     * painted frame. With no way to read it back, "quarantined" meant "silently
     * lost" — including the one line that explains a failure.
     */
    showLog: () => {
      const tail = foreignLines(foreign)
      if (tail.length === 0) {
        workspace.push('system', '隔离日志为空（没有写入被拦下）')
        scheduleRender()
        return
      }
      const status = hostLog.status()
      const disk = status.enabled
        ? `落盘：${status.path}（${String(status.bytes)} 字节${status.truncated ? '，已达上限' : ''}）`
        : status.path === '' ? '落盘：关闭' : `落盘：不可用（${status.error}）`
      workspace.push('system', disk)
      workspace.push('system', `隔离日志：缓冲区 ${String(foreign.length)} 条（上限 ${String(FOREIGN_LIMIT)}），最近 ${String(tail.length)} 行`)
      for (const line of tail) workspace.push('system', line.slice(0, 400))
      scheduleRender()
    },
    /** Point the file tree at any directory (':cd'), keeping the agent put. */
    cd: (path) => {
      if (path === '') {
        workspace.notice = '用法：:cd <目录>（:root 回启动目录）'
        scheduleRender()
        return
      }
      rerootTree(fs, workspace, { path, title: path.split('/').filter(Boolean).at(-1) ?? path })
        .then((name) => {
          workspace.notice = `文件树已切到 ${String(name)}（:root 回启动目录）`
          scheduleRender()
        })
        .catch((error) => {
          workspace.notice = `无法切换：${error?.message ?? String(error)}`
          scheduleRender()
        })
    },
    /** Put the file tree back where it was launched (':root'). */
    root: () => {
      const path = restoreRoot(workspace)
      workspace.notice = path === null ? '文件树本来就在启动目录' : `已回到启动目录 ${path}`
      scheduleRender()
    },
    /** Tabs: each one owns a Workspace and a live Conversation. */
    tabOpen: () => {
      openTab()
      activate(tabs.length - 1)
      scheduleRender()
    },
    tabCycle: (step) => {
      activate(active + step)
      scheduleRender()
    },
    tabClose: () => {
      if (tabs.length < 2) {
        workspace.notice = '只剩一个标签；要退出请 :q'
        scheduleRender()
        return
      }
      const [closed] = tabs.splice(active, 1)
      // A closed tab must stop following the relay and must not leave the
      // host's approval waterfall waiting forever.
      stopFollow(closed)
      if (closed.ws.approval !== null) {
        const pending = closed.ws.approval
        closed.ws.approval = null
        try {
          pending.resolve('cancelled')
        } catch {
          // The request may already be settled.
        }
      }
      closed.staged = []
      void closed.conversation.dispose().catch(() => {})
      activate(Math.min(active, tabs.length - 1))
      persist()
      scheduleRender()
    },
    tabList: () => {
      workspace.push('system', tabs.map((tab, index) => `${index === active ? '▸' : ' '} ${String(index + 1)} ${tab.ws.model || '(默认模型)'}`).join('\n'))
      workspace.push('system', 'Ctrl-N 新建 · Ctrl-P 下一个 · :tabclose 关闭')
      scheduleRender()
    },
    openSettings: () => {
      const load = async () => {
        if (settings === undefined || settings === null) throw new Error('宿主没有提供 settings 服务')
        return rowsFrom(await settings.describe())
      }
      load()
        .then((rows) => {
          workspace.panel = new SettingsPanel(rows)
          scheduleRender()
        })
        .catch((error) => {
          workspace.notice = `设置读取失败：${error?.message ?? String(error)}`
          scheduleRender()
        })
    },
    /** Re-read the forms without losing the cursor. */
    settingsReload: () => {
      settings
        ?.describe()
        .then((descriptors) => {
          workspace.panel?.reload(rowsFrom(descriptors))
          scheduleRender()
        })
        .catch((error) => {
          if (workspace.panel !== null) workspace.panel.notice = `刷新失败：${error?.message ?? String(error)}`
          scheduleRender()
        })
    },
    /** Write one field, then refresh so the panel shows the stored value. */
    settingSave: (row, value) => {
      let next
      try {
        next = coerce(row, value)
      } catch (error) {
        if (workspace.panel !== null) workspace.panel.notice = String(error?.message ?? error)
        scheduleRender()
        return
      }
      writeRow(settings, row, next)
        .then(async () => {
          if (workspace.panel !== null) workspace.panel.notice = `已写入 ${row.label}`
          const descriptors = await settings.describe()
          workspace.panel?.reload(rowsFrom(descriptors))
          scheduleRender()
        })
        .catch((error) => {
          if (workspace.panel !== null) workspace.panel.notice = `写入失败：${error?.message ?? String(error)}`
          scheduleRender()
        })
    },
    answerApproval: (outcome, pending) => {
      try {
        pending.resolve(outcome)
      } catch {
        // A settled request must not throw into the event loop.
      }
      workspace.push('system', outcome === 'allowed-once' ? '· 已允许一次' : outcome === 'rejected' ? '· 已拒绝' : '· 已取消')
      scheduleRender()
    },
    /** Remember one tool for this tab's conversation (`a` in the approval box). */
    allowTool: (tool, pending) => {
      const name = String(tool ?? '')
      if (name === '') return
      const tab = tabs[active]
      if (tab === undefined) return
      tab.autoApproved.add(name)
      tab.ws.autoApproved = [...tab.autoApproved]
      tab.ws.push('system', `· 本会话内自动允许 ${name}（:auto 查看，:auto clear 清除）`)
      scheduleRender()
      return pending
    },
    /** `:auto` lists the session allowlist; `:auto clear` empties it. */
    listAutoAllow: (arg) => {
      const tab = tabs[active]
      if (tab === undefined) return
      if (arg === 'clear' || arg === 'off') {
        tab.autoApproved.clear()
        tab.ws.autoApproved = []
        tab.ws.push('system', '· 已清除本会话的自动允许名单')
      } else if (tab.autoApproved.size === 0) {
        tab.ws.push('system', '本会话没有自动允许的工具（审批弹窗里按 a 可加入）')
      } else {
        tab.ws.push('system', `本会话自动允许：${[...tab.autoApproved].join(', ')}（:auto clear 清除）`)
      }
      scheduleRender()
    },
    listSessions: () => {
      query
        .listSessions()
        .then((records) => {
          if (process.env.CLINODE_DEBUG === '1' && records[0] !== undefined) {
            workspace.push('system', `records[0] keys: ${Object.keys(records[0]).join(', ')}`)
          }
          // SessionRecord is {header, live, persisted, formatStatus}: everything
          // human-readable lives in `header`, not at the top level.
          const items = records
            .map((record) => {
              const header = record.header ?? {}
              const id = header.id ?? record.sessionId ?? '(unknown)'
              const title = header.title ?? header.id ?? '(untitled)'
              return {
                id,
                // A session we already know another process owns gets a marker:
                // the host exposes no "who holds the lock" query, so the only
                // reliable signal is a resume that failed.
                title: busySessions.has(id) ? `${String(title)} ⛔` : String(title),
                cwd: header.cwd ?? '',
                updatedAt: header.updatedAt ?? header.createdAt ?? 0,
              }
            })
            .sort((a, b) => Number(b.updatedAt) - Number(a.updatedAt))
            .slice(0, 200)
          const picker = { items, index: 0 }
          workspace.picker = picker
          scheduleRender()
          // Headers carry no title; the fold lives in session/title events. Each
          // fold costs ~167ms, so only the newest page is asked for, after the
          // list is already usable, and the patch is discarded if the picker
          // moved on.
          const wanted = items.slice(0, 20).map((item) => item.id)
          if (wanted.length > 0) {
            readTitlesFor(query, wanted)
              .then((titles) => {
                if (workspace.picker !== picker || titles.size === 0) return
                for (const item of picker.items) {
                  const title = titles.get(item.id)
                  if (typeof title === 'string' && title !== '') {
                    item.title = busySessions.has(item.id) ? `${title} ⛔` : title
                  }
                }
                scheduleRender()
              })
              .catch(() => {
                // Titles are decoration; the ids alone remain usable.
              })
          }
        })
        .catch((error) => {
          workspace.notice = `列出会话失败：${error?.message ?? String(error)}`
          scheduleRender()
        })
    },
    pickSession: (item) => {
      const tab = tabs[active]
      if (tab.identity === item.id || conversation.sessionId() === item.id) {
        workspace.push('system', `已经在这个会话里：${item.id}`)
        scheduleRender()
        return
      }
      workspace.push('system', `正在恢复会话 ${item.id} …`)
      scheduleRender()
      // A pick while another conversation is live must be non-destructive: the
      // current agent and transcript stay until the resume actually succeeds.
      loadSession(tab, item.id, { allowReadOnly: false })
        .then((result) => {
          if (result.ok) {
            workspace.push('system', `已接续会话 ${item.id}（上下文已恢复，可以直接接着问）`)
          } else {
            workspace.notice = result.kind === 'busy'
              ? '这条会话被另一进程占用：未切换，原对话保留'
              : '恢复失败：未切换，原对话保留'
          }
          scheduleRender()
        })
        .catch((error) => {
          workspace.push('system', `恢复失败：${error?.message ?? String(error)}`)
          scheduleRender()
        })
    },
    /** The command palette, in the transcript where it can be read. */
    writeBuffer: () => {
      if (workspace.buffer === null) {
        workspace.notice = '没有打开的文件'
        scheduleRender()
        return
      }
      const text = workspace.bufferText()
      const name = workspace.buffer.name
      fs
        .writeText(workspace.buffer.node.target, text)
        .then(() => {
          workspace.markSaved()
          workspace.notice = `已写入 ${name}（${String(text.split('\n').length)} 行）`
          scheduleRender()
        })
        .catch((error) => {
          workspace.notice = `写入失败：${error?.message ?? String(error)}`
          scheduleRender()
        })
    },
    closeBuffer: (force) => {
      if (workspace.buffer === null) return
      if (workspace.buffer.dirty === true && force !== true) {
        workspace.notice = '有未保存改动：:w 保存，:q! 强关'
        scheduleRender()
        return
      }
      workspace.buffer = null
      scheduleRender()
    },
    /**
     * Stop the turn in progress without losing what is queued behind it.
     *
     * This is the third leg of the core loop (send / stop / see why). Without
     * it, a turn that runs away could only be escaped by quitting the process,
     * which also threw away the conversation being written.
     */
    cancelTurn: () => {
      const stopped = conversation.cancel({ keepInbox: true })
      if (stopped) {
        workspace.push('system', '· 已请求停止本轮（排队消息保留，稍后会写出结束原因）')
      } else {
        workspace.push('system', '· 当前没有运行中的一轮可停止')
      }
      scheduleRender()
    },
    cyclePolicy: (arg = '') => {
      const tab = tabs[active]
      if (tab === undefined) return
      // `:policy ask` / `:policy never` set it outright; bare `:policy` cycles.
      // The cursor is per tab: each tab has its own Agent/policy.
      const explicit = POLICIES.includes(arg)
      if (explicit) tab.policyIndex = POLICIES.indexOf(arg)
      else tab.policyIndex = (tab.policyIndex + 1) % POLICIES.length
      const next = POLICIES[tab.policyIndex]
      const ws = tab.ws
      tab.conversation
        .ensure()
        .then((live) => {
          approval.setPolicy(live, next)
          ws.push('system', `审批策略 → ${next}`)
        })
        .catch((error) => {
          ws.push('system', `审批策略切换失败：${error?.message ?? String(error)}`)
        })
        .finally(() => scheduleRender())
    },
    send: (text) => {
      const tab = tabs[active]
      if (tab === undefined) return
      const ws = tab.ws
      const conv = tab.conversation
      // A read-only session has no live agent here on purpose: writing into a
      // log another process owns would corrupt it, and silently opening a new
      // session instead is the bug that lost the tab identity.
      if (ws.readOnly !== null) {
        ws.notice = `只读：这条会话被另一进程占用（${ws.readOnly.kind}），发送被拒绝；到那边关闭它，再按 r 重连`
        scheduleRender()
        return
      }
      ws.endStream()
      const userEntry = ws.push('user', text)
      ws.busy = true
      scheduleRender()
      // Uploads are committed before the message is appended, exactly like the
      // browser does it: a failed upload must not leave a message that claims an
      // attachment the session never received.
      // Capture the tab/workspace/conversation now: after an await, the user
      // may have switched tabs, and a late-bound global sent the message into
      // the wrong session while the originating tab stayed "working" forever.
      const pending = tab.staged
      tab.staged = []
      ws.attachments = []
      const draft = userEntry.text
      const seq = (tab.sendSeq += 1)
      const restore = (error) => {
        if (!tabs.includes(tab)) return
        // A later send may already be running; only this attempt may clear
        // "working", and only if it is still the newest attempt.
        if (tab.sendSeq === seq) ws.busy = false
        const at = ws.chat.indexOf(userEntry)
        if (at >= 0) ws.chat.splice(at, 1)
        ws.chatCursor = Math.max(0, ws.chat.length - 1)
        // Keep anything attached while the upload was in flight.
        tab.staged = [...pending, ...tab.staged]
        ws.attachments = tab.staged.map((item) => `${item.name} ${humanSize(item.size)}`)
        // Do not overwrite a draft the user started while the upload failed.
        if (ws.input === '') ws.input = draft
        ws.push('system', `发送失败：${error?.message ?? String(error)}`)
        scheduleRender()
      }
      toParts(pending, attachments)
        .then((parts) => {
          if (!tabs.includes(tab)) return undefined
          return conv.send(text, parts)
        })
        .then(() => {
          // The first send of a fresh tab is what gives it an identity worth
          // remembering; a restored tab already has one. Read the identity from
          // the captured tab, never from tabs[active].
          if (!tabs.includes(tab)) return
          tab.identity = identityAfterSend(tab.identity, conv.sessionId())
          persist()
        })
        .catch(restore)
    },
    /** Open a file by path, whether or not the tree is showing it. */
    edit: (path) => {
      if (path === '') {
        workspace.notice = '用法：:e <路径>'
        scheduleRender()
        return
      }
      const ws = workspace
      const previous = ws.buffer
      if (previous !== null && previous.dirty === true) {
        ws.notice = '有未保存改动：:w 保存，:q! 强关后再打开别的文件'
        scheduleRender()
        return
      }
      fs.resolve(path)
        .then((target) => {
          const begun = ws.beginBuffer({
            name: path.split('/').filter(Boolean).at(-1) ?? path,
            type: 'file',
            target,
          })
          if (begun === null) return null
          scheduleRender()
          return fs.readText(target).then((text) => {
            ws.fillBuffer(text)
            scheduleRender()
          })
        })
        .catch((error) => {
          ws.buffer = previous
          ws.notice = `无法打开：${error?.message ?? String(error)}`
          scheduleRender()
        })
    },
    expand: (node) => {
      readChildren(fs, node.target)
        .then((children) => {
          node.children = children
          assignDepths(workspace.nodes)
          scheduleRender()
        })
        .catch((error) => {
          node.loaded = false
          workspace.notice = `无法展开：${error?.message ?? String(error)}`
          scheduleRender()
        })
    },
    open: (node) => {
      const ws = workspace
      const previous = ws.buffer
      if (previous !== null && previous.dirty === true) {
        ws.notice = '有未保存改动：:w 保存，:q! 强关后再打开别的文件'
        scheduleRender()
        return
      }
      if (ws.beginBuffer(node) === null) return
      scheduleRender()
      fs.readText(node.target)
        .then((text) => {
          ws.fillBuffer(text)
          scheduleRender()
        })
        .catch((error) => {
          ws.buffer = previous
          ws.notice = `无法读取：${error?.message ?? String(error)}`
          scheduleRender()
        })
    },
  }

  screen.onResize = () => {
    screen.previous = []
    scheduleRender()
  }

  screen.start()

  // Keys are live from the moment the alternate screen is up: a cold start must
  // not silently eat what is typed while the log and the first tree are read.
  // Paste is decoded as an event, not as keys: its newlines are content, and
  // treating them as Enter truncated every multi-line paste to its first line.
  const input = createInputDecoder()
  screen.onKey = (chunk) => {
    for (const event of input.push(chunk)) {
      if (event.type === 'paste') {
        workspace.insertText(event.value)
        continue
      }
      const key = event.value
      // Tab keys are the plugin's, not the workspace's: they never reach a
      // modal, so nothing can swallow them. Bindings come from the config.
      if (key === config.keys.newTab) {
        openTab()
        activate(tabs.length - 1)
        continue
      }
      if (key === config.keys.nextTab) {
        activate(active + 1)
        continue
      }
      // A single bad key path must not take the terminal down: a crash here
      // restores the screen and drops the user back to the shell with no clue.
      try {
        workspace.handleKey(key, intents)
      } catch (error) {
        const label = key === '\r' ? 'Enter' : JSON.stringify(key)
        hostLog.append(`[key] ${label} -> ${error?.stack ?? String(error)}\n`)
        workspace.notice = `按键处理失败（${label}）：${error?.message ?? String(error)}（详见 host.log）`
      }
    }
    scheduleRender()
  }

  // Restore the tab strip: adopt each remembered session and replay the tail of
  // its log, so the pane shows what you were doing — an empty box after a
  // restart is the failure this feature exists to prevent.
  /**
   * Adopt one remembered session into a tab, replaying its visible history.
   * @param {object} tab - the tab to fill.
   * @param {object} entry - a remembered {sessionId, root}.
   * @returns {Promise<boolean>} true when the session was adopted.
   */
  const restoreTab = async (tab, entry) => {
    const id = entry?.sessionId
    if (typeof id !== 'string' || id === '') return false
    // The tab already *means* this session (it came from tabs.json). Recording
    // that before the attempt is what keeps a busy session in the tab strip: the
    // failure branch is forbidden from changing identity, so it must already be
    // right.
    tab.identity = id
    const result = await loadSession(tab, id, { allowReadOnly: true })
    return result.ok
  }

  let restored = 0
  let remembered = null
  try {
    const saved = await loadState()
    if (saved !== null && saved.tabs.length > 0) remembered = saved
  } catch {
    // A broken or unreadable state file costs a fresh tab, nothing more.
  }
  const entries = remembered?.tabs ?? []

  /**
   * Seed one tab from its remembered root, falling back to the launch root.
   * @returns {Promise<boolean>} true when the launch root was used.
   */
  const seedRemembered = async (tab, entry) => {
    const root = typeof entry?.root === 'string' && entry.root !== '' ? entry.root : undefined
    await seedTab(tab.ws, root)
    return root === undefined
  }

  // The opening tab is seeded exactly once, here. It used to be seeded at
  // construction *and* again after the restore block, listing the same
  // directory twice on every cold start.
  const firstUsedLaunchRoot = await seedRemembered(tabs[0], entries[0])
  if (await restoreTab(tabs[0], entries[0])) restored += 1
  for (const entry of entries.slice(1)) {
    const tab = openTab({ seed: false })
    await seedRemembered(tab, entry)
    if (await restoreTab(tab, entry)) restored += 1
  }
  if (remembered !== null) {
    activate(Math.min(Number.isInteger(remembered.active) ? remembered.active : 0, tabs.length - 1))
  }

  // Host self-check: `inject` waited for the services, not for their shape.
  // Saying which method is missing in the first frame turns a mid-turn stack
  // trace into one readable line.
  const host = readHostVersion()
  const check = inspectServices((service) => ctx.get(service))
  if (check.missing.length > 0) {
    workspace.push('system', `⚠ 宿主服务不完整：${describeGaps(check.missing).join(', ')} 缺失；这些能力会失败`)
  }
  for (const gap of check.warnings) {
    workspace.push('system', `· 可选能力缺失：${describeGaps([gap]).join(', ')}（对应命令会提示不可用）`)
  }
  for (const warning of configWarnings) workspace.push('system', `⚠ 配置：${warning}`)
  const note = versionNote(host.version)
  if (note.level !== 'ok') {
    workspace.push('system', `· ${note.text}`)
  }

  // The rail groups by the root the pane is showing, and that root only becomes
  // known once the first tab is seeded — so the list is read here, after the
  // first frame. Reading it before the frame would put `listSessions()` (~200ms
  // on a real corpus) in front of an empty alternate screen.
  workspace.push('system', 'dsh-clinode — 键位提示常驻底部状态栏，随模式变化；:help 看全部命令')
  if (restored > 0) {
    workspace.push('system', `已从上次退出恢复 ${String(restored)} 个标签（历史已回放，上下文已接续）`)
  }
  workspace.push(
    'system',
    '审批：approval/request 已接入，y 允许一次 / n 拒绝 / Esc 取消；:policy 在 ask/never 间切换。附件：:attach <路径> 加入下一条消息。',
  )
  render()
  await refreshRail()
  render()

  try {
    const startAt = await launchRoot()
    if (startAt.moved && firstUsedLaunchRoot) {
      tabs[0].ws.push('system', `启动目录是家目录，文件树已切到最近的工作区 ${startAt.path}（:cd <目录> 可换，:root 回这里）`)
    }
    if (process.env.CLINODE_PROBE === '1') {
      const root = tabs[0].ws
      root.push('system', `目录已加载：${String(root.nodes[0]?.children?.length ?? -1)} 项，根=${String(root.nodes[0]?.name)}`)
    }
    const chosen = await conversation.selection()
    workspace.model = `${chosen.provider}/${chosen.model}`
  } catch (error) {
    workspace.notice = `初始化失败：${error?.message ?? String(error)}`
  }

  if (process.env.CLINODE_ACCOUNT_PROBE === '1') {
    try {
      const { probeAccount } = await import('./plugin.js')
      await probeAccount(ctx)
    } catch (error) {
      process.stdout.write(`[acct] probe failed: ${error?.message ?? String(error)}\n`)
    }
  }

  scheduleRender()

  // A pipe arrived but there is no controlling terminal to type on: say so once,
  // leave the screen restored, and exit instead of hanging on a dead keyboard.
  if (pipeWithoutTty) {
    workspace.notice = PIPE_NO_TTY
    scheduleRender()
    setTimeout(() => void finish(2), 80)
    return
  }

  process.on('SIGINT', () => void finish(130))
  process.on('SIGTERM', () => void finish(143))
  // Signals are not the only way out: a throw, a failed assertion or any other
  // `process.exit` also leaves the caller in the alternate screen with a raw
  // stdin, which looks like a hung terminal until they run `reset`. `stop()` is
  // idempotent, so this hook costs nothing when `finish()` already ran.
  process.on('exit', () => {
    try {
      screen.stop()
      restoreStdout()
      hostLog.close()
    } catch {
      // Nothing left to restore on the way out.
    }
  })
}

/**
 * Credential route probe: the Web surface signs in with the DeepSeek account,
 * so the terminal must be able to run on `deepseek-account` instead of the
 * API-key route. Gated by CLINODE_ACCOUNT_PROBE so it never runs by accident.
 */
export async function probeAccount(ctx) {
  const out = (text) => process.stdout.write(`${text}\n`)
  const llm = ctx.get('llm')
  const providers = llm.listProviders()
  out(`[acct] providers: ${providers.map((p) => p.id ?? p.name ?? '?').join(', ')}`)
  for (const provider of providers) {
    const id = provider.id ?? provider.name
    try {
      const models = await llm.listModels(id)
      out(`[acct] ${String(id)} models: ${models.map((m) => m.id ?? m.name).slice(0, 6).join(', ')}`)
    } catch (error) {
      out(`[acct] ${String(id)} models: ERROR ${error?.message ?? String(error)}`)
    }
  }
}
