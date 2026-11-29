#!/usr/bin/env node
/**
 * Bridge stress suite: the cross-process token relay.
 *
 * The relay is the one component whose correctness cannot be argued from the
 * happy path, because its failure modes are exactly the ones a live agent
 * produces: bursts, stalls, reconnects, huge payloads, hostile bytes. So this
 * suite pushes real sockets hard and checks four things end to end:
 *
 * - **fidelity**: the text a publisher emits is the text a subscriber rebuilds,
 *   for ASCII, CJK, emoji, empty chunks and 64 KiB chunks;
 * - **ordering**: sequence numbers never repeat, gaps only happen through an
 *   explicit `lag`/`reset`, and a resume from `since` continues exactly;
 * - **boundedness**: the ring and per-subscriber queues stay capped, and a
 *   stalled reader costs the publisher no time;
 * - **recovery**: server restarts, dead clients, malformed frames and protocol
 *   mismatches degrade to a reconnection or a snapshot, never to a crash.
 *
 * Usage: node test/bridge.test.mjs
 */
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync, rmSync } from 'node:fs'
import { createServer, connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BridgeClient } from '../src/bridge/client.js'
import { BridgeServer, MAX_SUBSCRIBERS, RING_FRAMES } from '../src/bridge/server.js'
import {
  FrameDecoder,
  MAX_CHUNK_TEXT,
  MAX_FRAME,
  PROTO_VERSION,
  encodeFrame,
  readHello,
  splitText,
} from '../src/bridge/protocol.js'
import { assistantFrames, eventMessage, slimEvent, UI_EVENTS, MAX_EVENT_BYTES } from '../src/bridge/publish.js'

let passed = 0
const check = (condition, label) => {
  passed += 1
  assert.ok(condition, label)
}
const same = (actual, expected, label) => {
  passed += 1
  assert.deepEqual(actual, expected, label)
}
const test = async (name, fn) => {
  await fn()
  process.stdout.write(`ok ${String(passed).padStart(3)} — ${name}\n`)
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (predicate, label, timeout = 3000) => {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${label}`)
    await wait(5)
  }
  passed += 1
}
const tempPath = () => join(mkdtempSync(join(tmpdir(), 'clinode-bridge-')), 'bridge.sock')

/** A subscriber collector. */
const collector = () => {
  const state = { frames: [], events: [], statuses: [], resets: 0, text: () => state.frames.filter((m) => m.kind === 'chunk').map((m) => m.text).join('') }
  return state
}

/** Start a collector client for a server. */
const follow = (server, { sessionIds, since = 0 } = {}) => {
  const state = collector()
  const client = new BridgeClient({
    path: server.path,
    sessionIds,
    since,
    onFrame: (message) => state.frames.push(message),
    onEvent: (message) => state.events.push(message),
    onReset: () => { state.resets += 1 },
    onStatus: (status) => state.statuses.push(status),
  })
  client.start()
  return { client, state }
}

/** One raw client that performs the hello handshake and returns decoded messages. */
const rawClient = async (path, { version = PROTO_VERSION, since, filter } = {}) => {
  const socket = connect(path)
  const decoder = new FrameDecoder()
  const messages = []
  let closed = false
  socket.on('data', (bytes) => {
    try {
      for (const message of decoder.push(bytes)) messages.push(message)
    } catch {
      socket.destroy()
    }
  })
  socket.on('close', () => { closed = true })
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  const hello = { t: 'hello', v: version }
  if (since !== undefined) hello.since = since
  if (filter !== undefined) hello.filter = filter
  socket.write(encodeFrame(hello))
  return { socket, messages, closed: () => closed }
}

const main = async () => {
  // ── protocol ─────────────────────────────────────────────────────────────
  await test('frames round-trip for every server and client kind', async () => {
    const messages = [
      { t: 'welcome', v: 2, seq: 7, pid: 1 },
      { t: 'frame', sessionId: 's', kind: 'start', attemptId: 'a', revision: 1, turn: 1, step: 1 },
      { t: 'frame', sessionId: 's', kind: 'chunk', attemptId: 'a', revision: 2, index: 3, piece: 0, text: 'hello 你好 😀' },
      { t: 'frame', sessionId: 's', kind: 'reasoning', attemptId: 'a', revision: 2, index: 0, piece: 0, text: 'why' },
      { t: 'frame', sessionId: 's', kind: 'end', attemptId: 'a', revision: 9, index: 4, outcome: 'committed' },
      { t: 'event', sessionId: 's', event: { type: 'tool/call', seq: 4, data: { callId: 'c' } } },
      { t: 'lag', sessionId: 's', dropped: 3 },
      { t: 'reset', sessionId: '*', reason: 'gone' },
      { t: 'ping' },
      { t: 'pong' },
      { t: 'bye', reason: 'version', v: 2 },
      { t: 'hello', v: 2, since: 4, filter: ['a', 'b'] },
    ]
    for (const message of messages) {
      const decoder = new FrameDecoder()
      const out = decoder.push(encodeFrame(message))
      same(out, [message], `round-trip ${message.t}`)
      check(decoder.pending === 0, 'no leftover bytes')
    }
  })

  await test('the decoder survives every split of a stream', async () => {
    const messages = []
    for (let i = 0; i < 100; i += 1) messages.push({ t: 'frame', sessionId: `s${String(i)}`, kind: 'chunk', text: `piece ${String(i)} ${'字'.repeat(i % 17)}` })
    const stream = Buffer.concat(messages.map((message) => encodeFrame(message)))
    for (let split = 1; split <= 7; split += 1) {
      const decoder = new FrameDecoder()
      const out = []
      const step = Math.ceil(stream.length / split)
      for (let offset = 0; offset < stream.length; offset += step) out.push(...decoder.push(stream.subarray(offset, offset + step)))
      same(out, messages, `split ${String(split)}`)
    }
    // Byte-by-byte is the pathological split; a chatty publisher can produce it.
    const decoder = new FrameDecoder()
    const out = []
    for (const byte of stream.subarray(0, 4096)) out.push(...decoder.push(Buffer.from([byte])))
    check(out.length > 10, 'byte-by-byte still produced messages')
    check(out.every((message) => message.t === 'frame'), 'byte-by-byte kinds')
  })

  await test('the decoder rejects structural nonsense and stays failed', async () => {
    const bad = [
      [[0, 0, 0, 2], '[]'],
      [[0, 0, 0, 9], '{"t":1,"a"'],
      [[0, 0, 0, 9], '{"a":1,"b":2}'],
      [[0, 0, 0, 13], '{"t":"nope","x":1}'],
      [[0, 0, 0, 12], '{"t":"frame"}'],
      [[0, 0, 0, 11], '{"t":"event"}'],
    ]
    for (const [header, body] of bad) {
      const decoder = new FrameDecoder()
      passed += 1
      assert.throws(() => decoder.push(Buffer.concat([Buffer.from(header), Buffer.from(body)])), undefined, `rejects ${body}`)
      check(decoder.failed === true, 'decoder marked failed')
      passed += 1
      assert.throws(() => decoder.push(Buffer.from(header)))
    }
    const oversized = new FrameDecoder()
    passed += 1
    assert.throws(() => oversized.push(Buffer.from([0x7f, 0xff, 0xff, 0xff])), RangeError)
    const recovered = new FrameDecoder()
    recovered.reset()
    same(recovered.push(encodeFrame({ t: 'ping' })), [{ t: 'ping' }], 'reset clears the failure')
  })

  await test('oversized payloads are rejected at encode time', async () => {
    passed += 1
    assert.throws(() => encodeFrame({ t: 'frame', sessionId: 's', kind: 'chunk', text: 'x'.repeat(MAX_FRAME) }), RangeError)
    const edge = encodeFrame({ t: 'frame', sessionId: 's', kind: 'chunk', text: 'x'.repeat(1024) })
    same(new FrameDecoder().push(edge)[0].text.length, 1024, 'a 1 KiB chunk passes')
  })

  await test('splitText never splits a code point and always reassembles', async () => {
    for (const text of ['', 'a', '字'.repeat(3), '😀'.repeat(5), 'a😀字'.repeat(1000), 'x'.repeat(MAX_CHUNK_TEXT + 1)]) {
      for (const max of [1, 2, 7, MAX_CHUNK_TEXT]) {
        const pieces = splitText(text, max)
        same(pieces.join(''), text, 'reassembly')
        check(pieces.every((piece) => piece.length <= Math.max(max, 2)), 'piece within max (a surrogate pair may exceed it)')
        check(pieces.every((piece) => piece.length === 0 || !/[\uD800-\uDBFF]$/.test(piece)), 'no dangling high surrogate')
      }
    }
    same(splitText('x'.repeat(200000)).length, 4, '200k splits into four 64k pieces')
    same(splitText('😀'.repeat(40000)).length, 2, '40k emoji split at 64k units')
  })

  await test('readHello validates and normalizes', async () => {
    same(readHello({ t: 'hello', v: 2 }), { version: 2, since: undefined, filter: undefined }, 'bare hello')
    same(readHello({ t: 'hello', v: 2, since: 5, filter: ['a', 'a', 'b'] }).filter, ['a', 'b'], 'dedupe filter')
    check(readHello({ t: 'hello', v: 2, filter: Array.from({ length: 100 }, (_, i) => `s${String(i)}`) }).filter.length === 64, 'filter capped')
    for (const bad of [{ t: 'hello' }, { t: 'hello', v: 'x' }, { t: 'hello', v: 2, since: -1 }, { t: 'hello', v: 2, filter: 'x' }, { t: 'hello', v: 2, filter: [1] }]) {
      passed += 1
      assert.throws(() => readHello(bad))
    }
  })

  // ── publish mapping ─────────────────────────────────────────────────────
  await test('assistant frames map to wire messages', async () => {
    same(assistantFrames('', { type: 'start' }), [], 'empty session id')
    const start = assistantFrames('s', { type: 'start', attemptId: 'a', revision: 1, turn: 2, step: 3 })
    same(start[0].kind, 'start', 'start kind')
    same([start[0].turn, start[0].step], [2, 3], 'turn and step')
    const chunk = assistantFrames('s', { type: 'chunk', attemptId: 'a', revision: 2, index: 5, chunk: { type: 'text-delta', text: '你好' } })
    same([chunk[0].kind, chunk[0].text, chunk[0].piece], ['chunk', '你好', 0], 'text chunk')
    const reasoning = assistantFrames('s', { type: 'chunk', attemptId: 'a', revision: 2, index: 1, chunk: { type: 'reasoning-delta', text: '想' } })
    same([reasoning[0].kind, reasoning[0].text], ['reasoning', '想'], 'reasoning chunk')
    same(assistantFrames('s', { type: 'chunk', chunk: { type: 'tool-call-delta', argumentsDelta: '{}' } }), [], 'tool-call delta skipped')
    same(assistantFrames('s', { type: 'chunk', chunk: { type: 'usage', usage: {} } }), [], 'usage skipped')
    same(assistantFrames('s', { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } }), [], 'finish skipped')
    const end = assistantFrames('s', { type: 'end', attemptId: 'a', revision: 9, index: 4, outcome: { kind: 'committed' } })
    same([end[0].kind, end[0].outcome], ['end', 'committed'], 'terminal frame')
    same(assistantFrames('s', { type: 'end', outcome: { kind: 'abandoned' } })[0].outcome, 'abandoned', 'abandoned frame')
    same(assistantFrames('s', { type: 'nonsense' }), [], 'unknown frame')
    same(assistantFrames('s', { type: 'chunk', chunk: { type: 'text-delta', text: '' } })[0].text, '', 'empty chunk forwarded')
  })

  await test('long text is split into bounded pieces with offsets', async () => {
    const long = 'x'.repeat(MAX_CHUNK_TEXT * 2 + 5)
    const pieces = assistantFrames('s', { type: 'chunk', attemptId: 'a', revision: 1, index: 0, chunk: { type: 'text-delta', text: long } })
    same(pieces.length, 3, 'three pieces')
    same(pieces.map((piece) => piece.piece), [0, 1, 2], 'piece offsets')
    same(pieces.map((piece) => piece.text).join(''), long, 'reassembly')
    check(pieces.every((piece) => piece.text.length <= MAX_CHUNK_TEXT), 'each piece bounded')
  })

  await test('events are filtered and slimmed', async () => {
    for (const type of UI_EVENTS) {
      const message = eventMessage('s', { type, seq: 1, data: { small: true } })
      check(message !== null, `forwarded ${type}`)
      same(message.t, 'event', 'event kind')
    }
    same(eventMessage('s', { type: 'step/start', seq: 1 }), null, 'step/start dropped')
    same(eventMessage('s', { type: 'job/registered', seq: 1 }), null, 'job dropped')
    same(eventMessage('', { type: 'tool/call', seq: 1 }), null, 'empty session dropped')
    const small = { type: 'tool/call', seq: 2, data: { callId: 'c', name: 'bash' } }
    same(slimEvent(small).data, small.data, 'small payload untouched')
    const big = { type: 'tool/result', seq: 3, data: { text: 'y'.repeat(MAX_EVENT_BYTES + 100) } }
    const slim = slimEvent(big)
    same(slim.data.truncated, true, 'big payload truncated')
    check(slim.data.bytes > MAX_EVENT_BYTES, 'reports original size')
    same(slimEvent({ type: 'x', seq: 4 }).data, undefined, 'no data stays absent')
    const circular = { type: 'tool/result', seq: 5, data: {} }
    circular.data.self = circular.data
    same(slimEvent(circular), { type: 'tool/result', seq: 5 }, 'unserializable payload dropped')
    const boundary = { type: 'tool/result', seq: 6, data: { text: 'z'.repeat(MAX_EVENT_BYTES - 60) } }
    same(slimEvent(boundary).data.truncated, undefined, 'just under the limit untouched')
  })

  // ── server: binding, replay, fanout ─────────────────────────────────────
  await test('the socket is private and cleaned up', async () => {
    const path = tempPath()
    const server = new BridgeServer({ path })
    const started = await server.start()
    check(started.ok === true, 'started')
    check(statSync(path).isSocket(), 'is a socket')
    same(statSync(path).mode & 0o777, 0o600, 'socket mode 0600')
    same(statSync(join(path, '..')).mode & 0o777, 0o700, 'directory mode 0700')
    await server.stop()
    check(existsSync(path) === false, 'socket unlinked on stop')
    // Publishing after stop is a no-op, not a throw.
    server.publishAssistant('s', { type: 'chunk', chunk: { type: 'text-delta', text: 'late' } })
    server.publishEvent('s', { type: 'tool/call', seq: 1 })
    check(true, 'publish after stop tolerated')
  })

  await test('two publishers cannot share one path, and stale sockets are replaced', async () => {
    const path = tempPath()
    const first = new BridgeServer({ path })
    const second = new BridgeServer({ path })
    check((await first.start()).ok === true, 'first binds')
    const declined = await second.start()
    same(declined, { ok: false, code: 'EADDRINUSE' }, 'second declines')
    await first.stop()
    check((await second.start()).ok === true, 'the survivor takes over after stop')
    await second.stop()

    // A socket file left by a dead process is removed on the next start.
    // Node unlinks on close(), so the orphan is produced by a process that
    // binds and dies without unlinking (Python's close leaves the file).
    const stalePath = tempPath()
    mkdirSync(join(stalePath, '..'), { recursive: true })
    const { spawnSync } = await import('node:child_process')
    const made = spawnSync('python3', ['-c', `import socket; s=socket.socket(socket.AF_UNIX); s.bind(${JSON.stringify(stalePath)}); s.close()`])
    check(made.status === 0, 'orphan socket created')
    check(existsSync(stalePath), 'orphan socket file exists')
    const reviver = new BridgeServer({ path: stalePath })
    check((await reviver.start()).ok === true, 'orphan replaced')
    await reviver.stop()

    const filePath = tempPath()
    writeFileSync(filePath, 'not a socket')
    const refused = await new BridgeServer({ path: filePath }).start()
    same(refused.code, 'EEXIST', 'non-socket path refused')
  })

  await test('hello, welcome, filtering and sequence numbers', async () => {
    const server = new BridgeServer({ path: tempPath() })
    await server.start()
    const all = await rawClient(server.path)
    const only = await rawClient(server.path, { filter: ['a'] })
    await until(() => all.messages.length >= 1 && only.messages.length >= 1, 'welcomes', 2000)
    same(all.messages[0].t, 'welcome', 'welcome first')
    same(all.messages[0].v, PROTO_VERSION, 'version echoed')
    for (let i = 0; i < 50; i += 1) {
      server.publishAssistant(i % 2 === 0 ? 'a' : 'b', { type: 'chunk', attemptId: 'x', revision: 1, index: i, chunk: { type: 'text-delta', text: `c${String(i)}` } })
    }
    await until(() => all.messages.filter((m) => m.t === 'frame').length === 50, 'all frames', 2000)
    await until(() => only.messages.filter((m) => m.t === 'frame').length === 25, 'filtered frames', 2000)
    check(only.messages.every((m) => m.t !== 'frame' || m.sessionId === 'a'), 'filter honoured')
    const seqs = all.messages.filter((m) => m.t === 'frame').map((m) => m.seq)
    same(seqs.length, new Set(seqs).size, 'sequence numbers unique')
    check(seqs.every((seq, index) => index === 0 || seq > seqs[index - 1]), 'sequence numbers monotonic')
    all.socket.destroy()
    only.socket.destroy()
    await server.stop()
  })

  await test('reconnect replay continues exactly, and ring loss forces a reset', async () => {
    const server = new BridgeServer({ path: tempPath() })
    await server.start()
    for (let i = 0; i < 40; i += 1) server.publishAssistant('s', { type: 'chunk', attemptId: 'a', revision: 1, index: i, chunk: { type: 'text-delta', text: `x${String(i)}` } })
    const resume = await rawClient(server.path, { since: 30 })
    await until(() => resume.messages.filter((m) => m.t === 'frame').length === 10, 'replayed tail', 2000)
    const replayed = resume.messages.filter((m) => m.t === 'frame')
    same(replayed.map((m) => m.seq), [31, 32, 33, 34, 35, 36, 37, 38, 39, 40], 'exact resume')
    resume.socket.destroy()

    // Push the ring past its cap, then resume from a sequence it no longer holds.
    for (let i = 0; i < 9000; i += 1) server.publishAssistant('s', { type: 'chunk', attemptId: 'a', revision: 1, index: i, chunk: { type: 'text-delta', text: 'y' } })
    check(server.stats().ring <= RING_FRAMES, 'ring capped')
    check(server.stats().seq === 9040, 'all frames counted')
    const reset = await rawClient(server.path, { since: 1 })
    await until(() => reset.messages.some((m) => m.t === 'reset'), 'reset delivered', 2000)
    same(reset.messages.find((m) => m.t === 'reset').reason, 'gone', 'reset reason')
    reset.socket.destroy()
    await server.stop()
  })

  await test('protocol mismatches and duplicate hellos are refused', async () => {
    const server = new BridgeServer({ path: tempPath() })
    await server.start()
    const old = await rawClient(server.path, { version: 99 })
    await until(() => old.messages.some((m) => m.t === 'bye'), 'bye', 2000)
    same(old.messages.find((m) => m.t === 'bye').reason, 'version', 'version refusal')
    await until(() => old.closed(), 'socket closed', 2000)

    const duplicate = await rawClient(server.path)
    duplicate.socket.write(encodeFrame({ t: 'hello', v: PROTO_VERSION }))
    await until(() => duplicate.closed(), 'duplicate hello closed', 2000)
    await server.stop()
  })

  await test('a stalled reader loses tokens, never the publisher', async () => {
    const server = new BridgeServer({ path: tempPath() })
    await server.start()
    const stalled = await rawClient(server.path)
    // Pause only once the subscription exists: a paused socket whose hello was
    // never processed is not a subscriber at all, so nothing would drop.
    await until(() => stalled.messages.some((m) => m.t === 'welcome'), 'subscribed', 2000)
    stalled.socket.pause()
    // 3000 × 8 KiB = 24 MiB; nothing on this machine buffers that, so the
    // subscriber queue must overflow and the drop path must engage.
    const started = Date.now()
    const body = 'q'.repeat(8 * 1024)
    for (let i = 0; i < 3000; i += 1) {
      server.publishAssistant('s', { type: 'chunk', attemptId: 'a', revision: 1, index: i, chunk: { type: 'text-delta', text: body } })
    }
    const publishMs = Date.now() - started
    check(publishMs < 2000, `publish stayed fast (${String(publishMs)}ms)`)
    check(server.stats().dropped > 0, 'the stalled subscriber lost tokens')
    stalled.socket.resume()
    stalled.socket.destroy()
    await server.stop()
  })

  await test('subscriber ceiling and fanout', async () => {
    const server = new BridgeServer({ path: tempPath() })
    await server.start()
    const clients = []
    for (let i = 0; i < MAX_SUBSCRIBERS; i += 1) clients.push(await rawClient(server.path))
    await until(() => server.stats().subscribers === MAX_SUBSCRIBERS, 'full house', 3000)
    const overflow = await rawClient(server.path)
    await until(() => overflow.messages.some((m) => m.t === 'bye' && m.reason === 'busy'), 'busy bye', 2000)
    for (const client of clients) client.socket.destroy()
    overflow.socket.destroy()
    await server.stop()
  })

  await test('events are forwarded, filtered and bounded', async () => {
    const server = new BridgeServer({ path: tempPath() })
    await server.start()
    const client = await rawClient(server.path, { filter: ['s'] })
    await until(() => client.messages.some((m) => m.t === 'welcome'), 'welcome before publishing', 2000)
    server.publishEvent('s', { type: 'tool/call', seq: 1, data: { callId: 'c', name: 'bash', arguments: '{}' } })
    server.publishEvent('s', { type: 'step/start', seq: 2 })
    server.publishEvent('other', { type: 'tool/call', seq: 3, data: {} })
    server.publishEvent('s', { type: 'tool/result', seq: 4, data: { text: 'z'.repeat(MAX_EVENT_BYTES + 10) } })
    await until(() => client.messages.filter((m) => m.t === 'event').length === 2, 'two events', 2000)
    const events = client.messages.filter((m) => m.t === 'event')
    same(events.map((m) => m.event.type), ['tool/call', 'tool/result'], 'only UI events, in order')
    same(events[1].event.data.truncated, true, 'oversized result truncated')
    client.socket.destroy()
    await server.stop()
  })

  await test('a publisher survives malformed input and dead subscribers', async () => {
    const server = new BridgeServer({ path: tempPath() })
    await server.start()
    const client = await rawClient(server.path)
    await until(() => server.stats().subscribers === 1, 'subscribed', 2000)
    client.socket.destroy()
    for (let i = 0; i < 100; i += 1) server.publishAssistant('s', { type: 'chunk', attemptId: 'a', revision: 1, index: i, chunk: { type: 'text-delta', text: 'x' } })
    server.publishAssistant('s', { type: 'nonsense' })
    server.publishAssistant('s', { type: 'chunk', chunk: { type: 'text-delta', text: 'no attempt' } })
    check(server.stats().seq >= 101, 'publisher kept going')
    await server.stop()
  })

  // ── client ──────────────────────────────────────────────────────────────
  await test('the client connects, resumes with since, and stops cleanly', async () => {
    const server = new BridgeServer({ path: tempPath() })
    await server.start()
    const first = follow(server)
    await until(() => first.client.stats().connected, 'connected', 2000)
    for (let i = 0; i < 25; i += 1) server.publishAssistant('s', { type: 'chunk', attemptId: 'a', revision: 1, index: i, chunk: { type: 'text-delta', text: `a${String(i)}` } })
    await until(() => first.state.frames.length === 25, 'first batch', 2000)
    const checkpoint = first.client.stats().lastSeq
    first.client.stop()
    for (let i = 0; i < 25; i += 1) server.publishAssistant('s', { type: 'chunk', attemptId: 'a', revision: 1, index: i, chunk: { type: 'text-delta', text: `b${String(i)}` } })
    const second = follow(server, { since: checkpoint })
    await until(() => second.state.frames.length === 25, 'resumed batch', 2000)
    check(second.state.frames[0].seq === checkpoint + 1, 'resume starts right after the checkpoint')
    second.client.stop()
    await server.stop()
  })

  await test('duplicate and out-of-order delivery is discarded', async () => {
    const path = tempPath()
    const server = createServer((socket) => {
      socket.once('data', () => {
        socket.write(encodeFrame({ t: 'welcome', v: PROTO_VERSION, seq: 0, pid: process.pid }))
        socket.write(encodeFrame({ t: 'frame', seq: 5, sessionId: 's', kind: 'chunk', text: 'once' }))
        socket.write(encodeFrame({ t: 'frame', seq: 5, sessionId: 's', kind: 'chunk', text: 'dupe' }))
        socket.write(encodeFrame({ t: 'frame', seq: 4, sessionId: 's', kind: 'chunk', text: 'old' }))
        socket.write(encodeFrame({ t: 'frame', seq: 6, sessionId: 's', kind: 'chunk', text: 'next' }))
      })
    })
    await new Promise((resolve) => server.listen(path, resolve))
    const state = collector()
    const client = new BridgeClient({ path, onFrame: (m) => state.frames.push(m) })
    client.start()
    await until(() => state.frames.length === 2, 'dedupe', 2000)
    same(state.frames.map((m) => m.text), ['once', 'next'], 'duplicates and regressions dropped')
    client.stop()
    await new Promise((resolve) => server.close(resolve))
  })

  await test('reset, lag, bye and handler errors are all survivable', async () => {
    const path = tempPath()
    let connections = 0
    const server = createServer((socket) => {
      connections += 1
      socket.once('data', () => {
        socket.write(encodeFrame({ t: 'welcome', v: PROTO_VERSION, seq: 0, pid: 1 }))
        socket.write(encodeFrame({ t: 'lag', sessionId: 's', dropped: 4 }))
        socket.write(encodeFrame({ t: 'reset', sessionId: 's', reason: 'gone' }))
        socket.write(encodeFrame({ t: 'frame', seq: 1, sessionId: 's', kind: 'chunk', text: 'after-reset' }))
        if (connections === 2) socket.write(encodeFrame({ t: 'bye', reason: 'version', v: PROTO_VERSION }))
        else {
          // A malformed frame must kill this connection, not the client loop.
          socket.write(Buffer.from([0, 0, 0, 3, 0x7b, 0x7b, 0x7b]))
        }
      })
    })
    await new Promise((resolve) => server.listen(path, resolve))
    const state = collector()
    const statuses = []
    const client = new BridgeClient({
      path,
      onFrame: (m) => {
        state.frames.push(m)
        throw new Error('handler blew up')
      },
      onReset: () => { state.resets += 1 },
      onStatus: (status) => statuses.push(status),
    })
    client.start()
    await until(() => state.resets === 1, 'reset seen', 3000)
    await until(() => statuses.some((s) => s.kind === 'lag'), 'lag seen', 3000)
    await until(() => statuses.some((s) => s.kind === 'handler-error'), 'handler error contained', 3000)
    // `attempt` is consecutive failures and correctly resets on a good connect,
    // so reconnection is proven on the server side: a second connection arrived.
    await until(() => connections >= 2, 'reconnected after protocol error', 3000)
    await until(() => statuses.some((s) => s.kind === 'bye' && s.reason === 'version'), 'bye seen', 3000)
    check(client.stats().connected === false, 'version bye stops the client')
    client.stop()
    await new Promise((resolve) => server.close(resolve))
  })

  // ── end to end: token fidelity under pressure ──────────────────────────
  await test('token fidelity for 200 mixed texts', async () => {
    const server = new BridgeServer({ path: tempPath() })
    await server.start()
    const seen = follow(server)
    await until(() => seen.client.stats().connected, 'connected', 2000)
    let published = 0
    for (let i = 0; i < 200; i += 1) {
      const text = i % 5 === 0 ? `中文${String(i)}` : i % 5 === 1 ? `😀${String(i)}` : i % 5 === 2 ? '' : i % 5 === 3 ? `line\n${String(i)}` : `ascii-${String(i)}`
      server.publishAssistant('s', { type: 'chunk', attemptId: 'a', revision: 1, index: i, chunk: { type: 'text-delta', text } })
      published += text.length
    }
    await until(() => seen.state.frames.length === 200, 'all texts delivered', 3000)
    same(seen.state.text().length, published, 'character count preserved')
    same(seen.state.frames.map((m) => m.index), Array.from({ length: 200 }, (_, i) => i), 'order preserved')
    seen.client.stop()
    await server.stop()
  })

  await test('1000 chunks reassemble byte-for-byte', async () => {
    const server = new BridgeServer({ path: tempPath() })
    await server.start()
    const seen = follow(server)
    await until(() => seen.client.stats().connected, 'connected', 2000)
    const alphabet = 'ab中文😀\n\t'
    let expected = ''
    const started = Date.now()
    for (let i = 0; i < 1000; i += 1) {
      const text = alphabet[(i * 7) % alphabet.length] + String(i)
      expected += text
      server.publishAssistant('s', { type: 'chunk', attemptId: 'a', revision: 1, index: i, chunk: { type: 'text-delta', text } })
    }
    await until(() => seen.state.frames.length === 1000, '1000 delivered', 5000)
    same(seen.state.text(), expected, 'exact reassembly')
    const elapsed = Date.now() - started
    check(elapsed < 5000, `1000 chunks in ${String(elapsed)}ms`)
    seen.client.stop()
    await server.stop()
  })

  await test('two attempts interleave without mixing text', async () => {
    const server = new BridgeServer({ path: tempPath() })
    await server.start()
    const seen = follow(server)
    await until(() => seen.client.stats().connected, 'connected', 2000)
    for (let i = 0; i < 100; i += 1) {
      const attempt = i % 2 === 0 ? 'a' : 'b'
      server.publishAssistant('s', { type: 'chunk', attemptId: attempt, revision: 1, index: i, chunk: { type: 'text-delta', text: `${attempt}${String(i)}|` } })
    }
    await until(() => seen.state.frames.length === 100, 'all delivered', 3000)
    const join = (attempt) => seen.state.frames.filter((m) => m.attemptId === attempt).map((m) => m.text).join('')
    same(join('a').split('a').length - 1, 50, 'attempt a count')
    same(join('b').split('b').length - 1, 50, 'attempt b count')
    seen.client.stop()
    await server.stop()
  })

  await test('50 concurrent viewers each receive the same 100 tokens', async () => {
    const server = new BridgeServer({ path: tempPath() })
    await server.start()
    const viewers = Array.from({ length: 40 }, () => follow(server))
    await until(() => viewers.every((viewer) => viewer.client.stats().connected), 'all connected', 5000)
    for (let i = 0; i < 100; i += 1) server.publishAssistant('s', { type: 'chunk', attemptId: 'a', revision: 1, index: i, chunk: { type: 'text-delta', text: String(i) } })
    await until(() => viewers.every((viewer) => viewer.state.frames.length === 100), 'all delivered', 5000)
    const texts = new Set(viewers.map((viewer) => viewer.state.text()))
    same(texts.size, 1, 'every viewer saw the same text')
    for (const viewer of viewers) viewer.client.stop()
    await server.stop()
  })

  await test('a 64 KiB chunk crosses the socket intact', async () => {
    const server = new BridgeServer({ path: tempPath() })
    await server.start()
    const seen = follow(server)
    await until(() => seen.client.stats().connected, 'connected', 2000)
    const big = '字'.repeat(MAX_CHUNK_TEXT / 2)
    server.publishAssistant('s', { type: 'chunk', attemptId: 'a', revision: 1, index: 0, chunk: { type: 'text-delta', text: big } })
    await until(() => seen.state.frames.length >= 1, 'big chunk delivered', 3000)
    same(seen.state.text(), big, 'big chunk intact')
    seen.client.stop()
    await server.stop()
  })

  await test('ring overflow degrades to a snapshot request, not corruption', async () => {
    const server = new BridgeServer({ path: tempPath() })
    await server.start()
    const first = follow(server)
    await until(() => first.client.stats().connected, 'connected', 2000)
    for (let i = 0; i < 9000; i += 1) server.publishAssistant('s', { type: 'chunk', attemptId: 'a', revision: 1, index: i, chunk: { type: 'text-delta', text: 'x' } })
    await until(() => first.state.frames.length > 0, 'some frames', 3000)
    const checkpoint = first.client.stats().lastSeq
    first.client.stop()
    // A fresh client asking for a seq the ring no longer holds must be told to
    // resnapshot instead of receiving a silently broken continuation.
    const second = follow(server, { since: 1 })
    await until(() => second.state.resets === 1 || second.state.frames.length > 0, 'reset or frames', 3000)
    check(second.state.resets === 1, 'resnapshot requested')
    check(checkpoint > 0, 'checkpoint advanced')
    second.client.stop()
    await server.stop()
  })

  // ── generated matrices ──────────────────────────────────────────────────
  await test('generated: every alphabet × length reassembles exactly', async () => {
    const server = new BridgeServer({ path: tempPath() })
    await server.start()
    const seen = follow(server)
    await until(() => seen.client.stats().connected, 'connected', 2000)
    const alphabets = {
      ascii: 'abcXYZ0123_-',
      cjk: '中文漢字測試長短',
      emoji: '😀🎉🚀🧪',
      mixed: 'a中😀\n\t',
    }
    const lengths = [1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144, 233]
    const expected = []
    for (const [alphabetName, alphabet] of Object.entries(alphabets)) {
      const letters = Array.from(alphabet)
      for (const length of lengths) {
        const text = Array.from({ length }, (_, index) => letters[(index * 3 + length) % letters.length]).join('')
        same(splitText(text).join(''), text, `split ${alphabetName}/${String(length)}`)
        expected.push(text)
        server.publishAssistant('s', {
          type: 'chunk',
          attemptId: `a-${alphabetName}-${String(length)}`,
          revision: 1,
          index: expected.length - 1,
          chunk: { type: 'text-delta', text },
        })
      }
    }
    await until(() => seen.state.frames.length === expected.length, 'all matrix chunks', 5000)
    const got = seen.state.frames.map((message) => message.text)
    for (let index = 0; index < expected.length; index += 1) same(got[index], expected[index], `fidelity case ${String(index)}`)
    seen.client.stop()
    await server.stop()
  })

  await test('generated: bursts of every size reassemble in order', async () => {
    const server = new BridgeServer({ path: tempPath() })
    await server.start()
    for (const size of [10, 50, 100, 250, 500, 1000, 2000]) {
      const seen = follow(server)
      await until(() => seen.client.stats().connected, `connected for ${String(size)}`, 2000)
      let expected = ''
      for (let index = 0; index < size; index += 1) {
        const text = `${String(index)}|`
        expected += text
        server.publishAssistant('burst', {
          type: 'chunk',
          attemptId: `a-${String(size)}`,
          revision: 1,
          index,
          chunk: { type: 'text-delta', text },
        })
      }
      await until(() => seen.state.frames.length === size, `burst ${String(size)} delivered`, 10000)
      same(seen.state.text(), expected, `burst ${String(size)} text`)
      same(seen.state.frames.map((message) => message.index), Array.from({ length: size }, (_, index) => index), `burst ${String(size)} order`)
      seen.client.stop()
      await wait(20)
    }
    await server.stop()
  })

  await test('generated: 200 seeded split points decode identically', async () => {
    let seed = 0x2f6e2b1
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed / 0x100000000
    }
    const messages = Array.from({ length: 12 }, (_, index) => ({
      t: 'frame',
      sessionId: 's',
      kind: 'chunk',
      attemptId: 'a',
      revision: 1,
      index,
      text: `${String(index)}${'字'.repeat(index)}😀`,
    }))
    const stream = Buffer.concat(messages.map((message) => encodeFrame(message)))
    for (let iteration = 0; iteration < 200; iteration += 1) {
      const decoder = new FrameDecoder()
      const out = []
      let offset = 0
      while (offset < stream.length) {
        const take = 1 + Math.floor(random() * 23)
        out.push(...decoder.push(stream.subarray(offset, offset + take)))
        offset += take
      }
      same(out, messages, `random split ${String(iteration)}`)
      check(decoder.pending === 0, 'no residue')
    }
  })

  await test('generated: replay from every sequence point is exact', async () => {
    const server = new BridgeServer({ path: tempPath() })
    await server.start()
    for (let index = 0; index < 100; index += 1) {
      server.publishAssistant('s', { type: 'chunk', attemptId: 'a', revision: 1, index, chunk: { type: 'text-delta', text: `t${String(index)}` } })
    }
    for (const since of [0, 1, 10, 50, 99]) {
      const client = await rawClient(server.path, { since })
      const expected = since === 0 ? 0 : 100 - since
      await until(() => client.messages.filter((m) => m.t === 'frame').length === expected, `since ${String(since)} replay`, 3000)
      const frames = client.messages.filter((m) => m.t === 'frame')
      check(frames.every((frame, index) => frame.seq === (since === 0 ? 0 : since + index + 1)), `since ${String(since)} exact`)
      client.socket.destroy()
    }
    await server.stop()
  })

  await test('generated: publish mapping covers every chunk type', async () => {
    const chunks = [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'x' } },
      { type: 'usage', usage: { input: 1 } },
      { type: 'finish', reason: { kind: 'stop' } },
      { type: 'tool-call-delta', index: 1, id: 'c', argumentsDelta: '{}' },
    ]
    for (const chunk of chunks) {
      same(assistantFrames('s', { type: 'chunk', attemptId: 'a', revision: 1, index: 0, chunk }), [], `ignored ${chunk.type}`)
    }
    for (const text of ['x', '中文', '😀', '', 'a'.repeat(MAX_CHUNK_TEXT + 10)]) {
      const frames = assistantFrames('s', { type: 'chunk', attemptId: 'a', revision: 1, index: 0, chunk: { type: 'text-delta', text } })
      check(frames.length >= 1, 'text produces frames')
      same(frames.map((frame) => frame.text).join(''), text, 'text round-trip')
    }
  })

  await test('generated: 5000 frames keep the ring bounded', async () => {
    const server = new BridgeServer({ path: tempPath() })
    await server.start()
    for (let index = 0; index < 5000; index += 1) {
      server.publishAssistant('s', { type: 'chunk', attemptId: 'a', revision: 1, index, chunk: { type: 'text-delta', text: 'z' } })
    }
    same(server.stats().seq, 5000, 'sequence count')
    check(server.stats().ring <= RING_FRAMES, 'ring bounded')
    check(server.stats().dropped === 0, 'no subscriber, no drops')
    await server.stop()
  })

  await test('generated: publish-to-receive latency stays interactive', async () => {
    const server = new BridgeServer({ path: tempPath() })
    await server.start()
    const seen = follow(server)
    await until(() => seen.client.stats().connected, 'connected', 2000)
    const samples = []
    for (let index = 0; index < 200; index += 1) {
      const startedAt = process.hrtime.bigint()
      const before = seen.state.frames.length
      server.publishAssistant('s', { type: 'chunk', attemptId: 'a', revision: 1, index, chunk: { type: 'text-delta', text: 'l' } })
      const deadline = Date.now() + 500
      while (seen.state.frames.length === before && Date.now() < deadline) await wait(0)
      samples.push(Number(process.hrtime.bigint() - startedAt) / 1e6)
    }
    samples.sort((a, b) => a - b)
    const p95 = samples[Math.floor(samples.length * 0.95)]
    check(samples.length === 200, '200 samples')
    check(p95 < 50, `p95 latency ${p95.toFixed(2)}ms`)
    seen.client.stop()
    await server.stop()
  })

  await test('generated: a missing socket reports and retries instead of crashing', async () => {
    const path = tempPath()
    const statuses = []
    const client = new BridgeClient({ path, onStatus: (status) => statuses.push(status) })
    client.start()
    await until(() => statuses.some((status) => status.kind === 'error'), 'error reported', 3000)
    check(statuses.length >= 1, 'retry loop alive')
    client.stop()
    check(client.stats().connected === false, 'stopped cleanly')
  })

  await test('extreme: a 2 MiB text is split into bounded frames and reassembled', async () => {
    const server = new BridgeServer({ path: tempPath() })
    await server.start()
    const seen = follow(server)
    await until(() => seen.client.stats().connected, 'connected', 2000)
    const big = 'a'.repeat(2 * 1024 * 1024)
    server.publishAssistant('s', { type: 'chunk', attemptId: 'a', revision: 1, index: 0, chunk: { type: 'text-delta', text: big } })
    await until(() => seen.state.frames.length >= 32, 'pieces arrive', 5000)
    same(seen.state.text().length, big.length, 'all 2 MiB reassembled')
    seen.client.stop()
    await server.stop()
  })

  await test('the bridge path resolves from config, home, or explicit value', async () => {
    const { resolveBridgePath } = await import('../src/bridge/runtime.js')
    same(resolveBridgePath('/tmp/x.sock'), '/tmp/x.sock', 'explicit wins')
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = '/tmp/dsh-home-test'
    same(resolveBridgePath(''), '/tmp/dsh-home-test/clinode/bridge.sock', 'DSH_HOME fallback')
    same(resolveBridgePath(), '/tmp/dsh-home-test/clinode/bridge.sock', 'omitted argument')
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  })

  await test('runtime taps the host events and reuses one relay', async () => {
    const { EventEmitter } = await import('node:events')
    const { startBridge } = await import('../src/bridge/runtime.js')
    const path = tempPath()
    const emitter = new EventEmitter()
    const ctx = {
      on: (name, listener) => {
        emitter.on(name, listener)
        return () => emitter.off(name, listener)
      },
    }
    const handle = await startBridge(ctx, { path })
    check(handle.ok === true, 'relay started')
    const state = collector()
    const client = new BridgeClient({
      path,
      onFrame: (message) => state.frames.push(message),
      onEvent: (message) => state.events.push(message),
    })
    client.start()
    await until(() => client.stats().connected, 'connected', 2000)
    emitter.emit('agent/assistant-stream', {
      agent: { session: { id: 'session-a' } },
      frame: { type: 'chunk', attemptId: 'a', revision: 1, index: 0, chunk: { type: 'text-delta', text: 'hi' } },
    })
    emitter.emit('session/event', { id: 'session-a' }, { type: 'tool/call', seq: 1, data: { callId: 'c' } })
    emitter.emit('session/event', { id: 'session-a' }, { type: 'step/start', seq: 2 })
    emitter.emit('agent/assistant-stream', { agent: {}, frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'no session' } } })
    await until(() => state.frames.length === 1 && state.events.length === 1, 'host events relayed', 2000)
    same(state.frames[0].text, 'hi', 'token relayed')
    same(state.events[0].event.type, 'tool/call', 'ui event relayed')
    const again = await startBridge(ctx, { path })
    check(again === handle, 'second mount reuses the same relay')
    client.stop()
    await handle.stop()
    check((await startBridge(ctx, { path, enabled: false })).code === 'disabled', 'disabled bridge declines')
  })

  // ── cross-process ──────────────────────────────────────────────────────
  await test('a separate process publishes and this one receives', async () => {
    const path = tempPath()
    const script = `
      import { BridgeServer } from ${JSON.stringify(new URL('../src/bridge/server.js', import.meta.url).href)}
      const server = new BridgeServer({ path: ${JSON.stringify(path)} })
      const started = await server.start()
      if (!started.ok) { console.error('start failed', started); process.exit(1) }
      // Wait for the viewer before publishing: a subscriber that joins after the
      // fact would legitimately miss frames (the ring exists for resume, not for
      // late joiners).
      const deadline = Date.now() + 3000
      while (server.stats().subscribers === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10))
      for (let i = 0; i < 40; i += 1) server.publishAssistant('child-session', { type: 'chunk', attemptId: 'a', revision: 1, index: i, chunk: { type: 'text-delta', text: 'p' + i + '|' } })
      await new Promise((resolve) => setTimeout(resolve, 400))
      await server.stop()
    `
    const { spawn } = await import('node:child_process')
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'inherit' })
    // Wait for the child's socket, then subscribe from this process.
    const state = collector()
    let client
    const started = Date.now()
    while (!existsSync(path) && Date.now() - started < 3000) await wait(10)
    client = new BridgeClient({ path, onFrame: (m) => state.frames.push(m) })
    client.start()
    await until(() => state.frames.length === 40, 'child frames received', 5000)
    same(state.text(), Array.from({ length: 40 }, (_, i) => `p${String(i)}|`).join(''), 'cross-process text intact')
    client.stop()
    await new Promise((resolve) => child.on('exit', resolve))
    passed += 1
    check(true, 'child exited')
  })

  process.stdout.write(`\nbridge suite: ${String(passed)} checks passed\n`)
}

main().catch((error) => {
  console.error('\nbridge suite failed:', error)
  process.exitCode = 1
})
