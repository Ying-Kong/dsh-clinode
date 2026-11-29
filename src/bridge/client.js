/**
 * The subscriber half of the bridge.
 *
 * It only reads: a client never sends session data back, so the single-writer
 * rule survives. Reconnection is part of the contract — a viewer that was away
 * for a moment must either catch up from the server's ring or be told to take a
 * fresh snapshot, never silently lose the middle of an answer.
 *
 * @module dsh-clinode/bridge/client
 */

import { connect } from 'node:net'
import { FrameDecoder, PROTO_VERSION, encodeFrame } from './protocol.js'

/** Reconnect delays: first retry fast, then back off to a plateau. */
export const BACKOFF_MS = [100, 200, 500, 1000, 2000, 5000]
/** Client-side cap on remembered filter ids. */
export const MAX_FILTER = 64

/**
 * One subscription.
 */
export class BridgeClient {
  #path
  #filter
  #onFrame
  #onEvent
  #onReset
  #onStatus
  #socket = null
  #decoder = new FrameDecoder()
  #timer = null
  #attempt = 0
  #stopped = false
  #connected = false
  #lastSeq = 0
  #received = 0
  #resets = 0

  /**
   * @param {object} input - {path, sessionIds?, onFrame?, onEvent?, onReset?, onStatus?}.
   */
  constructor({ path, sessionIds, since = 0, onFrame = () => {}, onEvent = () => {}, onReset = () => {}, onStatus = () => {} }) {
    this.#path = path
    this.#filter = Array.isArray(sessionIds) ? [...new Set(sessionIds.filter((id) => typeof id === 'string' && id !== ''))].slice(0, MAX_FILTER) : undefined
    this.#onFrame = onFrame
    this.#onEvent = onEvent
    this.#onReset = onReset
    this.#onStatus = onStatus
    // Resume point, so a viewer restarted after a crash can ask the ring for
    // exactly what it missed instead of re-rendering everything.
    this.#lastSeq = Number.isSafeInteger(since) && since > 0 ? since : 0
  }

  /** Begin connecting (idempotent). */
  start() {
    if (this.#stopped || this.#socket !== null || this.#timer !== null) return
    this.#connect()
  }

  /** Stop for good: no further reconnects. */
  stop() {
    this.#stopped = true
    if (this.#timer !== null) clearTimeout(this.#timer)
    this.#timer = null
    this.#socket?.destroy()
    this.#socket = null
    this.#connected = false
  }

  /** @returns {object} observable counters. */
  stats() {
    return {
      connected: this.#connected,
      lastSeq: this.#lastSeq,
      received: this.#received,
      resets: this.#resets,
      attempt: this.#attempt,
    }
  }

  /** Open one connection attempt. */
  #connect() {
    const socket = connect(this.#path)
    this.#socket = socket
    this.#decoder.reset()
    socket.setNoDelay(true)
    socket.once('connect', () => {
      const hello = { t: 'hello', v: PROTO_VERSION }
      if (this.#lastSeq > 0) hello.since = this.#lastSeq
      if (this.#filter !== undefined) hello.filter = this.#filter
      socket.write(encodeFrame(hello))
    })
    socket.on('data', (bytes) => {
      try {
        for (const message of this.#decoder.push(bytes)) this.#receive(message)
      } catch (error) {
        this.#status({ kind: 'protocol-error', message: error instanceof Error ? error.message : String(error) })
        socket.destroy()
      }
    })
    socket.on('error', (error) => {
      this.#status({ kind: 'error', code: String(error?.code ?? 'ERROR') })
    })
    socket.on('close', () => {
      this.#connected = false
      this.#socket = null
      if (this.#stopped) return
      this.#schedule()
    })
  }

  /**
   * Handle one server message.
   * @param {object} message - decoded.
   */
  #receive(message) {
    if (message.t === 'welcome') {
      this.#connected = true
      this.#attempt = 0
      // `welcome.seq` is the server head, not our position. Overwriting the
      // resume point with it makes every replayed frame look like a duplicate,
      // which turns a working `since` into a silently empty catch-up.
      if (this.#lastSeq === 0) this.#lastSeq = Number(message.seq ?? 0)
      this.#status({ kind: 'connected', pid: message.pid })
      return
    }
    if (message.t === 'ping') {
      this.#send({ t: 'pong' })
      return
    }
    if (message.t === 'reset') {
      this.#resets += 1
      this.#lastSeq = 0
      this.#guard(this.#onReset, { reason: message.reason })
      return
    }
    if (message.t === 'lag') {
      this.#status({ kind: 'lag', dropped: message.dropped })
      return
    }
    if (message.t === 'bye') {
      this.#status({ kind: 'bye', reason: message.reason })
      if (message.reason === 'version') this.stop()
      return
    }
    if (message.t === 'frame' || message.t === 'event') {
      const seq = Number(message.seq ?? 0)
      // Out-of-order or duplicate delivery is dropped: the ring replays in
      // order, and a viewer must never append a token twice.
      if (seq <= this.#lastSeq) return
      this.#lastSeq = seq
      this.#received += 1
      this.#guard(message.t === 'frame' ? this.#onFrame : this.#onEvent, message)
    }
  }

  /**
   * Run one callback without letting it kill the subscription.
   * @param {Function} handler - callback.
   * @param {object} message - argument.
   */
  #guard(handler, message) {
    try {
      handler(message)
    } catch (error) {
      this.#status({ kind: 'handler-error', message: error instanceof Error ? error.message : String(error) })
    }
  }

  /**
   * Send one client message.
   * @param {object} message - message.
   */
  #send(message) {
    if (this.#socket === null || this.#socket.destroyed) return
    try {
      this.#socket.write(encodeFrame(message))
    } catch {
      this.#socket.destroy()
    }
  }

  /**
   * Report status, swallowing reporter failures (it is user code).
   * @param {object} status - status payload.
   */
  #status(status) {
    try {
      this.#onStatus(status)
    } catch {
      // A broken status reporter must not stop reconnection.
    }
  }

  /** Schedule the next reconnect with capped exponential backoff. */
  #schedule() {
    if (this.#stopped || this.#timer !== null) return
    const base = BACKOFF_MS[Math.min(this.#attempt, BACKOFF_MS.length - 1)]
    this.#attempt += 1
    const jitter = Math.floor(base * 0.2 * Math.random())
    this.#timer = setTimeout(() => {
      this.#timer = null
      this.#connect()
    }, base + jitter)
    this.#timer.unref?.()
  }
}
