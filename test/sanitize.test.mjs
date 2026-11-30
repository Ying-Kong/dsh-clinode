#!/usr/bin/env node
/**
 * Terminal-safety and buffer-text regression tests.
 *
 * The model, its tools, the files it reads and the names in a cloned repository
 * are all untrusted. This suite pins the boundary: nothing may reach a frame as
 * an escape sequence, a CR or a raw tab, and the editor must never split a
 * surrogate pair or discard a dirty buffer without saying so.
 *
 * Usage: node test/sanitize.test.mjs
 */
import assert from 'node:assert/strict'
import { Workspace } from '../src/ui/workspace.js'
import { stringWidth } from '../src/term/width.js'
import { sanitizeLine, sanitizeText, stripTerminalSequences } from '../src/term/sanitize.js'

let passed = 0
const test = (name, fn) => {
  fn()
  passed += 1
  process.stdout.write(`ok ${String(passed).padStart(2)} — ${name}\n`)
}

const hasSurrogate = (text) => {
  for (const char of text) {
    const code = char.codePointAt(0)
    if (code >= 0xd800 && code <= 0xdfff) return true
  }
  return false
}

// ── sanitizer ────────────────────────────────────────────────────────────────
test('strips CSI, OSC and DCS while keeping ordinary text', () => {
  const source = 'a\x1b[31mred\x1b[0m b\x1b]52;c;ZWNobyBwd24=\x07 c\x1bP1;2|payload\x1b\\ d'
  assert.equal(stripTerminalSequences(source), 'ared b c d')
})

test('OSC 52 payload is removed entirely, not shown as base64', () => {
  const clean = sanitizeText('hello \x1b]52;c;ZWNobyBwd24=\x07 world')
  assert.equal(clean, 'hello  world')
  assert.ok(!clean.includes('ZWNoby'))
})

test('tab stops expand by display column', () => {
  assert.equal(sanitizeText('a\tb'), 'a   b')
  assert.equal(sanitizeText('中\tb'), '中  b')
  assert.equal(sanitizeText('\tX'), '    X')
})

test('CR and other control bytes are dropped, newline is kept', () => {
  const clean = sanitizeText('a\r\nb\x07c\x00d')
  assert.equal(clean, 'a\nbcd')
  assert.ok(!clean.includes('\r'))
})

test('unterminated escape strings do not leak their payload', () => {
  assert.equal(sanitizeText('before \x1b]52;c;leak'), 'before ')
})

test('sanitizeLine folds newlines into spaces for chrome rows', () => {
  assert.equal(sanitizeLine('a\nb\tc'), 'a b   c')
})

test('markdown syntax survives sanitization', () => {
  const source = '## title\n| a | b |\n| --- | --- |\n`code`'
  assert.equal(sanitizeText(source), source)
})

// ── frame boundary ───────────────────────────────────────────────────────────
test('malicious assistant text never reaches the frame as an escape', () => {
  const workspace = new Workspace({ cwd: '/proj/x', model: 'm' })
  workspace.push('assistant', 'answer \x1b]52;c;ZWNobyBwd24=\x07 \x1b[2J\x1b[?1049l tail')
  const frame = workspace.render({ columns: 100, rows: 24 })
  const text = frame.lines.join('\n')
  assert.ok(!text.includes('\x1b]52'))
  assert.ok(!text.includes('\x1b[2J'))
  assert.ok(!text.includes('\x1b[?1049l'))
  assert.ok(!text.includes('ZWNoby'))
  assert.ok(frame.lines.every((line) => stringWidth(line) <= 100))
})

test('a malicious file name cannot clear the screen', () => {
  const workspace = new Workspace({ cwd: '/proj/x', model: 'm' })
  workspace.nodes = [{ name: '\x1b[2Jevil.txt', type: 'file', target: {}, depth: 0, expanded: false }]
  const frame = workspace.render({ columns: 80, rows: 20 })
  assert.ok(!frame.lines.join('\n').includes('\x1b[2J'))
})

test('buffer rows render CR, tab and SGR safely', () => {
  const workspace = new Workspace({ cwd: '/proj/x', model: 'm' })
  workspace.openBuffer({ name: 'win.txt', target: {} }, 'a\r\tb\x1b[31mred')
  const frame = workspace.render({ columns: 100, rows: 20 })
  const row = frame.lines.find((line) => line.includes('a   b'))
  assert.ok(row !== undefined, 'tab is expanded to spaces')
  assert.ok(!row.includes('\r'))
  assert.ok(!row.includes('\t'))
  assert.ok(!row.includes('\x1b[31m'))
  assert.ok(frame.lines.every((line) => stringWidth(line) <= 100))
})

test('chat tabs expand at render without changing the stored text', () => {
  const workspace = new Workspace({ cwd: '/proj/x', model: 'm' })
  workspace.push('assistant', 'a\tb')
  const frame = workspace.render({ columns: 100, rows: 20 })
  assert.ok(!frame.lines.some((line) => line.includes('\t')))
  assert.ok(frame.lines.some((line) => line.includes('a   b')))
  assert.equal(workspace.chat[0].text, 'a\tb', 'clipboard source keeps the tab')
})

test('a CJK caret lands on the display column', () => {
  const workspace = new Workspace({ cwd: '/proj/x', model: 'm' })
  workspace.openBuffer({ name: 'cjk.txt', target: {} }, '中文x')
  workspace.mode = 'INSERT'
  workspace.buffer.column = 2
  workspace.render({ columns: 80, rows: 20 })
  const gutter = String(workspace.buffer.lines.length).length + 1
  assert.equal(workspace.bufferCursor.column, gutter + 3 + 4)
})

test('backspace deletes a whole code point, never half a surrogate pair', () => {
  const workspace = new Workspace({ cwd: '/proj/x', model: 'm' })
  workspace.openBuffer({ name: 'emoji.txt', target: {} }, '😀x')
  workspace.mode = 'INSERT'
  workspace.buffer.column = 2
  workspace.handleKey('\x7f', {})
  assert.equal(workspace.buffer.lines[0], 'x')
  assert.ok(!hasSurrogate(workspace.buffer.lines[0]))
})

test('x deletes a whole emoji, not one UTF-16 unit', () => {
  const workspace = new Workspace({ cwd: '/proj/x', model: 'm' })
  workspace.openBuffer({ name: 'emoji.txt', target: {} }, '😀x')
  workspace.buffer.column = 0
  workspace.handleKey('x', {})
  assert.equal(workspace.buffer.lines[0], 'x')
  assert.ok(!hasSurrogate(workspace.buffer.lines[0]))
})

test('opening another file refuses to discard a dirty buffer', () => {
  const workspace = new Workspace({ cwd: '/proj/x', model: 'm' })
  workspace.openBuffer({ name: 'a.txt', target: {} }, 'original')
  workspace.buffer.lines[0] = 'edited'
  workspace.buffer.dirty = true
  assert.equal(workspace.beginBuffer({ name: 'b.txt', target: {} }), null)
  assert.equal(workspace.buffer.name, 'a.txt')
  assert.equal(workspace.buffer.lines[0], 'edited')
})

// ── approval is above every pane ─────────────────────────────────────────────
test('approval dialog is painted over a file buffer (and y still answers)', () => {
  const workspace = new Workspace({ cwd: '/proj/x', model: 'm' })
  workspace.nodes = [{ name: 'root', type: 'directory', depth: 0, expanded: true, target: {}, children: [] }]
  workspace.openBuffer({ name: 'a.js', target: {} }, 'const y = 1')
  workspace.mode = 'INSERT'
  let answered
  workspace.approval = {
    request: { toolName: 'bash', reason: 'run a command' },
    resolve: (outcome) => { answered = outcome },
  }
  const frame = workspace.render({ columns: 80, rows: 20 })
  assert.ok(frame.lines.some((line) => line.includes('⚑ 审批')), 'dialog must be visible')
  workspace.handleKey('y', { answerApproval: (outcome, pending) => pending.resolve(outcome) })
  assert.equal(answered, 'allowed-once')
  assert.equal(workspace.buffer.lines[0], 'const y = 1', 'y must not be typed into the file')
})

test('approval dialog is painted over the settings panel and keys go to it', () => {
  const workspace = new Workspace({ cwd: '/proj/x', model: 'm' })
  workspace.nodes = [{ name: 'root', type: 'directory', depth: 0, expanded: true, target: {}, children: [] }]
  workspace.panel = { render: () => ['PANEL'], handleKey: () => null }
  let answered
  workspace.approval = {
    request: { toolName: 'bash', reason: 'run a command' },
    resolve: (outcome) => { answered = outcome },
  }
  const frame = workspace.render({ columns: 80, rows: 20 })
  assert.ok(frame.lines.some((line) => line.includes('⚑ 审批')), 'dialog must outrank the panel')
  workspace.handleKey('y', { answerApproval: (outcome, pending) => pending.resolve(outcome) })
  assert.equal(answered, 'allowed-once')
})

test('approval dialog is painted over the session picker', () => {
  const workspace = new Workspace({ cwd: '/proj/x', model: 'm' })
  workspace.nodes = [{ name: 'root', type: 'directory', depth: 0, expanded: true, target: {}, children: [] }]
  workspace.picker = { items: [{ id: 's', title: 'session' }], index: 0 }
  workspace.approval = {
    request: { toolName: 'bash', reason: 'run a command' },
    resolve: () => {},
  }
  const frame = workspace.render({ columns: 80, rows: 20 })
  assert.ok(frame.lines.some((line) => line.includes('⚑ 审批')), 'dialog must outrank the picker')
})

process.stdout.write(`\nsanitize suite: ${String(passed)} passed\n`)
