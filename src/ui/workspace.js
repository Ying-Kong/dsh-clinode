/**
 * The workspace: vim-style modal state, the file tree, the chat pane, and the
 * frame they compose into.
 *
 * This module is deliberately free of DSH imports — it renders a state object
 * and translates keys into intents. The plugin wires those intents to services,
 * which keeps the UI testable without a terminal or an Agent.
 *
 * @module dsh-clinode/ui/workspace
 */

import { DEFAULT_KEYS } from '../config.js'
import { pad, padStart, stringWidth, truncate, wrapAnsi } from '../term/width.js'
import { sanitizeLine, sanitizeText } from '../term/sanitize.js'
import { formatMarkdownBlocks, markMatches } from './markdown.js'
import { SettingsPanel } from './settings-panel.js'

export const MODES = ['NORMAL', 'INSERT', 'COMMAND']

/** Width of the tree rail, clamped so neither pane can vanish. */
export function treeWidth(columns) {
  return Math.max(22, Math.min(46, Math.floor(columns * 0.32)))
}

/**
 * Wrap one logical line into cell-width-bounded rows.
 * @param {string} line - source line.
 * @param {number} width - available cells.
 * @returns {string[]} rows.
 */
export function wrapLine(line, width) {
  if (width <= 0) return ['']
  if (stringWidth(line) <= width) return [line]
  const rows = []
  let row = ''
  let used = 0
  for (const char of line) {
    const charWidth = stringWidth(char)
    if (used + charWidth > width) {
      rows.push(row)
      row = ''
      used = 0
    }
    row += char
    used += charWidth
  }
  if (row !== '') rows.push(row)
  return rows
}

/** Wrap a block of text into rows. */
export function wrapText(text, width) {
  const rows = []
  for (const line of String(text).split('\n')) rows.push(...wrapLine(line, width))
  return rows
}

/**
 * Index just before the code point that ends at `index`.
 *
 * The buffer stores JS strings, but a caret may never land between the two
 * halves of a surrogate pair: backspace on an emoji used to leave a lone
 * `\uD83D` in the file, which then became U+FFFD on save.
 * @param {string} text - the line.
 * @param {number} index - a code-unit offset.
 * @returns {number} the start of the preceding code point.
 */
function prevCodePointStart(text, index) {
  if (index <= 0) return 0
  const low = text.charCodeAt(index - 1)
  if (low >= 0xdc00 && low <= 0xdfff && index >= 2) {
    const high = text.charCodeAt(index - 2)
    if (high >= 0xd800 && high <= 0xdbff) return index - 2
  }
  return index - 1
}

/**
 * Index just past the code point that starts at `index`.
 * @param {string} text - the line.
 * @param {number} index - a code-unit offset.
 * @returns {number} the end of the code point.
 */
function nextCodePointEnd(text, index) {
  if (index >= text.length) return text.length
  const high = text.charCodeAt(index)
  if (high >= 0xd800 && high <= 0xdbff && index + 1 < text.length) {
    const low = text.charCodeAt(index + 1)
    if (low >= 0xdc00 && low <= 0xdfff) return index + 2
  }
  return index + 1
}

/**
 * Cheap render-time pass for text that is already sanitized at ingestion.
 * Tabs are the one thing kept raw there (a code block may want them in the
 * clipboard), so expand them here; the regex is a fast path for ordinary text.
 * @param {string} text @returns {string}
 */
function renderText(text) {
  const value = String(text ?? '')
  return /[\t\r\x1b]/u.test(value) ? sanitizeText(value) : value
}

/**
 * Clamp a caret to a code-point boundary in `text`.
 * Vertical movement may carry a column into the middle of a surrogate pair on
 * a shorter/different line; leaving it there would let the next edit split the
 * character. @param {string} text @param {number} column @returns {number}
 */
function clampColumn(text, column) {
  const limit = text.length
  let index = Math.max(0, Math.min(limit, Number.isInteger(column) ? column : 0))
  if (index > 0 && index < limit) {
    const code = text.charCodeAt(index)
    if (code >= 0xdc00 && code <= 0xdfff) {
      const previous = text.charCodeAt(index - 1)
      if (previous >= 0xd800 && previous <= 0xdbff) index -= 1
    }
  }
  return index
}

/**
 * Flatten visible tree nodes into rows for display.
 * @param {object[]} nodes - nodes with {name,type,depth,expanded,children?}.
 * @returns {object[]} the visible slice, depth-first.
 */
export function visibleNodes(nodes) {
  const out = []
  const walk = (list) => {
    for (const node of list) {
      out.push(node)
      if (node.type === 'directory' && node.expanded === true && Array.isArray(node.children)) {
        walk(node.children)
      }
    }
  }
  walk(nodes)
  return out
}

export class Workspace {
  /**
   * @param {object} options - initial state.
   * @param {object[]} [options.nodes] - tree roots.
   * @param {string} [options.cwd] - shown in the header.
   */
  constructor({ nodes = [], cwd = '', model = '', keys = {}, maxInputRows } = {}) {
    this.mode = 'NORMAL'
    this.focus = 'tree'
    this.nodes = nodes
    this.cursor = 0
    this.chatCursor = 0
    this.scroll = 0
    this.chat = []
    this.input = ''
    this.command = ''
    this.busy = false
    this.notice = ''
    this.picker = null
    this.buffer = null
    this.approval = null
    this.cwd = cwd
    this.model = model
    // Files staged for the next message. Paths are shown in the status line so
    // an upload is never silently attached or silently forgotten.
    this.attachments = []
    // Tools the user allowed for the rest of this session (`a` in the approval
    // box). The plugin owns the actual policy; this is only the visible mirror.
    this.autoApproved = []
    // The settings modal, when open. Null means the transcript owns the pane.
    this.panel = null
    // Tab strip text, set by the plugin when more than one tab exists.
    this.tabsLabel = ''
    // Active search: {query, hits:[entryIndex], at}. Null when nothing was found yet.
    this.find = null
    // Rows the input box may grow to while showing a multi-line paste.
    this.maxInputRows = Number.isInteger(maxInputRows) && maxInputRows > 0 ? maxInputRows : 6
    // Pipe payload staged into the input box, or null. Kept for the status tag.
    this.piped = null
    // Session ownership: {id, kind} when this tab could not take the write lock.
    this.readOnly = null
    // Live relay status while following another process's session.
    this.bridge = null
    // Only the binding-free commands are remappable; the mode grammar (i / : /
    // Enter / Esc / Ctrl-C) stays fixed so the shell stays teachable.
    this.keys = { ...DEFAULT_KEYS, ...keys }
  }

  /** @returns {object[]} nodes the cursor can land on. */
  visible() {
    return visibleNodes(this.nodes)
  }

  /** The node under the cursor, if any. */
  current() {
    return this.visible()[this.cursor]
  }

  /** Append a chat entry. @param {string} role @param {string} text @param {string} [detail] */
  push(role, text, detail) {
    // System entries are drawn with a `· ` prefix; several callers (turn-end
    // notes, clipboard notices) already carry one, which produced `· ·`.
    if (role === 'system' && typeof text === 'string' && text.startsWith('· ')) text = text.slice(2)
    this.chat.push({
      role,
      text: sanitizeText(text, { tabs: false }),
      detail: typeof detail === 'string' ? sanitizeText(detail, { tabs: false }) : detail,
    })
    this.chatCursor = this.chat.length - 1
    this.scroll = 0
    return this.chat.at(-1)
  }

  /**
   * Open one tool block.
   *
   * A tool call and its result used to be two independent entries: reading a
   * turn meant pairing them by eye, and collapsing one left the other on screen.
   * The host gives every call a `callId` (and every result a `toolCallId`), so
   * the block can own both halves.
   * @param {object} input - {callId, name, summary, args}.
   * @returns {object} the entry, for callers that want to inspect it.
   */
  startTool({ callId, name, summary = '', args = '' }) {
    const label = sanitizeText(String(name ?? 'tool'), { tabs: false })
    const safeSummary = sanitizeText(String(summary ?? ''), { tabs: false })
    const safeArgs = sanitizeText(String(args ?? ''), { tabs: false })
    const entry = {
      role: 'tool',
      callId: callId === undefined || callId === null ? '' : String(callId),
      name: label,
      summary: safeSummary,
      args: safeArgs,
      output: '',
      text: `${label}${safeSummary === '' ? '' : `  ${safeSummary}`}`,
      detail: safeArgs,
      streaming: true,
    }
    this.chat.push(entry)
    this.chatCursor = this.chat.length - 1
    this.scroll = 0
    return entry
  }

  /**
   * Land a tool result on the block its call opened.
   * @param {object} input - {callId, line, detail, isError}.
   * @returns {object} the block that now carries both halves.
   */
  finishTool({ callId, line = '', detail = '', isError = false }) {
    const id = callId === undefined || callId === null ? '' : String(callId)
    let entry
    if (id !== '') {
      for (let index = this.chat.length - 1; index >= 0; index -= 1) {
        const candidate = this.chat[index]
        if (candidate.role === 'tool' && candidate.callId === id) {
          entry = candidate
          break
        }
      }
    }
    // Unpaired (a replayed log, or a host that dropped the id): still show it,
    // because a missing row would read as "the tool produced nothing".
    if (entry === undefined) entry = this.startTool({ callId: id, name: 'tool' })
    entry.output = sanitizeText(String(line ?? ''), { tabs: false })
    entry.outputDetail = sanitizeText(String(detail ?? ''), { tabs: false })
    entry.isError = isError === true
    entry.streaming = false
    entry.text = `${entry.name}${entry.summary === '' ? '' : `  ${entry.summary}`}${entry.output === '' ? '' : `\n${entry.output}`}`
    entry.detail = [entry.args, entry.outputDetail].filter((part) => String(part ?? '') !== '').join('\n')
    return entry
  }

  /**
   * Insert pasted text at the caret.
   *
   * This is why bracketed paste exists: one paste event carries literal
   * newlines, so they are content instead of Enter. Where it lands depends on
   * the mode — the message box while typing, the file buffer at its caret.
   * @param {string} text - literal text from a paste event.
   * @returns {boolean} true when the text landed somewhere.
   */
  insertText(text) {
    const value = String(text ?? '')
    if (value === '') return false
    if (this.buffer !== null) {
      if (this.mode !== 'INSERT') return false
      return this.insertBufferText(value)
    }
    if (this.mode !== 'INSERT' || this.picker !== null || this.panel !== null || this.approval !== null) return false
    // The newline a shell appends is the paste terminator, not a blank line.
    const clean = sanitizeText(value.replace(/\r\n/g, '\n').replace(/\r/g, '\n'), { tabs: false })
    this.input += clean.replace(/\n$/, '')
    return true
  }

  /**
   * Put multi-line text into the file buffer at its caret.
   * @param {string} value - literal text.
   * @returns {boolean} true when it landed.
   */
  insertBufferText(value) {
    const buffer = this.buffer
    if (buffer === null || buffer.loading === true) return false
    const rows = String(value).replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
    const line = buffer.lines[buffer.line] ?? ''
    const head = line.slice(0, buffer.column)
    const tail = line.slice(buffer.column)
    buffer.lines[buffer.line] = `${head}${rows[0]}`
    if (rows.length === 1) {
      buffer.column = buffer.lines[buffer.line].length
    } else {
      const last = String(rows.at(-1))
      buffer.lines.splice(buffer.line + 1, 0, ...rows.slice(1, -1), `${last}${tail}`)
      buffer.line += rows.length - 1
      buffer.column = last.length
    }
    buffer.dirty = true
    return true
  }

  /**
   * Apply one transcript instruction.
   *
   * The live event handler and the replay both call this, so a restored
   * transcript cannot drift from a live one.
   * @param {object} entry - {kind: 'user'|'assistant'|'tool-start'|'tool-result'|'note', ...}.
   * @returns {object|undefined} the chat entry that was created or extended.
   */
  applyEntry(entry) {
    switch (String(entry?.kind ?? '')) {
      case 'user': return this.push('user', entry.text)
      case 'assistant': return this.push('assistant', entry.text)
      case 'tool-start': return this.startTool({ callId: entry.callId, name: entry.name, summary: entry.summary, args: entry.args })
      case 'tool-result': return this.finishTool({ callId: entry.callId, line: entry.line, detail: entry.detail, isError: entry.isError })
      case 'note': return this.push('system', entry.text)
      default: return undefined
    }
  }

  /**
   * Apply a batch of instructions in order.
   * @param {object[]} entries - from the replay or one event.
   */
  applyEntries(entries) {
    for (const entry of entries ?? []) this.applyEntry(entry)
  }

  /**
   * Replace the transcript with a restored one.
   * @param {{entries: object[], truncatedTurns: number}} replay - from replayEntries.
   */
  applyReplay(replay) {
    this.chat = []
    this.chatCursor = 0
    this.scroll = 0
    this.applyEntries(replay?.entries ?? [])
    if ((replay?.truncatedTurns ?? 0) > 0) {
      this.push('system', `…… 更早的 ${String(replay.truncatedTurns)} 轮未回放（:replay 50 可加载）`)
    }
    this.chatCursor = Math.max(0, this.chat.length - 1)
    this.scroll = 0
    return this.chat
  }

  /**
   * Show a file in the buffer pane.
   * @param {{name: string, target: object}} node - the tree node.
   * @param {string} text - file contents.
   */
  /**
   * Enter the buffer pane before the file is read.
   *
   * Reading is async; without this the keys typed right after `l` land in the
   * message box and the edit silently goes nowhere.
   * @param {{name: string, target: object}} node - the tree node.
   */
  beginBuffer(node) {
    // Opening a file over a dirty buffer used to discard the edit silently.
    // The caller must save or :q! first, exactly like closing one.
    if (this.buffer !== null && this.buffer.dirty === true) return null
    this.buffer = {
      node,
      name: node.name,
      lines: [''],
      line: 0,
      column: 0,
      dirty: false,
      loading: true,
      saved: '',
    }
    this.mode = 'NORMAL'
    return this.buffer
  }

  /** Fill the buffer once the read completes. */
  fillBuffer(text) {
    if (this.buffer === null) return
    this.buffer.lines = String(text).split('\n')
    this.buffer.saved = String(text)
    this.buffer.loading = false
    this.buffer.dirty = false
    return this.buffer
  }

  /** Open a file in one step (used by tests and callers that already have text). */
  openBuffer(node, text) {
    const begun = this.beginBuffer(node)
    return begun === null ? null : this.fillBuffer(text)
  }

  /** The buffer's text, ready to write back. */
  bufferText() {
    return this.buffer === null ? '' : this.buffer.lines.join('\n')
  }

  /** Mark the buffer clean after a successful write. */
  markSaved() {
    if (this.buffer === null) return
    this.buffer.dirty = false
    this.buffer.saved = this.bufferText()
  }

  /** The entry under the chat cursor, if the chat has focus. */
  currentEntry() {
    if (this.focus !== 'chat') return undefined
    return this.chat[this.chatCursor]
  }

  /**
   * The entry `y` would copy.
   *
   * The entry cursor already exists (`j`/`k` in the chat), so "copy what is
   * selected" needs no second selection model. It is only meaningful while a
   * modal does not own the keyboard and the chat has focus — copying from a
   * tree row would copy nothing and look broken.
   * @returns {object|null} the entry, or null.
   */
  yankEntry() {
    if (this.panel !== null || this.picker !== null || this.buffer !== null || this.approval !== null) return null
    if (this.focus !== 'chat') return null
    return this.chat[this.chatCursor] ?? null
  }

  /** Toggle a tool entry between its one-line summary and full detail. */
  toggleDetail() {
    const entry = this.currentEntry()
    if (entry === undefined || entry.detail === undefined || entry.detail === '') return false
    entry.expanded = entry.expanded !== true
    return true
  }

  /** Append streamed assistant text, opening an entry if the last is not ours. */
  appendStream(text) {
    const clean = sanitizeText(text, { tabs: false })
    const last = this.chat.at(-1)
    if (last !== undefined && last.role === 'assistant' && last.streaming === true) {
      last.text += clean
      return
    }
    this.chat.push({ role: 'assistant', text: clean, streaming: true })
  }

  /** Append reasoning text, opening one marker line per turn. */
  appendReasoning(text) {
    const clean = sanitizeText(text, { tabs: false })
    const last = this.chat.at(-1)
    if (last !== undefined && last.role === 'reasoning' && last.streaming === true) {
      last.text += clean
      return
    }
    this.chat.push({ role: 'reasoning', text: clean, streaming: true })
  }

  /** Close the open reasoning entry, if any. */
  endReasoning() {
    const last = this.chat.at(-1)
    if (last?.role === 'reasoning' && last.streaming === true) last.streaming = false
  }

  /** Close the open assistant entry, if any. */
  endStream() {
    const last = this.chat.at(-1)
    if (last?.streaming === true) last.streaming = false
  }

  /**
   * Compose one frame.
   * @param {{columns: number, rows: number}} size - terminal cells.
   * @returns {{lines: string[], cursor?: {row: number, column: number}}}
   */
  /**
   * How the rows divide between the panes.
   *
   * The input area used to be one fixed row; a pasted multi-line block needs to
   * be visible, so the split is a function both the renderer and the rail
   * wrapper can ask for (the rail paints into the body and must know its size).
   * @param {{columns: number, rows: number}} size - terminal cells.
   * @returns {{inputRows: number, bodyHeight: number}} the split.
   */
  geometry(size) {
    const inputRows = this.inputRowCount()
    return { inputRows, bodyHeight: Math.max(1, size.rows - 2 - inputRows) }
  }

  /** Input rows the current state needs, capped so the transcript keeps space. */
  inputRowCount() {
    if (this.mode !== 'INSERT' || this.buffer !== null || this.picker !== null || this.panel !== null) return 1
    const lines = String(this.input).split('\n').length
    return Math.max(1, Math.min(this.maxInputRows, lines))
  }

  render(size) {
    const { columns, rows } = size
    const width = treeWidth(columns)
    const { inputRows, bodyHeight } = this.geometry(size)
    const lines = []

    // Header
    const mode = this.mode.padEnd(7)
    const model = this.model === '' ? '' : `  ${this.model}`
    const tabs = this.tabsLabel === '' ? '' : `  ${this.tabsLabel}`
    lines.push(truncate(sanitizeLine(`${mode} ${this.cwd}${model}${tabs}`), columns))

    // Body: tree rail | chat pane. The approval dialog is composed over
    // whatever the right pane is showing (chat, buffer, picker or panel): a
    // security decision must never be hidden behind an editor.
    const treeRows = this.renderTree(width, bodyHeight)
    const chatWidth = Math.max(10, columns - width - 1)
    let chatRows = this.renderChat(chatWidth, bodyHeight)
    if (this.approval !== null) chatRows = this.withApprovalBox(chatRows, chatWidth, bodyHeight)
    for (let row = 0; row < bodyHeight; row += 1) {
      const left = treeRows[row] ?? pad('', width)
      const right = pad(chatRows[row] ?? '', chatWidth)
      lines.push(`${pad(left, width)}│${right}`)
    }

    // Input area: one row normally, more while a multi-line paste sits in the
    // box. The tail is shown, because the caret is always at the end.
    const prompt = this.mode === 'COMMAND' ? ': ' : this.mode === 'INSERT' ? '> ' : '  '
    const pending = String(this.mode === 'COMMAND' ? this.command : this.input)
    const pendingLines = pending.split('\n').map((line) => sanitizeText(line))
    const visible = pendingLines.slice(-inputRows)
    for (let row = 0; row < inputRows; row += 1) {
      const lead = row === 0 ? prompt : '  '
      lines.push(truncate(`${lead}${visible[row] ?? ''}`, columns))
    }
    this.cursorColumn = 2 + stringWidth(pendingLines.at(-1) ?? '')

    // Status line
    const state = this.busy ? 'working' : 'idle'
    const modelTag = this.model === '' ? '' : ` · ${this.model}`
    const attachTag = this.attachments.length === 0 ? '' : ` ⤴${String(this.attachments.length)}`
    // Auto-allowed tools are a standing permission: it must be visible, not
    // remembered by the user.
    const autoTag = this.autoApproved.length === 0 ? '' : ` auto${String(this.autoApproved.length)}`
    // Something arrived on the pipe: the draft came from outside this session.
    const pipeTag = this.piped === null ? '' : ' ⇣'
    // Another process holds this session's write lock: say so where the user
    // looks, not only in a one-off line that scrolls away.
    const readTag = this.readOnly === null ? '' : this.bridge === 'connected' ? ' 只读·跟随' : ' 只读'
    const hint = sanitizeLine(this.notice !== '' ? this.notice : this.hints())
    // A scroll offset you cannot see reads as "the app froze".
    const scrollTag = this.scroll > 0 ? ` ↑${String(this.scroll)}` : ''
    const left = sanitizeLine(`${this.mode} · ${state}${modelTag}${attachTag}${autoTag}${pipeTag}${readTag}${scrollTag}`)
    const room = columns - stringWidth(left) - 1
    // A hint that does not fit used to be dropped entirely — which is how a
    // long error notice could disappear on a narrow terminal. Show as much of
    // it as fits instead; the beginning is the part that names the problem.
    const right = room > 8 ? hint : ''
    lines.push(truncate(right === '' ? left : `${left} ${padStart(right, room)}`, columns))

    // The caret exists while typing: in the buffer pane at its own caret, and
    // on the input line everywhere else — focus is irrelevant to visibility.
    if (this.mode === 'NORMAL') return { lines, cursor: undefined }
    if (this.buffer !== null) return { lines, cursor: this.bufferCursor }
    return { lines, cursor: { row: rows - 2, column: this.cursorColumn } }
  }

  /** Left rail rows. */
  renderTree(width, height) {
    const rows = []
    const visible = this.visible()
    const top = Math.max(0, Math.min(this.cursor - Math.floor(height / 2), Math.max(0, visible.length - height)))
    rows.push(pad(' WORKSPACE', width))
    for (let index = 0; index < height - 1; index += 1) {
      const node = visible[top + index]
      if (node === undefined) {
        rows.push(pad('', width))
        continue
      }
      const marker = node.type === 'directory' ? (node.expanded === true ? '▾' : '▸') : ' '
      const indent = ' '.repeat(node.depth * 2)
      const name = sanitizeLine(node.name)
      const text = `${indent}${marker} ${name}`
      const selected = top + index === this.cursor
      rows.push(pad(selected ? `❯${text}` : ` ${text}`, width))
    }
    return rows
  }

  /** File buffer: line numbers, a cursor line, and a dirty marker. */
  renderBuffer(width, height) {
    const buffer = this.buffer
    const gutter = String(buffer.lines.length).length + 1
    const rows = [
      truncate(` ${sanitizeLine(buffer.name)}${buffer.dirty ? ' [+]' : ''}`, width),
    ]
    const body = Math.max(1, height - 2)
    const top = Math.max(0, Math.min(buffer.line - Math.floor(body / 2), Math.max(0, buffer.lines.length - body)))
    for (let offset = 0; offset < body; offset += 1) {
      const index = top + offset
      if (index >= buffer.lines.length) {
        rows.push(pad('', width))
        continue
      }
      const number = String(index + 1).padStart(gutter)
      const active = index === buffer.line
      const source = buffer.lines[index]
      if (active) {
        // Measure the caret on the *displayed* prefix: tabs expand and escapes
        // are stripped, so a CJK line no longer puts the caret one cell left.
        const cells = stringWidth(sanitizeText(String(source).slice(0, buffer.column)))
        this.bufferCursor = {
          row: rows.length,
          column: gutter + 3 + Math.min(cells, Math.max(0, width - gutter - 4)),
        }
      }
      rows.push(truncate(`${active ? '❯' : ' '}${number} ${sanitizeText(source)}`, width))
    }
    rows.push(truncate(` ${this.mode}  ${buffer.lines.length} 行  ${buffer.dirty ? '未保存' : '已保存'}  :w 保存  :q 关闭`, width))
    return rows
  }

  /** Session picker overlay: one line per session, newest first. */
  renderPicker(width, height) {
    const rows = [truncate(' SESSIONS  (j/k 选择  Enter 进入  Esc 取消)', width), '']
    for (const [index, item] of this.picker.items.entries()) {
      const marker = index === this.picker.index ? '❯ ' : '  '
      const age = sanitizeLine(item.age ?? '')
      const title = sanitizeLine(item.title ?? item.id)
      const cwd = sanitizeLine(item.cwd ?? '')
      rows.push(`${marker}${truncate(title, Math.max(10, width - 14))}  ${age}`)
      rows.push(`  ${truncate(cwd, Math.max(8, width - 4))}`)
    }
    if (this.picker.items.length === 0) rows.push('  (没有历史会话)')
    return rows.slice(0, height)
  }

  /** Right pane rows: chat history with selection, expansion and scrollback. */
  renderChat(width, height) {
    if (this.panel !== null) return this.panel.render(width, height)
    if (this.buffer !== null) return this.renderBuffer(width, height)
    if (this.picker !== null) return this.renderPicker(width, height)
    const rows = []
    const hitQuery = this.find !== null && Array.isArray(this.find.hits) && this.find.hits.length > 0
      ? sanitizeLine(this.find.query)
      : ''
    for (const [index, entry] of this.chat.entries()) {
      const selected = this.focus === 'chat' && index === this.chatCursor
      // A block is foldable only when it actually has more to show: an empty
      // detail would render a caret that does nothing.
      const expandable = entry.detail !== undefined && entry.detail !== ''
      const fold = expandable ? (entry.expanded === true ? '▾ ' : '▸ ') : '  '
      const prefix =
        entry.role === 'user' ? '你 '
          : entry.role === 'assistant' ? 'AI '
            : entry.role === 'reasoning' ? '~  '
              : entry.role === 'tool' ? fold : '· '
      const indent = ' '.repeat(stringWidth(prefix))
      // Assistant output is Markdown: split into display blocks so code keeps
      // its rails, tables keep their columns, and headings keep their colour.
      // Everything is wrapped by visible cells, escapes included.
      const width8 = Math.max(8, width - stringWidth(prefix))
      // Sanitize before Markdown: the escapes in a finished frame must all be
      // generated here, never inherited from a model, a tool or a file.
      const source = renderText(entry.text)
      const blocks = entry.role === 'assistant'
        ? formatMarkdownBlocks(source)
        : [{ kind: 'text', text: source, styled: source }]
      let first = true
      for (const block of blocks) {
        if (block.kind === 'blank' && first) continue
        const body = wrapAnsi(block.styled ?? block.text, width8)
        body.forEach((line) => {
          const lead = first ? prefix : indent
          // Match marks survive the repaint: they are applied to the styled row.
          const marked = hitQuery === '' ? line : markMatches(line, hitQuery)
          // The selection marker belongs to the entry's first row only.
          rows.push(`${selected && first ? '❯' : ' '}${lead}${marked}`)
          first = false
        })
      }
      if (first) rows.push(`${selected ? '❯' : ' '}${prefix}`)
      if (entry.expanded === true && entry.detail !== undefined) {
        for (const line of wrapText(renderText(entry.detail), Math.max(8, width - 6))) {
          rows.push(`     ${line}`)
        }
      }
      rows.push('')
    }

    this.chatRows = rows
    this.lastHeight = height
    const maxScroll = Math.max(0, rows.length - height)
    if (this.scroll > maxScroll) this.scroll = maxScroll
    const end = rows.length - this.scroll
    return rows.slice(Math.max(0, end - height), end)
  }

  /**
   * Overlay the approval dialog on the last rows of the transcript.
   * @param {string[]} view - current transcript rows.
   * @param {number} width - pane width.
   * @param {number} height - pane height.
   * @returns {string[]} rows with the dialog at the bottom.
   */
  withApprovalBox(view, width, height) {
    const request = this.approval.request ?? {}
    const inner = Math.max(12, width - 4)
    const tool = sanitizeLine(String(request.toolName ?? request.tool ?? 'tool'))
    const reason = sanitizeLine(String(request.reason ?? request.description ?? '').replace(/\s+/gu, ' '))
    const head = ` ⚑ 审批：${tool} `
    const body = reason === '' ? '' : reason
    const hint = 'y 允许一次  a 本会话允许  n 拒绝  Esc 取消'
    const fill = (text) => ' '.repeat(Math.max(0, inner - stringWidth(text)))
    const box = [
      `\x1b[33m┌${head}${'─'.repeat(Math.max(0, width - stringWidth(head) - 2))}┐\x1b[0m`,
      `\x1b[33m│\x1b[0m ${truncate(body, inner, '…')}${fill(truncate(body, inner, '…'))} \x1b[33m│\x1b[0m`,
      `\x1b[33m│\x1b[0m ${hint}${fill(hint)} \x1b[33m│\x1b[0m`,
      `\x1b[33m└${'─'.repeat(Math.max(0, width - 2))}┘\x1b[0m`,
    ]
    const keep = Math.max(0, height - box.length)
    const merged = view.slice(0, keep)
    while (merged.length < keep) merged.push('')
    return [...merged, ...box].slice(-height)
  }

  /**
   * Move the transcript. Positive scrolls back in time, zero means "at the end".
   * @param {number} steps - rows to move.
   */
  scrollChat(steps) {
    const total = this.chatRows?.length ?? 0
    this.scroll = Math.max(0, Math.min(total, this.scroll + steps))
  }

  /**
   * Key hints for whatever is in front of you, pinned to the status line.
   *
   * One line, because the status bar is the only place a user reads without
   * leaving the text they are typing. Context wins over mode: an approval or a
   * modal owns the keyboard, so its keys are the ones worth showing.
   * @returns {string} the hint for the current context.
   */
  hints() {
    if (this.approval !== null) return '审批待决：y 允许一次 / n 拒绝 / a 本会话允许 / Esc 取消'
    if (this.panel !== null) return 'j/k 移动   Enter 编辑   r 刷新   Esc 关闭'
    if (this.picker !== null) return 'j/k 移动   Enter 恢复   Esc 取消'
    if (this.buffer !== null && this.mode === 'INSERT') return '[Esc] 退出编辑   [Ctrl-C] 取消本行'
    if (this.buffer !== null) return '[i] 编辑   :w 保存   :q 关闭   [h] 折叠'
    if (this.readOnly !== null) {
      return this.busy ? '[Ctrl-C] 停止本轮   只读会话' : '[r] 重连   [j/k] 浏览   [y] 复制   只读：另一进程持有此会话'
    }
    if (this.busy) {
      return this.mode === 'INSERT'
        ? '[Enter] 排队发送   [Ctrl-C] 停止本轮   [Esc] 回 NORMAL   [Ctrl-U/D] 滚动'
        : '[Ctrl-C] 停止本轮   [Ctrl-U/D] 滚动   [i] 继续输入'
    }
    if (this.mode === 'INSERT') return '[Enter] 发送   [Esc] 回 NORMAL   [Ctrl-U/D] 滚动   [Ctrl-C] 清空/退出'
    if (this.mode === 'COMMAND') return '[Enter] 执行   [Esc] 取消'
    if (this.focus === 'chat') return '[j/k] 选条   [Enter] 展开   [y] 复制   [Tab] 回树   [i] 输入'
    return '[i] 输入   [j/k] 移动   [l] 打开   [w] 工作区   [y] 复制   [Ctrl-U/D] 滚动   [:q] 退出'
  }

  /**
   * Handle one decoded key.
   * @param {string} key - UTF-8 chunk from the terminal.
   * @param {object} intents - callbacks for the plugin to fulfil.
   * @returns {string|null} an action name when the caller must act.
   */
  handleKey(key, intents = {}) {
    this.notice = ''
    // A pending approval outranks everything, including the settings panel.
    // It used to be handled only inside handleNormalKey, so after sending a
    // message (INSERT) `y`/`a` were typed into the draft, the request stayed
    // pending, and Enter sent the answer characters as a message. The decision
    // is now made before any mode, panel, picker or buffer sees the key, in the
    // rail wrapper too. It is also painted over every pane in render(): a
    // security decision must never be hidden behind an editor.
    if (this.approval !== null) return this.handleApprovalKey(key, intents)
    // A modal owns the keyboard while it is open, including Esc.
    if (this.panel !== null) return this.handlePanelKey(key, intents)
    if (key === '\x1b') {
      // Esc closes the overlay before it means "back to NORMAL".
      if (this.picker !== null) {
        this.picker = null
        return null
      }
      this.mode = 'NORMAL'
      this.command = ''
      return null
    }
    // Scrolling is not modal: the transcript is the same transcript whether the
    // caret sits in it or not. Only an overlay (or the command line) owns these
    // keys — in INSERT the old code swallowed them as text, which is why the
    // advertised Ctrl-U/Ctrl-D looked dead.
    if (this.buffer === null && this.picker === null && this.approval === null && this.mode !== 'COMMAND') {
      const half = Math.max(1, Math.floor((this.lastHeight ?? 20) / 2))
      const steps = key === this.keys.scrollUp ? half
        : key === this.keys.scrollDown ? -half
          : key === this.keys.scrollUpLine ? 1
            : key === this.keys.scrollDownLine ? -1 : undefined
      if (steps !== undefined) {
        this.scrollChat(steps)
        return null
      }
    }
    if (this.mode === 'COMMAND') return this.handleCommandKey(key, intents)
    if (this.mode === 'INSERT') return this.handleInsertKey(key, intents)
    return this.handleNormalKey(key, intents)
  }

  /**
   * Route one key to the settings modal.
   * @param {string} key - decoded key.
   * @param {object} intents - plugin callbacks.
   * @returns {null} always handled here.
   */
  handlePanelKey(key, intents) {
    const action = this.panel.handleKey(key)
    if (action === null) return null
    if (action.type === 'close') this.panel = null
    else if (action.type === 'refresh') intents.settingsReload?.()
    else if (action.type === 'save') intents.settingSave?.(action.row, action.value)
    return null
  }

  /**
   * Route one key while a decision is pending.
   *
   * `a` answers once *and* remembers the tool: the host has no "always"
   * outcome, so the remembering is the plugin's own policy and stays visible
   * in the status line. Esc cancels without leaving INSERT — the dialog says
   * "Esc 取消", and the user asked for a decision, not a mode change.
   * @param {string} key - decoded key.
   * @param {object} intents - plugin callbacks.
   * @returns {null} always handled here.
   */
  handleApprovalKey(key, intents) {
    const request = this.approval?.request ?? {}
    const tool = String(request.toolName ?? request.tool ?? '')
    const outcome = key === 'y' || key === 'a'
      ? 'allowed-once'
      : key === 'n' ? 'rejected' : key === '\x1b' ? 'cancelled' : null
    if (outcome === null) return null
    const pending = this.approval
    this.approval = null
    if (key === 'a' && tool !== '') intents?.allowTool?.(tool, pending)
    intents?.answerApproval?.(outcome, pending)
    return null
  }

  handleNormalKey(key, intents) {
    if (this.picker !== null) return this.handlePickerKey(key, intents)
    if (this.buffer !== null && key !== ':') return this.handleBufferKey(key, intents)
    if (key === '\x03') {
      // Raw mode swallows SIGINT, so the shell has to honour Ctrl-C itself.
      // A running turn is the first thing to stop: quitting to escape it threw
      // away the conversation that was still being written.
      if (this.busy) {
        intents.cancelTurn?.()
        return null
      }
      intents.quit?.()
      return null
    }
    if (key === ':') {
      this.mode = 'COMMAND'
      this.command = ''
      return null
    }
    // `y` copies the selected entry with OSC 52. It sits after the approval
    // branch on purpose: a pending approval owns `y` as "allow once".
    if (key === 'y') {
      intents.yank?.(this.yankEntry())
      return null
    }
    // A read-only session (its write lock belongs to another process) is
    // refreshed, never written: `r` retries the resume.
    if (key === 'r' && this.readOnly !== null) {
      intents.refreshSession?.()
      return null
    }
    if (key === 'i' || key === 'a') {
      this.mode = 'INSERT'
      this.focus = 'chat'
      return null
    }
    if (key === '\t') {
      this.focus = this.focus === 'tree' ? 'chat' : 'tree'
      return null
    }
    if (key === 'j' || key === '\x1b[B') {
      if (this.focus === 'chat') {
        this.chatCursor = Math.min(Math.max(0, this.chat.length - 1), this.chatCursor + 1)
        return null
      }
      const max = Math.max(0, this.visible().length - 1)
      this.cursor = Math.min(max, this.cursor + 1)
      return null
    }
    if (key === 'k' || key === '\x1b[A') {
      if (this.focus === 'chat') {
        this.chatCursor = Math.max(0, this.chatCursor - 1)
        return null
      }
      this.cursor = Math.max(0, this.cursor - 1)
      return null
    }
    if (key === '\r' && this.focus === 'chat') {
      this.toggleDetail()
      return null
    }
    // Search hits: `n` and `N` walk the matches found by :find.
    if (this.find != null && (key === 'n' || key === 'N')) {
      const hits = this.find.hits
      if (hits.length > 0) {
        const step = key === 'n' ? 1 : -1
        this.find.at = (this.find.at + step + hits.length) % hits.length
        this.chatCursor = hits[this.find.at]
        this.scroll = 0
      }
      return null
    }
    if (key === 'l') return this.openCurrent(intents)
    if (key === 'h') return this.collapseCurrent(intents)
    if (key === 'g') {
      if (this.focus === 'chat') {
        this.scrollChat(this.chatRows?.length ?? 0)
        return null
      }
      this.cursor = 0
      return null
    }
    if (key === 'G') {
      if (this.focus === 'chat') {
        this.scroll = 0
        return null
      }
      this.cursor = Math.max(0, this.visible().length - 1)
      return null
    }
    return null
  }

  openCurrent(intents) {
    const node = this.current()
    if (node === undefined) return null
    if (node.type === 'directory') {
      node.expanded = node.expanded !== true
      // An empty array is still "not loaded": the first expand asks the plugin.
      if (node.expanded === true && node.loaded !== true) {
        node.loaded = true
        intents.expand?.(node)
      }
      return null
    }
    intents.open?.(node)
    return null
  }

  collapseCurrent(intents) {
    const node = this.current()
    if (node === undefined) return null
    if (node.type === 'directory' && node.expanded === true) {
      node.expanded = false
      return null
    }
    const parent = this.parentOf(node)
    if (parent !== undefined) this.cursor = this.visible().indexOf(parent)
    return null
  }

  parentOf(target) {
    const visible = this.visible()
    let found
    for (const node of visible) {
      if (node.type !== 'directory' || Array.isArray(node.children) === false) continue
      if (node.children.includes(target)) found = node
    }
    return found
  }

  /**
   * The picker owns the keyboard while it is open, so a stray `i` cannot fall
   * through into the message buffer.
   */
  handlePickerKey(key, intents) {
    if (key === '\x1b') {
      this.picker = null
      return null
    }
    if (key === 'j' || key === '\x1b[B') {
      this.picker.index = Math.min(this.picker.items.length - 1, this.picker.index + 1)
      return null
    }
    if (key === 'k' || key === '\x1b[A') {
      this.picker.index = Math.max(0, this.picker.index - 1)
      return null
    }
    if (key === '\r' || key === '\n' || key === 'l') {
      const item = this.picker.items[this.picker.index]
      this.picker = null
      if (item !== undefined) intents.pickSession?.(item)
      return null
    }
    return null
  }

  /**
   * Buffer navigation: vim's four directions plus o/x, which is the smallest
   * set that makes the file pane an editor instead of a viewer.
   */
  handleBufferKey(key, intents) {
    const buffer = this.buffer
    if (buffer.loading === true) return null
    const line = buffer.lines[buffer.line] ?? ''
    if (key === 'j') {
      buffer.line = Math.min(buffer.lines.length - 1, buffer.line + 1)
      buffer.column = clampColumn(buffer.lines[buffer.line] ?? '', buffer.column)
      return null
    }
    if (key === 'k') {
      buffer.line = Math.max(0, buffer.line - 1)
      buffer.column = clampColumn(buffer.lines[buffer.line] ?? '', buffer.column)
      return null
    }
    if (key === 'h') {
      buffer.column = prevCodePointStart(line, buffer.column)
      return null
    }
    if (key === 'l') {
      buffer.column = nextCodePointEnd(line, buffer.column)
      return null
    }
    if (key === '0') {
      buffer.column = 0
      return null
    }
    if (key === '$') {
      buffer.column = line.length
      return null
    }
    if (key === 'i' || key === 'a') {
      if (key === 'a') buffer.column = nextCodePointEnd(line, buffer.column)
      this.mode = 'INSERT'
      return null
    }
    if (key === 'o') {
      buffer.lines.splice(buffer.line + 1, 0, '')
      buffer.line += 1
      buffer.column = 0
      buffer.dirty = true
      this.mode = 'INSERT'
      return null
    }
    if (key === 'x' && line.length > 0 && buffer.column < line.length) {
      const end = nextCodePointEnd(line, buffer.column)
      buffer.lines[buffer.line] = line.slice(0, buffer.column) + line.slice(end)
      buffer.dirty = true
      return null
    }
    return null
  }

  /** Buffer editing: insert at the caret, split on Enter, backspace behind it. */
  handleBufferInsert(key, intents) {
    const buffer = this.buffer
    if (buffer.loading === true) return null
    let line = buffer.lines[buffer.line] ?? ''
    const head = line.slice(0, buffer.column)
    const tail = line.slice(buffer.column)
    if (key === '\r' || key === '\n') {
      buffer.lines[buffer.line] = head
      buffer.lines.splice(buffer.line + 1, 0, tail)
      buffer.line += 1
      buffer.column = 0
      buffer.dirty = true
      return null
    }
    if (key === '\x7f' || key === '\b') {
      if (buffer.column > 0) {
        const start = prevCodePointStart(line, buffer.column)
        buffer.lines[buffer.line] = line.slice(0, start) + tail
        buffer.column = start
        buffer.dirty = true
      } else if (buffer.line > 0) {
        const previous = buffer.lines[buffer.line - 1] ?? ''
        buffer.lines.splice(buffer.line - 1, 2, previous + line)
        buffer.line -= 1
        buffer.column = previous.length
        buffer.dirty = true
      }
      return null
    }
    if (key === '\x1b[D') {
      buffer.column = prevCodePointStart(line, buffer.column)
      return null
    }
    if (key === '\x1b[C') {
      buffer.column = nextCodePointEnd(line, buffer.column)
      return null
    }
    if (key === '\x1b[A') {
      buffer.line = Math.max(0, buffer.line - 1)
      buffer.column = clampColumn(buffer.lines[buffer.line] ?? '', buffer.column)
      return null
    }
    if (key === '\x1b[B') {
      buffer.line = Math.min(buffer.lines.length - 1, buffer.line + 1)
      buffer.column = clampColumn(buffer.lines[buffer.line] ?? '', buffer.column)
      return null
    }
    if (key === '\t') {
      buffer.lines[buffer.line] = `${head}  ${tail}`
      buffer.column += 2
      buffer.dirty = true
      return null
    }
    if (key >= ' ' || stringWidth(key) > 0) {
      buffer.lines[buffer.line] = `${head}${key}${tail}`
      buffer.column += key.length
      buffer.dirty = true
    }
    return null
  }

  handleInsertKey(key, intents) {
    if (this.buffer !== null) return this.handleBufferInsert(key, intents)
    if (key === '\r' || key === '\n') {
      const text = this.input.trim()
      this.input = ''
      if (text !== '') intents.send?.(text)
      return null
    }
    if (key === '\x7f' || key === '\b') {
      this.input = [...this.input].slice(0, -1).join('')
      return null
    }
    if (key === '\x03') {
      // Same order as NORMAL: stop the turn first, then clear, then leave.
      if (this.busy) {
        intents.cancelTurn?.()
        return null
      }
      if (this.input !== '') {
        this.input = ''
        this.notice = '清空输入；再按 Ctrl-C 退出'
        return null
      }
      intents.quit?.()
      return null
    }
    if (key === '\t') {
      this.input += '@'
      return null
    }
    if (key >= ' ' || stringWidth(key) > 0) this.input += key
    return null
  }

  handleCommandKey(key, intents) {
    if (key === '\r' || key === '\n') {
      const command = this.command.trim()
      this.command = ''
      this.mode = 'NORMAL'
      const [name, ...rest] = command.split(/\s+/u)
      const arg = rest.join(' ').trim()
      if (name === 'q' || name === 'q!') {
        if (this.buffer !== null) intents.closeBuffer?.(name === 'q!')
        else intents.quit?.()
      } else if (name === 'w' || name === 'write') intents.writeBuffer?.()
      else if (name.startsWith('wq')) {
        intents.writeBuffer?.()
        if (this.buffer !== null) intents.closeBuffer?.(true)
        else intents.quit?.()
      } else if (name === 'session' || name === 'sessions') intents.listSessions?.()
      else if (name === 'policy') intents.cyclePolicy?.(arg)
      else if (name === 'attach' || name === 'up') intents.attach?.(arg)
      else if (name === 'att' || name === 'attachments') intents.listAttachments?.()
      else if (name === 'drop') intents.dropAttachments?.(arg)
      else if (name === 'model') intents.model?.(arg)
      else if (name === 'new') intents.newSession?.()
      else if (name === 'find' || name === 'search') intents.find?.(arg)
      else if (name === 'grep') intents.grep?.(arg)
      else if (name === 'replay') intents.replaySession?.(arg)
      else if (name === 'config') intents.showConfig?.()
      else if (name === 'settings' || name === 'set') intents.openSettings?.(arg)
      else if (name === 'e' || name === 'edit') intents.edit?.(arg)
      else if (name === 'tabnew') intents.tabOpen?.()
      else if (name === 'tabnext') intents.tabCycle?.(1)
      else if (name === 'tabprev') intents.tabCycle?.(-1)
      else if (name === 'tabclose') intents.tabClose?.()
      else if (name === 'tabs') intents.tabList?.()
      else if (name === 'root') intents.root?.()
      else if (name === 'log' || name === 'logs') intents.showLog?.()
      else if (name === 'auto') intents.listAutoAllow?.(arg)
      else if (name === 'cd') intents.cd?.(arg)
      else if (name === 'help' || name === '?') intents.help?.()
      else if (name === '') return null
      else this.notice = `unknown command: ${name}`
      return null
    }
    if (key === '\x7f' || key === '\b') {
      this.command = [...this.command].slice(0, -1).join('')
      return null
    }
    if (key >= ' ') this.command += key
    return null
  }
}
