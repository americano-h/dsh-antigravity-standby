import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { StandbyRepository } from '../persistence/repository.ts'
import { acpPermissionScope, protocolObject, protocolString } from '../protocol/adapter.ts'
import { asJson } from '../events/projector.ts'
import type { ApprovalRecord, CommitInput, JsonValue, RequestEntry, StandbyDocument, StandbyErrorReason } from '../types.ts'

type Repository = Pick<StandbyRepository, 'get' | 'commit' | 'list' | 'subscribe'>
type Pending = { agentId: string; generation: number; turnId: string; approvalId: string; token: string; resolve: (value: unknown) => void; reject: (error: unknown) => void }
const error = (reason: StandbyErrorReason, message: string) => new RemoteError(`antigravityStandby/${reason}`, message, { stage: 'approval', requiresUserAction: true })
const expired = () => error('APPROVAL_EXPIRED', 'This approval request is no longer active.')
const invalid = () => error('PROTOCOL_UNSUPPORTED', 'Unsupported approval request or decision.')

interface AcpOption {
  optionId: string
  name?: string
  kind?: string
}

function parseAcpOptions(raw: unknown): AcpOption[] {
  if (!Array.isArray(raw) || !raw.length) return [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }]
  const parsed: AcpOption[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const rec = entry as Record<string, unknown>
    if (typeof rec.optionId !== 'string' || !rec.optionId) continue
    parsed.push({
      optionId: rec.optionId,
      ...(typeof rec.name === 'string' ? { name: rec.name } : {}),
      ...(typeof rec.kind === 'string' ? { kind: rec.kind } : {}),
    })
  }
  return parsed.length ? parsed : [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }]
}

/** Owns each handler's unique pending Promise. UI authorization belongs to the parent Remote guard. */
export class ApprovalBroker {
  readonly diagnostics: string[] = []
  private readonly pending = new Map<string, Pending>()
  private readonly tokens = new Map<string, string>()
  private readonly replied = new Set<string>()
  private readonly invalidated = new Map<string, number>()
  private readonly tails = new Map<string, Promise<void>>()
  private readonly background = new Set<Promise<void>>()
  private readonly failures: unknown[] = []
  private readonly unsubscribe: () => void
  private readonly childApprovals = new Map<AbortController, string>()
  private closed = false
  private disposal?: Promise<void>
  constructor(private readonly repo: Repository, private readonly askChild?: (id: string, reason: string, signal: AbortSignal) => Promise<boolean>) {
    this.unsubscribe = repo.subscribe(doc => {
      if (this.closed) return
      const stale = doc.approvals.some(value => this.activeState(value) && !this.valid(doc, value.generation, value.conversationId, value.turnId))
      if (stale) this.observe(this.run(doc.record.agentId, () => this.expireInside(doc.record.agentId, 'request-no-longer-active', false)))
    })
  }
  private activeState(value: ApprovalRecord): boolean { return value.state === 'pending' || value.state === 'reply_prepared' }
  private valid(doc: StandbyDocument, generation: number, conversationId: string, turnId: string): boolean {
    return !this.closed && this.invalidated.get(doc.record.agentId) !== generation && doc.record.generation === generation && doc.record.conversationId === conversationId && doc.record.activeTurnId === turnId && doc.record.lifecycle === 'active' && !doc.record.parentFrozen && !doc.outcomes.some(value => value.turnId === turnId)
  }
  private run<T>(agentId: string, action: () => Promise<T>): Promise<T> {
    const task = (this.tails.get(agentId) ?? Promise.resolve()).then(action)
    const tail = task.then(() => undefined, () => undefined)
    this.tails.set(agentId, tail)
    void tail.then(() => { if (this.tails.get(agentId) === tail) this.tails.delete(agentId) })
    return task
  }
  private observe(task: Promise<void>): void {
    const owned = task.catch(cause => { this.failures.push(cause); this.diagnostics.push('approval.expire-failed') })
    this.background.add(owned)
    void owned.then(() => this.background.delete(owned))
  }

  /** Persists or forwards an ACP permission request; read-only turns unconditionally deny. */
  async handle(agentId: string, generation: number, method: string, params: unknown, requestToken: string): Promise<unknown> {
    if (method !== 'session/request_permission') throw invalid()
    if (this.closed) throw expired()
    const raw = protocolObject(params)
    const conversationId = protocolString(raw.sessionId)
    protocolString(requestToken)
    const options = parseAcpOptions(raw.options)
    const allowOpt = options.find(opt => opt.kind === 'allow_once') ?? options.find(opt => opt.optionId === 'allow')
    const denyOpt = options.find(opt => opt.kind === 'reject_once') ?? options.find(opt => opt.optionId === 'deny') ?? options[options.length - 1]!
    const denyResponse = { outcome: { outcome: 'selected', optionId: denyOpt.optionId } }

    const doc = this.repo.get(agentId)
    const record = doc.record
    const turnId = record.activeTurnId
    if (!turnId || !this.valid(doc, generation, conversationId, turnId)) throw expired()
    if (record.sandbox === 'read-only') return denyResponse

    const scope = acpPermissionScope(raw)
    if (record.nativeChild) {
      const messages = doc.messages.filter(message => message.agyTurnId === turnId)
      if (!messages.length || messages.some(message => message.readOnly !== false) || !allowOpt || !this.askChild) {
        return denyResponse
      }
      const controller = new AbortController()
      this.childApprovals.set(controller, agentId)
      const cancel = this.repo.subscribe(next => {
        if (next.record.agentId === agentId && !this.valid(next, generation, conversationId, turnId)) controller.abort()
      })
      try {
        const toolKind = isObject(raw.toolCall) && typeof raw.toolCall.kind === 'string' ? raw.toolCall.kind : 'command'
        const allowed = await this.askChild(agentId, 'Antigravity · ' + toolKind + '\n' + JSON.stringify(scope), controller.signal)
        if (allowed && this.valid(this.repo.get(agentId), generation, conversationId, turnId)) {
          return { outcome: { outcome: 'selected', optionId: allowOpt.optionId } }
        }
        return denyResponse
      } finally { cancel(); this.childApprovals.delete(controller) }
    }

    const availableDecisions = options.map(opt => asJson(opt.optionId))
    let resolve!: Pending['resolve']
    let reject!: Pending['reject']
    const response = new Promise<unknown>((yes, no) => { resolve = yes; reject = no })
    void response.catch(() => undefined)
    const approvalId = randomUUID()
    const toolKind = isObject(raw.toolCall) && raw.toolCall.kind === 'edit' ? 'file' : 'command'
    try {
      await this.run(agentId, async () => {
        const latest = this.repo.get(agentId)
        if (!this.valid(latest, generation, conversationId, turnId)) throw expired()
        if (this.tokens.has(requestToken) || latest.approvals.some(value => value.requestToken === requestToken)) throw invalid()
        const approval: ApprovalRecord = {
          approvalId, agentId: latest.record.agentId, conversationId: latest.record.conversationId!,
          turnId, requestToken, generation, kind: toolKind, scope, availableDecisions,
          state: 'pending', decision: null, createdAt: new Date().toISOString(),
        }
        const handler: Pending = { agentId, generation, turnId, approvalId, token: requestToken, resolve, reject }
        this.pending.set(approvalId, handler)
        this.tokens.set(requestToken, approvalId)
        try {
          await this.repo.commit(agentId, {
            facts: [
              { type: 'approval.pending', approval },
              { type: 'execution.changed', execution: latest.record.execution === 'stopping' ? 'stopping' : 'waiting_approval' },
            ],
            events: [{ generation, turnId: approval.turnId, itemId: null, kind: 'approval.pending', data: asJson(approval) }],
          })
        } catch (cause) { this.remove(handler); reject(cause); throw cause }
        if (!this.valid(this.repo.get(agentId), generation, conversationId, turnId)) await this.expireInside(agentId, 'request-no-longer-active', true)
      })
    } catch (cause) { reject(cause); throw cause }
    return response
  }

  private remove(handler: Pending): void { this.pending.delete(handler.approvalId); this.tokens.delete(handler.token) }

  reply(agentId: string, generation: number, approvalId: string, decision: JsonValue, requestId: string, request?: RequestEntry): Promise<void> {
    return this.run(agentId, async () => {
      protocolString(requestId)
      const selected = asJson(decision)
      let doc = this.repo.get(agentId)
      const approval = doc.approvals.find(value => value.approvalId === approvalId)
      if (!approval || !this.valid(doc, generation, approval.conversationId, approval.turnId) || approval.generation !== generation || !this.activeState(approval)) throw expired()
      const operationId = `approval.reply:${createHash('sha256').update(JSON.stringify([agentId, requestId])).digest('hex')}`
      const existing = doc.intents.find(value => value.operationId === operationId)
      if (existing && (existing.approvalId !== approvalId || !isDeepStrictEqual(approval.decision, selected))) throw error('REQUEST_ID_CONFLICT', 'The request identity was already used with different input.')
      if (approval.state === 'reply_prepared') {
        if (!this.replied.has(approvalId)) { await this.expireInside(agentId, 'handler-unavailable', true); throw expired() }
        if (!isDeepStrictEqual(approval.decision, selected)) throw error('REQUEST_ID_CONFLICT', 'This approval already has a different prepared reply.')
        return
      }
      const handler = this.pending.get(approvalId)
      if (!handler || handler.generation !== generation || handler.token !== approval.requestToken) {
        await this.expireInside(agentId, 'handler-unavailable', false)
        throw expired()
      }
      if (typeof selected !== 'string' || !approval.availableDecisions.some(value => isDeepStrictEqual(value, selected))) throw invalid()
      doc = await this.repo.commit(agentId, {
        facts: [{ type: 'intent.prepared', intent: { operationId, kind: 'approval.reply', generation, messageId: null, turnId: approval.turnId, approvalId, state: 'prepared', createdAt: new Date().toISOString() } }, { type: 'approval.changed', approvalId, state: 'reply_prepared', decision: selected }],
        events: [{ generation, turnId: approval.turnId, itemId: null, kind: 'approval.resolved', data: { approvalId, state: 'reply_prepared', decision: selected, transportAcknowledged: false } }],
        ...(request ? { request } : {}),
      })
      if (!this.valid(doc, generation, approval.conversationId, approval.turnId)) {
        await this.expireInside(agentId, 'request-no-longer-active', true)
        throw expired()
      }
      this.remove(handler)
      this.replied.add(approvalId)
      handler.resolve({ outcome: { outcome: 'selected', optionId: selected } })
    })
  }

  private async expireInside(agentId: string, reason: string, all: boolean): Promise<void> {
    const doc = this.repo.get(agentId)
    const approvals = doc.approvals.filter(value => this.activeState(value) && (all || !this.valid(doc, value.generation, value.conversationId, value.turnId) || (value.state === 'pending' && !this.pending.has(value.approvalId))))
    if (!approvals.length) return
    const facts: CommitInput['facts'] = approvals.map(value => ({ type: 'approval.changed', approvalId: value.approvalId, state: 'expired' }))
    for (const intent of doc.intents) if (intent.kind === 'approval.reply' && intent.state === 'prepared' && approvals.some(value => value.approvalId === intent.approvalId)) facts.push({ type: 'intent.settled', operationId: intent.operationId, state: 'unknown' })
    try {
      await this.repo.commit(agentId, { facts, events: approvals.map(value => ({ generation: value.generation, turnId: value.turnId, itemId: null, kind: 'approval.resolved', data: { approvalId: value.approvalId, state: 'expired', reason } })) })
    } finally {
      for (const approval of approvals) {
        this.replied.delete(approval.approvalId)
        const handler = this.pending.get(approval.approvalId)
        if (handler) { this.remove(handler); handler.reject(expired()) }
      }
    }
  }

  invalidate(agentId: string, reason: string): Promise<void> {
    for (const [controller, child] of this.childApprovals) if (child === agentId) controller.abort()
    this.invalidated.set(agentId, this.repo.get(agentId).record.generation)
    return this.run(agentId, () => this.expireInside(agentId, reason, true))
  }

  dispose(): Promise<void> {
    if (!this.disposal) {
      this.closed = true
      for (const controller of this.childApprovals.keys()) controller.abort()
      this.unsubscribe()
      this.disposal = (async () => {
        await Promise.all([...this.tails.values(), ...this.background])
        const ids = new Set(this.repo.list().filter(doc => doc.approvals.some(value => this.activeState(value))).map(doc => doc.record.agentId))
        const results = await Promise.allSettled([...ids].map(id => this.invalidate(id, 'broker-disposed')))
        for (const handler of this.pending.values()) { this.remove(handler); handler.reject(expired()) }
        const failure = results.find(value => value.status === 'rejected')
        if (failure?.status === 'rejected') throw failure.reason
        if (this.failures.length) throw this.failures[0]
      })()
    }
    return this.disposal
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
