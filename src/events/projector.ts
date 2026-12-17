import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { StandbyRepository } from '../persistence/repository.ts'
import { acpTurnFailureMessages, normalizeItem, normalizeTurn, protocolObject, protocolString, type NormalizedItem, type NormalizedTurn } from '../protocol/adapter.ts'
import type { CommitInput, JsonValue, OutputItem, StandbyDocument, TurnId, TurnOutcome } from '../types.ts'

type Repository = Pick<StandbyRepository, 'get' | 'commit'>
type InputEvent = NonNullable<CommitInput['events']>[number]
type Batch = { generation: number; turnId: TurnId; items: Map<string, OutputItem>; events: Map<string, InputEvent>; timer?: ReturnType<typeof setTimeout> }
export interface ProjectorLimits { itemBytes?: number; turnBytes?: number; flushIntervalMs?: number }
const ITEM_BYTES = 1024 * 1024
const TURN_BYTES = 20 * ITEM_BYTES
const size = (text: string) => Buffer.byteLength(text, 'utf8')
const invalid = () => new RemoteError('antigravityStandby/PROTOCOL_UNSUPPORTED', 'Invalid event fields.', { stage: 'events.project', requiresUserAction: false })

function turnFailureCode(error: unknown): string {
  if (!error || typeof error !== 'object') return 'AGY_TURN_FAILED'
  const raw = error as Record<string, unknown>
  if (typeof raw.code === 'string' && Object.hasOwn(acpTurnFailureMessages, raw.code)) return raw.code
  if (raw.code === 'antigravityStandby/THREAD_NOT_FOUND') return 'THREAD_NOT_FOUND'
  if (raw.code === -32000 || raw.code === 'antigravityStandby/AUTH_REQUIRED' || (typeof raw.message === 'string' && /auth/i.test(raw.message))) return 'AUTH_REQUIRED'
  if (typeof raw.message === 'string' && /model/i.test(raw.message) && /not found|unavailable|invalid/i.test(raw.message)) return 'MODEL_UNAVAILABLE'
  return 'AGY_TURN_FAILED'
}

export function asJson(value: unknown): JsonValue {
  const seen = new Set<object>()
  const visit = (input: unknown, depth: number): JsonValue => {
    if (input === null || typeof input === 'string' || typeof input === 'boolean') return input
    if (typeof input === 'number' && Number.isFinite(input)) return input
    if (typeof input !== 'object' || input === null || depth > 100 || seen.has(input)) throw invalid()
    seen.add(input)
    const output: JsonValue = Array.isArray(input)
      ? input.map(child => visit(child, depth + 1))
      : Object.fromEntries(Object.entries(input).filter(([, child]) => child !== undefined).map(([key, child]) => [key, visit(child, depth + 1)]))
    seen.delete(input)
    return output
  }
  return visit(value, 0)
}

function prefix(text: string, bytes: number): string {
  if (bytes <= 0) return ''
  if (size(text) <= bytes) return text
  const buffer = Buffer.from(text)
  let end = Math.min(bytes, buffer.length)
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--
  return buffer.subarray(0, end).toString('utf8')
}

function jsonBytes(value: JsonValue | null): number { return value === null ? 0 : size(JSON.stringify(value)) }
function extendsOutput(text: string, previous: string): boolean { return text.startsWith(previous) || text.endsWith(previous) }
function commandText(previous: string, incoming: string, completed: boolean): string {
  if (!incoming) return previous
  if (!previous || extendsOutput(incoming, previous)) return incoming
  if (!completed || extendsOutput(previous, incoming)) return previous
  return incoming
}
function independent(item: OutputItem): boolean { return item.kind === 'userMessage' || (item.kind === 'agentMessage' && item.completed && (item.phase === 'final_answer' || item.phase === null)) }
function displayedBytes(data: JsonValue): number {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return 0
  return (typeof data.delta === 'string' ? size(data.delta) : 0) + (typeof data.text === 'string' ? size(data.text) : 0) + (data.details === undefined ? 0 : jsonBytes(data.details))
}

function validateItem(item: NormalizedItem): void {
  const raw = item.payload
  if (item.type === 'commandExecution') {
    if (typeof raw.command !== 'string' || typeof raw.cwd !== 'string') throw invalid()
    if (!['inProgress', 'completed', 'failed', 'declined'].includes(String(raw.status))) throw invalid()
    if (raw.aggregatedOutput != null && typeof raw.aggregatedOutput !== 'string') throw invalid()
  } else if (item.type === 'dynamicToolCall') {
    if (typeof raw.tool !== 'string') throw invalid()
  }
}

const knownItems = new Set(['userMessage', 'agentMessage', 'commandExecution', 'fileChange', 'dynamicToolCall'])

/** Owns per-agent projection queues and bounded delta batches. Only repository facts establish state. */
export class EventProjector {
  readonly diagnostics: string[] = []
  private readonly itemBytes: number
  private readonly turnBytes: number
  private readonly interval: number
  private readonly tails = new Map<string, Promise<void>>()
  private readonly batches = new Map<string, Batch>()
  private readonly failures = new Map<string, unknown>()
  private closed = false
  private disposal?: Promise<void>
  constructor(private readonly repo: Repository, limits: ProjectorLimits = {}) {
    this.itemBytes = limits.itemBytes ?? ITEM_BYTES
    this.turnBytes = limits.turnBytes ?? TURN_BYTES
    this.interval = limits.flushIntervalMs ?? 200
    if (![this.itemBytes, this.turnBytes, this.interval].every(value => Number.isSafeInteger(value) && value > 0) || this.interval > 200) throw invalid()
  }
  private run<T>(agentId: string, action: () => Promise<T>): Promise<T> {
    const operation = (this.tails.get(agentId) ?? Promise.resolve()).then(action)
    const tail = operation.then(() => undefined, () => undefined)
    this.tails.set(agentId, tail)
    void tail.then(() => { if (this.tails.get(agentId) === tail) this.tails.delete(agentId) })
    return operation
  }
  private event(generation: number, turnId: TurnId, itemId: string | null, kind: InputEvent['kind'], data: JsonValue, recovered = false): InputEvent {
    return { generation, turnId, itemId, kind, data, ...(recovered ? { recovered: true } : {}) }
  }
  private document(agentId: string, generation: number): StandbyDocument | null {
    const doc = this.repo.get(agentId)
    return doc.record.generation === generation && doc.record.conversationId !== null ? doc : null
  }
  private owned(doc: StandbyDocument, params: Record<string, unknown>, turnId: unknown): turnId is TurnId {
    return params.conversationId === doc.record.conversationId && typeof turnId === 'string' && turnId === doc.record.activeTurnId && !doc.outcomes.some(value => value.turnId === turnId)
  }
  project(agentId: string, generation: number, method: string, params: unknown): Promise<{ terminal?: TurnOutcome }> {
    if (this.closed) return Promise.reject(invalid())
    return this.run(agentId, async () => {
      if (!['turn/completed', 'item/started', 'item/completed', 'item/agentMessage/delta', 'item/commandExecution/outputDelta'].includes(method)) return {}
      const doc = this.document(agentId, generation)
      if (!doc) return {}
      const event = protocolObject(params)
      if (method === 'turn/completed') {
        if (event.conversationId !== doc.record.conversationId) return {}
        const rawTurn = protocolObject(event.turn)
        if (!this.owned(doc, event, rawTurn.id)) return {}
        const turn = normalizeTurn(rawTurn)
        if (turn.status === 'inProgress') throw invalid()
        await this.flushInside(agentId)
        return this.terminal(agentId, generation, turn, false)
      }
      if (!this.owned(doc, event, event.turnId)) return {}
      const turnId = event.turnId
      if (method === 'item/started' || method === 'item/completed') {
        const item = normalizeItem(event.item)
        if (!knownItems.has(item.type)) return {}
        await this.flushInside(agentId)
        await this.saveItem(agentId, generation, turnId, item, method === 'item/completed', false)
      } else {
        const itemId = protocolString(event.itemId)
        const deltaText = typeof event.delta === 'string' ? event.delta : (() => { throw invalid() })()
        const kind = method === 'item/agentMessage/delta' ? 'agentMessage' : 'commandExecution'
        this.delta(agentId, generation, turnId, itemId, kind, deltaText)
      }
      return {}
    })
  }
  private bound(doc: StandbyDocument, item: OutputItem, items: OutputItem[]): OutputItem {
    if (independent(item)) return item
    const previous = items.find(value => value.itemId === item.itemId && value.turnId === item.turnId)
    const used = items.filter(value => value.turnId === item.turnId && value !== previous && !independent(value)).reduce((total, value) => total + size(value.text) + jsonBytes(value.details), 0)
    const allowance = Math.max(0, Math.min(this.itemBytes, this.turnBytes - used))
    const raw = size(item.text) + jsonBytes(item.details)
    const text = prefix(item.text, allowance)
    const remaining = allowance - size(text)
    const details = jsonBytes(item.details) <= remaining ? item.details : null
    return { ...item, text, details, bytesSeen: Math.max(item.bytesSeen, raw), truncated: item.truncated || raw > allowance }
  }
  private eventAllowance(doc: StandbyDocument, turnId: TurnId, itemId: string, batch?: Batch): number {
    const events = [...doc.events.filter(value => value.turnId === turnId && value.kind !== 'turn.terminal'), ...batch?.events.values() ?? []]
    const turnUsed = events.reduce((total, value) => total + displayedBytes(value.data), 0)
    const itemUsed = events.filter(value => value.itemId === itemId).reduce((total, value) => total + displayedBytes(value.data), 0)
    return Math.max(0, Math.min(this.itemBytes - itemUsed, this.turnBytes - turnUsed))
  }
  private merged(doc: StandbyDocument, batch?: Batch): OutputItem[] {
    const items = [...doc.items]
    for (const item of batch?.items.values() ?? []) {
      const index = items.findIndex(value => value.itemId === item.itemId && value.turnId === item.turnId)
      if (index < 0) items.push(item); else items[index] = item
    }
    return items
  }
  private delta(agentId: string, generation: number, turnId: TurnId, itemId: string, kind: string, delta: string): void {
    const doc = this.repo.get(agentId)
    let batch = this.batches.get(agentId)
    if (batch && (batch.generation !== generation || batch.turnId !== turnId)) { if (batch.timer) clearTimeout(batch.timer); this.batches.delete(agentId); batch = undefined }
    if (!batch) {
      batch = { generation, turnId, items: new Map(), events: new Map() }
      this.batches.set(agentId, batch)
      batch.timer = setTimeout(() => {
        const task = this.run(agentId, () => this.flushInside(agentId))
        void task.catch(error => { this.failures.set(agentId, error); this.diagnostics.push('events.flush-failed') })
      }, this.interval)
      batch.timer.unref()
    }
    const items = this.merged(doc, batch)
    const previous = items.find(value => value.itemId === itemId && value.turnId === turnId)
    if (previous?.completed || (previous && previous.kind !== kind)) return
    const raw: OutputItem = { itemId, turnId, kind, phase: previous?.phase ?? null, text: (previous?.text ?? '') + delta, bytesSeen: (previous?.bytesSeen ?? 0) + size(delta), truncated: previous?.truncated ?? false, completed: false, details: previous?.details ?? null }
    const item = this.bound(doc, raw, items)
    batch.items.set(itemId, item)
    const retained = prefix(item.text.slice(previous?.text.length ?? 0), this.eventAllowance(doc, turnId, itemId, batch))
    const eventKind = kind === 'agentMessage' ? 'assistant.delta' : 'command.output'
    const key = `${itemId}:delta`
    const earlier = batch.events.get(key)?.data
    const earlierDelta = earlier && typeof earlier === 'object' && !Array.isArray(earlier) && typeof earlier.delta === 'string' ? earlier.delta : ''
    if (retained) batch.events.set(key, this.event(generation, turnId, itemId, eventKind, { delta: earlierDelta + retained }))
    if (item.truncated) batch.events.set(`${itemId}:truncated`, this.event(generation, turnId, itemId, 'output.truncated', { bytesSeen: item.bytesSeen, retainedBytes: size(item.text), itemId }))
  }
  private async saveItem(agentId: string, generation: number, turnId: TurnId, normalized: NormalizedItem, completed: boolean, recovered: boolean, terminalSnapshot = false): Promise<void> {
    const doc = this.repo.get(agentId)
    if (doc.record.generation !== generation || doc.record.activeTurnId !== turnId || doc.outcomes.some(value => value.turnId === turnId)) return
    const previous = doc.items.find(value => value.turnId === turnId && value.itemId === normalized.id)
    if (previous && previous.kind !== normalized.type) return
    if (previous?.completed && !(terminalSnapshot && normalized.type === 'commandExecution')) return
    const payload = normalized.payload
    validateItem(normalized)
    const incomingText = normalized.text ?? (typeof payload.aggregatedOutput === 'string' ? payload.aggregatedOutput : typeof payload.text === 'string' ? payload.text : previous?.text ?? '')
    let text = normalized.type === 'commandExecution' ? commandText(previous?.text ?? '', incomingText, completed) : incomingText
    let details = normalized.type === 'agentMessage' ? null : asJson(Object.fromEntries(Object.entries(payload).filter(([key]) => !['text', 'aggregatedOutput'].includes(key))))
    if (previous?.completed) {
      text = extendsOutput(incomingText, previous.text) ? incomingText : previous.text
      details = previous.details
    }
    const raw: OutputItem = { itemId: normalized.id, turnId, kind: normalized.type, phase: normalized.phase ?? null, text, completed, bytesSeen: Math.max(previous?.bytesSeen ?? 0, size(text) + jsonBytes(details)), truncated: previous?.truncated ?? false, details }
    let item = this.bound(doc, raw, doc.items)
    if (previous?.completed) {
      if (!extendsOutput(item.text, previous.text)) item = { ...item, text: previous.text }
      if (JSON.stringify(item) !== JSON.stringify(previous)) await this.repo.commit(agentId, { facts: [{ type: 'item.updated', item }] })
      return
    }
    const kind: InputEvent['kind'] = normalized.type === 'agentMessage' ? 'assistant.completed' : normalized.type === 'commandExecution' ? completed ? 'command.completed' : 'command.started' : normalized.type === 'fileChange' ? 'file.changed' : 'tool.activity'
    const allowance = this.eventAllowance(doc, turnId, item.itemId)
    const eventText = prefix(item.text, allowance)
    const eventDetails = jsonBytes(item.details) <= allowance - size(eventText) ? item.details : null
    const eventTruncated = eventText !== item.text || eventDetails !== item.details
    const data = asJson({ type: item.kind, completed, text: eventText, details: eventDetails, ...(eventTruncated ? { truncated: true, bytesSeen: item.bytesSeen } : {}) })
    const events = [this.event(generation, turnId, item.itemId, kind, data, recovered)]
    if (item.truncated || eventTruncated) events.push(this.event(generation, turnId, item.itemId, 'output.truncated', { itemId: item.itemId, bytesSeen: item.bytesSeen, retainedBytes: size(item.text) + jsonBytes(item.details) }, recovered))
    await this.repo.commit(agentId, { facts: [{ type: 'item.updated', item }], events })
  }
  private async terminal(agentId: string, generation: number, turn: NormalizedTurn, recovered: boolean): Promise<{ terminal?: TurnOutcome }> {
    const doc = this.document(agentId, generation)
    if (!doc || doc.record.activeTurnId !== turn.id || doc.outcomes.some(value => value.turnId === turn.id) || turn.status === 'inProgress') return {}
    for (const item of turn.items) if (knownItems.has(item.type)) validateItem(item)
    for (const item of turn.items) if (knownItems.has(item.type)) await this.saveItem(agentId, generation, turn.id as TurnId, item, true, recovered, true)
    const current = this.repo.get(agentId)
    if (current.record.generation !== generation || current.record.activeTurnId !== turn.id || current.outcomes.some(value => value.turnId === turn.id)) return {}
    const candidates = current.items.filter(value => value.turnId === turn.id && value.kind === 'agentMessage' && (value.completed || turn.status !== 'completed'))
    const wireMessages = turn.items.filter(value => value.type === 'agentMessage')
    const finals = wireMessages.filter(value => value.phase === 'final_answer' && value.text?.trim())
    const fallback = wireMessages.filter(value => value.phase == null && value.text?.trim())
    const persistedFinals = candidates.filter(value => value.phase === 'final_answer' && value.text.trim())
    const persistedFallback = candidates.filter(value => value.phase === null && value.text.trim())
    const selected = finals.at(-1) ?? persistedFinals.at(-1) ?? fallback.at(-1) ?? persistedFallback.at(-1)
    const emptyOutput = !selected && turn.status === 'completed'
    const errorCode = turn.status === 'failed' ? turnFailureCode(turn.error) : emptyOutput ? 'EMPTY_FINAL_OUTPUT' : null
    const errorText = errorCode === 'EMPTY_FINAL_OUTPUT'
      ? 'Antigravity ended the turn without returning an answer. Continue in this conversation to request a summary of the work so far.'
      : errorCode && (Object.hasOwn(acpTurnFailureMessages, errorCode)
        ? acpTurnFailureMessages[errorCode as keyof typeof acpTurnFailureMessages]
        : 'Antigravity could not finish this turn.')
    const outcome: TurnOutcome = {
      turnId: turn.id as TurnId,
      status: emptyOutput ? 'failed' : turn.status as TurnOutcome['status'],
      text: selected?.text ?? errorText ?? '',
      partial: !!selected && turn.status !== 'completed',
      selection: selected ? selected.phase === 'final_answer' ? 'final_answer' : 'latest_null_phase' : 'empty',
      errorCode,
      completedAt: new Date().toISOString(),
      ...(turn.usage ? { usage: turn.usage } : {}),
    }
    const revision = current.record.revision + 1
    const handledApprovals = turn.promptAcknowledged && !recovered ? current.approvals.filter(value =>
      value.turnId === turn.id && value.generation === generation && value.state === 'reply_prepared',
    ) : []
    await this.repo.commit(agentId, {
      facts: [
        ...handledApprovals.map(approval => ({ type: 'approval.changed' as const, approvalId: approval.approvalId, state: 'resolved' as const })),
        ...current.intents.filter(intent => intent.kind === 'approval.reply' && intent.state === 'prepared' &&
          handledApprovals.some(approval => approval.approvalId === intent.approvalId))
          .map(intent => ({ type: 'intent.settled' as const, operationId: intent.operationId, state: 'confirmed' as const })),
        ...current.messages.filter(value => value.agyTurnId === turn.id && ['submitted', 'steered', 'dispatch_prepared'].includes(value.state)).map(value => ({ type: 'message.delivery' as const, messageId: value.messageId, state: outcome.status === 'completed' ? 'completed' as const : outcome.status === 'failed' ? 'failed' as const : 'cancelled' as const })),
        { type: 'execution.changed', execution: current.record.execution === 'recovery_required' || current.record.execution === 'unavailable' ? current.record.execution : current.intents.some(intent => intent.state === 'unknown') ? 'recovery_required' : current.record.execution === 'stopping' && current.intents.some(intent => intent.state === 'prepared') ? 'stopping' : outcome.status !== 'completed' || current.record.queuePaused ? 'paused' : 'idle', activeTurnId: null, queuePaused: outcome.status !== 'completed' || current.record.queuePaused },
        { type: 'turn.terminal', outcome, notification: { completionId: `${agentId}:${turn.id}:${revision}`, turnId: outcome.turnId, terminalRevision: revision, autoReport: !recovered && !current.record.nativeChild, state: 'pending', createdAt: outcome.completedAt } },
      ],
      events: [this.event(generation, outcome.turnId, null, 'turn.terminal', asJson(outcome), recovered)],
    })
    return { terminal: outcome }
  }
  private async flushInside(agentId: string): Promise<void> {
    const batch = this.batches.get(agentId)
    if (!batch) return
    if (batch.timer) clearTimeout(batch.timer)
    const doc = this.repo.get(agentId)
    if (doc.record.generation !== batch.generation || doc.record.activeTurnId !== batch.turnId || doc.outcomes.some(value => value.turnId === batch.turnId)) { this.batches.delete(agentId); return }
    await this.repo.commit(agentId, { facts: [...batch.items.values()].map(item => ({ type: 'item.updated', item })), events: [...batch.events.values()] })
    this.batches.delete(agentId)
  }
  flush(agentId: string): Promise<void> {
    return this.run(agentId, async () => { await this.flushInside(agentId); const error = this.failures.get(agentId); if (error) { this.failures.delete(agentId); throw error } })
  }
  dispose(): Promise<void> {
    if (!this.disposal) {
      this.closed = true
      for (const batch of this.batches.values()) if (batch.timer) clearTimeout(batch.timer)
      this.disposal = (async () => { await Promise.all([...this.tails.values()]); await Promise.all([...new Set([...this.batches.keys(), ...this.failures.keys()])].map(id => this.flush(id))) })()
    }
    return this.disposal
  }
}
