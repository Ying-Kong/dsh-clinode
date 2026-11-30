#!/usr/bin/env node
/**
 * Host-boundary tests: the two places where this app talks to something it does
 * not own, and where a wrong answer is silent.
 *
 * 1. Model routing — `:model` used to keep the locked-in provider and send a
 *    model id from another route to a provider that had never heard of it.
 * 2. Stdout quarantine — a swallowed write must still call its callback, the
 *    ring buffer must stay bounded, and `:log` must be able to read it back.
 *
 * Usage: node test/host.test.mjs
 */
import assert from 'node:assert/strict'
import { closeSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pickRoute } from '../src/dsh/conversation.js'
import { describeGaps, inspectServices, readHostVersion, versionNote } from '../src/dsh/self-check.js'
import { createInputDecoder, PASTE_END, PASTE_START } from '../src/term/input.js'
import { DEFAULT_KEYS, parseConfig, resolveKey } from '../src/config.js'
import { clipboardSequence, yankLabel, yankSource } from '../src/term/clipboard.js'
import { cutUtf8, utf8Bytes } from '../src/term/bytes.js'
import { HOST_LOG_LIMIT, hostLogPath, noopHostLog, openHostLog } from '../src/dsh/host-log.js'
import { PIPE_LIMIT, PIPE_NO_TTY, openTerminalInput, pipeNotice, readPipedInput, stagePipe } from '../src/term/stdin.js'
import { grepSummary, pickerItemsFrom } from '../src/dsh/search.js'
import { FOREIGN_LIMIT, foreignLines, quarantineStdout } from '../src/term/stdout.js'


let passed = 0

/**
 * Run one test, awaited, so a failed assertion inside a patched-stdout test
 * cannot leave the process writing through the quarantine.
 * @param {string} name - the claim.
 * @param {() => Promise<void>|void} fn - the body.
 */
const test = async (name, fn) => {
  await fn()
  passed += 1
  process.stdout.write(`ok ${String(passed).padStart(2)} — ${name}\n`)
}

// ── source-level guards ─────────────────────────────────────────────────────
// These two defects both shipped: a duplicate intent object key silently
// overrode the new implementation, and a removed import stayed referenced in an
// untested branch. A whole-file scan is cheap and catches both before boot.
const source = (await import('node:fs')).readFileSync(new URL('../src/plugin.js', import.meta.url), 'utf8')

test('the intent table has no duplicate keys', () => {
  const start = source.indexOf('const intents = {')
  passed += 1
  assert.ok(start >= 0, 'intents object found')
  const body = source.slice(start)
  const end = body.search(/^  \}$/m)
  assert.ok(end > 0, 'intents object closed')
  const region = body.slice(0, end)
  const names = [...region.matchAll(/^ {4}([A-Za-z][A-Za-z0-9]*): \(/gm)].map((match) => match[1])
  passed += 1
  assert.ok(names.length > 20, `sane intent count (${String(names.length)})`)
  const duplicates = names.filter((name, index) => names.indexOf(name) !== index)
  assert.deepEqual(duplicates, [], 'duplicate intent keys')
})

test('the source does not reference removed helpers', () => {
  for (const removed of ['replayTranscript(', 'bridgePath(']) {
    passed += 1
    assert.ok(!source.includes(removed), `${removed} is not referenced anymore`)
  }
})

test('per-tab state is not a process-global variable again', () => {
  passed += 1
  assert.ok(!/let staged =/.test(source), 'staged attachments are tab state')
  passed += 1
  assert.ok(!/const autoApproved =/.test(source), 'the allowlist is tab state')
  passed += 1
  assert.ok(source.includes('tab.staged'), 'attachments are read from the tab')
  passed += 1
  assert.ok(source.includes('tab.autoApproved'), 'the allowlist is read from the tab')
})

test('async send/switch cannot late-bind the active conversation', () => {
  passed += 1
  assert.ok(source.includes('const conv = tab.conversation'), 'send captures its conversation')
  passed += 1
  assert.ok(source.includes('conv.send(text, parts)'), 'send uses the captured conversation')
  passed += 1
  assert.ok(source.includes('const seq = (tab.sendSeq += 1)'), 'a stale failure cannot clear a newer send')
  passed += 1
  assert.ok(source.includes('tab.identity = undefined'), 'a model switch resets identity')
})


// ── model routing ────────────────────────────────────────────────────────────
const routes = [
  { provider: 'deepseek-account', model: 'deepseek-flash' },
  { provider: 'deepseek-account', model: 'deepseek-v4-pro' },
  { provider: 'deepseek-official', model: 'deepseek-reasoner' },
]

await test('a bare model name routes to the provider that lists it', () => {
  assert.deepEqual(pickRoute(routes, 'deepseek-reasoner', 'deepseek-account'), {
    provider: 'deepseek-official',
    model: 'deepseek-reasoner',
  })
})

await test('provider/model is honoured exactly', () => {
  assert.deepEqual(pickRoute(routes, 'deepseek-official/deepseek-reasoner', 'x'), {
    provider: 'deepseek-official',
    model: 'deepseek-reasoner',
  })
})

await test('a model two providers carry is refused instead of guessed', () => {
  const shared = [...routes, { provider: 'placeholder', model: 'deepseek-flash' }]
  assert.throws(
    () => pickRoute(shared, 'deepseek-flash', 'deepseek-account'),
    /多个路由下都有：deepseek-account, placeholder/,
  )
})

await test('a model no provider lists is refused, and nothing is torn down', () => {
  // The point of resolving first: a typo must not cost the live conversation.
  assert.throws(() => pickRoute(routes, 'no-such-model', 'deepseek-account'), /没有路由提供模型 no-such-model/)
  assert.throws(() => pickRoute(routes, 'other/any', ''), /路由 other 没有可用模型/)
})

await test('a provider-qualified model must exist on that provider', () => {
  assert.throws(
    () => pickRoute(routes, 'deepseek-account/deepseek-reasoner', ''),
    /路由 deepseek-account 没有模型 deepseek-reasoner（可用：deepseek-flash, deepseek-v4-pro）/,
  )
})

await test('an empty catalogue keeps the current route instead of inventing one', () => {
  // A host with no credential enumerates nothing; the turn then reports the
  // real error, which is more useful than "unknown model" up front.
  assert.deepEqual(pickRoute([], 'deepseek-flash', 'deepseek-account'), {
    provider: 'deepseek-account',
    model: 'deepseek-flash',
  })
  assert.throws(() => pickRoute([], 'deepseek-flash', ''), /没有可枚举的模型/)
  assert.throws(() => pickRoute(routes, '   ', ''), /需要一个模型名/)
})

// ── stdout quarantine ────────────────────────────────────────────────────────
await test('a quarantined write still calls its callback, in both signatures', async () => {
  const original = process.stdout.write
  const { foreign, restore } = quarantineStdout({ limit: 3 })
  try {
    let third = 0
    let second = 0
    process.stdout.write('adapter log line\n', 'utf8', () => { third += 1 })
    process.stdout.write('second form\n', () => { second += 1 })
    await Promise.resolve()
    assert.equal(third, 1)
    assert.equal(second, 1)
    // Nothing reached the terminal; both chunks are in the buffer.
    assert.deepEqual(foreign, ['adapter log line\n', 'second form\n'])
  } finally {
    restore()
  }
  assert.equal(process.stdout.write, original)
})

await test('the ring buffer is bounded and drops the oldest chunk', async () => {
  const original = process.stdout.write
  const { foreign, restore } = quarantineStdout({ limit: 3 })
  try {
    for (const text of ['a', 'b', 'c', 'd', 'e']) process.stdout.write(text)
    assert.deepEqual(foreign, ['c', 'd', 'e'])
    assert.equal(FOREIGN_LIMIT, 200)
  } finally {
    restore()
  }
  assert.equal(process.stdout.write, original)
})

await test('a painter write passes through and is not buffered', async () => {
  const original = process.stdout.write
  const { out, foreign, restore } = quarantineStdout()
  try {
    // Empty payload: proves the path without printing into the test output.
    assert.equal(out.write(''), true)
    assert.deepEqual(foreign, [])
    // Dimensions are proxied live, which is what the layout reads every frame.
    // (Undefined without a TTY; `Screen.size` applies the fallback.)
    assert.equal(out.columns, process.stdout.columns)
    assert.equal(out.rows, process.stdout.rows)
  } finally {
    restore()
  }
  assert.equal(process.stdout.write, original)
})

await test(':log lines drop escapes, carriage returns, control bytes and blanks', () => {
  const lines = foreignLines(['first\n\n', 'second\r\n\x1b[31mthird\x1b[0m\x07\n'])
  // Plain text only: a cursor-movement escape copied into a frame row would
  // move the real caret, so the log viewer cannot carry escapes.
  assert.deepEqual(lines, ['first', 'second', 'third'])
  assert.deepEqual(foreignLines(['a\nb\nc\n'], 2), ['b', 'c'])
  assert.deepEqual(foreignLines([]), [])
})

// ── bytes ────────────────────────────────────────────────────────────────────
await test('a byte cut never splits a code point', () => {
  // '中' is 3 bytes in UTF-8; a budget of 2 cannot hold it.
  assert.equal(cutUtf8('中', 2), '')
  assert.equal(cutUtf8('中', 3), '中')
  assert.equal(cutUtf8('a中', 4), 'a中')
  assert.equal(cutUtf8('a中', 2), 'a')
  assert.equal(cutUtf8('🀄', 3), '')
  assert.equal(cutUtf8('🀄', 4), '🀄')
  assert.equal(cutUtf8('abc', 0), '')
  assert.equal(cutUtf8('abc', -5), '')
  assert.equal(cutUtf8('abc', Number.NaN), '')
  assert.equal(utf8Bytes('中'), 3)
  assert.equal(utf8Bytes(''), 0)
})

// ── clipboard (OSC 52) ───────────────────────────────────────────────────────
await test('the clipboard sequence is OSC 52 around base64 UTF-8', () => {
  const { sequence, bytes, truncated } = clipboardSequence('hi 中')
  assert.equal(truncated, false)
  assert.equal(bytes, utf8Bytes('hi 中'))
  assert.ok(sequence.startsWith('\u001b]52;c;'))
  assert.ok(sequence.endsWith('\u0007'))
  const b64 = sequence.slice('\u001b]52;c;'.length, -1)
  assert.equal(Buffer.from(b64, 'base64').toString('utf8'), 'hi 中')
})

await test('an empty entry produces no sequence at all', () => {
  // Copying nothing must not clear the user's clipboard.
  assert.deepEqual(clipboardSequence(''), { sequence: '', text: '', bytes: 0, truncated: false })
  assert.equal(clipboardSequence(null).sequence, '')
})

await test('an oversized payload is cut on a character boundary and reported', () => {
  const text = '中'.repeat(100)
  const out = clipboardSequence(text, { limit: 10 })
  assert.equal(out.truncated, true)
  assert.equal(out.bytes, 9)
  assert.equal(out.text, '中中中')
  const zero = clipboardSequence('abc', { limit: 0 })
  assert.equal(zero.sequence, '')
  assert.equal(zero.truncated, true)
})

await test('yank picks raw markdown for answers and full detail for tools', () => {
  assert.deepEqual(yankSource({ role: 'assistant', text: '```js\nx\n```' }), { role: 'assistant', text: '```js\nx\n```' })
  assert.deepEqual(yankSource({ role: 'tool', text: 'bash  ls', detail: 'args\noutput' }), { role: 'tool', text: 'args\noutput' })
  assert.deepEqual(yankSource({ role: 'tool', text: 'bash', detail: '' }), { role: 'tool', text: 'bash' })
  assert.equal(yankSource({ role: 'assistant', text: '' }), null)
  assert.equal(yankSource(null), null)
  assert.equal(yankSource(undefined), null)
  assert.equal(yankLabel('assistant'), '助手回答')
  assert.equal(yankLabel('tool'), '工具块')
  assert.equal(yankLabel('nonsense'), '系统消息')
})

// ── host log on disk ────────────────────────────────────────────────────────
const tmpLog = () => join(tmpdir(), `clinode-host-${String(process.pid)}-${String(Date.now())}-${String(Math.random()).slice(2)}.log`)

await test('the host log writes as it happens and reports its size', () => {
  const path = tmpLog()
  const log = openHostLog(path)
  log.append('line one\n')
  log.append('line two\n')
  const status = log.status()
  assert.equal(status.enabled, true)
  assert.equal(status.bytes, 18)
  assert.equal(status.truncated, false)
  log.close()
  assert.equal(readFileSync(path, 'utf8'), 'line one\nline two\n')
  rmSync(path, { force: true })
})

await test('reopening truncates: the file is one run, not history', () => {
  const path = tmpLog()
  const first = openHostLog(path)
  first.append('old run')
  first.close()
  const second = openHostLog(path)
  second.append('new run')
  second.close()
  assert.equal(readFileSync(path, 'utf8'), 'new run')
  rmSync(path, { force: true })
})

await test('the log stops at its cap, marks itself, and never throws', () => {
  const path = tmpLog()
  const log = openHostLog(path, { limit: 10 })
  log.append('x'.repeat(6))
  log.append('y'.repeat(10))
  const status = log.status()
  assert.equal(status.bytes, 10)
  assert.equal(status.truncated, true)
  log.append('ignored')
  log.close()
  log.append('after close')
  assert.equal(readFileSync(path, 'utf8'), 'xxxxxxyyyy')
  rmSync(path, { force: true })
})

await test('an unwritable path degrades to a no-op logger', () => {
  // A regular file where a directory is expected: mkdir fails with ENOTDIR.
  // (Never point this at /proc or any path outside the workspace: the file
  // sandbox would ask for approval and the test would hang waiting for it.)
  const blocker = tmpLog()
  writeFileSync(blocker, 'not a directory')
  const log = openHostLog(join(blocker, 'host.log'))
  assert.equal(log.status().enabled, false)
  assert.equal(log.status().error === '', false)
  assert.doesNotThrow(() => log.append('x'))
  assert.doesNotThrow(() => log.close())
  assert.equal(noopHostLog('off').status().enabled, false)
  rmSync(blocker, { force: true })
})

await test('the log path follows DSH_HOME', () => {
  const saved = process.env.DSH_HOME
  process.env.DSH_HOME = '/tmp/clinode-home'
  assert.equal(hostLogPath(), '/tmp/clinode-home/clinode/host.log')
  if (saved === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = saved
  assert.equal(typeof HOST_LOG_LIMIT, 'number')
})

await test('a quarantined write is mirrored to the sink, a painted one is not', async () => {
  const seen = []
  const original = process.stdout.write
  const { out, restore } = quarantineStdout({ sink: (text) => seen.push(text) })
  try {
    process.stdout.write('adapter says hi\n', 'utf8', () => {})
    out.write('')
    await Promise.resolve()
    assert.deepEqual(seen, ['adapter says hi\n'])
  } finally {
    restore()
  }
  assert.equal(process.stdout.write, original)
})

await test('a throwing sink cannot break the caller write', () => {
  const original = process.stdout.write
  const { foreign, restore } = quarantineStdout({ sink: () => { throw new Error('disk full') } })
  try {
    assert.equal(process.stdout.write('x'), true)
    assert.deepEqual(foreign, ['x'])
  } finally {
    restore()
  }
  assert.equal(process.stdout.write, original)
})

// ── piped stdin ─────────────────────────────────────────────────────────────
await test('a pipe payload is read, and an empty stream is not a pipe', () => {
  const path = tmpLog()
  writeFileSync(path, 'diff --git a/x b/x\n')
  const fd = openSync(path, 'r')
  try {
    const pipe = readPipedInput({ fd, isTTY: false })
    assert.equal(pipe.text, 'diff --git a/x b/x\n')
    assert.equal(pipe.bytes, 19)
    assert.equal(pipe.truncated, false)
  } finally {
    closeSync(fd)
  }
  const empty = openSync(path, 'r')
  closeSync(empty)
  const emptyPath = tmpLog()
  writeFileSync(emptyPath, '')
  const emptyFd = openSync(emptyPath, 'r')
  try {
    assert.equal(readPipedInput({ fd: emptyFd, isTTY: false }), null)
  } finally {
    closeSync(emptyFd)
  }
  rmSync(path, { force: true })
  rmSync(emptyPath, { force: true })
})

await test('a pipe is bounded, and the cut does not leave a broken character', () => {
  const path = tmpLog()
  // 30 CJK chars = 90 bytes; a 10-byte cap must keep 3 whole characters.
  writeFileSync(path, '中'.repeat(30))
  const fd = openSync(path, 'r')
  try {
    const pipe = readPipedInput({ fd, isTTY: false, limit: 10 })
    assert.equal(pipe.truncated, true)
    assert.equal(pipe.kept, Math.min(pipe.bytes, 10))
    assert.equal(pipe.text, '中中中')
    assert.doesNotMatch(pipe.text, /\uFFFD/)
  } finally {
    closeSync(fd)
    rmSync(path, { force: true })
  }
})

await test('staging a pipe fills the draft, the mode, the notice and the tag', () => {
  // The app builds a Workspace, then replaces it with the opening tab's; the
  // staging step exists so the draft lands on the one that is actually painted.
  const workspace = { input: '', mode: 'NORMAL', focus: 'tree', notice: '', piped: null }
  assert.equal(stagePipe(workspace, { text: 'diff\n+1', bytes: 8, kept: 8, truncated: false }), true)
  assert.equal(workspace.input, 'diff\n+1')
  assert.equal(workspace.mode, 'INSERT')
  assert.equal(workspace.focus, 'chat')
  assert.match(workspace.notice, /管道输入 8 字节/)
  assert.deepEqual(workspace.piped, { bytes: 8, kept: 8, truncated: false })
  assert.equal(stagePipe(workspace, null), false)
  assert.equal(stagePipe(null, { text: 'x' }), false)
})

await test('a terminal, Windows and a closed fd all mean "no pipe"', () => {
  assert.equal(readPipedInput({ isTTY: true }), null)
  assert.equal(readPipedInput({ isTTY: false, platform: 'win32' }), null)
  assert.equal(readPipedInput({ fd: 999999, isTTY: false }), null)
})

await test('the pipe notice states bytes and truncation, and the no-tty line is explicit', () => {
  assert.match(pipeNotice({ bytes: 10, kept: 10, truncated: false }), /管道输入 10 字节/)
  assert.match(pipeNotice({ bytes: 99, kept: 64, truncated: true }), /超出上限只保留 64 字节/)
  assert.equal(pipeNotice(null), '')
  assert.match(PIPE_NO_TTY, /\/dev\/tty/)
  assert.equal(typeof PIPE_LIMIT, 'number')
})

await test('opening the terminal input never throws, even with no controlling tty', () => {
  // In CI there is no /dev/tty (ENXIO); the call must answer, not explode.
  assert.doesNotThrow(() => openTerminalInput())
  const stream = openTerminalInput()
  assert.ok(stream === null || typeof stream.setRawMode === 'function')
  if (stream !== null) stream.destroy()
})

await test('the host log switch is configurable and validated', () => {
  assert.equal(parseConfig('{}').config.hostLog, true)
  assert.equal(parseConfig(JSON.stringify({ ui: { hostLog: false } })).config.hostLog, false)
  assert.match(parseConfig(JSON.stringify({ ui: { hostLog: 'yes' } })).warnings[0], /ui\.hostLog/)
})

// ── config ───────────────────────────────────────────────────────────────────
await test('an empty config is the defaults, silently', () => {
  const { config, warnings } = parseConfig('')
  assert.deepEqual(warnings, [])
  assert.equal(config.keys.rail, 'w')
  assert.equal(config.keys.newTab, '\x0e')
  assert.equal(config.maxInputRows, 6)
  assert.equal(config.railOnStart, true)
})

await test('a broken config warns and keeps every default', () => {
  const { config, warnings } = parseConfig('{ nope')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /不是合法 JSON/)
  assert.deepEqual(config.keys, DEFAULT_KEYS)
})

await test('an unknown or unresolvable binding is reported, not silently ignored', () => {
  const { config, warnings } = parseConfig(JSON.stringify({ keys: { nope: 'x', rail: 'ctrl-]' } }))
  assert.equal(config.keys.rail, 'w')
  assert.equal(warnings.length, 2)
  assert.match(warnings[0], /未知键位项 keys\.nope/)
  assert.match(warnings[1], /keys\.rail 的值无法识别/)
})

await test('a valid config resolves to the characters the terminal sends', () => {
  const { config, warnings } = parseConfig(JSON.stringify({ keys: { rail: 'g', newTab: 'ctrl-t' }, ui: { maxInputRows: 4, railOnStart: false } }))
  assert.deepEqual(warnings, [])
  assert.equal(config.keys.rail, 'g')
  assert.equal(config.keys.newTab, '\x14')
  assert.equal(config.maxInputRows, 4)
  assert.equal(config.railOnStart, false)
})

await test('layout numbers outside the sane range fall back', () => {
  const { config, warnings } = parseConfig(JSON.stringify({ ui: { maxInputRows: 99 } }))
  assert.equal(config.maxInputRows, 6)
  assert.match(warnings[0], /1\.\.12/)
  assert.equal(resolveKey('esc'), '\x1b')
  assert.equal(resolveKey('ctrl-a'), '\x01')
  assert.equal(resolveKey(''), undefined)
})

// ── cross-session search ─────────────────────────────────────────────────────
await test('search hits become picker rows, and an identity-less hit is dropped', () => {
  const page = {
    items: [
      { header: { id: 's1', title: '修 tab 泄漏', cwd: '/w' }, bestMatch: { snippet: 'handle\n  dispose' } },
      { header: { id: '', title: 'no id' }, bestMatch: { snippet: '' } },
    ],
  }
  const items = pickerItemsFrom(page)
  assert.equal(items.length, 1)
  assert.equal(items[0].id, 's1')
  assert.match(items[0].title, /修 tab 泄漏/)
  assert.match(items[0].title, /handle dispose/)
  assert.equal(items[0].cwd, '/w')
})

await test('the search summary counts what will actually be listed', () => {
  assert.match(grepSummary('x', { items: [] }), /没有找到「x」/)
  assert.match(
    grepSummary('x', { items: [{ header: { id: 'a' } }, { header: { id: 'b' } }] }),
    /命中 2 个会话/,
  )
})

// ── input decoding ───────────────────────────────────────────────────────────
await test('a pasted block is one event with its newlines intact', () => {
  const decoder = createInputDecoder()
  assert.deepEqual(decoder.push(`${PASTE_START}line1\nline2\n${PASTE_END}`), [
    { type: 'paste', value: 'line1\nline2\n' },
  ])
})

await test('a paste split across chunk boundaries is still one paste', () => {
  // A terminal is free to split the marker, the content and the terminator.
  const decoder = createInputDecoder()
  assert.deepEqual(decoder.push(PASTE_START.slice(0, 3)), [])
  assert.deepEqual(decoder.push(`${PASTE_START.slice(3)}abc\ndef`), [])
  assert.deepEqual(decoder.push(PASTE_END.slice(0, 4)), [])
  assert.deepEqual(decoder.push(`${PASTE_END.slice(4)}q`), [
    { type: 'paste', value: 'abc\ndef' },
    { type: 'key', value: 'q' },
  ])
})

await test('a bare Esc stays a key instead of being held as a marker prefix', () => {
  // Holding ESC "" would make Esc feel broken; holding ESC "[" is safe.
  const decoder = createInputDecoder()
  assert.deepEqual(decoder.push('\u001b'), [{ type: 'key', value: '\u001b' }])
  assert.deepEqual(decoder.push('\u001b[200'), [])
  // The held prefix completes into a paste opener; 'x' is content, not a key.
  assert.deepEqual(decoder.push('~x'), [])
  assert.deepEqual(decoder.push(PASTE_END), [{ type: 'paste', value: 'x' }])
})

await test('a chunk ending in a lone Esc is Esc — the documented decoder limit', () => {
  // A terminal writes an escape sequence in one unit, so a split between ESC
  // and its introducer is out of contract. Holding the ESC to see whether a
  // marker follows would delay every real Esc press, which is the more common
  // and more important case: Esc is emitted at once, on purpose.
  const decoder = createInputDecoder()
  assert.deepEqual(decoder.push('\u001b'), [{ type: 'key', value: '\u001b' }])
  assert.deepEqual(decoder.push('[200~x'), [
    { type: 'key', value: '[' },
    { type: 'key', value: '2' },
    { type: 'key', value: '0' },
    { type: 'key', value: '0' },
    { type: 'key', value: '~' },
    { type: 'key', value: 'x' },
  ])
})

await test('arrow keys and text around a paste stay separate', () => {
  const decoder = createInputDecoder()
  const events = decoder.push(`i\u001b[A${PASTE_START}code${PASTE_END}\r`)
  assert.deepEqual(events, [
    { type: 'key', value: 'i' },
    { type: 'key', value: '\u001b[A' },
    { type: 'paste', value: 'code' },
    { type: 'key', value: '\r' },
  ])
})

// ── host self-check ──────────────────────────────────────────────────────────
const complete = {
  agents: { create() {}, resume() {}, get() {} },
  sessions: { flush() {} },
  agentDefaultModel: { currentSelection() {} },
  fs: { resolve() {}, processPath() {}, listDir() {}, readText() {}, writeText() {} },
  workspaceRegistry: { list() {} },
  llm: { listProviders() {}, listModels() {} },
  sessionQuery: {
    listSessions() {}, readSession() {}, readTitleSnapshots() {}, searchSessions() {}, searchEvents() {},
  },
  approval: { setPolicy() {} },
  attachments: { saveImages() {}, admitEncodedFile() {} },
  settings: { describe() {}, mutate() {} },
}

await test('a dropped method is named, not guessed', () => {
  const broken = { ...complete, fs: { resolve() {}, processPath() {}, listDir() {}, readText() {} } }
  const check = inspectServices((name) => broken[name])
  assert.deepEqual(check.missing, [{ service: 'fs', methods: ['writeText'] }])
  assert.deepEqual(describeGaps(check.missing), ['fs.writeText'])
})

await test('an optional gap degrades one command instead of blocking', () => {
  const partial = {
    ...complete,
    sessionQuery: { listSessions() {}, readSession() {}, readTitleSnapshots() {} },
  }
  const check = inspectServices((name) => partial[name])
  assert.deepEqual(check.missing, [])
  assert.deepEqual(describeGaps(check.warnings), ['sessionQuery.searchSessions/searchEvents'])
})

await test('an absent service is one gap, not one per method', () => {
  const check = inspectServices((name) => (name === 'settings' ? undefined : complete[name]))
  assert.deepEqual(check.missing, [{ service: 'settings', methods: ['(service absent)'] }])
})

await test('a fully shaped host passes clean, so the banner stays quiet', () => {
  const check = inspectServices((name) => complete[name])
  assert.deepEqual(check.missing, [])
  assert.deepEqual(check.warnings, [])
})

await test('version notes gate nothing: unknown, tested and untested all answer', () => {
  assert.equal(versionNote('').level, 'unknown')
  assert.equal(versionNote('0.2.1-rc.2').level, 'ok')
  assert.equal(versionNote('0.3.0').level, 'warn')
  assert.match(versionNote('0.3.0').text, /0\.2\.x/)
  assert.equal(typeof readHostVersion().version, 'string')
})

process.stdout.write(`\nhost suite: ${String(passed)} passed\n`)
