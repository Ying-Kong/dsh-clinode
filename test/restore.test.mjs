#!/usr/bin/env node
/**
 * Restore tests: the mapping from session events to the transcript, and the rule
 * that decides when a tab's session identity may change.
 *
 * This suite exists because of a real failure: a restored conversation showed
 * only message text (no tool calls), and a failed resume silently replaced the
 * session id with a brand-new empty one. Both invariants are asserted here:
 *
 * - replay and live rendering are the *same* mapping, so a restored transcript
 *   cannot drift from a live one;
 * - only a successful resume, a first successful send, or `:new` changes what a
 *   tab remembers.
 *
 * Usage: node test/restore.test.mjs
 */
import assert from 'node:assert/strict'
import { classifyAdoptError } from '../src/dsh/conversation.js'
import {
  eventEntries,
  liveEntries,
  messageText,
  replayEntries,
  toolCallView,
  toolResultView,
  turnEndNote,
} from '../src/dsh/replay.js'
import { identityAfterSend, restoreOutcome, tabSessionId } from '../src/dsh/identity.js'
import { Workspace } from '../src/ui/workspace.js'
import { stringWidth, stripAnsi } from '../src/term/width.js'

let passed = 0
const test = (name, fn) => {
  fn()
  passed += 1
  process.stdout.write(`ok ${String(passed).padStart(2)} — ${name}\n`)
}

// ── event → transcript mapping ───────────────────────────────────────────────
const userMessage = (text) => ({ type: 'user/message', data: { content: [{ type: 'text', text }] } })
const assistantMessage = (content) => ({ type: 'assistant/message', data: { message: { content } } })
const toolCall = (callId, name, args) => ({ type: 'tool/call', data: { callId, name, arguments: args } })
const toolResult = (callId, text, isError = false) => ({
  type: 'tool/result',
  data: { isError, message: { toolCallId: callId, content: [{ type: 'text', text }] } },
})

test('a user message maps to one user entry', () => {
  assert.deepEqual(eventEntries(userMessage('跑一下测试')), [{ kind: 'user', text: '跑一下测试' }])
})

test('the host runtime preamble is not replayed', () => {
  assert.deepEqual(eventEntries(userMessage('Current runtime context. whatever')), [])
  assert.deepEqual(eventEntries(userMessage('Current runtime context. whatever'), { skipRuntimeContext: false }), [
    { kind: 'user', text: 'Current runtime context. whatever' },
  ])
})

test('empty or block-less messages produce nothing', () => {
  assert.deepEqual(eventEntries(userMessage('')), [])
  assert.deepEqual(eventEntries({ type: 'assistant/message', data: { message: { content: [] } } }), [])
  assert.deepEqual(eventEntries({ type: 'assistant/message', data: {} }), [])
})

test('a tool-only assistant message is not a separate line', () => {
  // 19 of the 20 assistant messages in the real session that triggered this
  // work were exactly this: tool calls, no text.
  assert.deepEqual(eventEntries(assistantMessage([{ type: 'tool-call', id: 'c1' }])), [])
  assert.deepEqual(eventEntries(assistantMessage([{ type: 'text', text: '结论' }])), [{ kind: 'assistant', text: '结论' }])
})

test('assistant text and tool calls in one message both land', () => {
  const entries = eventEntries(assistantMessage([{ type: 'text', text: '先看看' }, { type: 'tool-call', id: 'c1' }]))
  assert.deepEqual(entries, [{ kind: 'assistant', text: '先看看' }])
})

test('a tool call maps to a block opener with a pretty body', () => {
  const [entry] = eventEntries(toolCall('c1', 'bash', '{"command":"ls -la"}'))
  assert.equal(entry.kind, 'tool-start')
  assert.equal(entry.callId, 'c1')
  assert.equal(entry.name, 'bash')
  assert.equal(entry.summary, 'ls -la')
  assert.match(entry.args, /"command": "ls -la"/)
})

test('non-JSON tool arguments are kept verbatim', () => {
  const [entry] = eventEntries(toolCall('c2', 'bash', 'not json'))
  assert.equal(entry.args, 'not json')
  assert.equal(entry.summary, '')
})

test('a successful tool result maps to the result row, with its exit code', () => {
  const [entry] = eventEntries(toolResult('c1', '[stdout]\nhi\n[exit code: 2]'))
  assert.equal(entry.kind, 'tool-result')
  assert.equal(entry.callId, 'c1')
  assert.equal(entry.isError, false)
  assert.match(entry.line, /↳ hi\s+\[exit 2\]/)
})

test('a failed tool result maps to the classified explanation', () => {
  const [entry] = eventEntries(toolResult('c1', 'approval unavailable: requires approval', true))
  assert.equal(entry.kind, 'tool-result')
  assert.equal(entry.isError, true)
  assert.match(entry.line, /需要审批/)
})

test('turn boundaries become notes, normal completion stays silent', () => {
  assert.deepEqual(eventEntries({ type: 'turn/end', data: { reason: { kind: 'completed' } } }), [])
  assert.match(eventEntries({ type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })[0].text, /已停止本轮/)
  assert.match(eventEntries({ type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'parent' } } } })[0].text, /上游/)
  assert.match(eventEntries({ type: 'turn/end', data: { reason: { kind: 'max-tokens' } } })[0].text, /输出上限/)
  assert.match(eventEntries({ type: 'turn/end', data: { reason: { kind: 'blocked' } } })[0].text, /策略拦住/)
  assert.match(eventEntries({ type: 'turn/end', data: { reason: { kind: 'interrupted' } } })[0].text, /中断处/)
  assert.match(
    eventEntries({ type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'MISSING_CREDENTIAL', message: 'no key' } } } })[0].text,
    /MISSING_CREDENTIAL: no key/,
  )
})

test('unknown and structural events map to nothing', () => {
  for (const event of [{ type: 'session' }, { type: 'step/start' }, { type: 'job/registered' }, {}, { type: 'nonsense' }]) {
    assert.deepEqual(eventEntries(event), [])
  }
})

test('messageText and helpers stay defensive', () => {
  assert.equal(messageText(null), '')
  assert.equal(messageText({ data: { content: 'not an array' } }), '')
  assert.deepEqual(toolCallView(undefined), { summary: '', args: '' })
  assert.equal(toolResultView({ text: '', isError: false }).line, '↳ ')
  assert.equal(turnEndNote(undefined), '')
})

test('the live path never re-adds a message already on screen', () => {
  // The user row came from send(); the assistant text from the stream. Both are
  // echoed by the host as durable events, and re-applying them duplicated every
  // message in the live audit.
  assert.deepEqual(liveEntries(userMessage('hello')), [])
  const assistant = assistantMessage([{ type: 'text', text: 'answer' }])
  assert.deepEqual(liveEntries(assistant, { streaming: true }), [], 'a streamed answer only closes its block')
  assert.deepEqual(liveEntries(assistant, { streaming: false }), [{ kind: 'assistant', text: 'answer' }], 'an unstreamed answer is inserted')
  assert.equal(liveEntries(toolCall('c1', 'bash', '{}')).length, 1, 'tool calls still flow')
  assert.equal(liveEntries({ type: 'turn/end', data: { reason: { kind: 'aborted' } } }).length, 1, 'turn notes still flow')
})

test('a system entry never gets a second bullet prefix', () => {
  const workspace = new Workspace({ cwd: '/tmp', model: 'm' })
  // The bullet is added at draw time, so the stored text must not carry one.
  workspace.push('system', '· 已停止本轮（排队消息保留）')
  assert.equal(workspace.chat.at(-1).text, '已停止本轮（排队消息保留）')
  workspace.push('system', '── 已恢复 x')
  assert.equal(workspace.chat.at(-1).text, '── 已恢复 x')
  const frame = stripAnsi(workspace.render({ columns: 90, rows: 14 }).lines.join('\n'))
  assert.match(frame, /· 已停止本轮/)
  assert.doesNotMatch(frame, /· · /, 'no double bullet in the painted frame')
})

// ── replay segmentation ─────────────────────────────────────────────────────
const twoTurnLog = [
  { type: 'session' },
  { type: 'turn/start', data: { turn: 1 } },
  userMessage('第一步'),
  toolCall('c1', 'bash', '{"command":"echo 1"}'),
  toolResult('c1', '1'),
  assistantMessage([{ type: 'text', text: '第一步完成' }]),
  { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  { type: 'turn/start', data: { turn: 2 } },
  userMessage('第二步'),
  toolCall('c2', 'bash', '{"command":"echo 2"}'),
  toolResult('c2', '2'),
  assistantMessage([{ type: 'text', text: '第二步完成' }]),
  { type: 'turn/end', data: { reason: { kind: 'completed' } } },
]

test('replay cuts by turns, and says how many it dropped', () => {
  const one = replayEntries(twoTurnLog, { turns: 1 })
  assert.equal(one.totalTurns, 2)
  assert.equal(one.truncatedTurns, 1)
  assert.ok(one.entries.every((entry) => entry.kind !== 'tool-start' || entry.callId === 'c2'), 'kept the second turn only')
  const all = replayEntries(twoTurnLog, { turns: 20 })
  assert.equal(all.truncatedTurns, 0)
  assert.equal(all.entries.filter((entry) => entry.kind === 'tool-start').length, 2)
})

test('a legacy log without turn boundaries is cut by user messages', () => {
  const legacy = [userMessage('旧一'), assistantMessage([{ type: 'text', text: '答一' }]), userMessage('旧二'), assistantMessage([{ type: 'text', text: '答二' }])]
  const last = replayEntries(legacy, { turns: 1 })
  assert.equal(last.truncatedTurns, 1)
  assert.deepEqual(last.entries.map((entry) => entry.text), ['旧二', '答二'])
})

test('an empty log replays to nothing', () => {
  assert.deepEqual(replayEntries([], { turns: 5 }), { entries: [], truncatedTurns: 0, totalTurns: 0 })
  assert.deepEqual(replayEntries(null, { turns: 5 }).entries, [])
})

test('turns: Infinity keeps everything', () => {
  const all = replayEntries(twoTurnLog, { turns: Number.POSITIVE_INFINITY })
  assert.equal(all.truncatedTurns, 0)
  assert.equal(replayEntries(twoTurnLog, { turns: 0 }).truncatedTurns, 1) // clamped to 1
})

test('a 5000-event log replays inside the budget', () => {
  const big = []
  for (let turn = 1; turn <= 500; turn += 1) {
    big.push({ type: 'turn/start', data: { turn } })
    big.push(userMessage(`q${String(turn)}`))
    for (let step = 0; step < 4; step += 1) {
      const id = `t${String(turn)}-${String(step)}`
      big.push(toolCall(id, 'bash', '{"command":"true"}'))
      big.push(toolResult(id, 'ok'))
    }
    big.push(assistantMessage([{ type: 'text', text: `a${String(turn)}` }]))
    big.push({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  }
  const started = Date.now()
  const replay = replayEntries(big, { turns: 20 })
  const elapsed = Date.now() - started
  assert.equal(replay.totalTurns, 500)
  assert.equal(replay.truncatedTurns, 480)
  assert.equal(replay.entries.filter((entry) => entry.kind === 'tool-start').length, 80)
  assert.ok(elapsed < 250, `replay took ${String(elapsed)}ms`)
})

// ── workspace application: replay must match live ──────────────────────────
const render = (workspace) => workspace.render({ columns: 90, rows: 24 }).lines

test('replaying a log paints exactly what applying it live paints', () => {
  const live = new Workspace({ cwd: '/tmp', model: 'm' })
  for (const event of twoTurnLog) live.applyEntries(eventEntries(event))
  live.endStream()

  const replayed = new Workspace({ cwd: '/tmp', model: 'm' })
  replayed.applyReplay(replayEntries(twoTurnLog, { turns: 10 }))

  assert.deepEqual(render(replayed), render(live))
  const frame = stripAnsi(render(replayed).join('\n'))
  assert.match(frame, /bash {2}echo 1/)
  assert.match(frame, /↳ 1/)
  assert.match(frame, /第一步/)
})

test('a truncated replay says so instead of pretending nothing is missing', () => {
  const workspace = new Workspace({ cwd: '/tmp', model: 'm' })
  workspace.applyReplay(replayEntries(twoTurnLog, { turns: 1 }))
  const frame = stripAnsi(workspace.render({ columns: 90, rows: 24 }).lines.join('\n'))
  assert.match(frame, /更早的 1 轮未回放/)
})

test('replay replaces the transcript rather than appending to it', () => {
  const workspace = new Workspace({ cwd: '/tmp', model: 'm' })
  workspace.push('user', 'stale')
  workspace.applyReplay(replayEntries(twoTurnLog, { turns: 10 }))
  const texts = workspace.chat.map((entry) => entry.text)
  assert.equal(texts.filter((text) => text === 'stale').length, 0)
  assert.equal(workspace.chatCursor, workspace.chat.length - 1)
})

test('a read-only workspace shows it in the status line and offers reconnect', () => {
  const workspace = new Workspace({ cwd: '/tmp', model: 'm' })
  workspace.readOnly = { id: 'session-x', kind: 'busy' }
  const status = stripAnsi(workspace.render({ columns: 100, rows: 12 }).lines.at(-1))
  assert.match(status, /只读/)
  assert.match(workspace.hints(), /r\] 重连/)
  const calls = []
  workspace.handleKey('r', { refreshSession: () => calls.push('refresh') })
  assert.deepEqual(calls, ['refresh'])
  // The same key without a read-only session does nothing special.
  const plain = new Workspace({ cwd: '/tmp', model: 'm' })
  plain.handleKey('r', { refreshSession: () => calls.push('again') })
  assert.deepEqual(calls, ['refresh'])
})

// ── identity rules ──────────────────────────────────────────────────────────
test('a tab remembers its identity, not whatever agent happens to be live', () => {
  assert.equal(tabSessionId({ identity: 'session-a' }, 'session-b'), 'session-a')
  assert.equal(tabSessionId({}, 'session-b'), 'session-b')
  assert.equal(tabSessionId({ identity: '' }, ''), undefined)
  assert.equal(tabSessionId({}, undefined), undefined)
})

test('a successful resume sets the identity and clears read-only', () => {
  const tab = { identity: 'old', readOnly: { id: 'old', kind: 'busy' } }
  const decision = restoreOutcome(tab, { id: 'new', outcome: { mode: 'resumed' } })
  assert.equal(decision.ok, true)
  assert.equal(tab.identity, 'new')
  assert.equal(tab.readOnly, null)
})

test('a failed resume never changes the identity — this is the 1.0.x regression', () => {
  for (const kind of ['busy', 'missing', 'other']) {
    for (const allowReadOnly of [true, false]) {
      const tab = { identity: 'session-keep', readOnly: null }
      const decision = restoreOutcome(tab, { id: 'session-target', outcome: { mode: 'failed', kind }, allowReadOnly })
      assert.equal(decision.ok, false)
      assert.equal(decision.kind, kind)
      assert.equal(tab.identity, 'session-keep', `${kind}/${String(allowReadOnly)} changed the identity`)
    }
  }
})

test('read-only is only adopted when the caller allows it', () => {
  const keep = { identity: 'a', readOnly: null }
  restoreOutcome(keep, { id: 'b', outcome: { mode: 'failed', kind: 'busy' }, allowReadOnly: false })
  assert.equal(keep.readOnly, null)

  const show = { identity: 'a', readOnly: null }
  restoreOutcome(show, { id: 'b', outcome: { mode: 'failed', kind: 'busy' }, allowReadOnly: true })
  assert.deepEqual(show.readOnly, { id: 'b', kind: 'busy' })
  assert.equal(show.identity, 'a')
})

test('a first send adopts the live session; a restored tab keeps its own', () => {
  assert.equal(identityAfterSend(undefined, 'session-live'), 'session-live')
  assert.equal(identityAfterSend('', 'session-live'), 'session-live')
  assert.equal(identityAfterSend('session-keep', 'session-live'), 'session-keep')
  assert.equal(identityAfterSend(undefined, undefined), undefined)
})

// ── error classification ───────────────────────────────────────────────────
test('the host write lock is classified as busy, not as a generic failure', () => {
  const owned = Object.assign(new Error('session is owned by another process'), { name: 'SessionAlreadyOwnedError' })
  assert.equal(classifyAdoptError(owned), 'busy')
  assert.equal(classifyAdoptError(Object.assign(new Error('x'), { code: 'EBUSY' })), 'busy')
  assert.equal(classifyAdoptError(new Error('session already owned')), 'busy')
  assert.equal(classifyAdoptError(new Error('ENOENT: no such session')), 'missing')
  assert.equal(classifyAdoptError(Object.assign(new Error('x'), { code: 'ENOENT' })), 'missing')
  assert.equal(classifyAdoptError(new Error('boom')), 'other')
  assert.equal(classifyAdoptError(undefined), 'other')
})

process.stdout.write(`\nrestore suite: ${String(passed)} passed\n`)
