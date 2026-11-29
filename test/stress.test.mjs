#!/usr/bin/env node
/**
 * Stress, property and fuzz tests.
 *
 * The other four suites are examples: one behaviour each, written by hand. This
 * one is different in kind — it does not check a list of cases, it checks
 * *invariants over generated input*, so a regression has to be wrong for a
 * whole family of inputs before it can hide:
 *
 * - width arithmetic: no truncation/padding/wrapping may exceed the columns it
 *   was asked for, on any string, at any width;
 * - cell splitting: a composed row must split into exactly the two halves it
 *   was built from, whatever the CJK/emoji/ANSI content;
 * - input decoding: a paste survives arbitrary chunk boundaries and never
 *   produces a key event from its content;
 * - rendering: no markdown row may exceed the pane or contain a raw newline;
 * - host boundaries: malformed config, unknown routes, hostile log bytes and
 *   non-terminal stdin must degrade, never throw;
 * - volume: thousands of chat entries, sessions and tool blocks stay within a
 *   linear time budget.
 *
 * Every assertion is counted as one case. Deterministic: all randomness comes
 * from a seeded generator, so a failure reproduces from the seed printed at the
 * end.
 *
 * Usage: node test/stress.test.mjs [seed]
 */
import assert from 'node:assert/strict'
import { closeSync, openSync, openSync as openRead, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { Workspace } from '../src/ui/workspace.js'
import { buildGroups, flatten, totals } from '../src/rail/model.js'
import { clampCursor } from '../src/rail/keys.js'
import { renderRows, splitCells } from '../src/rail/view.js'
import { codeWidth, pad, stringWidth, stripAnsi, truncate, wrapAnsi } from '../src/term/width.js'
import { formatMarkdownBlocks } from '../src/ui/markdown.js'
import { createInputDecoder, PASTE_END, PASTE_START } from '../src/term/input.js'
import { clipboardSequence, yankLabel, yankSource } from '../src/term/clipboard.js'
import { cutUtf8 } from '../src/term/bytes.js'
import { openHostLog } from '../src/dsh/host-log.js'
import { readPipedInput } from '../src/term/stdin.js'
import { parseConfig } from '../src/config.js'
import { pickRoute } from '../src/dsh/conversation.js'
import { foreignLines } from '../src/term/stdout.js'

const SEED = Number(process.argv[2] ?? 0xc11e) >>> 0

/** Deterministic PRNG (mulberry32) — a failure must reproduce. */
function makeRandom(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const random = makeRandom(SEED)
const pick = (list) => list[Math.floor(random() * list.length) % list.length]
const int = (max) => Math.floor(random() * max)
const words = (count) => Array.from({ length: count }, () => pick(['alpha', 'beta', '中文', '🀄', 'x', '实现', 'foo(bar)'])).join(' ')

let cases = 0
let failed = 0
const ok = (condition, message) => {
  cases += 1
  if (condition) return
  failed += 1
  if (failed <= 20) process.stderr.write(`FAIL: ${message}\n`)
}
const section = (name, fn) => {
  const started = Date.now()
  fn()
  process.stdout.write(`ok  — ${name} (${String(Date.now() - started)}ms)\n`)
}

// ── fixtures ────────────────────────────────────────────────────────────────
const SAMPLES = [
  '',
  'a',
  'hello world',
  '中文目录',
  '中',
  '🀄',
  '🀄🀄🀄',
  '👩‍🚀', // ZWJ sequence
  'e\u0301', // combining acute
  '❤️', // variation selector
  '\u001b[31mred\u001b[0m',
  '\u001b[1m粗体中文\u001b[0m',
  'a\tb',
  '한국어',
  'ｆｕｌｌｗｉｄｔｈ',
  'mixed 中英文 123 !@#',
  'x'.repeat(200),
  '中'.repeat(50),
  'a中b'.repeat(30),
  '\u001b[32m✓\u001b[0m ok',
  ' tab\tseparated ',
  '…ellipsis…',
  '😀😃😄',
  '\u0301leading-combining',
]

const TEXTS = [
  'plain ascii',
  '中文',
  '🀄',
  '\u001b[31mansi\u001b[0m',
  'e\u0301',
  '❤️',
  'mixed 中 en',
  '',
  ' ',
  '\n',
  'a\nb',
  '🀄'.repeat(20),
]

// ── 1. width arithmetic over a matrix ───────────────────────────────────────
section('width matrix: truncate/pad/wrap never exceed the column budget', () => {
  for (const sample of SAMPLES) {
    for (let width = 0; width <= 32; width += 1) {
      const cut = truncate(sample, width)
      ok(stringWidth(cut) <= width, `truncate ${JSON.stringify(sample)} width=${String(width)} -> ${String(stringWidth(cut))}`)
      ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(cut), `lone surrogate in ${JSON.stringify(cut)}`)
      const padded = pad(sample, width)
      ok(stringWidth(padded) === width, `pad ${JSON.stringify(sample)} width=${String(width)} -> ${String(stringWidth(padded))}`)
      const rows = wrapAnsi(sample, Math.max(1, width))
      for (const row of rows) {
        ok(stringWidth(row) <= Math.max(1, width), `wrap row ${JSON.stringify(row)} width=${String(width)}`)
        ok(!row.includes('\n'), 'wrap row contains a raw newline')
      }
      // A string that already fits is returned untouched.
      if (stringWidth(sample) <= width) ok(truncate(sample, width) === sample, 'truncate changed a fitting string')
    }
  }
})

// ── 2. cells: a composed row splits back into its halves ────────────────────
section('splitCells: any composed row splits exactly, CJK and ANSI included', () => {
  for (let iteration = 0; iteration < 600; iteration += 1) {
    const cells = 4 + int(40)
    const leftSource = pick(SAMPLES).slice(0, 40)
    const right = `│${pick(['chat', '(empty)', '右边', ''])}`
    const line = `${pad(leftSource, cells)}${right}`
    const { left, right: tail } = splitCells(line, cells)
    ok(left + tail === line, 'split lost or duplicated characters')
    ok(stringWidth(left) <= cells, `split exceeded cells: ${String(stringWidth(left))} > ${String(cells)}`)
    ok(tail.includes('│') || tail === '', 'split dropped the separator')
  }
})

// ── 3. input decoding: pastes survive arbitrary chunking ────────────────────
section('decoder fuzz: paste content is never decoded as keys', () => {
  for (let iteration = 0; iteration < 400; iteration += 1) {
    const prefix = Array.from({ length: int(4) }, () => pick(['i', 'j', '\u001b[A', 'x'])).join('')
    const payload = Array.from({ length: int(12) }, () => pick(['a', '中', '\n', '🀄', '\r\n', ' '])).join('').replaceAll(PASTE_END, '')
    const suffix = Array.from({ length: int(3) }, () => pick(['q', '\r', '\t'])).join('')
    const stream = `${prefix}${PASTE_START}${payload}${PASTE_END}${suffix}`
    // Random chunk boundaries, but never between ESC and the character that
    // makes it a sequence: a terminal writes an escape sequence as one unit,
    // and no synchronous decoder can tell a lone Esc key from a split marker
    // (the app's documented contract; see the pinned test in host-test).
    const isHigh = (code) => code >= 0xd800 && code <= 0xdbff
    const isLow = (code) => code >= 0xdc00 && code <= 0xdfff
    const allowed = []
    for (let at = 1; at < stream.length; at += 1) {
      if (stream.charCodeAt(at - 1) === 0x1b) continue
      if (isHigh(stream.charCodeAt(at - 1)) && isLow(stream.charCodeAt(at))) continue
      allowed.push(at)
    }
    const cuts = Array.from({ length: 1 + int(6) }, () => allowed[int(allowed.length)] ?? stream.length).sort((a, b) => a - b)
    const chunks = []
    let last = 0
    for (const at of cuts) {
      chunks.push(stream.slice(last, at))
      last = at
    }
    chunks.push(stream.slice(last))
    const decoder = createInputDecoder()
    const events = chunks.flatMap((chunk) => decoder.push(chunk))
    const pasted = events.filter((event) => event.type === 'paste').map((event) => event.value).join('')
    ok(pasted === payload, `paste lost content: ${JSON.stringify(pasted)} != ${JSON.stringify(payload)}`)
    const keys = events.filter((event) => event.type === 'key').map((event) => event.value)
    ok(keys.join('') === `${prefix}${suffix}`, `keys around paste wrong: ${JSON.stringify(keys)}`)
    ok(events.every((event) => event.type === 'paste' || typeof event.value === 'string'), 'event shape')
  }
})

// ── 4. rendering: no row wider than the pane, no raw newline ───────────────
section('markdown render: every row fits and is a single line', () => {
  const documents = []
  for (let iteration = 0; iteration < 120; iteration += 1) {
    const parts = []
    for (let block = 0; block < 6; block += 1) {
      const kind = int(8)
      if (kind === 0) parts.push(`# ${words(4)}`)
      else if (kind === 1) parts.push(`- ${words(5)}`)
      else if (kind === 2) parts.push(`> ${words(4)}`)
      else if (kind === 3) parts.push('```js\nconst x = 1 // ' + words(6) + '\n```')
      else if (kind === 4) parts.push('| a | b |\n|---|---|\n| ' + words(2) + ' | ' + words(2) + ' |')
      else if (kind === 5) parts.push('---')
      else if (kind === 6) parts.push(`text **${words(2)}** \`${words(1)}\` [x](https://e.x)`)
      else parts.push(words(8))
    }
    documents.push(parts.join('\n\n'))
  }
  for (const doc of documents) {
    const blocks = formatMarkdownBlocks(doc)
    ok(Array.isArray(blocks) && blocks.length > 0, 'markdown produced no blocks')
    for (const width of [20, 34, 48, 72, 96]) {
      for (const block of blocks) {
        const rows = wrapAnsi(block.styled ?? block.text, width)
        for (const row of rows) {
          ok(stringWidth(row) <= width, `markdown row over width ${String(width)}: ${String(stringWidth(row))}`)
          ok(!row.includes('\n'), 'markdown row contains a newline')
        }
      }
    }
  }
})

// ── 5. hostile input to pure APIs ───────────────────────────────────────────
section('defensive: public helpers accept junk without throwing', () => {
  const junk = [undefined, null, 0, 1, -1, Number.NaN, '', 'x', [], {}, true, Symbol.iterator.toString()]
  for (const value of junk) {
    ok(stringWidth(value) >= 0, 'stringWidth')
    ok(stringWidth(truncate(value, 10)) <= 10, 'truncate')
    ok(stringWidth(pad(value, 5)) === 5, 'pad')
    ok(Array.isArray(wrapAnsi(value, 10)), 'wrapAnsi')
    ok(typeof stripAnsi(value) === 'string', 'stripAnsi')
    ok(typeof codeWidth(Number(value) || 0) === 'number', 'codeWidth')
    ok(Array.isArray(foreignLines([value])), 'foreignLines')
    ok(typeof clipboardSequence(value).sequence === 'string', 'clipboardSequence')
    ok(yankSource(value) === null || typeof yankSource(value) === 'object', 'yankSource')
    ok(typeof yankLabel(value) === 'string', 'yankLabel')
    ok(typeof cutUtf8(value, 4) === 'string', 'cutUtf8')
    // pickRoute is documented to throw for an unusable spec; what it must never
    // do is throw something that is not an Error.
    try {
      const route = pickRoute([], value, '')
      ok(typeof route === 'object', 'pickRoute returned a non-object')
    } catch (error) {
      ok(error instanceof Error, 'pickRoute threw a non-Error')
    }
  }
})

// ── 6. config fuzz ──────────────────────────────────────────────────────────
section('config fuzz: random JSON never breaks the launch', () => {
  const actions = ['rail', 'newTab', 'nextTab', 'scrollUp', 'scrollDown', 'scrollUpLine', 'scrollDownLine']
  const keyNames = ['w', 'ctrl-a', 'ctrl-z', 'esc', 'tab', 'enter', 'space', 'x', 'bogus', 'ctrl-]', 42, null]
  for (let iteration = 0; iteration < 300; iteration += 1) {
    const keys = {}
    for (let index = 0; index < 1 + int(5); index += 1) keys[pick([...actions, 'nope', ''])] = pick(keyNames)
    const raw = {
      keys: random() < 0.1 ? 'not-an-object' : keys,
      ui: {
        maxInputRows: pick([1, 4, 6, 12, 13, 0, -1, 3.5, '6', null]),
        railOnStart: pick([true, false, 'yes', 0, null]),
        hostLog: pick([true, false, 'on', 1]),
      },
      extra: { nested: [1, 2, 3] },
    }
    const { config, warnings } = parseConfig(JSON.stringify(raw))
    ok(Array.isArray(warnings), 'warnings shape')
    for (const action of actions) ok(typeof config.keys[action] === 'string' && config.keys[action] !== '', `missing binding ${action}`)
    ok(Number.isInteger(config.maxInputRows) && config.maxInputRows >= 1 && config.maxInputRows <= 12, 'maxInputRows range')
    ok(typeof config.railOnStart === 'boolean', 'railOnStart type')
    ok(typeof config.hostLog === 'boolean', 'hostLog type')
  }
  for (const text of ['', '{}', 'null', '[]', '"x"', '{', '{"keys":null}', '{"ui":[]}']) {
    ok(typeof parseConfig(text).config === 'object', `parseConfig(${text})`)
  }
})

// ── 7. routing fuzz ─────────────────────────────────────────────────────────
section('pickRoute fuzz: always a route or a message, never a stray throw', () => {
  for (let iteration = 0; iteration < 300; iteration += 1) {
    const providers = ['a', 'b', 'c'].slice(0, int(4))
    const routes = []
    for (const provider of providers) {
      for (let index = 0; index < int(3); index += 1) routes.push({ provider, model: `m${String(int(3))}` })
    }
    const spec = pick(['m0', 'm1', 'm2', 'a/m0', 'b/m9', '', '  ', 'zzz/zzz'])
    try {
      const route = pickRoute(routes, spec, pick([...providers, '']))
      ok(routes.length === 0 || routes.some((candidate) => candidate.provider === route.provider && candidate.model === route.model), `returned route not in catalogue: ${JSON.stringify(route)}`)
    } catch (error) {
      ok(error instanceof Error && typeof error.message === 'string' && error.message.length > 0, 'non-Error thrown')
    }
  }
})

// ── 8. hostile log bytes ────────────────────────────────────────────────────
section('foreignLines fuzz: control bytes are stripped, never thrown', () => {
  const alphabet = ['a', '\n', '\r', '\t', '\u0000', '\u0007', '\u001b[31m', '\u001b[0m', '中', '🀄', ' ', '\u007f']
  for (let iteration = 0; iteration < 300; iteration += 1) {
    const chunks = Array.from({ length: 1 + int(6) }, () => Array.from({ length: int(20) }, () => pick(alphabet)).join(''))
    const lines = foreignLines(chunks)
    for (const line of lines) {
      ok(!/[\u0000-\u0008\u000b-\u001f\u007f]/.test(line), 'control byte survived')
      ok(!line.includes('\u001b'), 'escape survived')
    }
    ok(lines.length <= Math.max(1, chunks.join('').length), 'lines longer than input')
  }
})

// ── 9. clipboard fuzz ──────────────────────────────────────────────────────
section('clipboard fuzz: payload round-trips and respects the byte budget', () => {
  const prefixes = ['\u001b]52;c;']
  for (let iteration = 0; iteration < 200; iteration += 1) {
    const text = Array.from({ length: int(40) }, () => pick(['a', '中', '🀄', '\n', ' ', 'é'])).join('')
    const limit = 1 + int(64)
    const out = clipboardSequence(text, { limit })
    ok(out.bytes <= limit, `clipboard over budget: ${String(out.bytes)} > ${String(limit)}`)
    if (out.sequence !== '') {
      const b64 = out.sequence.slice(prefixes[0].length, -1)
      ok(Buffer.from(b64, 'base64').toString('utf8') === out.text, 'clipboard base64 mismatch')
      ok(out.text.length > 0, 'empty payload with a sequence')
    }
    ok(out.truncated === (out.text !== text), 'clipboard truncation flag')
  }
})

// ── 10. volume: linear time budgets ────────────────────────────────────────
section('volume: thousands of entries stay linear', () => {
  const workspace = new Workspace({ cwd: '/proj/x', model: 'm' })
  for (let index = 0; index < 5000; index += 1) workspace.push(index % 2 === 0 ? 'user' : 'assistant', `line ${String(index)} 中文 🀄`)
  const started = Date.now()
  const frame = workspace.render({ columns: 100, rows: 40 })
  const elapsed = Date.now() - started
  ok(frame.lines.length === 40, 'frame height')
  ok(elapsed < 4000, `rendering 5000 entries took ${String(elapsed)}ms`)
  workspace.scrollChat(999999)
  ok(workspace.scroll <= (workspace.chatRows?.length ?? 0), 'scroll clamp upper')
  workspace.scrollChat(-999999)
  ok(workspace.scroll >= 0, 'scroll clamp lower')

  // Tool blocks: one entry per call, pairing by id, at volume.
  const tools = new Workspace({ cwd: '/proj/x', model: 'm' })
  const toolStart = Date.now()
  for (let index = 0; index < 2000; index += 1) {
    tools.startTool({ callId: `c${String(index)}`, name: 'bash', summary: 'ls', args: '{}' })
    tools.finishTool({ callId: `c${String(index)}`, line: '↳ ok', detail: 'ok' })
  }
  const toolElapsed = Date.now() - toolStart
  ok(tools.chat.length === 2000, 'tool blocks collapsed or duplicated')
  ok(toolElapsed < 4000, `2000 tool blocks took ${String(toolElapsed)}ms`)

  // A pasted wall of text is capped by the input geometry.
  const paste = new Workspace({ cwd: '/proj/x', model: 'm' })
  paste.handleKey('i')
  paste.insertText(Array.from({ length: 20000 }, (_, index) => `L${String(index)}`).join('\n'))
  ok(paste.geometry({ columns: 80, rows: 24 }).inputRows === paste.maxInputRows, 'input cap')
  ok(paste.geometry({ columns: 80, rows: 24 }).bodyHeight >= 1, 'body vanished')

  // The rail with a large corpus.
  const workspaces = Array.from({ length: 20 }, (_, index) => ({ id: `w${String(index)}`, path: `/w/${String(index)}`, title: `ws${String(index)}` }))
  const sessions = Array.from({ length: 500 }, (_, index) => ({ header: { id: `s${String(index)}`, title: `t${String(index)}`, cwd: `/w/${String(index % 20)}`, updatedAt: index } }))
  const railStart = Date.now()
  const groups = buildGroups({ workspaces, sessions, cwd: '/w/0', home: '' })
  const items = flatten(groups)
  const rows = renderRows({ items, cursor: 0, width: 40, height: 60, counts: totals(groups) })
  const railElapsed = Date.now() - railStart
  ok(groups.length === 20, 'group count')
  // Only the group whose path is the working directory is expanded, so the
  // flattened list is one row per workspace plus that group's sessions.
  const expandedSessions = groups.filter((group) => group.expanded === true).reduce((sum, group) => sum + group.sessions.length, 0)
  ok(items.length === groups.length + expandedSessions, `flatten size ${String(items.length)}`)
  ok(rows.length === 60, 'rail row count')
  ok(railElapsed < 1000, `500 sessions took ${String(railElapsed)}ms`)
  ok(clampCursor(-5, items.length) === 0 && clampCursor(99999, items.length) === items.length - 1, 'cursor clamp')
})

// ── 11. decoder volume ─────────────────────────────────────────────────────
section('decoder volume: a 200KB paste, then byte-at-a-time', () => {
  const big = '中a🀄\n'.repeat(20000)
  const decoder = createInputDecoder()
  const events = decoder.push(`${PASTE_START}${big}${PASTE_END}`)
  ok(events.length === 1 && events[0].type === 'paste' && events[0].value === big, 'large single-chunk paste')

  // Two characters at a time: a chunk that is exactly one ESC must stay Esc
  // (the pinned contract), so the smallest split that can carry a marker is two.
  const slow = createInputDecoder()
  const body = 'ab中'.repeat(3000)
  const stream = `${PASTE_START}${body}${PASTE_END}`
  let collected = ''
  for (let at = 0; at < stream.length; at += 2) {
    for (const event of slow.push(stream.slice(at, at + 2))) {
      ok(event.type === 'paste' || event.type === 'key', 'event type')
      if (event.type === 'paste') collected += event.value
    }
  }
  ok(collected === body, 'two-at-a-time paste reassembly')
})

// ── 12. on-disk log under load ─────────────────────────────────────────────
section('host log volume: capped, sunk, and closed cleanly', () => {
  const path = join(tmpdir(), `clinode-stress-${String(process.pid)}-${String(SEED)}.log`)
  const limit = 64 * 1024
  const log = openHostLog(path, { limit })
  const started = Date.now()
  const chunk = 'x'.repeat(4096)
  for (let index = 0; index < 512; index += 1) log.append(chunk)
  const elapsed = Date.now() - started
  const status = log.status()
  log.close()
  ok(status.bytes <= limit, `log over cap: ${String(status.bytes)}`)
  ok(status.truncated === true, 'log should mark truncation')
  ok(statSync(path).size <= limit, 'log file over cap')
  ok(elapsed < 3000, `2MB of log writes took ${String(elapsed)}ms`)
  rmSync(path, { force: true })
})

// ── 13. pipe reads under load ──────────────────────────────────────────────
section('pipe volume: large payload is bounded and decoded cleanly', () => {
  const path = join(tmpdir(), `clinode-pipe-${String(process.pid)}-${String(SEED)}.txt`)
  writeFileSync(path, '中'.repeat(100000)) // 300KB
  const fd = openRead(path, 'r')
  try {
    const pipe = readPipedInput({ fd, isTTY: false, limit: 1024 })
    ok(pipe !== null && pipe.bytes > 1024, 'pipe bytes under-reported')
    ok(pipe.truncated === true, 'pipe should mark truncation')
    ok(pipe.text.length > 0 && stringWidth(pipe.text) > 0, 'pipe text empty despite content')
    ok(!pipe.text.includes('\uFFFD'), 'pipe cut left a replacement character')
    ok(Buffer.byteLength(pipe.text, 'utf8') <= 1024, 'pipe text over limit')
  } finally {
    closeSync(fd)
    rmSync(path, { force: true })
  }
})

// ── 14. workspace key invariants under hostile sequences ──────────────────
section('key sequences: random storms keep the state machine sane', () => {
  const alphabet = ['i', 'j', 'k', 'h', 'l', 'g', 'G', 'y', '\t', '\r', '\u001b', ':', 'q', '\u0003', 'a', 'x']
  for (let iteration = 0; iteration < 200; iteration += 1) {
    const workspace = new Workspace({ cwd: '/proj/x', model: 'm' })
    workspace.nodes = [{ name: 'root', type: 'directory', depth: 0, expanded: true, target: {}, children: [{ name: 'a.txt', type: 'file', depth: 1, target: {} }] }]
    workspace.chat = [{ role: 'assistant', text: 'hi' }]
    const intents = {
      quit: () => {},
      send: () => {},
      yank: () => {},
      cancelTurn: () => {},
      open: () => {},
      expand: () => {},
      listSessions: () => {},
      showLog: () => {},
    }
    for (let step = 0; step < 60; step += 1) workspace.handleKey(pick(alphabet), intents)
    const frame = workspace.render({ columns: 80, rows: 24 })
    ok(frame.lines.length === 24, `frame height ${String(frame.lines.length)}`)
    ok(frame.lines.every((line) => stringWidth(line) <= 80), 'frame row over width')
    ok(['NORMAL', 'INSERT', 'COMMAND'].includes(workspace.mode), `mode ${workspace.mode}`)
    ok(workspace.cursor >= 0 && workspace.cursor <= Math.max(0, workspace.visible().length - 1), 'cursor out of range')
    ok(workspace.chatCursor >= 0 && workspace.chatCursor <= Math.max(0, workspace.chat.length - 1), 'chat cursor out of range')
  }
})

process.stdout.write(`\nstress: ${String(cases)} cases, ${String(failed)} failed (seed ${String(SEED)})\n`)
if (failed > 0) process.exitCode = 1
