/**
 * Classify a failed tool result for the transcript.
 *
 * A terminal front end has no approval dialog, so a tool that needs one fails
 * closed and the model reports a one-line error. Left alone that reads like a
 * mysterious failure, so the pane says what actually happened and what to do
 * about it.
 *
 * @module dsh-clinode/dsh/failure
 */

/** Failure classes the transcript knows how to explain. */
export const FAILURE = {
  approval: 'approval',
  permission: 'permission',
  network: 'network',
  error: 'error',
}

/**
 * @param {string} text - concatenated tool-result text.
 * @returns {'approval'|'permission'|'network'|'error'} the class.
 */
export function classifyFailure(text) {
  const value = String(text ?? '')
  if (/approval|answerer|审批|requires? approval|unavailable/i.test(value)) return FAILURE.approval
  if (/sandbox|denied|EACCES|EPERM|EROFS|read-only|权限|拒绝/i.test(value)) return FAILURE.permission
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|network|fetch failed|超时/i.test(value)) return FAILURE.network
  return FAILURE.error
}

/**
 * The first informative line of tool output.
 *
 * Results are often stream-tagged: taking the literal first line yields
 * "[stderr]" and hides the actual message one line below.
 * @param {string} text - tool result text.
 * @returns {string} the first line that carries information.
 */
export function summaryLine(text) {
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    if (/^\[(stderr|stdout)\]$/i.test(trimmed)) continue
    return trimmed
  }
  return ''
}

/**
 * One line the transcript shows instead of a bare error.
 * @param {string} kind - a {@link FAILURE} value.
 * @param {string} first - the error's first non-empty line.
 * @returns {string} the explanation.
 */
export function explainFailure(kind, first) {
  const detail = String(first ?? '').slice(0, 90)
  switch (kind) {
    case FAILURE.approval:
      return `⚑ 需要审批但没通过：审批请求被拒绝或无人应答，这个工具没有执行（弹窗出现时 y 允许一次 / n 拒绝；:policy 切到 never 可避免中断）— ${detail}`
    case FAILURE.permission:
      return `⚑ 被权限拦住：${detail}`
    case FAILURE.network:
      return `⚑ 网络失败：${detail}`
    default:
      return `⚑ 工具失败：${detail}`
  }
}
