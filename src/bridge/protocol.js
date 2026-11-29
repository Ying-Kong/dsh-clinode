/**
 * The bridge wire format.
 *
 * One rule shapes everything here: the publisher is a *live* agent process, and
 * a slow or hostile subscriber must never be able to slow it down, grow its
 * memory without bound, or crash it with a malformed frame. So the format is
 * length-prefixed JSON with hard limits at every step, and the decoder is
 * incremental: bytes arriving in any split must produce exactly the same
 * messages as bytes arriving whole.
 *
 * @module dsh-clinode/bridge/protocol
 */

import { Buffer } from 'node:buffer'

/** Protocol version. A client with another value gets `bye` instead of frames. */
export const PROTO_VERSION = 2

/** Largest frame accepted, prefix included. 1 MiB is far above any chunk. */
export const MAX_FRAME = 1024 * 1024

/** Largest text carried by one chunk frame; longer text is split by the publisher. */
export const MAX_CHUNK_TEXT = 64 * 1024

/** Frame kinds the server may send. */
const SERVER_KINDS = new Set(['welcome', 'frame', 'event', 'lag', 'reset', 'pong', 'bye', 'ping'])
/** Frame kinds the client may send. */
const CLIENT_KINDS = new Set(['hello', 'pong', 'ping'])

/**
 * Encode one message as `[u32 length][json]`.
 * @param {object} message - the message; must be JSON-serializable.
 * @returns {Buffer} the frame.
 * @throws {RangeError} when the encoded body is larger than {@link MAX_FRAME}.
 */
export function encodeFrame(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  if (body.length + 4 > MAX_FRAME) throw new RangeError(`bridge: frame too large (${String(body.length)} bytes)`)
  const header = Buffer.allocUnsafe(4)
  header.writeUInt32BE(body.length, 0)
  return Buffer.concat([header, body])
}

/**
 * Incremental decoder: feed arbitrary byte splits, receive whole messages.
 *
 * Bounded in both directions: a declared length above {@link MAX_FRAME}
 * rejects immediately (so one bogus u32 cannot make the peer allocate), and
 * the pending buffer never exceeds one maximal frame.
 */
export class FrameDecoder {
  /** @type {Buffer[]} pending byte runs, concatenated lazily. */
  #chunks = []
  /** @type {number} bytes currently pending. */
  #length = 0
  /** @type {boolean} set after a fatal format error. */
  #failed = false

  /**
   * Push bytes.
   * @param {Buffer|Uint8Array} bytes - any split of the stream.
   * @returns {object[]} messages completed by these bytes, in order.
   * @throws {Error} on a frame over the limit or invalid JSON; the decoder is
   *   then permanently failed (the connection must be dropped).
   */
  push(bytes) {
    if (this.#failed) throw new Error('bridge: decoder already failed')
    if (bytes.length === 0) return []
    this.#chunks.push(Buffer.from(bytes))
    this.#length += bytes.length
    const messages = []
    for (;;) {
      if (this.#length < 4) break
      const head = this.#peek(4)
      const size = head.readUInt32BE(0)
      if (size > MAX_FRAME - 4) {
        this.#failed = true
        throw new RangeError(`bridge: declared frame too large (${String(size)} bytes)`)
      }
      if (this.#length < 4 + size) break
      const frame = this.#take(4 + size)
      const body = frame.subarray(4)
      let message
      try {
        message = JSON.parse(body.toString('utf8'))
      } catch (error) {
        this.#failed = true
        throw new Error(`bridge: invalid JSON frame (${error instanceof Error ? error.message : String(error)})`)
      }
      try {
        this.#validate(message)
      } catch (error) {
        // A structurally invalid frame poisons the stream: the peer is either
        // broken or hostile, and continuing would let it inject garbage.
        this.#failed = true
        throw error
      }
      messages.push(message)
    }
    return messages
  }

  /** @returns {number} bytes waiting for the rest of their frame. */
  get pending() {
    return this.#length
  }

  /** @returns {boolean} whether a fatal error was hit. */
  get failed() {
    return this.#failed
  }

  /** Drop pending bytes (connection reset). */
  reset() {
    this.#chunks = []
    this.#length = 0
    this.#failed = false
  }

  /**
   * Read without consuming.
   * @param {number} count - bytes wanted (present by construction).
   * @returns {Buffer} a copy.
   */
  #peek(count) {
    if (this.#chunks[0].length >= count) return this.#chunks[0].subarray(0, count)
    this.#chunks = [this.#flatten()]
    return this.#chunks[0].subarray(0, count)
  }

  /**
   * Consume exactly `count` bytes.
   * @param {number} count - bytes to take.
   * @returns {Buffer} the consumed bytes.
   */
  #take(count) {
    const joined = this.#flatten()
    const taken = joined.subarray(0, count)
    const rest = joined.subarray(count)
    this.#chunks = rest.length === 0 ? [] : [rest]
    this.#length = rest.length
    return taken
  }

  /** @returns {Buffer} all pending bytes as one buffer (clears the run list). */
  #flatten() {
    if (this.#chunks.length === 1) return this.#chunks[0]
    const joined = Buffer.concat(this.#chunks, this.#length)
    this.#chunks = [joined]
    return joined
  }

  /**
   * Reject structural nonsense before any consumer sees it.
   * @param {unknown} message - parsed frame.
   * @throws {TypeError} when the frame is not shaped like a protocol message.
   */
  #validate(message) {
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      throw new TypeError('bridge: frame must be an object')
    }
    if (typeof message.t !== 'string') throw new TypeError('bridge: frame needs a string `t`')
    const kind = message.t
    // The decoder is direction-agnostic; it only checks known kinds and the
    // fields each kind needs to be routed without crashing a consumer.
    if (!SERVER_KINDS.has(kind) && !CLIENT_KINDS.has(kind)) throw new TypeError(`bridge: unknown frame kind "${kind}"`)
    if ((kind === 'frame' || kind === 'event' || kind === 'lag' || kind === 'reset') && typeof message.sessionId !== 'string') {
      throw new TypeError(`bridge: "${kind}" needs a sessionId`)
    }
  }
}

/**
 * Split assistant text into chunk-sized pieces without breaking a code point.
 * @param {string} text - arbitrary text.
 * @param {number} [max] - maximum UTF-16 units per piece.
 * @returns {string[]} pieces; empty input yields one empty piece (a chunk is a
 *   real event even when the model emitted nothing).
 */
export function splitText(text, max = MAX_CHUNK_TEXT) {
  const value = typeof text === 'string' ? text : ''
  if (value.length <= max) return [value]
  const pieces = []
  let index = 0
  while (index < value.length) {
    let end = Math.min(index + max, value.length)
    // Never split a surrogate pair.
    if (end < value.length) {
      const code = value.charCodeAt(end - 1)
      if (code >= 0xd800 && code <= 0xdbff) {
        end -= 1
        // A one-unit budget inside a surrogate pair cannot be honoured without
        // breaking the code point, so the pair wins and the piece is two units.
        if (end === index) end = Math.min(index + 2, value.length)
      }
    }
    pieces.push(value.slice(index, end))
    index = end
  }
  return pieces
}

/**
 * Validate a client `hello`.
 * @param {unknown} message - candidate.
 * @returns {{version: number, since: number|undefined, filter: string[]|undefined}} normalized.
 * @throws {TypeError} when malformed.
 */
export function readHello(message) {
  if (message?.t !== 'hello') throw new TypeError('bridge: expected hello')
  const version = Number(message.v)
  if (!Number.isInteger(version)) throw new TypeError('bridge: hello needs an integer version')
  const since = message.since === undefined ? undefined : Number(message.since)
  if (since !== undefined && (!Number.isSafeInteger(since) || since < 0)) throw new TypeError('bridge: bad since')
  let filter
  if (message.filter !== undefined) {
    if (!Array.isArray(message.filter) || message.filter.some((id) => typeof id !== 'string')) {
      throw new TypeError('bridge: filter must be string[]')
    }
    filter = [...new Set(message.filter)].slice(0, 64)
  }
  return { version, since, filter }
}
