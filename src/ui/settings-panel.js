/**
 * The settings panel: a modal list over the volatile form rows.
 *
 * Keyboard-first, like the rest of the workspace: `j/k` move, `Enter` edits,
 * booleans and enums change on the spot, text and numbers take an inline editor,
 * `r` re-reads the forms, `Esc` closes. The panel never writes on its own — it
 * returns intents and lets the plugin talk to the settings service, so the UI
 * stays testable without a host.
 *
 * @module dsh-clinode/ui/settings-panel
 */

import { RESET, pad, padStart, stringWidth, truncate } from '../term/width.js'
import { sanitizeLine } from '../term/sanitize.js'

const C = {
  dim: '\x1b[90m',
  cyan: '\x1b[36m',
  yellow: '\x1b[33m',
  green: '\x1b[32m',
  bold: '\x1b[1m',
  red: '\x1b[31m',
}

/** Left column reserved for the setting name. */
const LABEL = 34

/**
 * One value rendered for the list.
 * @param {object} row - settings row.
 * @returns {string} display text.
 */
function valueText(row) {
  if (row.secret) return '••••••'
  if (row.kind === 'boolean') return row.value === true ? 'on' : 'off'
  if (row.kind === 'number') return String(row.value ?? 0)
  if (row.value === null || row.value === undefined) return '(未设置)'
  if (typeof row.value === 'object') return JSON.stringify(row.value)
  return String(row.value)
}

export class SettingsPanel {
  /**
   * @param {object[]} rows - output of settings-client rowsFrom().
   * @param {string} [notice] - transient hint shown in the footer.
   */
  constructor(rows = [], notice = '') {
    this.rows = rows
    this.cursor = 0
    this.editing = null
    this.notice = notice
  }

  /** @returns {object|undefined} the row under the cursor. */
  current() {
    return this.rows[this.cursor]
  }

  /**
   * Replace the rows while keeping the cursor on the same setting.
   * @param {object[]} rows - fresh rows.
   */
  reload(rows) {
    const key = this.current() === undefined ? '' : `${this.current().ns}\u0000${this.current().path.join('.')}`
    this.rows = rows
    const found = rows.findIndex((row) => `${row.ns}\u0000${row.path.join('.')}` === key)
    this.cursor = found >= 0 ? found : Math.min(this.cursor, Math.max(0, rows.length - 1))
  }

  /**
   * Handle one decoded key.
   * @param {string} key - one key from decodeKeys.
   * @returns {{type: string, row?: object, value?: unknown}|null} an intent.
   */
  handleKey(key) {
    if (this.editing !== null) return this.handleEditing(key)
    if (key === '\x1b' || key === 'q') return { type: 'close' }
    if (key === 'r') return { type: 'refresh' }
    if (key === 'j' || key === '\x1b[B') {
      this.cursor = Math.min(this.rows.length - 1, this.cursor + 1)
      return null
    }
    if (key === 'k' || key === '\x1b[A') {
      this.cursor = Math.max(0, this.cursor - 1)
      return null
    }
    if (key === 'g') {
      this.cursor = 0
      return null
    }
    if (key === 'G') {
      this.cursor = Math.max(0, this.rows.length - 1)
      return null
    }
    if (key === '\r' || key === '\n' || key === ' ') return this.activate()
    return null
  }

  /** Start editing, or apply the one-key change this kind allows. */
  activate() {
    const row = this.current()
    if (row === undefined) return null
    if (row.kind === 'boolean') return { type: 'save', row, value: row.value !== true }
    if (row.kind === 'enum' && Array.isArray(row.options) && row.options.length > 0) {
      const at = row.options.indexOf(row.value)
      const next = row.options[(at + 1) % row.options.length]
      return { type: 'save', row, value: next }
    }
    this.editing = { row, text: row.value === null || row.value === undefined ? '' : String(row.value) }
    return null
  }

  /** Inline editor keys. */
  handleEditing(key) {
    const draft = this.editing
    if (key === '\x1b') {
      this.editing = null
      this.notice = '已取消'
      return null
    }
    if (key === '\r' || key === '\n') {
      this.editing = null
      return { type: 'save', row: draft.row, value: draft.text }
    }
    if (key === '\x7f' || key === '\b') {
      draft.text = [...draft.text].slice(0, -1).join('')
      return null
    }
    if (key === '\x15') {
      draft.text = ''
      return null
    }
    if (stringWidth(key) > 0 && key >= ' ') draft.text += key
    return null
  }

  /**
   * Paint the panel into the chat pane.
   * @param {number} width - available columns.
   * @param {number} height - available rows.
   * @returns {string[]} frame rows.
   */
  render(width, height) {
    const out = []
    const header = `${C.bold}${C.cyan}SETTINGS${RESET} ${C.dim}${String(this.rows.length)} 项 · j/k 移动 · Enter 编辑 · r 刷新 · Esc 关闭${RESET}`
    out.push(header)
    if (this.rows.length === 0) {
      out.push(`${C.dim}这个 profile 没有可在运行时修改的字段。${RESET}`)
      return out.slice(0, height)
    }

    const body = Math.max(1, height - (this.editing === null ? 2 : 3))
    const top = Math.max(0, Math.min(this.cursor - Math.floor(body / 2), Math.max(0, this.rows.length - body)))
    for (let index = 0; index < body; index += 1) {
      const row = this.rows[top + index]
      if (row === undefined) break
      const selected = top + index === this.cursor
      const label = sanitizeLine(`${row.ns}.${row.label}`)
      const room = Math.max(12, width - LABEL - 6)
      const value = truncate(sanitizeLine(valueText(row)), room, '…')
      const kind = row.kind === 'boolean' ? '' : `${C.dim} ${sanitizeLine(row.kind)}${RESET}`
      const line = `${pad(truncate(label, LABEL, '…'), LABEL)}${padStart(value, room)}${kind}`
      out.push(`${selected ? `${C.cyan}❯${RESET}` : ' '}${line}`)
    }

    if (this.editing !== null) {
      const draft = this.editing
      out.push(`${C.yellow}编辑 ${sanitizeLine(draft.row.label)}${RESET}${C.dim}（Enter 保存 · Esc 取消）${RESET}`)
      out.push(`${C.bold}>${RESET} ${truncate(sanitizeLine(draft.text), Math.max(8, width - 2), '…')}`)
    } else if (this.notice !== '') {
      out.push(`${C.dim}${truncate(sanitizeLine(this.notice), width, '…')}${RESET}`)
    } else {
      out.push(`${C.dim}写入会落到当前 profile 的 cordis patch（revision 不符会拒绝）。${RESET}`)
    }
    return out.map((line) => truncate(line, width, '…')).slice(0, height)
  }
}
