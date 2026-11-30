/**
 * The rail's left column, as rows of text.
 *
 * Rendering is split from the model and from the instanceof-patching so the
 * layout is testable with plain strings: hand it items, a cursor and a width,
 * get back exactly `height` rows, each exactly `width` cells.
 *
 * @module dsh-clinode/rail/view
 */

import { ansiEnd, codeWidth, pad, truncate } from '../term/width.js'
import { sanitizeLine } from '../term/sanitize.js'

/**
 * Split a composed frame row into the left pane and everything from the
 * separator on.
 *
 * Frames are built as `pad(left, width) + '│' + right`, so the separator sits
 * exactly `width` cells in — a byte offset would shear on CJK names, a cell
 * offset cannot.
 *
 * The width math is `term/width.js`'s, not a local copy. A second table was
 * the bug: it counted `U+FE0F` (emoji variation selector) and `U+303F` as one
 * cell where the padding counted zero, so a title containing either sheared
 * the divider — and it charged 3–4 phantom cells per SGR sequence, moving the
 * divider seven columns on any styled row.
 * @param {string} line - one rendered row.
 * @param {number} cells - width of the left pane.
 * @returns {{left: string, right: string}} the two halves; `right` keeps '│'.
 */
export function splitCells(line, cells) {
  const text = String(line ?? '')
  const limit = Math.max(0, cells)
  let used = 0
  let index = 0
  /** Take zero-width tails (combining marks, closing escapes) with the left. */
  const absorb = () => {
    while (index < text.length) {
      if (text.charCodeAt(index) === 0x1b) {
        index = ansiEnd(text, index)
        continue
      }
      const tail = text.codePointAt(index)
      if (codeWidth(tail) !== 0) break
      index += tail > 0xffff ? 2 : 1
    }
  }
  while (index < text.length) {
    if (text.charCodeAt(index) === 0x1b) {
      index = ansiEnd(text, index)
      continue
    }
    const code = text.codePointAt(index)
    const width = codeWidth(code)
    // Never cut a wide character in half: stop before it instead.
    if (width > 0 && used + width > limit) break
    used += width
    index += code > 0xffff ? 2 : 1
    if (used >= limit) break
  }
  if (used >= limit) absorb()
  return { left: text.slice(0, index), right: text.slice(index) }
}

/**
 * Render the rail column.
 * @param {object} input - {items, cursor, width, height, loading, error, totals}.
 * @returns {string[]} exactly `height` rows, each `width` cells.
 */
export function renderRows({ items = [], cursor = 0, width = 30, height = 10, loading = false, error = '', counts = { workspaces: 0, sessions: 0 } } = {}) {
  const rows = []
  const title = ` WORKSPACES ${String(counts.workspaces)}/${String(counts.sessions)}`
  rows.push(pad(title, width))

  if (loading === true) rows.push(pad('  载入中…', width))
  else if (error !== '') rows.push(pad(`  ${truncate(sanitizeLine(error), Math.max(4, width - 4))}`, width))
  else if (items.length === 0) rows.push(pad('  (没有工作区)', width))

  for (const [index, item] of items.entries()) {
    if (rows.length >= height) break
    const selected = index === cursor
    const marker = selected ? '❯' : ' '
    if (item.kind === 'workspace') {
      const folded = item.group.expanded === true ? '▾' : '▸'
      const here = item.group.current === true ? ' *' : ''
      const text = `${marker}${folded} ${sanitizeLine(item.group.title)}${here}`
      rows.push(pad(truncate(text, width), width))
      continue
    }
    const live = item.session.live === true ? '●' : '·'
    const text = `${marker}    ${live} ${sanitizeLine(item.session.title)}`
    rows.push(pad(truncate(text, width), width))
  }

  while (rows.length < height) rows.push(pad('', width))
  return rows.slice(0, height)
}
