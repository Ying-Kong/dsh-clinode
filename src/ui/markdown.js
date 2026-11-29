/**
 * Terminal Markdown: structure, colour, and a syntax highlighter.
 *
 * The transcript is the product, so raw fences and backticks read as noise —
 * but so does a wall of flat grey text. This module turns assistant output into
 * display blocks (heading / list / quote / fence / table / rule) and styles each
 * one, including a small language-agnostic highlighter for fenced code.
 *
 * Everything returns strings that already contain SGR escapes; all width math
 * lives in term/width.js, which ignores escapes. Never measure here.
 *
 * @module dsh-clinode/ui/markdown
 */

import { RESET, ansiEnd, stringWidth, stripAnsi, truncate } from '../term/width.js'

const C = {
  dim: '\x1b[90m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  bold: '\x1b[1m',
  italic: '\x1b[3m',
  under: '\x1b[4m',
  strike: '\x1b[9m',
}

const FENCE = /^\s*(```|~~~)\s*([\w+-]*)\s*$/
const HEADING = /^\s*(#{1,6})\s+(.*)$/
const BULLET = /^(\s*)[-*+]\s+(.*)$/
const ORDERED = /^(\s*)(\d+)[.)]\s+(.*)$/
const QUOTE = /^\s*>\s?(.*)$/
const RULE = /^\s*(-{3,}|\*{3,}|_{3,})\s*$/
const TABLE_ROW = /^\s*\|(.*)\|\s*$/
const TABLE_SEP = /^\s*\|?[\s:|-]+\|[\s:|-]*$/

/** Keywords by language family. A miss only costs colour, never correctness. */
const KEYWORDS = new Set([
  'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case',
  'break', 'continue', 'new', 'class', 'extends', 'super', 'this', 'import', 'from', 'export',
  'default', 'await', 'async', 'try', 'catch', 'finally', 'throw', 'typeof', 'instanceof', 'in',
  'of', 'delete', 'void', 'yield', 'static', 'interface', 'type', 'enum', 'implements',
  'public', 'private', 'protected', 'readonly', 'as', 'satisfies', 'namespace', 'declare',
  'def', 'lambda', 'None', 'True', 'False', 'elif', 'except', 'raise', 'with', 'pass', 'global',
  'nonlocal', 'assert', 'del', 'is', 'not', 'and', 'or', 'print',
  'then', 'fi', 'esac', 'done', 'local', 'source', 'echo', 'cd', 'sudo',
  'true', 'false', 'null', 'undefined',
  // go
  'func', 'package', 'struct', 'interface', 'chan', 'go', 'defer', 'select', 'range', 'nil', 'make',
  // rust
  'fn', 'mut', 'impl', 'trait', 'pub', 'use', 'mod', 'match', 'Ok', 'Err', 'Some', 'None', 'usize',
  // sql
  'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'GROUP', 'ORDER', 'BY',
  'LIMIT', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE', 'TABLE', 'INDEX',
  'AND', 'OR', 'NOT', 'NULL', 'AS', 'ON', 'HAVING', 'DISTINCT', 'COUNT',
])

/** Fence labels whose keywords are uppercase in SQL. */
const SQL_LANGS = new Set(['sql', 'psql', 'mysql', 'sqlite'])

/** Fence labels rendered by their own tiny tokenizer. */
const HTML_LANGS = new Set(['html', 'xml', 'vue', 'svelte'])
const CSS_LANGS = new Set(['css', 'scss', 'less'])

/** Fence labels that use `#` comments. */
const HASH_LANGS = new Set(['py', 'python', 'sh', 'bash', 'zsh', 'yaml', 'yml', 'rb', 'toml', 'conf', 'ini', 'makefile'])

/**
 * Highlight one line of code.
 * @param {string} line - raw code, no rail prefix.
 * @param {string} lang - fence label (may be empty).
 * @returns {string} styled line.
 */
export function highlight(line, lang = '') {
  const text = String(line)
  const label = String(lang).toLowerCase()
  if (label === 'diff' || label === 'patch') return highlightDiff(text)
  if (label === 'markdown' || label === 'md' || label === 'text' || label === 'txt') return text
  if (HTML_LANGS.has(label)) return highlightMarkup(text)
  if (CSS_LANGS.has(label)) return highlightCss(text)
  const sql = SQL_LANGS.has(label)

  const hashComment = HASH_LANGS.has(label)
  let out = ''
  let i = 0
  while (i < text.length) {
    const char = text[i]
    const rest = text.slice(i)

    // comments
    if (rest.startsWith('//') && hashComment === false) {
      out += `${C.dim}${rest}${RESET}`
      break
    }
    if (rest.startsWith('--') && (sql || label === 'lua' || label === 'haskell')) {
      out += `${C.dim}${rest}${RESET}`
      break
    }
    if (char === '#' && hashComment === true) {
      out += `${C.dim}${rest}${RESET}`
      break
    }
    if (rest.startsWith('/*')) {
      const end = text.indexOf('*/', i + 2)
      const stop = end === -1 ? text.length : end + 2
      out += `${C.dim}${text.slice(i, stop)}${RESET}`
      i = stop
      continue
    }

    // strings
    if (char === '"' || char === "'" || char === '`') {
      let j = i + 1
      while (j < text.length) {
        if (text[j] === '\\') { j += 2; continue }
        if (text[j] === char) { j += 1; break }
        j += 1
      }
      out += `${C.green}${text.slice(i, j)}${RESET}`
      i = j
      continue
    }

    // numbers
    if (/[0-9]/.test(char) && (i === 0 || !/[\w$]/.test(text[i - 1]))) {
      let j = i
      while (j < text.length && /[0-9a-fA-FxX._]/.test(text[j])) j += 1
      out += `${C.yellow}${text.slice(i, j)}${RESET}`
      i = j
      continue
    }

    // identifiers / keywords / calls
    if (/[A-Za-z_$]/.test(char)) {
      let j = i
      while (j < text.length && /[\w$]/.test(text[j])) j += 1
      const word = text.slice(i, j)
      if (KEYWORDS.has(sql ? word.toUpperCase() : word)) out += `${C.magenta}${word}${RESET}`
      else if (text[j] === '(') out += `${C.cyan}${word}${RESET}`
      else out += word
      i = j
      continue
    }

    // punctuation stays dim so structure reads without shouting
    if (/[{}()[\];,.<>=+\-*/%!&|?:]/.test(char)) {
      out += `${C.dim}${char}${RESET}`
      i += 1
      continue
    }

    out += char
    i += 1
  }
  return out
}

/**
 * Colour one HTML/XML line: tags cyan, attribute names yellow, values green.
 * @param {string} line - raw markup.
 * @returns {string} styled line.
 */
export function highlightMarkup(line) {
  const text = String(line)
  let out = ''
  let i = 0
  while (i < text.length) {
    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4)
      const stop = end === -1 ? text.length : end + 3
      out += `${C.dim}${text.slice(i, stop)}${RESET}`
      i = stop
      continue
    }
    if (text[i] === '<') {
      const end = text.indexOf('>', i)
      const stop = end === -1 ? text.length : end + 1
      const raw = text.slice(i, stop)
      const body = raw.endsWith('>') ? raw.slice(0, -1) : raw
      const head = /^(<\/?)([\w:-]+)/.exec(body)
      if (head === null) {
        out += raw
      } else {
        const rest = body.slice(head[0].length)
        const attrs = rest.replace(
          /([A-Za-z_:][\w:.-]*)(\s*=\s*)("[^"]*"|'[^']*')/g,
          (_, name, eq, value) => `${C.yellow}${name}${RESET}${eq}${C.green}${value}${RESET}`,
        )
        out += `${C.dim}${head[1]}${RESET}${C.cyan}${head[2]}${RESET}${attrs}${raw.endsWith('>') ? `${C.dim}>${RESET}` : ''}`
      }
      i = stop
      continue
    }
    out += text[i]
    i += 1
  }
  return out
}

/**
 * Colour one CSS line: properties cyan, values yellow, braces dim.
 * @param {string} line - raw CSS.
 * @returns {string} styled line.
 */
export function highlightCss(line) {
  const text = String(line)
  const at = text.indexOf('/*')
  const head = at === -1 ? text : text.slice(0, at)
  const tail = at === -1 ? '' : `${C.dim}${text.slice(at)}${RESET}`
  let out = head
  if (head.includes('{') && !head.includes(':')) {
    out = head.replace(/^([^{]+)(\{)/, (_, selector, brace) => `${C.magenta}${selector}${RESET}${C.dim}${brace}${RESET}`)
    return out + tail
  }
  out = out
    .replace(/([A-Za-z-]+)(\s*):/g, (_, name, space) => `${C.cyan}${name}${RESET}${space}:`)
    .replace(/(#[0-9a-fA-F]{3,8})/g, `${C.yellow}$1${RESET}`)
    .replace(/\b(\d+(?:\.\d+)?(?:px|rem|em|%|vh|vw|s|ms)?)\b/g, (m) => `${C.yellow}${m}${RESET}`)
    .replace(/([{};])/g, `${C.dim}$1${RESET}`)
  return out + tail
}

/**
 * Colour one diff line by its marker.
 * @param {string} line - a patch line.
 * @returns {string} styled line.
 */
export function highlightDiff(line) {
  const text = String(line)
  if (text.startsWith('+++') || text.startsWith('---')) return `${C.bold}${text}${RESET}`
  if (text.startsWith('@@')) return `${C.cyan}${text}${RESET}`
  if (text.startsWith('+')) return `${C.green}${text}${RESET}`
  if (text.startsWith('-')) return `${C.red}${text}${RESET}`
  return text
}

/**
 * Style inline spans: `code`, **bold**, *italic*, ~~strike~~, [text](url).
 * Markers disappear; only escapes are added, so cell width is unchanged.
 * @param {string} line - one line without block syntax.
 * @returns {string} styled line.
 */
export function styleInline(line) {
  // Two phases, because a single-pass chain eats itself: once `**bold**`
  // becomes `ESC[1m…`, the `[1m` looks like the opening bracket of a link and
  // the later passes shred the escapes. So every span is replaced by an inert
  // placeholder first, and the escapes are restored only at the end.
  const stash = []
  const hold = (rendered) => {
    stash.push(rendered)
    return `\u0001${String(stash.length - 1)}\u0002`
  }
  let out = String(line)
  out = out.replace(/`([^`]+)`/g, (_, text) => hold(`${C.cyan}${text}${RESET}`))
  out = out.replace(/\*\*([^*]+)\*\*/g, (_, text) => hold(`${C.bold}${text}${RESET}`))
  out = out.replace(/~~([^~]+)~~/g, (_, text) => hold(`${C.strike}${text}${RESET}`))
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, text, url) =>
    hold(`${C.under}${text}${RESET} ${C.dim}${url}${RESET}`))
  out = out.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, (_, lead, text) => `${lead}${hold(`${C.italic}${text}${RESET}`)}`)
  out = out.replace(/\u0001(\d+)\u0002/g, (_, index) => stash[Number(index)])
  return out
}

/**
 * Strip inline markers without styling — used by formatMarkdown's plain form.
 * @param {string} line - one source line.
 * @returns {string} the text.
 */
export function inline(line) {
  return String(line)
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, '$1$2')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 <$2>')
}

/** Border row for a table of the given column widths. */
function border(widths, edge) {
  const [left, mid, right] = edge
  return `${C.dim}${left}${widths.map((w) => '─'.repeat(w + 2)).join(mid)}${right}${RESET}`
}

/**
 * Render a pipe table with aligned columns.
 * @param {string[]} rows - raw table lines, header first.
 * @returns {string[]} styled lines.
 */
function renderTable(rows) {
  const cells = rows
    .filter((row) => !TABLE_SEP.test(row))
    .map((row) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => inline(cell.trim())))
  if (cells.length === 0) return []
  const columns = Math.max(...cells.map((row) => row.length))
  const widths = []
  for (let c = 0; c < columns; c += 1) {
    widths.push(Math.min(28, Math.max(3, ...cells.map((row) => stringWidth(row[c] ?? '')))))
  }
  const out = [border(widths, ['┌', '┬', '┐'])]
  cells.forEach((row, index) => {
    const parts = widths.map((w, c) => {
      const text = truncate(row[c] ?? '', w, '…')
      return `${text}${' '.repeat(Math.max(0, w - stringWidth(text)))}`
    })
    const body = parts.map((part) => ` ${part} `).join(`${C.dim}│${RESET}`)
    out.push(`${C.dim}│${RESET}${index === 0 ? C.bold : ''}${body}${RESET}${C.dim}│${RESET}`)
    if (index === 0) out.push(border(widths, ['├', '┼', '┤']))
  })
  out.push(border(widths, ['└', '┴', '┘']))
  return out
}

/**
 * Split Markdown into display blocks.
 * @param {string} text - assistant output.
 * @returns {{kind: string, text: string, styled: string, lang?: string}[]} blocks,
 *   where `text` is plain (width-safe) and `styled` carries escapes.
 */
export function formatMarkdownBlocks(text) {
  const source = String(text ?? '').split('\n')
  const blocks = []
  let inFence = false
  let lang = ''
  let table = []

  const flushTable = () => {
    if (table.length === 0) return
    for (const styled of renderTable(table)) {
      blocks.push({ kind: 'table', text: stripAnsi(styled), styled })
    }
    table = []
  }

  for (const raw of source) {
    const fence = FENCE.exec(raw)
    if (fence !== null) {
      flushTable()
      if (!inFence) {
        inFence = true
        lang = fence[2] ?? ''
        const label = lang === '' ? 'code' : lang
        blocks.push({ kind: 'edge', text: `┌─${label}`, styled: `${C.dim}┌─${label}${RESET}`, lang })
      } else {
        inFence = false
        lang = ''
        blocks.push({ kind: 'edge', text: '└─', styled: `${C.dim}└─${RESET}` })
      }
      continue
    }

    if (inFence) {
      blocks.push({
        kind: 'code',
        text: `│ ${raw}`,
        styled: `${C.dim}│${RESET} ${highlight(raw, lang)}`,
        lang,
      })
      continue
    }

    if (TABLE_ROW.test(raw) || (table.length > 0 && TABLE_SEP.test(raw))) {
      table.push(raw)
      continue
    }
    flushTable()

    if (raw.trim() === '') {
      blocks.push({ kind: 'blank', text: '', styled: '' })
      continue
    }

    const heading = HEADING.exec(raw)
    if (heading !== null) {
      const level = heading[1].length
      const bar = level <= 2 ? '▌ ' : '▏ '
      blocks.push({
        kind: 'heading',
        text: `▌ ${inline(heading[2])}`,
        styled: `${C.bold}${C.cyan}${bar}${styleInline(heading[2])}${RESET}`,
      })
      continue
    }

    const bullet = BULLET.exec(raw)
    if (bullet !== null) {
      const pad = '  '.repeat(Math.floor(bullet[1].length / 2))
      blocks.push({
        kind: 'bullet',
        text: `${pad}• ${inline(bullet[2])}`,
        styled: `${pad}${C.cyan}•${RESET} ${styleInline(bullet[2])}`,
      })
      continue
    }

    const ordered = ORDERED.exec(raw)
    if (ordered !== null) {
      const pad = '  '.repeat(Math.floor(ordered[1].length / 2))
      blocks.push({
        kind: 'ordered',
        text: `${pad}${ordered[2]}. ${inline(ordered[3])}`,
        styled: `${pad}${C.cyan}${ordered[2]}.${RESET} ${styleInline(ordered[3])}`,
      })
      continue
    }

    const quote = QUOTE.exec(raw)
    if (quote !== null) {
      blocks.push({
        kind: 'quote',
        text: `│ ${inline(quote[1])}`,
        styled: `${C.dim}│${RESET} ${C.italic}${styleInline(quote[1])}${RESET}`,
      })
      continue
    }

    if (RULE.test(raw)) {
      const rule = '─'.repeat(28)
      blocks.push({ kind: 'rule', text: rule, styled: `${C.dim}${rule}${RESET}` })
      continue
    }

    blocks.push({ kind: 'text', text: inline(raw), styled: styleInline(raw) })
  }

  flushTable()
  // An unterminated fence must not swallow the frame below it.
  if (inFence) blocks.push({ kind: 'edge', text: '└─', styled: `${C.dim}└─${RESET}` })
  return blocks
}

/**
 * Format a Markdown block for the transcript, unstyled.
 * Kept for callers that only need text (and for the width-safe tests).
 * @param {string} text - assistant output.
 * @returns {string} display text, still unwrapped.
 */
export function formatMarkdown(text) {
  return formatMarkdownBlocks(text).map((block) => block.text).join('\n')
}

/**
 * Reverse-video the matches of `needle` inside an already-styled line.
 *
 * Escapes are copied through untouched: the swap happens in the text runs
 * between them, so a match never eats a colour code. A match that spans a style
 * boundary is left unmarked — that is a cosmetic miss, not a corruption.
 * @param {string} line - styled line.
 * @param {string} needle - text to mark (case-insensitive).
 * @returns {string} the line with matches marked.
 */
export function markMatches(line, needle) {
  const query = String(needle ?? '')
  if (query === '') return line
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(escaped, 'gi')
  const source = String(line)
  let out = ''
  let chunk = ''
  const flush = () => {
    if (chunk === '') return
    out += chunk.replace(pattern, (match) => `\x1b[7m${match}\x1b[27m`)
    chunk = ''
  }
  for (let i = 0; i < source.length;) {
    if (source.charCodeAt(i) === 0x1b) {
      flush()
      const end = ansiEnd(source, i)
      out += source.slice(i, end)
      i = end
      continue
    }
    chunk += source[i]
    i += 1
  }
  flush()
  return out
}
