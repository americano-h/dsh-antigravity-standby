import { randomUUID } from 'node:crypto'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { AgentId, CommitInput, StandbyDocument, StandbyEvent, StandbyFact, WriteReceipt } from '../types.ts'
import { safeAgentId, StandbyJournal, storeError } from './journal.ts'
import type { JournalHead, JournalOptions } from './journal.ts'

type Listener = (document: StandbyDocument, events: StandbyEvent[]) => void
type Predicate = (value: unknown) => boolean
const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const string: Predicate = value => typeof value === 'string'
const boolean: Predicate = value => typeof value === 'boolean'
const integer: Predicate = value => Number.isSafeInteger(value) && Number(value) >= 0
const date: Predicate = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
const nullable = (predicate: Predicate): Predicate => value => value === null || predicate(value)
const oneOf = (...values: string[]): Predicate => value => typeof value === 'string' && values.includes(value)
const array = (predicate: Predicate): Predicate => value => Array.isArray(value) && value.every(predicate)
const shape = (fields: Record<string, Predicate>): Predicate => value => object(value) && Object.entries(fields).every(([key, predicate]) => predicate(value[key]))
const json: Predicate = value => value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) || (Array.isArray(value) && value.every(json)) || (object(value) && Object.values(value).every(json))

const execution = oneOf('idle', 'queued', 'starting', 'running', 'waiting_approval', 'waiting_input', 'stopping', 'paused', 'recovery_required', 'unavailable')
const delivery = oneOf('queued', 'dispatch_prepared', 'submitted', 'steered', 'completed', 'failed', 'cancelled', 'delivery_unknown')
const intentState = oneOf('prepared', 'confirmed', 'rejected', 'unknown')
const approvalState = oneOf('pending', 'reply_prepared', 'resolved', 'expired', 'unknown')
const validUsage: Predicate = value => value === undefined || value === null || (object(value) && integer(value.inputTokens) && integer(value.outputTokens) && integer(value.totalTokens))
const outcome: Predicate = value => shape({ turnId: string, status: oneOf('completed', 'failed', 'interrupted'), text: string, partial: boolean, selection: oneOf('final_answer', 'latest_null_phase', 'empty'), errorCode: nullable(string), completedAt: date })(value) && validUsage((value as Record<string, unknown>).usage)

const record = shape({
  schemaVersion: value => value === 1,
  agentId: string,
  name: string,
  hostProfileId: string,
  parentSessionId: string,
  workspaceId: string,
  cwdRealpath: string,
  conversationId: nullable(string),
  agyHomeFingerprint: string,
  runtimeVersion: string,
  lifecycle: oneOf('active', 'archived'),
  execution,
  queuePaused: boolean,
  parentFrozen: boolean,
  activeTurnId: nullable(string),
  lastOutcome: nullable(outcome),
  nextEventSeq: value => integer(value) && Number(value) >= 1,
  revision: integer,
  generation: integer,
  createdAt: date,
  updatedAt: date,
  actualModel: nullable(string),
  diagnosticCode: nullable(string),
  sandbox: value => value === undefined || value === 'read-only' || value === 'workspace-write',
})
const messageFields = shape({
  messageId: string,
  agentId: string,
  requestId: string,
  source: oneOf('human', 'parent_agent'),
  deliveryMode: oneOf('queue', 'steer'),
  text: string,
  state: delivery,
  agyTurnId: nullable(string),
  enqueuedSeq: integer,
  createdAt: date,
  replacesMessageId: nullable(string),
})
const message: Predicate = value => object(value) && messageFields(value) && (value.model === undefined || nullable(string)(value.model)) &&
  (value.readOnly === undefined || boolean(value.readOnly)) &&
  (value.delegatedPermission === undefined || oneOf('read-only', 'workspace-write', 'auto', 'danger-full-access')(value.delegatedPermission))
const intent = shape({
  operationId: string,
  kind: oneOf('session.start', 'turn.start', 'turn.steer', 'turn.interrupt', 'approval.reply'),
  generation: integer,
  messageId: nullable(string),
  turnId: nullable(string),
  approvalId: nullable(string),
  state: intentState,
  createdAt: date,
})
const approval = shape({
  approvalId: string,
  agentId: string,
  conversationId: string,
  turnId: string,
  requestToken: string,
  generation: integer,
  kind: oneOf('command', 'file', 'question'),
  scope: json,
  availableDecisions: array(json),
  options: value => value === undefined || array(shape({
    optionId: value => typeof value === 'string' && value.length > 0,
    name: value => value === undefined || string(value),
    kind: value => value === undefined || string(value),
  }))(value),
  state: approvalState,
  decision: json,
  createdAt: date,
})
const item = shape({ itemId: string, turnId: string, kind: string, phase: nullable(string), text: string, bytesSeen: integer, truncated: boolean, completed: boolean, details: json })
const notification = shape({ completionId: string, turnId: string, terminalRevision: integer, state: oneOf('pending', 'claimed'), createdAt: date })
const receipt = shape({ requestId: string, agentId: string, accepted: boolean, deliveryState: string, revision: integer })
const request = shape({ key: value => string(value) && String(value).length > 0, hash: value => string(value) && String(value).length > 0, receipt })
const eventKind = oneOf('message.accepted', 'message.delivery', 'agent.state', 'assistant.delta', 'assistant.completed', 'command.started', 'command.output', 'command.completed', 'tool.activity', 'file.changed', 'approval.pending', 'approval.resolved', 'turn.terminal', 'recovery.required', 'output.truncated', 'agent.renamed', 'agent.lifecycle', 'result.claimed')
const inputEvent = shape({ generation: integer, turnId: nullable(string), itemId: nullable(string), kind: eventKind, data: json })

function ensure(valid: boolean): asserts valid { if (!valid) throw storeError('STORE_CORRUPT', 'reducer.validation') }
function optional(raw: Record<string, unknown>, field: string, predicate: Predicate): void { ensure(!(field in raw) || predicate(raw[field])) }

function validateFact(value: unknown): asserts value is StandbyFact {
  ensure(object(value) && typeof value.type === 'string')
  switch (value.type) {
    case 'created': ensure(record(value.record) && message(value.message)); break
    case 'message.accepted': ensure(message(value.message)); break
    case 'message.delivery': ensure(string(value.messageId) && delivery(value.state)); optional(value, 'turnId', nullable(string)); optional(value, 'deliveryMode', oneOf('queue', 'steer')); break
    case 'execution.changed': ensure(execution(value.execution)); optional(value, 'queuePaused', boolean); optional(value, 'activeTurnId', nullable(string)); optional(value, 'generation', integer); optional(value, 'parentFrozen', boolean); optional(value, 'diagnosticCode', nullable(string)); break
    case 'session.bound': optional(value, 'runtimeVersion', string); ensure(string(value.conversationId) && nullable(string)(value.actualModel)); break
    case 'intent.prepared': ensure(intent(value.intent)); break
    case 'intent.settled': ensure(string(value.operationId) && intentState(value.state)); break
    case 'item.updated': ensure(item(value.item)); break
    case 'turn.terminal': ensure(outcome(value.outcome) && notification(value.notification) && object(value.outcome) && object(value.notification) && value.outcome.turnId === value.notification.turnId); break
    case 'approval.pending': ensure(approval(value.approval)); break
    case 'approval.changed': ensure(string(value.approvalId) && approvalState(value.state)); optional(value, 'decision', json); break
    case 'name.changed': ensure(string(value.name)); break
    case 'lifecycle.changed': ensure(oneOf('active', 'archived')(value.lifecycle)); break
    case 'result.claimed': ensure(string(value.completionId)); break
    case 'result.routed': ensure(string(value.completionId) && oneOf('wake', 'silent', 'budget')(value.route)); break
    default: throw storeError('STORE_CORRUPT', 'reducer.schema')
  }
}

function validateInput(value: unknown): asserts value is CommitInput {
  ensure(object(value) && Array.isArray(value.facts))
  value.facts.forEach(validateFact)
  optional(value, 'events', array(inputEvent))
  optional(value, 'request', request)
}

function required<T>(values: T[], predicate: (value: T) => boolean): T {
  const result = values.find(predicate)
  ensure(result !== undefined)
  return result
}

function upsert<T>(values: T[], value: T, predicate: (value: T) => boolean): void {
  const index = values.findIndex(predicate)
  if (index < 0) values.push(value)
  else values[index] = value
}

/** Pure reducer shared by durable replay and live commits. Each transaction advances revision once. */
export function reduceStandby(previous: StandbyDocument | undefined, agentId: string, input: CommitInput, at: string): { document: StandbyDocument; events: StandbyEvent[] } {
  validateInput(input)
  let document = previous ? structuredClone(previous) : undefined
  const revision = (previous?.record.revision ?? 0) + 1
  for (const fact of input.facts) {
    if (fact.type === 'created') {
      ensure(!document && fact.record.agentId === agentId && fact.message.agentId === agentId)
      document = { record: structuredClone(fact.record), messages: [structuredClone(fact.message)], intents: [], approvals: [], items: [], outcomes: [], notifications: [], requests: [], events: [] }
      document.record.nextEventSeq = 1
      continue
    }
    ensure(document !== undefined)
    switch (fact.type) {
      case 'message.accepted': ensure(fact.message.agentId === agentId && !document.messages.some(value => value.messageId === fact.message.messageId)); document.messages.push(structuredClone(fact.message)); break
      case 'message.delivery': {
        const value = required(document.messages, value => value.messageId === fact.messageId)
        value.state = fact.state
        if (fact.turnId !== undefined) value.agyTurnId = fact.turnId
        if (fact.deliveryMode !== undefined) value.deliveryMode = fact.deliveryMode
        break
      }
      case 'execution.changed':
        document.record.execution = fact.execution
        if (fact.queuePaused !== undefined) document.record.queuePaused = fact.queuePaused
        if (fact.activeTurnId !== undefined) document.record.activeTurnId = fact.activeTurnId
        if (fact.generation !== undefined) { ensure(fact.generation >= document.record.generation); document.record.generation = fact.generation }
        if (fact.parentFrozen !== undefined) document.record.parentFrozen = fact.parentFrozen
        if (fact.diagnosticCode !== undefined) document.record.diagnosticCode = fact.diagnosticCode
        break
      case 'session.bound':
        if (fact.runtimeVersion) document.record.runtimeVersion = fact.runtimeVersion
        document.record.conversationId = fact.conversationId
        document.record.actualModel = fact.actualModel
        break
      case 'intent.prepared': ensure(!document.intents.some(value => value.operationId === fact.intent.operationId)); document.intents.push(structuredClone(fact.intent)); break
      case 'intent.settled': required(document.intents, value => value.operationId === fact.operationId).state = fact.state; break
      case 'item.updated': upsert(document.items, structuredClone(fact.item), value => value.itemId === fact.item.itemId && value.turnId === fact.item.turnId); break
      case 'turn.terminal':
        if (!document.outcomes.some(value => value.turnId === fact.outcome.turnId)) {
          document.outcomes.push(structuredClone(fact.outcome))
          document.record.lastOutcome = structuredClone(fact.outcome)
          ensure(!document.notifications.some(value => value.completionId === fact.notification.completionId))
          document.notifications.push({ ...structuredClone(fact.notification), terminalRevision: revision })
        }
        break
      case 'approval.pending': ensure(fact.approval.agentId === agentId && !document.approvals.some(value => value.approvalId === fact.approval.approvalId)); document.approvals.push(structuredClone(fact.approval)); break
      case 'approval.changed': {
        const value = required(document.approvals, value => value.approvalId === fact.approvalId)
        value.state = fact.state
        if (fact.decision !== undefined) value.decision = structuredClone(fact.decision)
        break
      }
      case 'name.changed': document.record.name = fact.name; break
      case 'lifecycle.changed': document.record.lifecycle = fact.lifecycle; break
      case 'result.routed': required(document.notifications, value => value.completionId === fact.completionId).report = { route: fact.route, at }; break
      case 'result.claimed': required(document.notifications, value => value.completionId === fact.completionId).state = 'claimed'; break
    }
  }
  ensure(document !== undefined)
  document.record.revision = revision
  document.record.updatedAt = at
  if (input.request) {
    ensure(input.request.receipt.agentId === agentId && !document.requests.some(value => value.key === input.request?.key))
    document.requests.push({ ...structuredClone(input.request), receipt: { ...structuredClone(input.request.receipt), revision } })
  }
  const events = (input.events ?? []).map(value => {
    const seq = document.record.nextEventSeq++
    return { ...structuredClone(value), agentId: document.record.agentId, seq, eventId: `${agentId}:${seq}`, at, conversationId: document.record.conversationId }
  })
  document.events.push(...events)
  return { document, events }
}

/** Single owner of profile writes and subscriptions. close drains accepted commits before releasing the lock. */
export class StandbyRepository {
  readonly storeGeneration = randomUUID()
  readonly diagnostics: string[] = []
  private readonly documents = new Map<string, StandbyDocument>()
  private readonly heads = new Map<string, JournalHead>()
  private readonly requests = new Map<string, { hash: string; receipt: WriteReceipt }>()
  private readonly corrupt = new Set<string>()
  private readonly listeners = new Set<Listener>()
  private tail: Promise<void> = Promise.resolve()
  private frozen = false
  private closing = false
  private closePromise: Promise<void> | undefined
  private constructor(private readonly journal: StandbyJournal) {}
  static async open(root: string, options: JournalOptions = {}): Promise<StandbyRepository> {
    const journal = await StandbyJournal.open(root, options)
    const repository = new StandbyRepository(journal)
    try {
      for (const id of await journal.agentIds()) {
        try {
          let document: StandbyDocument | undefined
          const { head } = await journal.replay(id, entry => {
            validateInput(entry.payload.input)
            if (entry.payload.input.request && repository.requests.has(entry.payload.input.request.key)) throw storeError('STORE_CORRUPT', 'request.replay-conflict')
            document = reduceStandby(document, id, entry.payload.input, entry.payload.at).document
          })
          if (document) {
            for (const entry of document.requests) {
              if (repository.requests.has(entry.key)) throw storeError('STORE_CORRUPT', 'request.replay-conflict')
            }
            repository.documents.set(id, document)
            for (const entry of document.requests) repository.requests.set(entry.key, { hash: entry.hash, receipt: entry.receipt })
          }
          repository.heads.set(id, head)
        } catch (error) {
          if (!(error instanceof RemoteError) || error.code !== 'antigravityStandby/STORE_CORRUPT') throw error
          repository.corrupt.add(id)
          repository.diagnostics.push('journal.replay-corrupt')
        }
      }
      return repository
    } catch (error) {
      await journal.close()
      if (error instanceof RemoteError) throw error
      throw storeError('STORE_CORRUPT', 'store.replay')
    }
  }
  list(): StandbyDocument[] {
    if (this.corrupt.size) throw storeError('STORE_CORRUPT', 'store.list')
    return [...this.documents.values()].map(value => structuredClone(value))
  }
  get(id: AgentId | string): StandbyDocument {
    safeAgentId(id)
    if (this.corrupt.has(id)) throw storeError('STORE_CORRUPT', 'store.get')
    const document = this.documents.get(id)
    if (!document) throw new RemoteError('antigravityStandby/THREAD_NOT_FOUND', 'The standby does not exist.', { stage: 'store.get', requiresUserAction: false })
    return structuredClone(document)
  }
  findRequest(key: string, hash: string): WriteReceipt | null {
    if (this.corrupt.size) throw storeError('STORE_CORRUPT', 'request.lookup')
    const value = this.requests.get(key)
    if (!value) return null
    if (value.hash !== hash) throw new RemoteError('antigravityStandby/REQUEST_ID_CONFLICT', 'The request identity was already used with different input.', { stage: 'request.lookup', requiresUserAction: false })
    return structuredClone(value.receipt)
  }
  commit(id: AgentId | string, input: CommitInput): Promise<StandbyDocument> {
    if (this.closing || this.frozen) return Promise.reject(storeError('STORE_WRITE_FAILED', this.closing ? 'store.closed' : 'store.frozen'))
    let captured: CommitInput
    try { safeAgentId(id); validateInput(input); captured = structuredClone(input) } catch (error) { return Promise.reject(error) }
    const operation = this.tail.then(async () => {
      if (this.frozen) throw storeError('STORE_WRITE_FAILED', 'store.frozen')
      if (this.corrupt.has(id)) throw storeError('STORE_CORRUPT', 'store.commit')
      if (captured.request) {
        const existing = this.findRequest(captured.request.key, captured.request.hash)
        if (existing) return this.get(existing.agentId)
      }
      const at = new Date().toISOString()
      const { document, events } = reduceStandby(this.documents.get(id), id, captured, at)
      if (captured.request) captured.request.receipt.revision = document.record.revision
      let head: JournalHead
      try {
        head = await this.journal.append(id, this.heads.get(id) ?? { seq: 0, checksum: '' }, { agentId: id, at, input: captured })
      } catch {
        this.frozen = true
        throw storeError('STORE_WRITE_FAILED', 'journal.commit')
      }
      this.heads.set(id, head)
      this.documents.set(id, document)
      if (captured.request) this.requests.set(captured.request.key, { hash: captured.request.hash, receipt: structuredClone(captured.request.receipt) })
      const diagnosticCount = this.journal.snapshotDiagnostics.length
      await this.journal.snapshot(id, head, document)
      this.diagnostics.push(...this.journal.snapshotDiagnostics.slice(diagnosticCount))
      for (const listener of this.listeners) {
        try { listener(structuredClone(document), structuredClone(events)) } catch { this.diagnostics.push('subscription.listener-failed') }
      }
      return structuredClone(document)
    })
    this.tail = operation.then(() => undefined, () => undefined)
    return operation
  }
  subscribe(listener: Listener): () => void {
    if (this.closing) throw storeError('STORE_WRITE_FAILED', 'store.closed')
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  close(): Promise<void> {
    if (!this.closePromise) {
      this.closing = true
      this.closePromise = this.tail.then(async () => {
        this.listeners.clear()
        await this.journal.close()
      })
    }
    return this.closePromise
  }
}
