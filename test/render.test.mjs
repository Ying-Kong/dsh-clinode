/**
 * Rendering and upload tests.
 *
 * These guard the two things that are invisible until they break: cell width
 * (an over-wide row shears the whole frame) and the escape sequences that make
 * Markdown readable (one stray `[1m` and the colour bleeds into the next pane).
 *
 *   node test/render.test.mjs
 *
 * @module dsh-clinode/test/render.test
 */

import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { toParts, humanSize, stageFile } from '../src/dsh/attach.js'
import { coerce, rowsFrom } from '../src/dsh/settings-client.js'
import { SettingsPanel } from '../src/ui/settings-panel.js'
import { Workspace } from '../src/ui/workspace.js'
import { buildGroups, flatten } from '../src/rail/model.js'
import { mountRail, rerootTree, restoreRoot } from '../src/rail/mount.js'
import { loadState, replayTranscript, saveState, textOfEvent } from '../src/dsh/session-state.js'
import { formatMarkdownBlocks, highlight, highlightCss, highlightMarkup, markMatches, styleInline } from '../src/ui/markdown.js'
import { RESET, pad, stringWidth, stripAnsi, truncate, wrapAnsi } from '../src/term/width.js'

/** Repository root, derived from this file — never from the process cwd. */
const repoRoot = fileURLToPath(new URL('..', import.meta.url))
/** Throwaway directory for the tests that really write a file. */
const scratch = mkdtempSync(join(tmpdir(), 'clinode-render-'))

let passed = 0
const tests = []
const test = (name, fn) => tests.push({ name, fn })

test('stringWidth ignores escapes', () => {
  assert.equal(stringWidth('\x1b[1m粗体\x1b[0m'), 4)
  assert.equal(stringWidth('\x1b[31mred\x1b[0m'), 3)
  assert.equal(stringWidth('plain'), 5)
})

test('truncate keeps escape sequences whole and fits the budget', () => {
  const cut = truncate('\x1b[36mabcdefghij\x1b[0m', 6, '')
  assert.equal(stringWidth(cut), 6)
  assert.ok(cut.startsWith('\x1b[36m'))
})

test('pad fills to the requested cells even when styled', () => {
  const cell = pad('\x1b[32mab\x1b[0m', 5)
  assert.equal(stringWidth(cell), 5)
})

test('wrapAnsi never exceeds the width, with CJK and escapes mixed', () => {
  const line = `\x1b[1m${'中文测试'.repeat(8)}\x1b[0m plain tail words here`
  for (const width of [8, 12, 20, 33]) {
    for (const row of wrapAnsi(line, width)) assert.ok(stringWidth(row) <= width, `width ${String(width)}`)
  }
})

test('wrapAnsi keeps every visible character', () => {
  const text = 'alpha beta gamma delta epsilon'
  const joined = wrapAnsi(text, 10).map((row) => row.replace(RESET, '')).join(' ')
  assert.equal(joined.replace(/\s+/gu, ' ').trim(), text)
})

test('styleInline does not corrupt its own escapes', () => {
  const styled = styleInline('一段 **粗体** 与 `代码` 还有 [链接](https://x.dev)。')
  const plain = stripAnsi(styled)
  assert.equal(plain, '一段 粗体 与 代码 还有 链接 https://x.dev。')
  assert.ok(styled.includes('\x1b[1m'))
  assert.ok(!plain.includes('[1m'), 'escapes leaked into the text')
  assert.ok(!plain.includes('[0m'))
})

test('styleInline survives link-like content after a bold span', () => {
  const styled = styleInline('**a** [b](c) `d`')
  assert.equal(stripAnsi(styled), 'a b c d')
})

test('headings, bullets and quotes become styled blocks with stable plain text', () => {
  const blocks = formatMarkdownBlocks('# 标题\n- 项\n> 引')
  assert.deepEqual(blocks.map((block) => block.kind), ['heading', 'bullet', 'quote'])
  assert.equal(blocks[0].text, '▌ 标题')
  assert.ok(blocks[0].styled.includes('\x1b[1m'))
})

test('a fenced block keeps rails and highlights without changing the text', () => {
  const blocks = formatMarkdownBlocks('```js\nconst a = 1\n```')
  assert.equal(blocks[0].kind, 'edge')
  assert.equal(blocks[1].kind, 'code')
  assert.equal(blocks[1].text, '│ const a = 1')
  assert.equal(stripAnsi(blocks[1].styled), '│ const a = 1')
  assert.ok(blocks[1].styled.includes('\x1b[35m'), 'keyword is coloured')
})

test('a pipe table renders aligned borders of equal width', () => {
  const blocks = formatMarkdownBlocks('| 名称 | 值 |\n| --- | --- |\n| 中文 | 1 |')
  const widths = blocks.filter((block) => block.kind === 'table').map((block) => stringWidth(block.text))
  assert.equal(new Set(widths).size, 1, `ragged table: ${widths.join(',')}`)
})

test('diff lines are coloured by their marker', () => {
  assert.ok(highlight('+ added', 'diff').includes('\x1b[32m'))
  assert.ok(highlight('- removed', 'diff').includes('\x1b[31m'))
  assert.ok(highlight('@@ hunk @@', 'diff').includes('\x1b[36m'))
})

test('highlighting preserves the visible characters', () => {
  const code = 'const x = "s" // note'
  assert.equal(stripAnsi(highlight(code, 'js')), code)
})

test('humanSize is stable across the unit boundaries', () => {
  assert.equal(humanSize(512), '512B')
  assert.equal(humanSize(2048), '2K')
  assert.equal(humanSize(3 * 1048576), '3.0M')
})

test('toParts stores files verbatim and images through image admission', async () => {
  const calls = []
  const service = {
    async saveImages(inputs) {
      calls.push(['images', inputs.length])
      return [{ id: 'img-1' }]
    },
    async admitEncodedFile(input) {
      calls.push(['file', input.name, Buffer.from(input.data, 'base64').toString('utf8')])
      return { id: 'file-1' }
    },
  }
  const staged = [
    { name: 'a.png', bytes: Buffer.from('PNG'), mediaType: 'image/png', size: 3 },
    { name: 'b.txt', bytes: Buffer.from('hello'), size: 5 },
  ]
  const parts = await toParts(staged, service)
  assert.deepEqual(parts, [
    { type: 'image', attachment: { id: 'img-1' } },
    { type: 'file', attachment: { id: 'file-1' } },
  ])
  assert.deepEqual(calls[0], ['images', 1])
  assert.deepEqual(calls[1], ['file', 'b.txt', 'hello'])
})

test('toParts refuses to run without an attachment service', async () => {
  await assert.rejects(() => toParts([{ name: 'x', bytes: Buffer.from('') }], undefined))
})

test('stageFile rejects directories and reports the real size', async () => {
  await assert.rejects(() => stageFile(join(repoRoot, 'src')))
  const file = await stageFile(join(repoRoot, 'package.json'))
  assert.ok(file.size > 0)
  assert.equal(file.name, 'package.json')
})

test('rowsFrom flattens every leaf with its kind', () => {
  const rows = rowsFrom([{
    ns: 'ui-chat',
    revision: 3,
    value: { transcriptView: 'verbose', nested: { n: 2 }, flag: true },
    schema: { properties: { transcriptView: { enum: ['compact', 'verbose'] } } },
  }])
  const byLabel = new Map(rows.map((row) => [row.label, row.kind]))
  assert.equal(byLabel.get('transcriptView'), 'enum')
  assert.equal(byLabel.get('nested.n'), 'number')
  assert.equal(byLabel.get('flag'), 'boolean')
  assert.equal(rows[0].revision, 3)
})

test('coerce rejects a non-number instead of writing NaN', () => {
  assert.throws(() => coerce({ kind: 'number' }, 'abc'))
  assert.equal(coerce({ kind: 'number' }, '42'), 42)
  assert.equal(coerce({ kind: 'boolean' }, true), true)
})

test('panel: Enter toggles a boolean and reports the saved row', () => {
  const panel = new SettingsPanel([
    { ns: 'a', label: 'flag', path: ['flag'], kind: 'boolean', value: false, revision: 1 },
  ])
  assert.deepEqual(panel.handleKey('\r'), { type: 'save', row: panel.rows[0], value: true })
})

test('panel: Enter cycles an enum field', () => {
  const panel = new SettingsPanel([
    { ns: 'a', label: 'mode', path: ['mode'], kind: 'enum', options: ['ask', 'never'], value: 'ask', revision: 1 },
  ])
  const action = panel.handleKey('\r')
  assert.equal(action.value, 'never')
})

test('panel: text editing needs Enter and can be cancelled', () => {
  const panel = new SettingsPanel([
    { ns: 'a', label: 'name', path: ['name'], kind: 'string', value: 'old', revision: 1 },
  ])
  assert.equal(panel.handleKey('\r'), null, 'enters edit mode')
  for (const ch of 'ABC') panel.handleKey(ch)
  assert.equal(panel.handleKey('\x1b'), null, 'cansel')
  assert.equal(panel.editing, null)
  panel.handleKey('\r')
  panel.handleKey('\x7f')
  panel.handleKey('X')
  const action = panel.handleKey('\r')
  assert.equal(action.value, 'olX')
  assert.equal(action.type, 'save')
})

test('panel: j/k move and g/G jump', () => {
  const rows = ['a', 'b', 'c'].map((name) => ({ ns: 'n', label: name, path: [name], kind: 'string', value: name, revision: 0 }))
  const panel = new SettingsPanel(rows)
  panel.handleKey('j')
  assert.equal(panel.cursor, 1)
  panel.handleKey('G')
  assert.equal(panel.cursor, 2)
  panel.handleKey('g')
  assert.equal(panel.cursor, 0)
})

test('panel: Esc closes and r refreshes', () => {
  const panel = new SettingsPanel([{ ns: 'n', label: 'a', path: ['a'], kind: 'string', value: 'a', revision: 0 }])
  assert.deepEqual(panel.handleKey('\x1b'), { type: 'close' })
  assert.deepEqual(panel.handleKey('r'), { type: 'refresh' })
})

test('panel: rendering stays inside the pane and marks the cursor', () => {
  const rows = Array.from({ length: 30 }, (_, index) => ({
    ns: 'some-long-namespace-name', label: `field-${String(index)}`,
    path: [`field-${String(index)}`], kind: 'string', value: 'x'.repeat(40), revision: 0,
  }))
  const panel = new SettingsPanel(rows)
  for (const line of panel.render(60, 12)) assert.ok(stringWidth(line) <= 60, 'row overflow')
  assert.ok(panel.render(60, 12)[1].includes('❯'))
})

test('panel: an empty form list says so instead of rendering nothing', () => {
  const panel = new SettingsPanel([])
  assert.ok(panel.render(50, 6).join('\n').includes('没有可在运行时修改的字段'))
})

test('more languages highlight without changing the text', () => {
  const cases = [
    ['func main() { return 1 }', 'go', highlight],
    ['fn main() { let x = 1; }', 'rust', highlight],
    ['SELECT * FROM t WHERE a = 1 -- c', 'sql', highlight],
    ['<div class="a">x</div>', 'html', highlightMarkup],
    ['color: #fff; /* c */', 'css', highlightCss],
  ]
  for (const [code, lang, fn] of cases) {
    const out = fn(code, lang)
    assert.equal(stripAnsi(out), code, lang)
    assert.ok(out.includes('\x1b['), `${lang} is coloured`)
  }
})

test('markMatches marks inside styled text without eating escapes', () => {
  const line = '\x1b[1mhello world\x1b[0m and world'
  const marked = markMatches(line, 'world')
  assert.equal(stripAnsi(marked), 'hello world and world')
  assert.ok(marked.includes('\x1b[7mworld\x1b[27m'))
  assert.equal(stringWidth(marked), stringWidth(line))
})

test('markMatches is case-insensitive and escape-safe when nothing matches', () => {
  const line = '\x1b[32mABC\x1b[0m'
  assert.equal(markMatches(line, 'zzz'), line)
  assert.ok(markMatches(line, 'abc').includes('\x1b[7mABC\x1b[27m'))
})

test('a tab strip appears in the header only when set', () => {
  const workspace = new Workspace({ cwd: '/tmp', model: 'm' })
  const plain = workspace.render({ columns: 80, rows: 8 }).lines[0]
  assert.ok(!stripAnsi(plain).includes('['))
  workspace.tabsLabel = '[1*]'
  const striped = workspace.render({ columns: 80, rows: 8 }).lines[0]
  assert.ok(stripAnsi(striped).includes('[1*]'))
})

test('tab state round-trips through the file', async () => {
  const path = join(scratch, 'state-test.json')
  await saveState({ active: 1, tabs: [{ sessionId: 'a' }, { sessionId: 'b' }] }, path)
  const loaded = await loadState(path)
  assert.equal(loaded.active, 1)
  assert.deepEqual(loaded.tabs.map((tab) => tab.sessionId), ['a', 'b'])
})

test('a corrupt state file costs a fresh start, not a crash', async () => {
  const path = join(scratch, 'state-bad.json')
  await writeFile(path, '{not json', 'utf8')
  assert.equal(await loadState(path), null)
  assert.equal(await loadState(join(scratch, 'does-not-exist.json')), null)
})

test('replayTranscript maps messages and keeps the tail', async () => {
  const query = {
    async readSession() {
      return {
        events: [
          { type: 'user/message', data: { message: { content: [{ type: 'text', text: '问一句' }] } } },
          { type: 'tool/call', data: { name: 'bash' } },
          { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '答一句' }] } } },
        ],
      }
    },
  }
  assert.deepEqual(await replayTranscript(query, 's'), [
    { role: 'user', text: '问一句' },
    { role: 'assistant', text: '答一句' },
  ])
})

test('textOfEvent ignores non-text blocks', () => {
  assert.equal(textOfEvent({ data: { message: { content: [{ type: 'image' }, { type: 'text', text: 'hi' }] } } }), 'hi')
  assert.equal(textOfEvent({}), '')
})

test('the home directory is never offered as a workspace', () => {
  const groups = buildGroups({
    workspaces: [
      { id: 'w1', path: '/home/dev', title: 'dev' },
      { id: 'w2', path: '/proj/work', title: 'workspace' },
    ],
    sessions: [{ header: { id: 's1', title: 't', cwd: '/home/dev' } }],
    cwd: '/proj/work',
    home: '/home/dev',
  })
  assert.deepEqual(groups.map((group) => group.path), ['/proj/work', ''])
  // Its history is still reachable, just not as a reroot target.
  const other = groups.find((group) => group.title === '其他目录')
  assert.equal(other.sessions.length, 1)
  assert.equal(other.path, '')
})

test('without a home hint nothing is filtered', () => {
  const groups = buildGroups({
    workspaces: [{ id: 'w1', path: '/home/dev', title: 'dev' }],
    sessions: [],
    cwd: '/proj/work',
    home: '',
  })
  assert.ok(groups.some((group) => group.path === '/home/dev'))
})

test('flatten keeps workspace rows selectable', () => {
  const groups = buildGroups({
    workspaces: [{ id: 'w', path: '/a', title: 'a' }],
    sessions: [],
    cwd: '/a',
    home: '',
  })
  assert.deepEqual(flatten(groups).map((item) => item.kind), ['workspace'])
})

test('rerooting a workspace can always be undone', async () => {
  const fakeFs = {
    resolve: async (path) => ({ path }),
    listDir: async () => [],
    processPath: (target) => String(target?.path ?? target),
  }
  mountRail({ fs: fakeFs, registry: { list: () => [] }, query: { listSessions: async () => [] } })
  const workspace = new Workspace({ cwd: '/proj/work', model: 'm' })
  workspace.chat = [{ role: 'system', text: 'x' }]
  workspace.render({ columns: 70, rows: 10 }) // makes this the rail's instance
  await rerootTree(fakeFs, workspace, { path: '/proj/gamma', title: 'elsewhere' })
  assert.equal(workspace.cwd, '/proj/gamma')
  const back = restoreRoot(workspace)
  assert.equal(back, '/proj/work')
  assert.equal(workspace.cwd, '/proj/work')
  assert.equal(restoreRoot(workspace), null, 'a second restore has nothing to do')
  // Another tab did not move, so it has nothing to restore either.
  assert.equal(restoreRoot(new Workspace({ cwd: '/tmp', model: 'm' })), null)
})

test('launching inside the home directory does not put it back as a workspace', () => {
  const groups = buildGroups({
    workspaces: [{ id: 'w1', path: '/home/dev', title: 'dev' }],
    sessions: [{ header: { id: 's1', title: 't', cwd: '/home/dev' } }],
    cwd: '/home/dev',
    home: '/home/dev',
  })
  // No workspace row at all; the history is still reachable in the bucket.
  assert.deepEqual(groups.map((group) => group.path), [''])
  assert.equal(groups[0].sessions.length, 1)
})

test('each tab owns its own origin, so :root never restores another tab', async () => {
  const fakeFs = {
    resolve: async (path) => ({ path }),
    listDir: async () => [],
    processPath: (target) => String(target?.path ?? target),
  }
  const a = new Workspace({ cwd: '/a', model: 'm' })
  const b = new Workspace({ cwd: '/b', model: 'm' })
  await rerootTree(fakeFs, a, { path: '/proj/x', title: 'x' })
  assert.equal(a.cwd, '/proj/x')
  // b never moved: restoring it must be a no-op, not a cross-tab jump.
  assert.equal(restoreRoot(b), null)
  assert.equal(b.cwd, '/b')
  assert.equal(restoreRoot(a), '/a')
  assert.equal(a.cwd, '/a')
})

test('a hard newline inside one entry becomes its own row', () => {
  assert.deepEqual(wrapAnsi('a\nb', 10), ['a', 'b'])
  assert.deepEqual(wrapAnsi('x\n\ny', 10), ['x', '', 'y'])
})

test('no frame row ever contains a raw newline', () => {
  const workspace = new Workspace({ cwd: '/tmp', model: 'm' })
  workspace.push('system', 'line one\nline two\nline three')
  workspace.push('user', '多行\n输入')
  const frame = workspace.render({ columns: 80, rows: 20 })
  for (const [index, line] of frame.lines.entries()) {
    assert.ok(!line.includes('\n'), `row ${String(index)} carries a newline`)
    assert.ok(stringWidth(line) <= 80, `row ${String(index)} overflows`)
  }
  // The second line of the first entry must be visible as its own row.
  assert.ok(frame.lines.some((line) => stripAnsi(line).includes('line two')))
})

test('the pinned hint follows the mode', () => {
  const workspace = new Workspace({ cwd: '/tmp', model: 'm' })
  assert.match(workspace.hints(), /输入/)
  workspace.handleKey('i', {})
  assert.equal(workspace.mode, 'INSERT')
  assert.match(workspace.hints(), /发送/)
  workspace.handleKey('\x1b', {})
  workspace.handleKey(':', {})
  assert.equal(workspace.mode, 'COMMAND')
  assert.match(workspace.hints(), /执行/)
})

test('the hint follows context before mode', () => {
  const workspace = new Workspace({ cwd: '/tmp', model: 'm' })
  workspace.approval = { request: { toolName: 'bash' }, resolve: () => {} }
  assert.match(workspace.hints(), /审批待决/)
  workspace.approval = null
  workspace.picker = { items: [], index: 0 }
  assert.match(workspace.hints(), /恢复/)
  workspace.picker = null
  workspace.panel = { render: () => [], handleKey: () => null }
  assert.match(workspace.hints(), /编辑/)
})

test('a notice too long for the status line is shown truncated, not dropped', () => {
  // A dropped notice means a reason the user never sees — exactly the failure
  // the no-tty pipe path had.
  const workspace = new Workspace({ cwd: '/tmp', model: '' })
  workspace.notice = '已读入管道输入，但打不开 /dev/tty（当前没有控制终端）：无法接管键盘，请改在真实终端里重跑'
  const status = stripAnsi(workspace.render({ columns: 60, rows: 10 }).lines.at(-1))
  assert.match(status, /已读入管道输入/)
  assert.ok(stringWidth(status) <= 60)
})

test('the status line carries the hint in INSERT too', () => {
  const workspace = new Workspace({ cwd: '/tmp', model: 'm' })
  workspace.handleKey('i', {})
  const status = stripAnsi(workspace.render({ columns: 90, rows: 10 }).lines.at(-1))
  assert.ok(status.startsWith('INSERT'))
  assert.match(status, /发送/)
})

test('ctrl-u scrolls the transcript even while typing', () => {
  const workspace = new Workspace({ cwd: '/tmp', model: 'm' })
  for (let i = 0; i < 40; i += 1) workspace.push('system', `line ${String(i)}`)
  workspace.render({ columns: 80, rows: 12 }) // establishes chatRows/lastHeight
  workspace.handleKey('i', {})
  assert.equal(workspace.mode, 'INSERT')
  workspace.handleKey('\x15', {})
  assert.ok(workspace.scroll > 0, 'Ctrl-U in INSERT must scroll back')
  const status = stripAnsi(workspace.render({ columns: 80, rows: 12 }).lines.at(-1))
  assert.match(status, /↑/)
  workspace.handleKey('\x04', {})
  assert.equal(workspace.scroll, 0, 'Ctrl-D returns to the end')
})

test('g/G jump the transcript when the chat has focus', () => {
  const workspace = new Workspace({ cwd: '/tmp', model: 'm' })
  for (let i = 0; i < 40; i += 1) workspace.push('system', `line ${String(i)}`)
  workspace.render({ columns: 80, rows: 12 })
  workspace.handleKey('\t', {}) // focus the chat
  workspace.handleKey('g', {})
  assert.ok(workspace.scroll > 0)
  workspace.handleKey('G', {})
  assert.equal(workspace.scroll, 0)
})

// ── narrow widths and the wide table ────────────────────────────────────────
test('truncate never overflows at max 1, wide first character or not', () => {
  // The old fallback sliced by code unit: '中' occupied two cells under a
  // one-cell budget. Whole cells only, so a wide lead character yields nothing.
  assert.equal(truncate('中文', 1), '')
  assert.equal(truncate('a中', 1), 'a')
  assert.equal(stringWidth(truncate('abc', 1)), 1)
  assert.equal(truncate('🎴x', 1), '')
  assert.equal(truncate('中文', 0), '')
})

test('the wide table covers the emoji blocks that are not 1F300-1F9FF', () => {
  // Mahjong, playing cards and enclosed alphanumerics were counted as one cell.
  for (const char of ['🀄', '🂡', '🅰', '🈁', '🚀', '🤖', '🩷']) {
    assert.equal(stringWidth(char), 2, `${char} must be two cells`)
  }
})

// ── tool blocks ──────────────────────────────────────────────────────────────
test('a tool result lands in the block its call opened', () => {
  const workspace = new Workspace({ cwd: '/tmp', model: '' })
  workspace.startTool({ callId: 'c1', name: 'bash', summary: 'echo hi', args: '{"command":"echo hi"}' })
  workspace.finishTool({ callId: 'c1', line: '↳ hi', detail: 'hi\n' })
  assert.equal(workspace.chat.length, 1)
  assert.match(workspace.chat[0].text, /bash {2}echo hi/)
  assert.match(workspace.chat[0].text, /↳ hi/)
  assert.match(workspace.chat[0].detail, /command/)
  assert.match(workspace.chat[0].detail, /hi/)
})

test('a tool block is one row group, and Enter shows the arguments', () => {
  const workspace = new Workspace({ cwd: '/tmp', model: '' })
  workspace.startTool({ callId: 'c2', name: 'bash', summary: 'ls', args: '{"command":"ls"}' })
  workspace.finishTool({ callId: 'c2', line: '↳ a.txt', detail: 'a.txt\n' })
  workspace.focus = 'chat'
  const collapsed = workspace.render({ columns: 80, rows: 20 }).lines.join('\n')
  assert.match(collapsed, /▸ bash/)
  assert.match(collapsed, /↳ a.txt/)
  assert.doesNotMatch(collapsed, /"command"/)
  assert.equal(workspace.toggleDetail(), true)
  const expanded = workspace.render({ columns: 80, rows: 20 }).lines.join('\n')
  assert.match(expanded, /▾ bash/)
  assert.match(expanded, /"command"/)
  assert.match(expanded, /a\.txt/)
})

test('an unpaired result still renders as its own block', () => {
  // A replayed log or a host that drops the id must not swallow the output.
  const workspace = new Workspace({ cwd: '/tmp', model: '' })
  workspace.finishTool({ callId: 'missing', line: '↳ orphan output', detail: 'orphan output' })
  assert.equal(workspace.chat.length, 1)
  assert.match(workspace.chat[0].text, /orphan output/)
})

test('a running tool block has nothing to expand until its result arrives', () => {
  const workspace = new Workspace({ cwd: '/tmp', model: '' })
  workspace.startTool({ callId: 'c3', name: 'bash', summary: '', args: '' })
  workspace.focus = 'chat'
  assert.equal(workspace.toggleDetail(), false)
})

// Run everything registered above, in declaration order.
for (const { name, fn } of tests) {
  await fn()
  passed += 1
  console.log(`ok ${String(passed)} — ${name}`)
}

console.log(`\nrender suite: ${String(passed)} passed`)
