/**
 * One mapping from durable session events to transcript instructions.
 *
 * Two consumers need the same answer to "what does this event look like on
 * screen": the live handler (as events arrive) and the replay (when a session
 * is restored). Keeping them apart is how the restored view drifted from the
 * live one — the replay only kept text, so a restored agent conversation showed
 * answers with no tool calls at all.
 *
 * So: pure functions here, no services, no terminal. `eventEntries` maps one
 * event; `replayEntries` maps a log and cuts it by *turns*, not by an opaque
 * message count.
 *
 * @module dsh-clinode/dsh/replay
 */

import { classifyFailure, explainFailure, summaryLine } from './failure.js'

/** Block kinds that carry user- or assistant-visible text. */
const TEXT = 'text'

/**
 * Join the text blocks of one message-shaped event.
 * @param {object} event - a session event with `data.content` or `data.message`.
 * @returns {string} trimmed text, '' when the event carries none.
 */
export function messageText(event) {
  const content = event?.data?.message?.content ?? event?.data?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === TEXT && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
}

/**
 * Describe a tool call the way the pane shows it.
 * @param {string} rawArguments - the model's arguments JSON, unparsed.
 * @returns {{summary: string, args: string}} one-line preview and pretty body.
 */
export function toolCallView(rawArguments) {
  const raw = rawArguments === undefined || rawArguments === null
    ? ''
    : typeof rawArguments === 'string' ? rawArguments : JSON.stringify(rawArguments)
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    parsed = undefined
  }
  const preview = parsed?.command ?? parsed?.path ?? parsed?.description ?? ''
  const summary = String(preview).split('\n')[0].slice(0, 60)
  let args = String(raw ?? '')
  try {
    args = JSON.stringify(JSON.parse(args), null, 2)
  } catch {
    // Keep the raw arguments when they are not JSON.
  }
  return { summary, args }
}

/**
 * Describe a tool result the way the pane shows it.
 * @param {object} input - {text, isError}.
 * @returns {{line: string, detail: string, isError: boolean}} the two halves.
 */
export function toolResultView({ text, isError }) {
  const body = String(text ?? '')
  const first = summaryLine(body)
  const detail = body.slice(0, 4000)
  if (isError === true) {
    return { line: explainFailure(classifyFailure(body), first), detail, isError: true }
  }
  // A command that failed is still a successful tool call: the exit code is the
  // only signal in the result, so it rides on the summary line.
  const exit = /\[exit code: (\d+)\]/.exec(body)
  const suffix = exit !== null && exit[1] !== '0' ? `  [exit ${exit[1]}]` : ''
  return { line: `↳ ${first.slice(0, 70)}${suffix}`, detail, isError: false }
}

/**
 * The sentence a turn's terminal reason earns.
 * @param {object} reason - `data.reason` of a `turn/end` event.
 * @returns {string} a transcript line, or '' when the turn ended normally.
 */
export function turnEndNote(reason) {
  switch (String(reason?.kind ?? '')) {
    case 'error': {
      const code = reason?.error?.code ?? 'ERROR'
      return `✗ ${String(code)}: ${String(reason?.error?.message ?? '')}`
    }
    case 'aborted': {
      const by = String(reason?.reason?.kind ?? 'user')
      return by === 'user' ? '· 已停止本轮（排队消息保留）' : `· 本轮被上游停止（${by}）`
    }
    case 'max-tokens': return '… 达到输出上限：这一轮的回答可能不完整'
    case 'blocked': return '⚠ 本轮被策略拦住：宿主不允许继续（看上面的提示或 :policy）'
    case 'interrupted': return '⚠ 上一轮是在进程中断处被补上结束标记的，结果可能不完整'
    default: return ''
  }
}

/**
 * Map one event to the instructions it adds.
 * @param {object} event - one durable session event.
 * @param {object} [options] - {skipRuntimeContext}.
 * @returns {{kind: string, [key: string]: unknown}[]} zero or more instructions.
 */
export function eventEntries(event, { skipRuntimeContext = true } = {}) {
  const type = String(event?.type ?? '')
  if (type === 'user/message') {
    const text = messageText(event)
    if (text === '') return []
    // The host injects a runtime-context message every turn; replaying it would
    // put the machine's own preamble in the transcript.
    if (skipRuntimeContext && text.startsWith('Current runtime context.')) return []
    return [{ kind: 'user', text }]
  }
  if (type === 'assistant/message') {
    const text = messageText(event)
    return text === '' ? [] : [{ kind: 'assistant', text }]
  }
  if (type === 'tool/call') {
    const name = String(event?.data?.name ?? 'tool')
    const { summary, args } = toolCallView(event?.data?.arguments)
    return [{ kind: 'tool-start', callId: event?.data?.callId, name, summary, args }]
  }
  if (type === 'tool/result') {
    const content = event?.data?.message?.content ?? []
    const text = content.filter((block) => block?.type === TEXT).map((block) => block.text).join('\n')
    const view = toolResultView({ text, isError: event?.data?.isError === true })
    return [{ kind: 'tool-result', callId: event?.data?.message?.toolCallId, line: view.line, detail: view.detail, isError: view.isError }]
  }
  if (type === 'turn/end') {
    const note = turnEndNote(event?.data?.reason)
    return note === '' ? [] : [{ kind: 'note', text: note }]
  }
  return []
}

/**
 * The live path's view of one event.
 *
 * Two events are already on screen by the time the host echoes them: the user
 * message was pushed optimistically by `send`, and the assistant text was
 * appended by the stream. Applying `eventEntries` to them again duplicated every
 * message; this is the single place that decides what the live path may add.
 * @param {object} event - durable session event.
 * @param {object} [options] - {streaming}: whether the last assistant entry is
 *   still an open stream that already carries this message's text.
 * @returns {object[]} instructions the live path should apply.
 */
export function liveEntries(event, { streaming = false } = {}) {
  const type = String(event?.type ?? '')
  // The optimistic push owns the user row; a host echo would double it.
  if (type === 'user/message') return []
  // A streamed answer's text is already visible; the durable event only closes it.
  if (type === 'assistant/message') return streaming ? [] : eventEntries(event)
  return eventEntries(event)
}

/** @param {object[]} events - a session log. @returns {number[]} turn index per event. */
function turnIndexes(events) {
  const indexes = []
  let turn = 0
  let sawTurnStart = false
  for (const event of events) {
    if (event?.type === 'turn/start') {
      turn += 1
      sawTurnStart = true
    }
    indexes.push(turn)
  }
  if (sawTurnStart) return indexes
  // Older logs without turn boundaries: a user message opens a turn.
  const fallback = []
  let legacy = 0
  for (const event of events) {
    if (event?.type === 'user/message') legacy += 1
    fallback.push(legacy === 0 ? 0 : legacy)
  }
  return fallback
}

/**
 * Rebuild a transcript from a session log.
 *
 * Cut by turns: "the last 20 turns" is what a person means by "recent", while a
 * message cap silently drops whole tool conversations mid-turn.
 * @param {object[]} events - a session log, oldest first.
 * @param {object} [options] - {turns} positive integer, or Infinity for all.
 * @returns {{entries: object[], truncatedTurns: number, totalTurns: number}} the
 *   instructions, how many older turns were left out, and the turn count.
 */
export function replayEntries(events, { turns = 20 } = {}) {
  const list = Array.isArray(events) ? events : []
  const indexes = turnIndexes(list)
  const totalTurns = indexes.length === 0 ? 0 : Math.max(...indexes)
  const keep = Number.isFinite(turns) ? Math.max(1, Math.floor(turns)) : Number.POSITIVE_INFINITY
  const keepFrom = totalTurns === 0 ? 0 : Math.max(0, totalTurns - keep + 1)
  const entries = []
  const dropped = new Set()
  for (const [index, event] of list.entries()) {
    const turn = indexes[index]
    if (turn !== 0 && turn < keepFrom) {
      dropped.add(turn)
      continue
    }
    for (const entry of eventEntries(event)) entries.push(entry)
  }
  return { entries, truncatedTurns: dropped.size, totalTurns }
}
