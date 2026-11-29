/**
 * Host events → bridge messages.
 *
 * Pure mapping, so the publisher's behaviour can be tested without a socket:
 * which events are worth forwarding, how a stream frame becomes wire frames, and
 * how big a payload is allowed to get. The relay must never let a 10 MB tool
 * result or a 2 MB model response stall the agent loop.
 *
 * @module dsh-clinode/bridge/publish
 */

import { splitText } from './protocol.js'

/** Session events the remote viewer can actually render. */
export const UI_EVENTS = new Set([
  'tool/call',
  'tool/result',
  'turn/start',
  'turn/end',
  'assistant/message',
  'approval/request',
  'session/title',
])

/** Largest serialized tool payload forwarded; the rest is replaced by a marker. */
export const MAX_EVENT_BYTES = 16 * 1024

/**
 * Convert one process-local assistant frame into zero or more wire messages.
 * @param {string} sessionId - the owner session.
 * @param {object} frame - `agent/assistant-stream` payload frame.
 * @returns {object[]} wire messages without `seq` (the server assigns it).
 */
export function assistantFrames(sessionId, frame) {
  const type = String(frame?.type ?? '')
  if (sessionId === '' || typeof sessionId !== 'string') return []
  if (type === 'start') {
    return [{
      t: 'frame',
      sessionId,
      kind: 'start',
      attemptId: String(frame?.attemptId ?? ''),
      revision: Number(frame?.revision ?? 0),
      turn: Number(frame?.turn ?? 0),
      step: Number(frame?.step ?? 0),
    }]
  }
  if (type === 'chunk') {
    const chunk = frame?.chunk ?? {}
    const kind = chunk.type === 'text-delta' ? 'chunk' : chunk.type === 'reasoning-delta' ? 'reasoning' : ''
    // Tool-call deltas are covered by the durable tool/call event, and usage or
    // finish chunks carry no visible text: forwarding them would only add noise.
    if (kind === '') return []
    const text = typeof chunk.text === 'string' ? chunk.text : ''
    const pieces = kind === 'chunk' ? splitText(text) : [text]
    return pieces.map((piece, offset) => ({
      t: 'frame',
      sessionId,
      kind,
      attemptId: String(frame?.attemptId ?? ''),
      revision: Number(frame?.revision ?? 0),
      index: Number(frame?.index ?? 0),
      piece: offset,
      text: piece,
    }))
  }
  if (type === 'end') {
    const outcome = frame?.outcome
    return [{
      t: 'frame',
      sessionId,
      kind: 'end',
      attemptId: String(frame?.attemptId ?? ''),
      revision: Number(frame?.revision ?? 0),
      index: Number(frame?.index ?? 0),
      outcome: outcome?.kind === 'committed' ? 'committed' : 'abandoned',
    }]
  }
  return []
}

/**
 * Shrink one event so the wire and the viewer's memory stay bounded.
 * @param {object} event - durable session event.
 * @returns {object} a copy with oversized text replaced.
 */
export function slimEvent(event) {
  const copy = { type: event?.type, seq: event?.seq }
  const data = event?.data
  if (data === undefined) return copy
  let encoded
  try {
    encoded = JSON.stringify(data)
  } catch {
    return copy
  }
  if (encoded.length <= MAX_EVENT_BYTES) {
    copy.data = data
    return copy
  }
  // Keep the shape, drop the bulk: a truncated result is still useful ("it
  // produced a lot of output"), a dropped event is not.
  copy.data = { truncated: true, bytes: encoded.length, type: event?.type }
  return copy
}

/**
 * Convert one durable session event into a wire message.
 * @param {string} sessionId - the owning session.
 * @param {object} event - durable session event.
 * @returns {object|null} the message, or null when the viewer cannot use it.
 */
export function eventMessage(sessionId, event) {
  if (typeof sessionId !== 'string' || sessionId === '') return null
  if (!UI_EVENTS.has(String(event?.type ?? ''))) return null
  return { t: 'event', sessionId, event: slimEvent(event) }
}
