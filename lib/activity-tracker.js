/**
 * Per-agent activity tracker: the two gates that keep memory injection polite.
 *
 * 1. **`hasUserSpoken(id)`** — becomes true on the first REAL user message
 *    (`source.kind === 'user'`). Gates "don't inject until the user actually
 *    asks something".
 * 2. **`isActive(id)`** — the live root agent that most recently received a
 *    real user message. Gates "only the currently active session injects".
 *
 * The host has no "focused session" signal (that is a browser-side concept),
 * so "active" is proxied by the most recent user message — a session the user
 * is not talking to stops being active the moment they speak elsewhere.
 *
 * `shouldInject(id, config)` folds both gates (plus the config toggles) into
 * one predicate, shared by the boot block, the recall nudge and the digest
 * guard so the three never disagree.
 *
 * The tracker also keeps the text of the latest real user message per agent:
 * on-demand retrieval (lib/retrieval.js) needs a query, and the prompt
 * builder only sees the agent, not the message payload.
 *
 * @module dsh-plugin-memory/activity-tracker
 */

import { extractMessageContext, stripInjectedContextBlocks } from './sender-scope.js'

/** Flatten the text out of an inbox message payload (best effort). */
export function messageText(message) {
  if (message === null || typeof message !== 'object') return ''
  const content = message.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .join('\n')
  }
  if (typeof content?.text === 'string') return content.text
  if (typeof message.text === 'string') return message.text
  return ''
}

/**
 * @typedef {object} ActivityTrackerOptions
 * @property {unknown} [agents] optional live-agent registry, used only to skip
 *   disposed agents when deciding the active one
 * @property {{ info?: Function, warn?: Function }} [logger]
 */

export class ActivityTracker {
  constructor(options = {}) {
    this.agents = options.agents
    this.logger = options.logger
    /** @type {Map<string, { agent: object, hasUserSpoken: boolean, lastUserSeq: number, stop?: Function }>} */
    this.states = new Map()
    this.seq = 0
    this.disposed = false
  }

  /**
   * Wire one live root agent's inbox feed into the tracker. Idempotent per
   * agent identity.
   * @param {object} agent live agent ({ id, ctx })
   */
  attach(agent) {
    const existing = this.states.get(agent.id)
    if (existing && existing.agent === agent) return
    const entry = { agent, hasUserSpoken: false, lastUserSeq: 0, running: false, stop: undefined }
    const stopInbox = agent.ctx?.on?.('agent/inbox/inserted', ({ message }) => {
      if (message?.source?.kind !== 'user') return
      const msgCtx = extractMessageContext(message)
      const cleanText = stripInjectedContextBlocks(messageText(message))
      this.noteUserMessage(agent.id, cleanText, msgCtx.senderId, msgCtx)
    })
    // #12: an in-flight turn keeps its memory seat even if another session
    // receives a user message first. `agent/status` is the host's idle/running
    // signal; hosts without it simply keep the old single-winner behavior.
    const stopStatus = agent.ctx?.on?.('agent/status', ({ status }) => {
      const state = this.states.get(agent.id)
      if (state !== entry) return
      entry.running = status === 'running'
    })
    entry.stop = () => {
      stopInbox?.()
      stopStatus?.()
    }
    this.states.set(agent.id, entry)
  }

  /**
   * Record a real user message against one agent (monotonic order).
   * @param {string} id
   * @param {string} [text] latest user text, used as the retrieval query
   * @param {string} [senderId] structured sender id extracted from this message
   * @param {{ senderId?: string, channel?: string, conversationType?: string, chatId?: string }} [senderMeta]
   */
  noteUserMessage(id, text, senderId, senderMeta) {
    const entry = this.states.get(id)
    if (!entry) return
    entry.hasUserSpoken = true
    entry.lastUserSeq = ++this.seq
    if (typeof text === 'string') entry.lastUserText = text.slice(0, 2000)
    // Reset to undefined when a message arrives without senderId so fallback
    // to the global store never leaks the previous sender's identity.
    const normalizedSender = typeof senderId === 'string' && senderId.length > 0 ? senderId : undefined
    entry.lastSenderId = normalizedSender
    if (senderMeta && typeof senderMeta === 'object') {
      entry.lastSenderMeta = { ...senderMeta, senderId: normalizedSender }
    } else if (normalizedSender !== undefined) {
      entry.lastSenderMeta = { senderId: normalizedSender }
    } else {
      entry.lastSenderMeta = undefined
    }
  }

  /**
   * Latest structured sender id for one agent (undefined when absent).
   * @param {string} id
   * @returns {string | undefined}
   */
  lastSenderId(id) {
    const entry = this.states.get(id)
    return entry?.lastSenderId
  }

  /**
   * Latest structured sender/channel/conversation context for one agent.
   * @param {string} id
   * @returns {{ senderId?: string, channel?: string, conversationType?: string, chatId?: string } | undefined}
   */
  lastSenderContext(id) {
    const entry = this.states.get(id)
    return entry?.lastSenderMeta
  }

  /**
   * Latest real user message text for one agent (empty string when unknown).
   * @param {string} id
   * @returns {string}
   */
  lastUserMessage(id) {
    const entry = this.states.get(id)
    return entry?.lastUserText ?? ''
  }

  /** Unsubscribe and drop one agent's state. */
  detach(id) {
    const entry = this.states.get(id)
    if (!entry) return
    try {
      entry.stop?.()
    } catch (error) {
      this.logger?.warn?.(`memory: detach listener failed for "${id}": ${error instanceof Error ? error.message : String(error)}`)
    }
    this.states.delete(id)
  }

  /** Whether the agent has ever received a real user message. */
  hasUserSpoken(id) {
    return this.states.get(id)?.hasUserSpoken === true
  }

  /**
   * Whether `id` is the live agent that most recently received a real user
   * message. A never-spoken-to agent is never active.
   */
  isActive(id) {
    const entry = this.states.get(id)
    if (!entry || !entry.hasUserSpoken) return false
    // #12: once a turn is running, other sessions speaking must not yank the
    // memory block out of this turn's later prompt builds. An explicit
    // /memory off still wins because sessionEnabled() runs before this gate.
    if (entry.running) return true
    let winner
    let latest = 0
    for (const [agentId, state] of this.states) {
      if (!state.hasUserSpoken) continue
      if (this.agents && this.agents.get(agentId) === undefined) continue
      if (state.lastUserSeq > latest) {
        latest = state.lastUserSeq
        winner = agentId
      }
    }
    return winner === id
  }

  /** The live agent that most recently received a real user message, or
   * `undefined` when nobody has spoken yet. */
  activeId() {
    let winner
    let latest = 0
    for (const [id, state] of this.states) {
      if (!state.hasUserSpoken) continue
      if (this.agents && this.agents.get(id) === undefined) continue
      if (state.lastUserSeq > latest) {
        latest = state.lastUserSeq
        winner = id
      }
    }
    return winner
  }

  /**
   * Fold the two gates + config toggles into one predicate. With both toggles
   * off, always inject (backward compatible).
   * @param {string} id agent id
   * @param {{ deferUntilUserSpeaks?: boolean, activeSessionOnly?: boolean }} config
   */
  shouldInject(id, config = {}) {
    if (config.deferUntilUserSpeaks !== false && !this.hasUserSpoken(id)) return false
    if (config.activeSessionOnly !== false && !this.isActive(id)) return false
    return true
  }

  /** Detach every tracked agent. */
  dispose() {
    this.disposed = true
    for (const id of [...this.states.keys()]) this.detach(id)
  }
}
