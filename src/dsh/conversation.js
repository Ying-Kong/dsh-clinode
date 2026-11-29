/**
 * The conversation side of the workspace: one Agent, one Session, one stream.
 *
 * This is the only module that talks to DSH's conversation services. Everything
 * above it consumes plain callbacks, so a change in the service surface (which
 * happened twice already in this project's short life) is repaired here.
 *
 * @module dsh-clinode/dsh/conversation
 */

import { randomUUID } from 'node:crypto'

/**
 * Open a conversation bound to the plugin context.
 *
 * @param {object} ctx - plugin context carrying agents/sessions/agentDefaultModel.
 * @param {object} handlers - callbacks; all optional.
 * @param {(text: string) => void} [handlers.onDelta] - live assistant text.
 * @param {(text: string) => void} [handlers.onReasoning] - live reasoning, kept apart from the answer.
 * @param {(info: {type: string, name?: string}) => void} [handlers.onStreamStart]
 *   - called when a new assistant stream begins (start or non-text block).
 * @param {(event: object) => void} [handlers.onEvent] - durable session events.
 * @param {(request: object, resolve: (outcome: string) => void) => boolean} [handlers.onApproval]
 *   - answer approval waterfalls; return true when the caller will resolve.
 * @param {(state: 'idle'|'working') => void} [handlers.onState] - turn state.
 * @returns {{send: (text: string) => Promise<void>, dispose: () => Promise<void>,
 *   sessionId: () => string|undefined, selection: () => object}} handle.
 */
/**
 * Build one user message.
 *
 * The canonical factory lives in @deepseek-ai/dsh-llm, which is resolvable while
 * developing inside the installation but not necessarily from an installed
 * profile (peer packages are not copied into it). The fallback keeps the same
 * shape, so the Agent accepts it either way.
 * @param {string} text - the typed message.
 * @returns {Promise<object>} a user Message.
 */
async function userMessage(text, parts = []) {
  const content = [{ type: 'text', text }, ...parts]
  try {
    const { createUserMessage } = await import('@deepseek-ai/dsh-llm')
    return createUserMessage({ content, source: { kind: 'user' } })
  } catch {
    return { id: randomUUID(), role: 'user', content, source: { kind: 'user' } }
  }
}

/**
 * Pick the route a `:model` argument names.
 *
 * The old behaviour kept whatever provider `selection()` had locked in and only
 * swapped the model id, so `:model <a model from another provider>` was sent to
 * a route that had never heard of it and failed with a misleading error. A bare
 * model name is routable only when exactly one provider lists it; anything else
 * has to say `provider/model`.
 * @param {{provider: string, model: string}[]} routes - the host catalogue.
 * @param {string} spec - a model id, or `provider/model`.
 * @param {string} [fallbackProvider] - route to keep when the host cannot enumerate.
 * @returns {{provider: string, model: string}} the route to send on.
 * @throws {Error} when the spec is empty, ambiguous, or unknown to every route.
 */
export function pickRoute(routes, spec, fallbackProvider = '') {
  const text = String(spec ?? '').trim()
  if (text === '') throw new Error('需要一个模型名')
  const slash = text.indexOf('/')
  if (slash > 0) {
    const provider = text.slice(0, slash)
    const model = text.slice(slash + 1)
    const hit = routes.find((route) => route.provider === provider && route.model === model)
    if (hit !== undefined) return hit
    const known = routes.filter((route) => route.provider === provider).map((route) => route.model)
    throw new Error(
      known.length === 0
        ? `路由 ${provider} 没有可用模型（:model 查看路由）`
        : `路由 ${provider} 没有模型 ${model}（可用：${known.join(', ')}）`,
    )
  }
  // A host that cannot enumerate (no credential, no listing endpoint) cannot be
  // consulted; keep the current route and let the turn report the real failure.
  if (routes.length === 0) {
    if (fallbackProvider === '') throw new Error('没有可枚举的模型（:model 查看路由）')
    return { provider: fallbackProvider, model: text }
  }
  const hits = routes.filter((route) => route.model === text)
  if (hits.length === 1) return hits[0]
  if (hits.length > 1) {
    throw new Error(`模型 ${text} 在多个路由下都有：${hits.map((route) => route.provider).join(', ')}；请写 :model <路由>/${text}`)
  }
  throw new Error(`没有路由提供模型 ${text}（:model 列出可用）`)
}

/**
 * Why a resume attempt failed, in terms the transcript can act on.
 *
 * `busy` is the one that matters most: the host holds a cross-process write
 * lock per session, so a session open in the web app cannot be resumed here.
 * That is a fact to explain, not a reason to quietly start a different session.
 * @param {unknown} error - what `agents.resume` rejected with.
 * @returns {'busy'|'missing'|'other'} the class.
 */
export function classifyAdoptError(error) {
  const name = String(error?.name ?? '')
  const code = String(error?.code ?? '')
  const message = String(error?.message ?? error ?? '')
  if (name === 'SessionAlreadyOwnedError' || code === 'EBUSY' || /already owned|EBUSY|busy|in use/i.test(message)) return 'busy'
  if (code === 'ENOENT' || /not found|no such session|missing|unknown session/i.test(message)) return 'missing'
  return 'other'
}

export function openConversation(ctx, handlers = {}) {
  const agents = ctx.get('agents')
  const sessions = ctx.get('sessions')
  const defaultModel = ctx.get('agentDefaultModel')
  const llm = ctx.get('llm')

  let agent
  // The owned handle, not just its agent: `dispose()` drains the loop, flushes
  // and closes the session, and unregisters both from the store. Keeping only
  // the agent leaked one registered Agent per `:new` / `:model` / adopt / tab
  // close, for the life of the process.
  let handle
  let disposers = []
  let picked

  /**
   * Choose a provider that can actually answer.
   *
   * The Web surface signs in with the DeepSeek account; a bundle that inherits
   * only the API-key route has zero models and fails every turn. So prefer an
   * explicit request, then the account route, then whatever the default is —
   * and only accept a provider whose model list is non-empty.
   * @returns {Promise<{provider: string, model: string}>} the chosen route.
   */
  const selection = async () => {
    if (picked !== undefined) return picked
    const wanted = []
    if (process.env.CLINODE_PROVIDER !== undefined) wanted.push(process.env.CLINODE_PROVIDER)
    wanted.push('deepseek-account')
    for (const provider of llm.listProviders()) wanted.push(provider.id ?? provider.name)

    for (const provider of wanted) {
      if (typeof provider !== 'string' || provider === '') continue
      let models = []
      try {
        models = await llm.listModels(provider)
      } catch {
        continue
      }
      if (models.length === 0) continue
      const ids = models.map((model) => model.id ?? model.name).filter(Boolean)
      const model =
        process.env.CLINODE_MODEL ??
        ids.find((id) => /flash/i.test(id)) ??
        ids[0]
      picked = { provider, model }
      return picked
    }

    picked = defaultModel.currentSelection()
    return picked
  }

  /**
   * Take ownership of one live agent.
   * @param {object} created - an AgentHandle (`{agent, dispose}`), or a bare
   *   Agent on hosts whose factory predates the handle.
   * @returns {object} the live Agent.
   */
  function attach(created) {
    const live = created?.agent ?? created
    // A bare Agent has no handle to dispose; keep undefined so `release` falls
    // back to the plain session flush instead of inventing a teardown.
    handle = created?.agent === undefined ? undefined : created
    agent = live

    // Live feed: text deltas and block boundaries, so the pane types itself.
    disposers.push(
      ctx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
        if (subject !== agent) return
        if (frame.type === 'start') {
          handlers.onStreamStart?.({ type: 'start' })
          return
        }
        if (frame.type === 'end') return
        const chunk = frame.chunk
        if (chunk.type === 'text-delta') handlers.onDelta?.(chunk.text)
        else if (chunk.type === 'reasoning-delta') handlers.onReasoning?.(chunk.text)
        else if (chunk.type === 'block-start') handlers.onStreamStart?.({ type: chunk.blockType })
      }),
    )

    // Approval answerer: the service dispatches a waterfall on the agent's own
    // scope, and a listener that resolves to an outcome answers the request.
    const agentCtx = live.ctx ?? live.context
    if (typeof agentCtx?.on === 'function') {
      disposers.push(
        agentCtx.on('approval/request', (request) =>
          new Promise((resolve) => {
            const handled = handlers.onApproval?.(request, resolve)
            if (handled !== true) resolve('unavailable')
          }),
        ),
      )
    }

    // Durable log: turn boundaries, tool traffic and approval asks.
    disposers.push(
      ctx.on('session/event', (session, event) => {
        if (session !== agent.session) return
        handlers.onEvent?.(event)
        if (event.type === 'turn/start') handlers.onState?.('working')
        if (event.type === 'turn/end') handlers.onState?.('idle')
      }),
    )

    return agent
  }

  /**
   * Every (provider, model) pair the host can actually answer on.
   * @returns {Promise<{provider: string, model: string}[]>} the flattened catalogue.
   */
  const catalogue = async () => {
    const routes = []
    for (const provider of llm.listProviders()) {
      const id = provider.id ?? provider.name
      if (typeof id !== 'string' || id === '') continue
      let models = []
      try {
        models = await llm.listModels(id)
      } catch {
        models = []
      }
      for (const model of models) {
        const name = model?.id ?? model?.name
        if (typeof name === 'string' && name !== '') routes.push({ provider: id, model: name })
      }
    }
    return routes
  }

  /**
   * Drop the current Agent and Session, completely.
   *
   * `agents.create` / `agents.resume` hand back an AgentHandle whose `dispose()`
   * stops the loop, drains it, flushes and closes the session, and unregisters
   * both from the store. Calling only `sessions.flush` (the old behaviour) left
   * every replaced Agent registered and alive until the process exited.
   * @returns {Promise<void>} never rejects; a failed teardown must not strand
   *   the terminal or block the switch it is part of.
   */
  const release = async () => {
    for (const stop of disposers) stop()
    disposers = []
    const owned = handle
    const bare = agent
    handle = undefined
    agent = undefined
    if (owned !== undefined) {
      try {
        await owned.dispose()
        return
      } catch {
        // Fall through: the session still has to be flushed.
      }
    }
    if (bare !== undefined) {
      try {
        await sessions.flush(bare.session)
      } catch {
        // A failed flush must not block the caller (switch, restart, exit).
      }
    }
  }

  async function ensureAgent() {
    if (agent !== undefined) return agent
    const current = await selection()
    const created = await agents.create({
      sessionId: `session-${randomUUID()}`,
      meta: { cwd: process.cwd() },
      agentOptions: { provider: current.provider, model: current.model },
    })
    return attach(created)
  }

  return {
    selection,
    sessionId: () => agent?.session?.header?.id,
    /**
     * Switch to a persisted Session: stop listening to the old one and resume
     * the named log through the same registry the launcher uses.
     * @param {string} id - exact Session identity.
     */
    /**
     * Switch to a persisted Session by resuming it.
     *
     * Order matters: resume first, release the old agent only after it worked.
     * A failed resume therefore leaves the current conversation exactly as it
     * was — and, crucially, does **not** fall back to creating a new session.
     * The old code created one, which silently replaced the session id the tab
     * strip remembered; the user's real conversation stayed on disk with
     * nothing pointing at it.
     * @param {string} id - exact Session identity.
     * @returns {Promise<{mode: 'resumed', handle: object}|{mode: 'failed', kind: 'busy'|'missing'|'other', error: unknown}>}
     *   the outcome; `failed` never has side effects.
     */
    async adopt(id) {
      const current = await selection()
      let resumed
      try {
        // A resumed agent must be told its route again: the session log keeps
        // history, not the provider/model pair.
        resumed = await agents.resume({
          resumeSessionId: id,
          agentOptions: { provider: current.provider, model: current.model },
        })
      } catch (error) {
        return { mode: 'failed', kind: classifyAdoptError(error), error }
      }
      await release()
      return { mode: 'resumed', handle: attach(resumed) }
    },
    /** The live Agent, for callers that need the identity (approval policy). */
    current: () => agent,
    /**
     * Make sure an Agent exists without sending anything.
     *
     * Policy switches and other Agent-scoped settings must work before the first
     * message, so this creates the Agent on demand.
     * @returns {Promise<object>} the live Agent.
     */
    ensure: () => ensureAgent(),
    /**
     * Send one user message and let the turn run in the background; progress
     * arrives through the handlers, not through this promise.
     * @param {string} text - the typed text.
     * @param {object[]} [parts] - durable attachment parts ({type:'file'|'image', attachment}).
     */
    async send(text, parts = []) {
      const live = await ensureAgent()
      handlers.onState?.('working')
      live.followup(await userMessage(text, parts))
    },
    /**
     * Route a `:model` argument and drop the live Agent so the next send uses it.
     *
     * The route is resolved *before* the current Agent is torn down: a typo must
     * not cost you the conversation you were in the middle of.
     * @param {string} spec - a model id, or `provider/model`.
     * @returns {Promise<{provider: string, model: string}>} the route now selected.
     */
    async setModel(spec) {
      const current = await selection()
      const route = pickRoute(await catalogue(), spec, current.provider)
      picked = route
      await release()
      return picked
    },
    /**
     * Forget the current Agent and Session: the next send starts a new one.
     * @returns {Promise<void>} resolves once the old agent is torn down.
     */
    async restart() {
      await release()
    },
    /**
     * Stop the turn in progress, if any.
     *
     * `Agent.cancel` is the host's own "user stop": it aborts the live turn and,
     * with `keepInbox`, leaves queued messages for a later turn instead of
     * discarding them. The app exposed no way to reach it, so a runaway turn
     * could only be escaped by killing the process — losing the conversation.
     * @param {object} [options] - {keepInbox}; queued input survives when true.
     * @returns {boolean} false when no live Agent could take the request.
     */
    cancel(options = {}) {
      if (agent === undefined || typeof agent.cancel !== 'function') return false
      try {
        agent.cancel({ kind: 'user' }, options)
        return true
      } catch {
        // A host that rejects the cause must not throw into the key handler.
        return false
      }
    },
    dispose: () => release(),
  }
}
