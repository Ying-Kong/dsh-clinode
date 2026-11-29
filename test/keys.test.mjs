#!/usr/bin/env node
/**
 * Key-driven state test for the workspace shell.
 *
 * The alternate screen makes a captured PTY useless for asserting behaviour
 * (raw mode eats the echo), so the modal logic is exercised directly: feed keys,
 * check the intents and the state they leave behind.
 *
 * Usage: node test/keys.test.mjs
 */
import assert from 'node:assert/strict'
import { Workspace, wrapText, treeWidth, visibleNodes } from '../src/ui/workspace.js'
import { pad, stringWidth, truncate } from '../src/term/width.js'
import { decodeKeys } from '../src/term/keys.js'
import { formatMarkdown } from '../src/ui/markdown.js'
import { classifyFailure, explainFailure, summaryLine } from '../src/dsh/failure.js'

let passed = 0
const test = (name, fn) => {
  fn()
  passed += 1
  process.stdout.write(`ok ${String(passed).padStart(2)} — ${name}\n`)
}

const makeTree = () => [
  {
    name: 'root', type: 'directory', depth: 0, expanded: true, target: { id: 'root' },
    children: [
      { name: 'src', type: 'directory', depth: 1, expanded: false, target: { id: 'src' }, children: [] },
      { name: 'a.txt', type: 'file', depth: 1, target: { id: 'a' } },
    ],
  },
]

const withTree = () => {
  const workspace = new Workspace({ cwd: '/proj/x', model: 'deepseek-flash' })
  workspace.nodes = makeTree()
  return workspace
}

// ── width ────────────────────────────────────────────────────────────────────
test('CJK counts as two cells, ASCII as one', () => {
  assert.equal(stringWidth('ab'), 2)
  assert.equal(stringWidth('中文'), 4)
  assert.equal(stringWidth('a中b'), 4)
})

test('truncate never splits a wide character', () => {
  const cut = truncate('中文字符', 5)
  assert.ok(stringWidth(cut) <= 5, cut)
  assert.ok(cut.endsWith('…'))
})

test('pad fills to an exact cell width', () => {
  assert.equal(stringWidth(pad('中文', 10)), 10)
  assert.equal(stringWidth(pad('abcdefghij', 6)), 6)
})

test('wrapText breaks on cells, not code units', () => {
  const rows = wrapText('一二三四五六', 4)
  assert.deepEqual(rows, ['一二', '三四', '五六'])
  for (const row of rows) assert.ok(stringWidth(row) <= 4)
})

test('tree rail stays inside its clamp', () => {
  assert.equal(treeWidth(40), 22)
  assert.equal(treeWidth(400), 46)
  assert.equal(treeWidth(100), 32)
})

// ── tree ─────────────────────────────────────────────────────────────────────
test('visibleNodes hides collapsed children', () => {
  const nodes = makeTree()
  assert.deepEqual(visibleNodes(nodes).map((n) => n.name), ['root', 'src', 'a.txt'])
  nodes[0].children[0].expanded = true
  nodes[0].children[0].children = [{ name: 'x', type: 'file', depth: 2, target: {} }]
  assert.deepEqual(visibleNodes(nodes).map((n) => n.name), ['root', 'src', 'x', 'a.txt'])
})

test('j/k move the cursor and clamp at both ends', () => {
  const workspace = withTree()
  workspace.handleKey('j')
  assert.equal(workspace.cursor, 1)
  workspace.handleKey('j')
  workspace.handleKey('j')
  assert.equal(workspace.cursor, 2, 'clamped at the last node')
  workspace.handleKey('k')
  assert.equal(workspace.cursor, 1)
  workspace.handleKey('g')
  assert.equal(workspace.cursor, 0)
  workspace.handleKey('G')
  assert.equal(workspace.cursor, 2)
})

test('l on a directory toggles expansion and asks for children', () => {
  const workspace = withTree()
  const asked = []
  workspace.cursor = 1 // src
  workspace.handleKey('l', { expand: (node) => asked.push(node.name) })
  workspace.handleKey('l', { expand: (node) => asked.push(node.name) })
  assert.deepEqual(asked, ['src'])
})

test('l on a file asks to open it', () => {
  const workspace = withTree()
  const opened = []
  workspace.cursor = 2 // a.txt
  workspace.handleKey('l', { open: (node) => opened.push(node.name) })
  assert.deepEqual(opened, ['a.txt'])
})

// ── modes ────────────────────────────────────────────────────────────────────
test('i enters INSERT and typing lands in the buffer', () => {
  const workspace = withTree()
  workspace.handleKey('i')
  assert.equal(workspace.mode, 'INSERT')
  for (const char of '你好') workspace.handleKey(char)
  assert.equal(workspace.input, '你好')
  assert.equal(stringWidth(workspace.input), 4)
})

test('Enter in INSERT sends the buffer and clears it', () => {
  const workspace = withTree()
  const sent = []
  workspace.handleKey('i')
  for (const char of '跑测试') workspace.handleKey(char)
  workspace.handleKey('\r', { send: (text) => sent.push(text) })
  assert.deepEqual(sent, ['跑测试'])
  assert.equal(workspace.input, '')
})

test('empty Enter does not send', () => {
  const workspace = withTree()
  const sent = []
  workspace.handleKey('i')
  workspace.handleKey('\r', { send: (text) => sent.push(text) })
  assert.deepEqual(sent, [])
})

test('Backspace removes one code point, not one byte', () => {
  const workspace = withTree()
  workspace.handleKey('i')
  for (const char of '中a') workspace.handleKey(char)
  workspace.handleKey('\x7f')
  assert.equal(workspace.input, '中')
})

test('Esc returns to NORMAL from INSERT', () => {
  const workspace = withTree()
  workspace.handleKey('i')
  workspace.handleKey('\x1b')
  assert.equal(workspace.mode, 'NORMAL')
})

test(':q quits, :x reports instead of dying', () => {
  const workspace = withTree()
  const quits = []
  workspace.handleKey(':')
  assert.equal(workspace.mode, 'COMMAND')
  workspace.handleKey('q')
  workspace.handleKey('\r', { quit: () => quits.push('q') })
  assert.deepEqual(quits, ['q'])

  workspace.handleKey(':')
  workspace.handleKey('x')
  workspace.handleKey('\r')
  assert.equal(workspace.mode, 'NORMAL')
  assert.match(workspace.notice, /unknown command/)
})

test('a pasted block keeps its newlines and sends in one go', () => {
  // The reason bracketed paste exists: a pasted multi-line block must not be
  // read as Enter on its first line.
  const workspace = withTree()
  workspace.handleKey('i')
  assert.equal(workspace.insertText('a\nb\n'), true)
  assert.equal(workspace.input, 'a\nb')
  const sent = []
  workspace.handleKey('\r', { send: (text) => sent.push(text) })
  assert.deepEqual(sent, ['a\nb'])
})

test('the input box grows for a multi-line paste and the body shrinks', () => {
  const workspace = withTree()
  workspace.handleKey('i')
  workspace.insertText('line1\nline2\nline3')
  const size = { columns: 80, rows: 12 }
  const geometry = workspace.geometry(size)
  assert.equal(geometry.inputRows, 3)
  assert.equal(geometry.bodyHeight, 12 - 2 - 3)
  const frame = workspace.render(size)
  assert.equal(frame.lines.length, 12)
  assert.match(frame.lines[10], /line3/)
  assert.ok(frame.lines.every((line) => stringWidth(line) <= 80), 'no row exceeds the width')
})

test('a very long paste is capped so the transcript keeps its rows', () => {
  const workspace = withTree()
  workspace.handleKey('i')
  workspace.insertText(Array.from({ length: 20 }, (_, i) => `L${String(i)}`).join('\n'))
  assert.equal(workspace.geometry({ columns: 80, rows: 20 }).inputRows, 6)
})

test('paste into a file buffer inserts at the caret and keeps line breaks', () => {
  const workspace = withTree()
  workspace.openBuffer({ name: 'a.txt', target: { id: 'a' } }, 'x\nz')
  workspace.handleKey('i')
  workspace.buffer.column = 1
  assert.equal(workspace.insertText('1\n2'), true)
  assert.deepEqual(workspace.buffer.lines, ['x1', '2', 'z'])
  assert.equal(workspace.buffer.line, 1)
  assert.equal(workspace.buffer.column, 1)
  assert.equal(workspace.buffer.dirty, true)
})

test('paste is ignored outside INSERT, so NORMAL keys cannot be smuggled in', () => {
  const workspace = withTree()
  assert.equal(workspace.insertText('rm -rf /'), false)
  assert.equal(workspace.input, '')
})

test('scrolling follows the configured binding', () => {
  const workspace = new Workspace({ cwd: '/proj/x', model: 'm', keys: { scrollUp: 'u', scrollDown: 'd' } })
  workspace.nodes = makeTree()
  for (let i = 0; i < 40; i += 1) workspace.push('system', `line ${String(i)}`)
  workspace.render({ columns: 80, rows: 12 })
  assert.equal(workspace.scroll, 0)
  workspace.handleKey('\x15', {}) // the default binding is gone now
  assert.equal(workspace.scroll, 0)
  workspace.handleKey('u', {})
  assert.ok(workspace.scroll > 0)
  workspace.handleKey('d', {})
  assert.equal(workspace.scroll, 0)
})

test('the input cap comes from config', () => {
  const workspace = new Workspace({ cwd: '/proj/x', model: '', maxInputRows: 3 })
  workspace.handleKey('i')
  workspace.insertText('1\n2\n3\n4\n5')
  assert.equal(workspace.geometry({ columns: 80, rows: 20 }).inputRows, 3)
})

test('Ctrl-C quits even in raw mode', () => {
  const workspace = withTree()
  const quits = []
  workspace.handleKey('\x03', { quit: () => quits.push('c') })
  assert.deepEqual(quits, ['c'])
})

test('Ctrl-C stops the running turn instead of quitting', () => {
  // Quitting to escape a runaway turn threw away the conversation being
  // written. The turn is the first thing Ctrl-C must stop.
  const workspace = withTree()
  workspace.busy = true
  const calls = []
  workspace.handleKey('\x03', { quit: () => calls.push('quit'), cancelTurn: () => calls.push('cancel') })
  assert.deepEqual(calls, ['cancel'])
  assert.equal(workspace.busy, true)
})

test('Ctrl-C stops the turn before clearing a half-typed message', () => {
  const workspace = withTree()
  workspace.busy = true
  workspace.handleKey('i')
  workspace.handleKey('h')
  workspace.handleKey('i')
  const calls = []
  workspace.handleKey('\x03', { quit: () => calls.push('quit'), cancelTurn: () => calls.push('cancel') })
  assert.deepEqual(calls, ['cancel'])
  assert.equal(workspace.input, 'hi')
})

test('while a turn runs the hint names the stop key', () => {
  const workspace = withTree()
  workspace.busy = true
  assert.match(workspace.hints(), /Ctrl-C\] 停止本轮/)
  workspace.busy = false
  assert.doesNotMatch(workspace.hints(), /停止本轮/)
})

// ── frame ────────────────────────────────────────────────────────────────────
test('every frame row is exactly the terminal width', () => {
  const workspace = withTree()
  workspace.chat.push({ role: 'user', text: '把这个仓库的测试跑一遍，失败原因列出来' })
  workspace.chat.push({ role: 'assistant', text: '没有 test 脚本。', streaming: false })
  for (const size of [{ columns: 80, rows: 24 }, { columns: 160, rows: 40 }, { columns: 40, rows: 10 }]) {
    const frame = workspace.render(size)
    assert.equal(frame.lines.length, size.rows, `rows at ${size.columns}x${size.rows}`)
    frame.lines.forEach((line, row) => {
      const width = stringWidth(line)
      assert.ok(width <= size.columns, `row ${row} overflowed: ${width} > ${size.columns}`)
    })
  }
})

test('cursor sits on the input line while typing', () => {
  const workspace = withTree()
  workspace.handleKey('i')
  workspace.handleKey('x')
  const frame = workspace.render({ columns: 80, rows: 24 })
  assert.deepEqual(frame.cursor, { row: 22, column: 3 })
})

test('stream text accumulates into one assistant entry', () => {
  const workspace = withTree()
  workspace.appendStream('先看')
  workspace.appendStream(' package.json。')
  assert.equal(workspace.chat.length, 1)
  assert.equal(workspace.chat[0].text, '先看 package.json。')
  workspace.endStream()
  workspace.appendStream('第二轮')
  assert.equal(workspace.chat.length, 2)
})

// ── key decoding ─────────────────────────────────────────────────────────────
test('a burst decodes into single keys', () => {
  assert.deepEqual(decodeKeys('i你好'), ['i', '你', '好'])
})

test('an arrow sequence stays whole', () => {
  assert.deepEqual(decodeKeys('\x1b[A'), ['\x1b[A'])
  assert.deepEqual(decodeKeys('j\x1b[Bk'), ['j', '\x1b[B', 'k'])
})

test('a burst drives the real workspace', () => {
  const workspace = withTree()
  for (const key of decodeKeys('i测试\r')) workspace.handleKey(key, {})
  assert.equal(workspace.mode, 'INSERT')
  assert.equal(workspace.input, '')
})

// ── chat pane ────────────────────────────────────────────────────────────────
test('Tab moves focus between the tree and the chat', () => {
  const workspace = withTree()
  assert.equal(workspace.focus, 'tree')
  workspace.handleKey('\t')
  assert.equal(workspace.focus, 'chat')
  workspace.handleKey('\t')
  assert.equal(workspace.focus, 'tree')
})

test('j/k drive the focused pane only', () => {
  const workspace = withTree()
  workspace.push('user', '一')
  workspace.push('user', '二')
  workspace.handleKey('\t') // chat
  assert.equal(workspace.chatCursor, 1, 'cursor sits on the newest entry')
  workspace.handleKey('k')
  assert.equal(workspace.chatCursor, 0, 'k walks back through history')
  workspace.handleKey('j')
  assert.equal(workspace.chatCursor, 1)
  assert.equal(workspace.cursor, 0, 'tree cursor untouched')
})

test('Enter expands a tool entry with detail', () => {
  const workspace = withTree()
  workspace.push('tool', 'bash  echo hi', '{"command":"echo hi"}')
  workspace.handleKey('\t')
  assert.equal(workspace.toggleDetail(), true)
  assert.equal(workspace.chat.at(-1).expanded, true)
  const frame = workspace.render({ columns: 100, rows: 30 })
  assert.ok(frame.lines.some((line) => line.includes('"command"')))
  workspace.handleKey('\r')
  assert.equal(workspace.chat.at(-1).expanded, false, 'Enter collapses')
  workspace.handleKey('\r')
  assert.equal(workspace.chat.at(-1).expanded, true, 'Enter expands again')
})

test('a plain message is not expandable', () => {
  const workspace = withTree()
  workspace.push('user', '你好')
  workspace.handleKey('\t')
  assert.equal(workspace.toggleDetail(), false)
})

test('Ctrl-U scrolls back and clamps, Ctrl-D returns', () => {
  const workspace = withTree()
  for (let index = 0; index < 40; index += 1) workspace.push('user', `第 ${String(index)} 行`)
  workspace.render({ columns: 80, rows: 12 })
  workspace.handleKey('\x15')
  const scrolled = workspace.scroll
  assert.ok(scrolled > 0)
  for (let index = 0; index < 50; index += 1) workspace.handleKey('\x15')
  workspace.render({ columns: 80, rows: 12 })
  assert.ok(workspace.scroll <= workspace.chatRows.length, 'clamped to content')
  for (let index = 0; index < 60; index += 1) workspace.handleKey('\x04')
  assert.equal(workspace.scroll, 0)
})

test('sending snaps back to the tail', () => {
  const workspace = withTree()
  for (let index = 0; index < 30; index += 1) workspace.push('user', `x${String(index)}`)
  workspace.render({ columns: 80, rows: 12 })
  workspace.handleKey('\x15')
  assert.ok(workspace.scroll > 0)
  workspace.push('user', '新消息')
  assert.equal(workspace.scroll, 0)
  assert.equal(workspace.chatCursor, workspace.chat.length - 1)
})

test('the chat cursor marks exactly one row', () => {
  const workspace = withTree()
  workspace.push('user', 'a')
  workspace.push('assistant', 'b')
  workspace.handleKey('\t')
  const frame = workspace.render({ columns: 100, rows: 30 })
  // The tree rail marks its own selection, so count only the chat pane.
  const marked = frame.lines
    .map((line) => line.slice(line.indexOf('│') + 1))
    .filter((line) => line.includes('❯'))
  assert.equal(marked.length, 1)
})

// ── markdown ─────────────────────────────────────────────────────────────────
test('fences become a rail and inline code loses its backticks', () => {
  const out = formatMarkdown('看这里：\n```js\nconst a = 1\n```\n完成')
  assert.match(out, /┌─js/)
  assert.match(out, /│ const a = 1/)
  assert.match(out, /└─/)
  assert.ok(!out.includes('```'))
})

test('an unterminated fence is closed, not left open', () => {
  const out = formatMarkdown('```\nx\n')
  assert.equal(out.split('\n').at(-1), '└─')
})

test('headings, bullets, quotes and inline spans', () => {
  const out = formatMarkdown('# 标题\n- 一\n> 引用\n用 `npm test` 和 **粗体**')
  assert.match(out, /▌ 标题/)
  assert.match(out, /• 一/)
  assert.match(out, /│ 引用/)
  assert.match(out, /npm test/)
  assert.ok(!out.includes('`'))
  assert.ok(!out.includes('**'))
})

// ── picker ───────────────────────────────────────────────────────────────────
test(':session asks for the list and the picker owns the keyboard', () => {
  const workspace = withTree()
  const asked = []
  workspace.handleKey(':')
  for (const key of 'session') workspace.handleKey(key)
  workspace.handleKey('\r', { listSessions: () => asked.push('list') })
  assert.deepEqual(asked, ['list'])

  workspace.picker = { items: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], index: 0 }
  workspace.handleKey('j')
  workspace.handleKey('j')
  workspace.handleKey('j')
  assert.equal(workspace.picker.index, 2, 'clamped at the last item')
  // The picker owns keys: typing must not reach the message buffer.
  workspace.handleKey('i')
  assert.equal(workspace.mode, 'NORMAL')
  assert.equal(workspace.input, '')
})

test('Enter picks the highlighted session and closes the picker', () => {
  const workspace = withTree()
  const picked = []
  workspace.picker = { items: [{ id: 'a' }, { id: 'b' }], index: 1 }
  workspace.handleKey('\r', { pickSession: (item) => picked.push(item.id) })
  assert.deepEqual(picked, ['b'])
  assert.equal(workspace.picker, null)
})

test('Esc closes the picker without picking', () => {
  const workspace = withTree()
  const picked = []
  workspace.picker = { items: [{ id: 'a' }], index: 0 }
  workspace.handleKey('\x1b', { pickSession: (item) => picked.push(item.id) })
  assert.equal(workspace.picker, null)
  assert.deepEqual(picked, [])
})

test('the picker frame lists each session once', () => {
  const workspace = withTree()
  workspace.picker = { items: [{ id: 's1', title: '会话一', cwd: '/w', age: '' }, { id: 's2', title: '会话二', cwd: '/w', age: '' }], index: 0 }
  const frame = workspace.render({ columns: 100, rows: 30 })
  const text = frame.lines.join('\n')
  assert.match(text, /SESSIONS/)
  assert.match(text, /会话一/)
  assert.match(text, /会话二/)
})

// ── line scroll ──────────────────────────────────────────────────────────────
test('Ctrl-E and Ctrl-Y move exactly one line', () => {
  const workspace = withTree()
  for (let index = 0; index < 30; index += 1) workspace.push('user', `第 ${String(index)} 行`)
  workspace.render({ columns: 80, rows: 12 })
  workspace.handleKey('\x05')
  assert.equal(workspace.scroll, 1)
  workspace.handleKey('\x05')
  assert.equal(workspace.scroll, 2)
  workspace.handleKey('\x19')
  assert.equal(workspace.scroll, 1)
})

// ── buffer editing ───────────────────────────────────────────────────────────
const withBuffer = (text = 'alpha\nbeta\ngamma') => {
  const workspace = withTree()
  workspace.openBuffer({ name: 'f.txt', target: { id: 'f' } }, text)
  return workspace
}

test('opening a file shows numbered lines and a clean marker', () => {
  const workspace = withBuffer()
  const frame = workspace.render({ columns: 100, rows: 20 })
  const text = frame.lines.join('\n')
  assert.match(text, /f\.txt/)
  assert.match(text, /1 alpha/)
  assert.match(text, /2 beta/)
  assert.match(text, /已保存/)
})

test('i enters INSERT at the caret and typing lands there', () => {
  const workspace = withBuffer()
  workspace.handleKey('i')
  assert.equal(workspace.mode, 'INSERT')
  for (const char of 'XY') workspace.handleKey(char)
  assert.equal(workspace.buffer.lines[0], 'XYalpha')
  assert.equal(workspace.buffer.dirty, true)
})

test('Enter splits the line and Backspace at column 0 joins it back', () => {
  const workspace = withBuffer('abc')
  workspace.buffer.column = 1
  workspace.handleKey('i')
  workspace.handleKey('\r')
  assert.deepEqual(workspace.buffer.lines, ['a', 'bc'])
  assert.equal(workspace.buffer.line, 1)
  workspace.handleKey('\x7f')
  assert.deepEqual(workspace.buffer.lines, ['abc'])
  assert.equal(workspace.buffer.column, 1)
})

test('x deletes the character under the caret', () => {
  const workspace = withBuffer('abc')
  workspace.handleKey('l')
  workspace.handleKey('x')
  assert.equal(workspace.buffer.lines[0], 'ac')
})

test('arrows move the caret without inserting escape text', () => {
  const workspace = withBuffer('abc')
  workspace.buffer.column = 3
  workspace.handleKey('i')
  workspace.handleKey('\x1b[D')
  assert.equal(workspace.buffer.column, 2)
  workspace.handleKey('Z')
  assert.equal(workspace.buffer.lines[0], 'abZc')
  assert.ok(!workspace.buffer.lines[0].includes('['))
})

test(':w writes, :q refuses while dirty, :q! closes', () => {
  const workspace = withBuffer()
  const writes = []
  const closes = []
  workspace.handleKey('i')
  workspace.handleKey('!')
  workspace.handleKey('\x1b')
  workspace.handleKey(':')
  workspace.handleKey('w')
  workspace.handleKey('\r', { writeBuffer: () => writes.push(workspace.bufferText()) })
  assert.equal(writes.length, 1)
  assert.equal(writes[0].startsWith('!alpha'), true)

  workspace.handleKey(':')
  workspace.handleKey('q')
  workspace.handleKey('\r', { closeBuffer: (force) => closes.push(force) })
  assert.deepEqual(closes, [false])

  workspace.handleKey(':')
  workspace.handleKey('q')
  workspace.handleKey('!')
  workspace.handleKey('\r', { closeBuffer: (force) => closes.push(force) })
  assert.deepEqual(closes, [false, true])
})

test('typing in a buffer does not leak into the message box', () => {
  const workspace = withBuffer()
  workspace.handleKey('i')
  for (const char of 'hello') workspace.handleKey(char)
  assert.equal(workspace.input, '')
  assert.equal(workspace.buffer.lines[0], 'helloalpha')
})

test(':policy asks for a cycle, :session for the list', () => {
  const workspace = withTree()
  const calls = []
  workspace.handleKey(':')
  for (const key of 'policy') workspace.handleKey(key)
  workspace.handleKey('\r', { cyclePolicy: () => calls.push('policy') })
  assert.deepEqual(calls, ['policy'])
})

test(':log asks for the quarantined host log', () => {
  // The quarantine is only honest if it can be read back: with no command the
  // buffer was a silent drop, and the one line explaining a failure went with it.
  const workspace = withTree()
  const calls = []
  workspace.handleKey(':')
  for (const key of 'log') workspace.handleKey(key)
  workspace.handleKey('\r', { showLog: () => calls.push('log') })
  assert.deepEqual(calls, ['log'])
})

test('y copies the selected entry, and only with the chat focused', () => {
  const workspace = withTree()
  workspace.push('assistant', '```js\nconst x = 1\n```')
  const seen = []
  // The tree has focus by default: copying a tree row would copy nothing.
  workspace.handleKey('y', { yank: (entry) => seen.push(entry) })
  assert.deepEqual(seen, [null])
  workspace.handleKey('\t', {})
  assert.equal(workspace.focus, 'chat')
  workspace.handleKey('y', { yank: (entry) => seen.push(entry) })
  assert.equal(seen.length, 2)
  assert.equal(seen[1].role, 'assistant')
  assert.match(seen[1].text, /const x = 1/)
})

test('y still answers a pending approval instead of copying', () => {
  // Built inline: this test is declared above the withApproval helper, and a
  // `const` helper would be in its temporal dead zone here.
  const workspace = withTree()
  let settled
  workspace.approval = { request: { toolName: 'bash', reason: 'x' }, resolve: (outcome) => { settled = outcome } }
  const calls = []
  workspace.handleKey('y', {
    yank: () => calls.push('yank'),
    answerApproval: (outcome, pending) => { calls.push(outcome); pending.resolve(outcome) },
  })
  assert.deepEqual(calls, ['allowed-once'])
  assert.equal(settled, 'allowed-once')
  assert.equal(workspace.approval, null)
})

test('a picker owns the keyboard, so y cannot copy behind it', () => {
  const workspace = withTree()
  workspace.push('assistant', 'text')
  workspace.picker = { items: [{ id: 's', title: 't' }], index: 0 }
  const seen = []
  workspace.handleKey('y', { yank: (entry) => seen.push(entry) })
  assert.deepEqual(seen, [])
})

test('the chat focus hint names the copy key', () => {
  const workspace = withTree()
  workspace.handleKey('\t', {})
  assert.match(workspace.hints(), /复制/)
})

test('piped input is staged as a draft, not sent', () => {
  const workspace = withTree()
  workspace.input = 'diff --git a/x b/x\n+added'
  workspace.mode = 'INSERT'
  workspace.piped = { bytes: 23, kept: 23, truncated: false }
  const sent = []
  workspace.handleKey('\r', { send: (text) => sent.push(text) })
  assert.deepEqual(sent, ['diff --git a/x b/x\n+added'])
  const workspace2 = withTree()
  workspace2.piped = { bytes: 5, kept: 5, truncated: false }
  const frame = workspace2.render({ columns: 90, rows: 12 }).lines.join('\n')
  assert.match(frame, /⇣/)
})

// ── caret ────────────────────────────────────────────────────────────────────
test('the caret shows while typing in the message box, not in NORMAL', () => {
  const workspace = withTree()
  assert.equal(workspace.render({ columns: 80, rows: 24 }).cursor, undefined)
  workspace.handleKey('i')
  workspace.handleKey('x')
  const frame = workspace.render({ columns: 80, rows: 24 })
  assert.deepEqual(frame.cursor, { row: 22, column: 3 })
})

test('the caret follows the buffer caret, not the message box', () => {
  const workspace = withBuffer()
  workspace.handleKey('i')
  workspace.handleKey('X')
  const frame = workspace.render({ columns: 100, rows: 24 })
  assert.ok(frame.cursor !== undefined, 'buffer editing keeps a caret')
  assert.ok(frame.cursor.column >= 3, 'caret sits after the gutter')
})

test(':wq writes and closes in one command', () => {
  const workspace = withBuffer()
  const calls = []
  workspace.handleKey(':')
  for (const key of 'wq') workspace.handleKey(key)
  workspace.handleKey('\r', { writeBuffer: () => calls.push('write'), closeBuffer: () => calls.push('close') })
  assert.deepEqual(calls, ['write', 'close'])
})

// ── failure classification ───────────────────────────────────────────────────
test('an approval block is named as such', () => {
  const kind = classifyFailure('Error: approval unavailable: no answerer configured')
  assert.equal(kind, 'approval')
  const line = explainFailure(kind, 'approval unavailable')
  assert.match(line, /需要审批/)
  assert.match(line, /:policy/)
})

test('sandbox and network failures stay distinguishable', () => {
  assert.equal(classifyFailure('EACCES: permission denied'), 'permission')
  assert.equal(classifyFailure('Read-only file system'), 'permission')
  assert.equal(classifyFailure('fetch failed: ENOTFOUND'), 'network')
  assert.equal(classifyFailure('something odd happened'), 'error')
})

test('the explanation quotes the original first line', () => {
  const line = explainFailure('error', 'boom: details here')
  assert.match(line, /boom: details here/)
  assert.ok(line.length <= 120)
})

test('the summary skips stream tags', () => {
  assert.equal(summaryLine('[stderr]\nbash: line 1: permission denied'), 'bash: line 1: permission denied')
  assert.equal(summaryLine('\n\n[stdout]\nhi'), 'hi')
  assert.equal(summaryLine(''), '')
})

test('keys typed while a file is loading do not leak into the message box', () => {
  const workspace = withTree()
  workspace.beginBuffer({ name: 'big.txt', target: {} })
  assert.equal(workspace.buffer.loading, true)
  workspace.handleKey('i')
  workspace.handleKey('X')
  assert.equal(workspace.input, '', 'no message text captured')
  assert.equal(workspace.buffer.lines[0], '', 'buffer not edited while loading')
  workspace.fillBuffer('real content')
  assert.equal(workspace.buffer.loading, false)
  assert.equal(workspace.buffer.lines[0], 'real content')
})

// ── approval prompt ──────────────────────────────────────────────────────────
const withApproval = () => {
  const workspace = withTree()
  const request = { toolName: 'bash', reason: 'write outside the workspace' }
  let resolve
  const answered = []
  workspace.approval = { request, resolve: (outcome) => answered.push(outcome) }
  return { workspace, answered }
}

test('a allows once and hands the tool to the session allowlist', () => {
  // The host has no "always" outcome, so `a` answers allowed-once and the
  // remembering is the plugin's own policy — it must be reported, not implied.
  const { workspace } = withApproval()
  const calls = []
  workspace.handleKey('a', {
    allowTool: (tool) => calls.push(`allow:${tool}`),
    answerApproval: (outcome) => calls.push(outcome),
  })
  assert.deepEqual(calls, ['allow:bash', 'allowed-once'])
  assert.equal(workspace.approval, null)
})

test('an auto-allowed tool is visible in the status line', () => {
  const workspace = withTree()
  workspace.autoApproved = ['bash']
  const frame = workspace.render({ columns: 100, rows: 20 }).lines.join('\n')
  assert.match(frame, /auto1/)
})

test('y allows once and clears the prompt', () => {
  const { workspace, answered } = withApproval()
  const calls = []
  workspace.handleKey('y', { answerApproval: (outcome, pending) => { calls.push(outcome); pending.resolve(outcome) } })
  assert.deepEqual(calls, ['allowed-once'])
  assert.equal(workspace.approval, null)
})

test('n rejects, Esc cancels', () => {
  const first = withApproval()
  const calls = []
  first.workspace.handleKey('n', { answerApproval: (outcome) => calls.push(outcome) })
  assert.deepEqual(calls, ['rejected'])

  const second = withApproval()
  second.workspace.handleKey('\x1b', { answerApproval: (outcome) => calls.push(outcome) })
  assert.deepEqual(calls, ['rejected', 'cancelled'])
})

test('a pending approval owns the keyboard', () => {
  const { workspace } = withApproval()
  workspace.handleKey('i')
  assert.equal(workspace.mode, 'NORMAL', 'i must not start typing')
  workspace.handleKey(':')
  assert.equal(workspace.mode, 'NORMAL', ': must not open the command line')
})

test('approval keys work from INSERT and never touch the draft', () => {
  // The live regression: after sending a message the mode is INSERT, approval
  // arrives, and y/a used to be typed into the draft while the request stayed
  // pending — the next Enter sent "y"/"a" as a chat message.
  for (const [key, expected] of [['y', 'allowed-once'], ['a', 'allowed-once'], ['n', 'rejected'], ['\x1b', 'cancelled']]) {
    const { workspace } = withApproval()
    workspace.mode = 'INSERT'
    workspace.input = 'draft'
    const calls = []
    workspace.handleKey(key, {
      allowTool: (tool) => calls.push(`allow:${tool}`),
      answerApproval: (outcome) => calls.push(outcome),
    })
    assert.equal(workspace.approval, null, `${key} must settle the request`)
    assert.equal(workspace.input, 'draft', `${key} must not reach the draft`)
    assert.equal(workspace.mode, 'INSERT', `${key} must not change the mode here`)
    assert.equal(calls.at(-1), expected)
    if (key === 'a') assert.equal(calls[0], 'allow:bash')
    if (key !== 'a') assert.ok(!calls.some((call) => call.startsWith('allow:')), `${key} must not touch the allowlist`)
  }
})

test('an unrelated key is swallowed while approval is pending', () => {
  const { workspace } = withApproval()
  workspace.mode = 'INSERT'
  workspace.input = 'draft'
  const calls = []
  workspace.handleKey('x', { answerApproval: (outcome) => calls.push(outcome) })
  assert.deepEqual(calls, [])
  assert.equal(workspace.approval !== null, true)
  assert.equal(workspace.input, 'draft')
})

test('the status line announces the pending decision', () => {
  const { workspace } = withApproval()
  const frame = workspace.render({ columns: 100, rows: 24 })
  assert.match(frame.lines.join('\n'), /审批待决/)
})

process.stdout.write(`\n${String(passed)} passed\n`)
