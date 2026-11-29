/**
 * The publisher half of the bridge: a Unix-socket relay owned by the process
 * that actually holds the Agent.
 *
 * Invariants, in order of importance:
 * 1. Publishing never blocks or throws into the caller (the agent loop).
 * 2. Memory is bounded: a ring of recent frames, and per-subscriber queues with
 *    a coalesce-then-drop policy. A subscriber that stops reading loses tokens,
 *    never the publisher's throughput.
 * 3. The socket is private: directory 0700, socket 0600, no symlink following.
 *
 * @module dsh-clinode/bridge/server
 */

import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { dirname } from 'node:path'
import { FrameDecoder, MAX_FRAME, PROTO_VERSION, encodeFrame, readHello } from './protocol.js'
import { assistantFrames, eventMessage } from './publish.js'

/** Default ring: enough to let a client reconnect without re-reading the log. */
export const RING_FRAMES = 8192
/** Default ring byte budget. */
export const RING_BYTES = 4 * 1024 * 1024
/** Per-subscriber queue limits before coalescing/dropping kicks in. */
export const QUEUE_FRAMES = 8192
export const QUEUE_BYTES = 2 * 1024 * 1024
/** Subscribers allowed at once; beyond this, new connections are refused. */
export const MAX_SUBSCRIBERS = 64
/** How long a subscriber may stay silent before it is dropped. */
export const IDLE_MS = 45_000
/** Heartbeat period. */
export const PING_MS = 15_000
/** Stop writing once the socket's own buffer passes this; our queue then fills. */
export const SOCKET_HIGH_WATER = 512 * 1024

/**
 * One relay instance.
 */
export class BridgeServer {
  #path
  #server = null
  #sockets = new Set()
  #subscribers = new Set()
  #ring = []
  #ringBytes = 0
  #seq = 0
  #pingTimer = null
  #log
  #started = false
  #droppedTotal = 0

  /**
   * @param {object} input - {path, log}.
   */
  constructor({ path, log = () => {} }) {
    this.#path = path
    this.#log = log
  }

  /** @returns {string} the socket path. */
  get path() {
    return this.#path
  }

  /**
   * Bind the socket. Stale sockets are removed; a live listener is respected.
   * @returns {Promise<{ok: true}|{ok: false, code: string}>} outcome.
   */
  async start() {
    if (this.#started) return { ok: true }
    try {
      mkdirSync(dirname(this.#path), { recursive: true, mode: 0o700 })
      await this.#clearStale()
      const server = createServer((socket) => this.#accept(socket))
      this.#server = server
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(this.#path, () => {
          server.off('error', reject)
          resolve()
        })
      })
      chmodSync(this.#path, 0o600)
      this.#started = true
      this.#pingTimer = setInterval(() => this.#heartbeat(), PING_MS)
      this.#pingTimer.unref?.()
      return { ok: true }
    } catch (error) {
      this.#server = null
      const code = String(error?.code ?? 'ERROR')
      this.#log(`bridge: 无法监听 ${this.#path}（${code}）`)
      return { ok: false, code }
    }
  }

  /**
   * Remove a socket left by a dead process, but never a live one.
   *
   * The probe matters: two publishers racing for one path must end with one
   * winner and one EADDRINUSE, not with the second silently unlinking the first
   * one's name (which would leave the first listening on an unreachable socket).
   * @throws {Error} when the path exists, is not a socket, or is still served.
   */
  async #clearStale() {
    let stat
    try {
      stat = lstatSync(this.#path)
    } catch {
      return
    }
    if (!stat.isSocket()) throw Object.assign(new Error(`bridge: ${this.#path} exists and is not a socket`), { code: 'EEXIST' })
    const alive = await new Promise((resolve) => {
      const probe = connect(this.#path)
      const finish = (value) => {
        probe.destroy()
        resolve(value)
      }
      probe.once('connect', () => finish(true))
      probe.once('error', () => finish(false))
      probe.setTimeout(200, () => finish(false))
    })
    if (alive) throw Object.assign(new Error(`bridge: ${this.#path} is already served`), { code: 'EADDRINUSE' })
    unlinkSync(this.#path)
  }

  /**
   * Publish one assistant frame; never throws.
   * @param {string} sessionId - owner session.
   * @param {object} frame - host frame.
   */
  publishAssistant(sessionId, frame) {
    try {
      for (const message of assistantFrames(sessionId, frame)) this.#publish(message)
    } catch (error) {
      this.#log(`bridge: 发布流帧失败（${error instanceof Error ? error.message : String(error)}）`)
    }
  }

  /**
   * Publish one session event; never throws.
   * @param {string} sessionId - owner session.
   * @param {object} event - durable event.
   */
  publishEvent(sessionId, event) {
    try {
      const message = eventMessage(sessionId, event)
      if (message !== null) this.#publish(message)
    } catch (error) {
      this.#log(`bridge: 发布事件失败（${error instanceof Error ? error.message : String(error)}）`)
    }
  }

  /**
   * Assign a sequence number, remember it in the ring, fan it out.
   * @param {object} message - wire message without `seq`.
   */
  #publish(message) {
    this.#seq += 1
    const stamped = { ...message, seq: this.#seq }
    this.#remember(stamped)
    for (const subscriber of this.#subscribers) {
      if (subscriber.filter !== null && !subscriber.filter.has(stamped.sessionId)) continue
      this.#enqueue(subscriber, stamped)
    }
  }

  /** @param {object} message - stamped message. */
  #remember(message) {
    const size = JSON.stringify(message).length
    this.#ring.push({ message, size })
    this.#ringBytes += size
    while (this.#ring.length > RING_FRAMES || this.#ringBytes > RING_BYTES) {
      const evicted = this.#ring.shift()
      if (evicted === undefined) break
      this.#ringBytes -= evicted.size
    }
  }

  /**
   * Queue one message for one subscriber, coalescing and then dropping when the
   * subscriber falls behind. Publisher latency is never traded for viewer
   * completeness.
   * @param {object} subscriber - subscriber record.
   * @param {object} message - stamped message.
   */
  #enqueue(subscriber, message) {
    const queue = subscriber.queue
    queue.push(message)
    subscriber.bytes += JSON.stringify(message).length
    while (queue.length > QUEUE_FRAMES || subscriber.bytes > QUEUE_BYTES) {
      const dropped = queue.shift()
      if (dropped === undefined) break
      subscriber.bytes -= JSON.stringify(dropped).length
      this.#droppedTotal += 1
      subscriber.lag = true
    }
    if (subscriber.lag) {
      subscriber.lag = false
      const lag = { t: 'lag', sessionId: message.sessionId, dropped: 1 }
      queue.push(lag)
      subscriber.bytes += 60
    }
    this.#flush(subscriber)
  }

  /**
   * Write queued messages while the socket accepts them.
   * @param {object} subscriber - subscriber record.
   */
  #flush(subscriber) {
    if (subscriber.closed || subscriber.socket.destroyed || subscriber.waiting) return
    while (subscriber.queue.length > 0) {
      // Explicit high-water mark: without it, Node's writable buffer happily
      // absorbs megabytes and our own queue never fills, so the drop policy
      // would never engage and a stalled viewer would grow the process instead.
      if (subscriber.socket.writableLength > SOCKET_HIGH_WATER) {
        subscriber.waiting = true
        subscriber.socket.once('drain', () => {
          subscriber.waiting = false
          this.#flush(subscriber)
        })
        return
      }
      const message = subscriber.queue[0]
      let frame
      try {
        frame = encodeFrame(message)
      } catch {
        subscriber.queue.shift()
        continue
      }
      let accepted
      try {
        accepted = subscriber.socket.write(frame)
      } catch {
        this.#close(subscriber, 'write')
        return
      }
      subscriber.queue.shift()
      subscriber.bytes -= Math.min(subscriber.bytes, JSON.stringify(message).length)
      if (!accepted) {
        subscriber.waiting = true
        subscriber.socket.once('drain', () => {
          subscriber.waiting = false
          this.#flush(subscriber)
        })
        return
      }
    }
  }

  /**
   * Accept one client: hello, replay, then live frames.
   * @param {import('node:net').Socket} socket - accepted connection.
   */
  #accept(socket) {
    socket.setNoDelay(true)
    socket.setTimeout(0)
    this.#sockets.add(socket)
    const subscriber = {
      socket,
      decoder: new FrameDecoder(),
      filter: null,
      queue: [],
      bytes: 0,
      lag: false,
      closed: false,
      started: false,
      waiting: false,
      lastSeen: Date.now(),
    }
    socket.on('data', (bytes) => {
      try {
        for (const message of subscriber.decoder.push(bytes)) this.#receive(subscriber, message)
      } catch (error) {
        this.#log(`bridge: 客户端帧错误（${error instanceof Error ? error.message : String(error)}）`)
        this.#close(subscriber, 'protocol')
      }
    })
    socket.on('error', () => this.#close(subscriber, 'error'))
    socket.on('close', () => this.#close(subscriber, 'gone'))
    if (this.#subscribers.size >= MAX_SUBSCRIBERS) {
      this.#send(subscriber, { t: 'bye', reason: 'busy', v: PROTO_VERSION })
      this.#close(subscriber, 'busy', { graceful: true })
    }
  }

  /**
   * Handle one client message.
   * @param {object} subscriber - subscriber record.
   * @param {object} message - decoded message.
   */
  #receive(subscriber, message) {
    subscriber.lastSeen = Date.now()
    if (message.t === 'hello') {
      if (subscriber.started) return this.#close(subscriber, 'duplicate-hello')
      subscriber.started = true
      const hello = readHello(message)
      if (hello.version !== PROTO_VERSION) {
        this.#send(subscriber, { t: 'bye', reason: 'version', v: PROTO_VERSION })
        return this.#close(subscriber, 'version', { graceful: true })
      }
      subscriber.filter = hello.filter === undefined ? null : new Set(hello.filter)
      this.#subscribers.add(subscriber)
      this.#send(subscriber, { t: 'welcome', v: PROTO_VERSION, seq: this.#seq, pid: process.pid })
      if (hello.since !== undefined) this.#replay(subscriber, hello.since)
      return
    }
    if (message.t === 'pong') return
    if (message.t === 'ping') this.#send(subscriber, { t: 'pong' })
  }

  /**
   * Replay from the ring when possible, otherwise tell the client to resnapshot.
   * @param {object} subscriber - subscriber record.
   * @param {number} since - client's last seen seq.
   */
  #replay(subscriber, since) {
    const first = this.#ring[0]
    if (since > 0 && (first === undefined || first.message.seq > since + 1)) {
      this.#send(subscriber, { t: 'reset', sessionId: '*', reason: 'gone' })
      return
    }
    for (const entry of this.#ring) {
      if (entry.message.seq <= since) continue
      if (subscriber.filter !== null && !subscriber.filter.has(entry.message.sessionId)) continue
      this.#send(subscriber, entry.message)
    }
  }

  /**
   * Encode and write one control message directly.
   * @param {object} subscriber - subscriber record.
   * @param {object} message - message.
   */
  #send(subscriber, message) {
    if (subscriber.closed || subscriber.socket.destroyed) return
    try {
      subscriber.socket.write(encodeFrame(message))
    } catch {
      this.#close(subscriber, 'write')
    }
  }

  /**
   * Close and forget one subscriber.
   * @param {object} subscriber - subscriber record.
   * @param {string} reason - for logging.
   */
  #close(subscriber, reason, { graceful = false } = {}) {
    if (subscriber.closed) return
    subscriber.closed = true
    this.#subscribers.delete(subscriber)
    this.#sockets.delete(subscriber.socket)
    subscriber.queue = []
    if (graceful) {
      // Let the farewell reach the peer before the fd goes away: destroy()
      // discards buffered writes, which is how a "busy" reply turned into a
      // silent drop.
      const socket = subscriber.socket
      socket.end()
      const timer = setTimeout(() => socket.destroy(), 200)
      timer.unref?.()
    } else {
      subscriber.socket.destroy()
    }
    if (reason !== 'gone') this.#log(`bridge: 客户端断开（${reason}）`)
  }

  /** Ping everyone; drop the silent. */
  #heartbeat() {
    const now = Date.now()
    for (const subscriber of this.#subscribers) {
      if (now - subscriber.lastSeen > IDLE_MS) {
        this.#close(subscriber, 'idle')
        continue
      }
      this.#send(subscriber, { t: 'ping' })
    }
  }

  /** @returns {object} observable counters. */
  stats() {
    return {
      seq: this.#seq,
      ring: this.#ring.length,
      ringBytes: this.#ringBytes,
      subscribers: this.#subscribers.size,
      sockets: this.#sockets.size,
      dropped: this.#droppedTotal,
    }
  }

  /** Close the server, its clients, and the socket file. */
  async stop() {
    if (this.#pingTimer !== null) clearInterval(this.#pingTimer)
    this.#pingTimer = null
    for (const subscriber of [...this.#subscribers]) this.#close(subscriber, 'stop')
    for (const socket of [...this.#sockets]) socket.destroy()
    this.#sockets.clear()
    const server = this.#server
    this.#server = null
    if (server !== null) {
      await new Promise((resolve) => server.close(() => resolve()))
    }
    if (this.#started) {
      try {
        unlinkSync(this.#path)
      } catch {
        // Already gone: nothing to do.
      }
    }
    this.#started = false
  }
}

export { MAX_FRAME }
