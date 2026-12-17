import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import type { StandbyHost } from '../host/adapter.ts'
import { canonical, decodeCursor, digest, encodeCursor, fail, pageLimit } from '../host/seams.ts'
import type { StandbyRepository } from '../persistence/repository.ts'
import { childModel, type StandbyConfig } from '../config.ts'
import type { ConnectionFactory } from '../protocol/adapter.ts'
import { EventProjector } from '../events/projector.ts'
import { ApprovalBroker } from '../approvals/broker.ts'
import { StandbyScheduler } from './scheduler.ts'
import type { ReportRoute } from '../host/reporting.ts'
import { AgentController } from './agent-controller.ts'
import type {
  AgentId, ApprovalInput, CommitInput, CreateInput, EventFrame, EventPage, JsonValue,
  MessageId, MessageRecord, MutationInput, OutputPage, ParentIdentity, PendingApproval, QueueInput,
  ReconcileInput, RenameInput, RequestId, SendInput, StandbyDocument, StandbyList,
  StandbyRecord, StandbySnapshot, TurnOutcome, WriteReceipt,
} from '../types.ts'

export interface ServiceDependencies {
  host: StandbyHost
  repository: StandbyRepository
  config: StandbyConfig
  factory: ConnectionFactory
  diagnostic: (agentId: string, stage: string, code: string) => void
  reportTarget?: (record: StandbyRecord) => { lastHuman: number; deliver(outcome: TurnOutcome, wake: boolean, route: ReportRoute): void | Promise<ReportRoute | null> } | undefined
}

/** All ingress shares one durable request index and parent ownership checks. */
export class StandbyService {
  private readonly controllers = new Map<string, AgentController>()
  private readonly projector: EventProjector
  private readonly approvals: ApprovalBroker
  private readonly scheduler: StandbyScheduler
  private writes: Promise<void> = Promise.resolve()
  private archiveJob: Promise<void> = Promise.resolve()
  private readonly unsubscribe: () => void
  private readonly archiveTimer: ReturnType<typeof setInterval>
  private accepting = true
  private readonly shutdown = new AbortController()
  private disposePromise: Promise<void> | undefined

  constructor(private readonly dependencies: ServiceDependencies) {
    this.projector = new EventProjector(dependencies.repository, { flushIntervalMs: dependencies.config.eventFlushIntervalMs })
    this.approvals = new ApprovalBroker(dependencies.repository, dependencies.host.childPermission)
    this.scheduler = new StandbyScheduler(dependencies.config.maxProcesses, (agentId, error) => this.report(agentId, 'scheduler', error))
    this.unsubscribe = dependencies.repository.subscribe((document, events) => {
      if (!this.accepting || !dependencies.reportTarget) return
      for (const event of events) if (event.kind === 'turn.terminal' && event.turnId && !event.recovered) {
        const turnId = event.turnId
        void this.serialize(() => this.deliverReport(document.record.agentId, turnId)).catch(() => {})
      }
    })
    this.archiveTimer = setInterval(() => {
      this.archiveJob = this.archiveJob.then(() => this.serialize(() => this.checkArchives())).catch(error => this.report('', 'archive', error))
    }, dependencies.config.archiveCheckIntervalMs)
    this.archiveTimer.unref?.()
  }

  private async deliverReport(agentId: AgentId, turnId: string): Promise<void> {
    if (!this.accepting) return
    const document = this.repository.get(agentId)
    if (document.record.nativeChild) return
    const notice = document.notifications.find(item => item.turnId === turnId)
    const outcome = document.outcomes.find(item => item.turnId === turnId)
    const parent = this.dependencies.reportTarget?.(document.record)
    if (!parent || !notice || notice.report || !outcome) return
    const siblings = this.repository.list().filter(item => item.record.parentSessionId === document.record.parentSessionId)
    const lastDirect = siblings.reduce((latest, item) => item.messages.reduce((time, message) => message.source === 'human' ? Math.max(time, Date.parse(message.createdAt)) : time, latest), 0)
    const lastHuman = Math.max(parent.lastHuman, lastDirect)
    const wakeCount = siblings.flatMap(item => item.notifications).filter(item => item.report?.route === 'wake' && Date.parse(item.report.at) >= lastHuman).length
    const delegated = document.messages.filter(item => item.agyTurnId === turnId || 'startup:' + item.messageId === turnId)
    const route = !delegated.length || delegated.some(item => item.source === 'human') ? 'silent' : wakeCount >= this.dependencies.config.wakeBudget ? 'budget' : 'wake'
    const delivered = await parent.deliver(outcome, route === 'wake', route)
    if (delivered === null) return
    await this.repository.commit(agentId, { facts: [{ type: 'result.routed', completionId: notice.completionId, route: delivered ?? route }] })
  }

  refreshSettings(): void {
    this.scheduler.setCapacity(this.dependencies.config.maxProcesses)
    for (const controller of this.controllers.values()) controller.schedule()
  }

  private requireEnabled(): void {
    if (!this.dependencies.config.enabled) fail('RUNTIME_UNAVAILABLE', 'Antigravity Standby is disabled in settings.', 'settings.enabled')
  }

  private get repository() { return this.dependencies.repository }
  private report(agentId: string, stage: string, error: unknown): void {
    const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : 'antigravityStandby/PROCESS_EXITED'
    this.dependencies.diagnostic(agentId, stage, code)
  }

  /** Read-only startup does not launch an agy process. */
  async recover(): Promise<void> {
    for (const document of this.repository.list()) {
      const dirty = !!document.record.activeTurnId || document.intents.some(intent => intent.state === 'prepared' || intent.state === 'unknown')
      const execution = dirty || document.record.execution === 'recovery_required' ? 'recovery_required' : document.record.execution === 'unavailable' ? 'unavailable' : 'paused'
      const facts: CommitInput['facts'] = [{ type: 'execution.changed', execution, queuePaused: true, parentFrozen: this.dependencies.host.archived(document.record.parentSessionId) || (!!document.record.nativeChild && this.dependencies.host.archived(document.record.agentId)) }]
      for (const message of document.messages) if (message.state === 'dispatch_prepared') facts.push({ type: 'message.delivery', messageId: message.messageId, state: 'delivery_unknown' })
      for (const approval of document.approvals) if (approval.state === 'pending' || approval.state === 'reply_prepared') facts.push({ type: 'approval.changed', approvalId: approval.approvalId, state: 'expired' })
      for (const intent of document.intents) if (intent.state === 'prepared') facts.push({ type: 'intent.settled', operationId: intent.operationId, state: 'unknown' })
      await this.repository.commit(document.record.agentId, { facts })
    }
  }

  private controller(id: AgentId): AgentController {
    let controller = this.controllers.get(id)
    if (!controller) {
      controller = new AgentController(id, {
        repository: this.repository, factory: this.dependencies.factory, config: this.dependencies.config,
        projector: this.projector, approvals: this.approvals, scheduler: this.scheduler,
        childPermission: this.dependencies.host.childPermission,
        archived: parentId => this.dependencies.host.archived(parentId) ||
          (!!this.repository.get(id).record.nativeChild && this.dependencies.host.archived(id)), onError: (agentId, stage, error) => this.report(agentId, stage, error),
      })
      this.controllers.set(id, controller)
    }
    return controller
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const result = this.writes.then(task)
    this.writes = result.then(() => {}, error => this.report('', 'ingress', error))
    return result
  }

  private owned(parent: ParentIdentity, id: string): StandbyDocument {
    const document = this.repository.get(id)
    const record = document.record
    if (parent.hostProfileId !== this.dependencies.host.profileId) fail('ACCESS_DENIED', 'Profile identity is unavailable.', 'ownership')
    if (record.hostProfileId !== parent.hostProfileId || record.parentSessionId !== parent.parentSessionId || record.workspaceId !== parent.workspaceId || record.cwdRealpath !== parent.cwdRealpath) fail('ACCESS_DENIED', 'Standby belongs to another parent or workspace.', 'ownership')
    return document
  }

  private async requireActiveParent(parentSessionId: string): Promise<void> {
    if (this.dependencies.host.archived(parentSessionId)) {
      await this.freezeParent(parentSessionId)
      fail('AGENT_ARCHIVED', 'Parent session is archived.', 'parent.archive')
    }
  }

  private async writable(parent: ParentIdentity, id?: string): Promise<StandbyDocument | undefined> {
    if (!this.accepting) fail('AGENT_ARCHIVED', 'Plugin is disposing.', 'lifecycle')
    if (parent.hostProfileId !== this.dependencies.host.profileId) fail('ACCESS_DENIED', 'Profile identity is unavailable.', 'ownership')
    if (this.dependencies.host.archived(parent.parentSessionId)) {
      await this.freezeParent(parent.parentSessionId)
      fail('AGENT_ARCHIVED', 'Parent session is archived.', 'parent.archive')
    }
    if (id) this.owned(parent, id)
    await this.thawParent(parent.parentSessionId)
    if (this.dependencies.host.archived(parent.parentSessionId)) {
      await this.freezeParent(parent.parentSessionId)
      fail('AGENT_ARCHIVED', 'Parent session is archived.', 'parent.archive')
    }
    const document = id ? this.owned(parent, id) : undefined
    if (document && (document.record.lifecycle === 'archived' || document.record.parentFrozen || (document.record.nativeChild && this.dependencies.host.archived(document.record.agentId)))) fail('AGENT_ARCHIVED', 'Standby is archived or frozen.', 'lifecycle')
    if (document && document.record.agyHomeFingerprint !== this.dependencies.host.agyHomeFingerprint) fail('AUTH_REQUIRED', 'Antigravity CLI Home changed; original session mapping was retained.', 'runtime.home')
    try {
      if (await realpath(parent.cwdRealpath) !== parent.cwdRealpath || !(await stat(parent.cwdRealpath)).isDirectory()) fail('WORKSPACE_UNAVAILABLE', 'Workspace path changed.', 'workspace')
    } catch { fail('WORKSPACE_UNAVAILABLE', 'Workspace is unavailable.', 'workspace') }
    return document
  }

  private request(parent: ParentIdentity, operation: string, requestId: string, content: JsonValue) {
    if (typeof requestId !== 'string' || !requestId || Buffer.byteLength(requestId) > 128) fail('ACCESS_DENIED', 'A nonempty request_id of at most 128 bytes is required.', 'input')
    const key = canonical([parent.hostProfileId, parent.parentSessionId, operation, requestId])
    const hash = digest(canonical(content))
    return { key, hash, previous: this.repository.findRequest(key, hash) }
  }

  private requireResumable(document: StandbyDocument): void {
    if (document.record.execution === 'recovery_required' || document.record.execution === 'unavailable' || document.record.execution === 'stopping' || document.intents.some(intent => intent.state === 'prepared' || intent.state === 'unknown') || document.messages.some(message => message.state === 'dispatch_prepared' || message.state === 'delivery_unknown')) fail('DELIVERY_UNKNOWN', 'Wait for pending operations and reconcile uncertain delivery before resuming.', 'queue.resume')
  }

  private text(text: string): void {
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > this.dependencies.config.maxMessageBytes) fail('QUEUE_FULL', 'Message is empty or exceeds the UTF-8 byte limit.', 'input.message')
  }

  private name(name: string): void {
    if (typeof name !== 'string' || !name.trim() || Buffer.byteLength(name) > 256) fail('ACCESS_DENIED', 'Name must contain between 1 and 256 UTF-8 bytes.', 'input.name')
  }

  create(parent: ParentIdentity, input: CreateInput, source: MessageRecord['source'], childId?: string, readOnly?: boolean): Promise<WriteReceipt> {
    return this.serialize(async () => {
      this.name(input.name); this.text(input.prompt)
      const sandbox = input.sandbox ?? 'read-only'
      const request = this.request(parent, 'create', input.request_id, { name: input.name, prompt: input.prompt, ...(childId ? { childId, readOnly: !!readOnly, ...(input.delegatedPermission && { delegatedPermission: input.delegatedPermission }) } : {}), ...(input.sandbox ? { sandbox } : {}) })
      if (request.previous) { this.owned(parent, request.previous.agentId); return request.previous }
      this.requireEnabled()
      await this.writable(parent)
      const agentId = (childId ?? randomUUID()) as AgentId
      const now = new Date().toISOString()
      const record: StandbyRecord = {
        schemaVersion: 1, ...(childId ? { nativeChild: true } : {}), agentId, name: input.name, ...parent, conversationId: null,
        agyHomeFingerprint: this.dependencies.host.agyHomeFingerprint, runtimeVersion: 'unknown',
        lifecycle: 'active', execution: 'queued', queuePaused: false, parentFrozen: false,
        activeTurnId: null, lastOutcome: null, nextEventSeq: 1, revision: 0, generation: 0,
        createdAt: now, updatedAt: now, actualModel: null, diagnosticCode: null, sandbox,
      }
      const message = this.newMessage(agentId, input.request_id, input.prompt, source, 'queue')
      if (childId) {
        message.readOnly = !!readOnly || sandbox === 'read-only'
        if (input.delegatedPermission) message.delegatedPermission = input.delegatedPermission
        message.model = childModel(this.dependencies.config, parent.parentSessionId, childId)
      }
      const receipt: WriteReceipt = { requestId: input.request_id as RequestId, agentId, messageId: message.messageId, accepted: true, deliveryState: 'queued', revision: 1 }
      await this.requireActiveParent(parent.parentSessionId)
      const document = await this.repository.commit(agentId, {
        facts: [{ type: 'created', record, message }],
        request: { key: request.key, hash: request.hash, receipt },
        events: [{ generation: 0, turnId: null, itemId: null, kind: 'message.accepted', data: { messageId: message.messageId, source } }],
      })
      this.controller(agentId).schedule()
      return { ...receipt, revision: document.record.revision }
    })
  }

  /** The exact native session id is also the bridge id. */
  async runInChild(parent: ParentIdentity, childId: string, input: CreateInput, signal: AbortSignal, readOnly = false, source: MessageRecord['source'] = 'parent_agent'): Promise<TurnOutcome> {
    signal.throwIfAborted()
    readOnly ||= input.sandbox !== 'workspace-write' || input.delegatedPermission === 'read-only'
    const existing = this.repository.list().find(doc => doc.record.agentId === childId)
    let receipt: WriteReceipt
    if (existing) {
      const doc = this.owned(parent, childId)
      if (!doc.record.nativeChild) fail('ACCESS_DENIED', 'Child binding mismatch.', 'bridge')
      const first = doc.messages[0]
      receipt = first?.requestId === input.request_id
        ? await this.create(parent, input, source, childId, readOnly)
        : await this.send(parent, { agent_id: childId, request_id: input.request_id, message: input.prompt, delivery_mode: 'queue', resume_queue: true, readOnly, delegatedPermission: input.delegatedPermission }, source)
    } else {
      receipt = await this.create(parent, input, source, childId, readOnly)
    }
    const cursor = this.owned(parent, childId).record.nextEventSeq - 1
    try {
      return await this.waitForChildOutcome(parent, childId, receipt, cursor, signal)
    } finally {
      if (signal.aborted) {
        const doc = this.owned(parent, childId)
        const message = doc.messages.find(row => row.messageId === receipt.messageId)
        const bounded = (task: Promise<unknown>) => Promise.race([
          task.catch(() => {}),
          new Promise<void>(resolve => { const timer = setTimeout(resolve, 5000); timer.unref?.() }),
        ])
        if (message?.state === 'queued') {
          await bounded(this.queue(parent, { agent_id: childId, request_id: randomUUID(), action: 'cancel', message_id: message.messageId }))
        } else if (message && ['dispatch_prepared', 'submitted'].includes(message.state) &&
            (!message.agyTurnId || message.agyTurnId === doc.record.activeTurnId)) {
          await bounded(this.stop(parent, { agent_id: childId, request_id: randomUUID() }))
        }
      }
    }
  }

  /** Claim a parent-issued result before waking the parent. An uncertain delivery is never replayed. */
  claimNativeOutcome(parent: ParentIdentity, childId: string, hostTurnSeq: number): Promise<TurnOutcome | null | undefined> {
    return this.serialize(async () => {
      const found = this.repository.list().find(doc => doc.record.agentId === childId)
      if (!found?.record.nativeChild) return
      const doc = this.owned(parent, childId)
      const message = doc.messages.find(row => row.source === 'parent_agent' && row.requestId === childId + ':' + hostTurnSeq)
      if (!message) return
      const outcome = doc.outcomes.find(row => row.turnId === (message.agyTurnId ?? 'startup:' + message.messageId))
      const notice = outcome && doc.notifications.find(row => row.turnId === outcome.turnId)
      if (!outcome || !notice) return
      if (notice.state !== 'pending') return null
      await this.repository.commit(doc.record.agentId, { facts: [{ type: 'result.claimed', completionId: notice.completionId }] })
      return outcome
    })
  }

  /**
   * Fact-only commits (process exit, interrupt grace, disposal) wake the
   * repository subscriber but produce no `watch` frame. Observe every commit
   * and re-check the derived state so the bridge cannot wait forever.
   */
  private waitForChildOutcome(parent: ParentIdentity, childId: string, receipt: WriteReceipt, afterSeq: number, signal: AbortSignal): Promise<TurnOutcome> {
    return new Promise<TurnOutcome>((resolve, reject) => {
      let settled = false
      let unsubscribe = () => {}
      const finish = (action: () => void) => {
        if (settled) return
        settled = true
        unsubscribe()
        signal.removeEventListener('abort', onAbort)
        action()
      }
      const onAbort = () => finish(() => reject(signal.reason instanceof Error ? signal.reason : new Error('ABORTED')))
      const inspect = () => {
        try {
          const document = this.owned(parent, childId)
          const message = document.messages.find(row => row.messageId === receipt.messageId)
          const outcome = document.outcomes.find(row => row.turnId === (message?.agyTurnId ?? 'startup:' + receipt.messageId))
          if (outcome) return finish(() => resolve(outcome))
          if (!message || ['cancelled', 'failed', 'delivery_unknown'].includes(message.state) ||
              ['recovery_required', 'unavailable'].includes(document.record.execution)) {
            throw new Error(document.record.diagnosticCode ?? message?.state ?? 'Unknown delivery')
          }
        } catch (error) { finish(() => reject(error)) }
      }
      unsubscribe = this.repository.subscribe(document => {
        if (document.record.agentId === childId) inspect()
      })
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) return onAbort()
      inspect()
    })
  }

  private newMessage(agentId: AgentId, requestId: string, text: string, source: MessageRecord['source'], mode: 'queue' | 'steer'): MessageRecord {
    return { agentId, requestId: requestId as RequestId, messageId: randomUUID() as MessageId, text, source, deliveryMode: mode, state: 'queued', agyTurnId: null, enqueuedSeq: 0, createdAt: new Date().toISOString(), replacesMessageId: null }
  }

  send(parent: ParentIdentity, input: SendInput, source: MessageRecord['source']): Promise<WriteReceipt> {
    return this.serialize(async () => {
      this.text(input.message)
      const request = this.request(parent, 'send', input.request_id, { agent_id: input.agent_id, message: input.message, delivery_mode: input.delivery_mode ?? 'queue', resume_queue: input.resume_queue ?? false, ...(input.readOnly === undefined ? {} : { readOnly: input.readOnly }), ...(input.delegatedPermission && { delegatedPermission: input.delegatedPermission }) })
      if (request.previous) { this.owned(parent, input.agent_id); return request.previous }
      this.requireEnabled()
      const document = (await this.writable(parent, input.agent_id))!
      if (document.record.nativeChild && input.readOnly === undefined) fail('ACCESS_DENIED', 'Continue in the native child conversation.', 'bridge')
      if (document.messages.filter(message => ['queued', 'dispatch_prepared'].includes(message.state)).length >= this.dependencies.config.maxPendingMessagesPerAgent) fail('QUEUE_FULL', 'Standby queue is full.', 'queue')
      // ACP `turn.steer` is degraded (sequential turns); queue supplements for the next turn.
      const mode: 'queue' = 'queue'
      const message = this.newMessage(document.record.agentId, input.request_id, input.message, source, mode)
      if (input.readOnly !== undefined) message.readOnly = input.readOnly
      if (input.delegatedPermission) message.delegatedPermission = input.delegatedPermission
      if (document.record.nativeChild) message.model = childModel(this.dependencies.config, parent.parentSessionId, input.agent_id)
      message.enqueuedSeq = document.record.nextEventSeq
      const receipt: WriteReceipt = { requestId: input.request_id as RequestId, agentId: document.record.agentId, messageId: message.messageId, accepted: true, deliveryState: 'queued', revision: document.record.revision + 1 }
      const facts: CommitInput['facts'] = [{ type: 'message.accepted', message }]
      if (input.resume_queue) {
        this.requireResumable(document)
        facts.push({ type: 'execution.changed', execution: document.record.activeTurnId ? document.record.execution : 'queued', queuePaused: false })
      }
      await this.requireActiveParent(parent.parentSessionId)
      const committed = await this.repository.commit(document.record.agentId, { facts, request: { key: request.key, hash: request.hash, receipt }, events: [{ generation: document.record.generation, turnId: null, itemId: null, kind: 'message.accepted', data: { messageId: message.messageId, source } }] })
      this.controller(document.record.agentId).schedule()
      return { ...receipt, revision: committed.record.revision }
    })
  }

  list(parent: ParentIdentity, cursor?: string, limit?: number, includeArchived = false): StandbyList {
    const offset = decodeCursor(cursor, parent.parentSessionId, this.repository.storeGeneration, 'list')
    const rows = this.repository.list().map(document => document.record).filter(record => record.hostProfileId === parent.hostProfileId && record.parentSessionId === parent.parentSessionId && record.workspaceId === parent.workspaceId && record.cwdRealpath === parent.cwdRealpath && (includeArchived || record.lifecycle === 'active')).sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.agentId.localeCompare(right.agentId))
    const size = pageLimit(limit)
    return { records: rows.slice(offset, offset + size), nextCursor: offset + size < rows.length ? encodeCursor(parent.parentSessionId, this.repository.storeGeneration, offset + size, 'list') : null }
  }

  snapshot(parent: ParentIdentity, id: string): StandbySnapshot {
    const document = this.owned(parent, id)
    const waitingReason = document.record.queuePaused ? 'queue_paused' : document.record.execution === 'queued' ? this.scheduler.processCount >= this.dependencies.config.maxProcesses ? 'process_capacity' : 'workspace_busy' : null
    return { record: document.record, messages: document.messages, approvals: document.approvals, notifications: document.notifications, outcomes: document.outcomes, waitingReason }
  }

  events(parent: ParentIdentity, id: string, cursor?: string, limit?: number): EventPage {
    const document = this.owned(parent, id)
    const offset = decodeCursor(cursor, id, this.repository.storeGeneration, 'events')
    const size = pageLimit(limit)
    return { agentId: document.record.agentId, generation: document.record.generation, events: document.events.slice(offset, offset + size), highWater: document.record.nextEventSeq - 1, nextCursor: offset + size < document.events.length ? encodeCursor(id, this.repository.storeGeneration, offset + size, 'events') : null }
  }

  output(parent: ParentIdentity, id: string, turnId?: string, cursor?: string, limit?: number): OutputPage {
    const document = this.owned(parent, id)
    const selected = turnId ?? document.record.lastOutcome?.turnId ?? document.record.activeTurnId
    const items = document.items.filter(item => item.turnId === selected)
    const offset = decodeCursor(cursor, id, this.repository.storeGeneration, `output:${selected ?? ''}`)
    const size = pageLimit(limit)
    const outcome = document.outcomes.find(entry => entry.turnId === selected)
    return { turnId: selected as OutputPage['turnId'] ?? null, text: outcome?.text ?? items.filter(item => item.kind === 'agentMessage').map(item => item.text).join('\n'), partial: outcome?.partial ?? true, errorCode: outcome?.errorCode ?? null, items: items.slice(offset, offset + size), nextCursor: offset + size < items.length ? encodeCursor(id, this.repository.storeGeneration, offset + size, `output:${selected}`) : null }
  }

  async *watch(parent: ParentIdentity, id: string, afterSeq: number, signal: AbortSignal): AsyncIterable<EventFrame> {
    this.owned(parent, id)
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) fail('ACCESS_DENIED', 'Invalid event sequence.', 'events.watch')
    const queue: EventFrame[] = []
    let wake: (() => void) | undefined
    let overflow = false
    let seen = afterSeq
    const unsubscribe = this.repository.subscribe((document, events) => {
      if (document.record.agentId !== id) return
      if (!overflow) for (const event of events) if (event.seq > seen) {
        if (queue.length >= 1024) { overflow = true; break }
        queue.push({ kind: 'event', event })
      }
      wake?.()
    })
    const abort = () => wake?.()
    signal.addEventListener('abort', abort, { once: true })
    this.shutdown.signal.addEventListener('abort', abort, { once: true })
    try {
      const document = this.owned(parent, id)
      yield { kind: 'ready', agentId: document.record.agentId, generation: document.record.generation, highWater: document.record.nextEventSeq - 1 }
      for (const event of document.events) if (event.seq > seen) { seen = event.seq; yield { kind: 'event', event } }
      while (!signal.aborted && this.accepting) {
        if (overflow) fail('PROCESS_EXITED', 'Subscriber fell behind; resume from the last sequence.', 'events.backpressure', false)
        const frame = queue.shift()
        if (!frame) { await new Promise<void>(resolve => { wake = resolve; if (signal.aborted || !this.accepting || queue.length) resolve() }); wake = undefined; continue }
        if (frame.kind === 'event' && frame.event.seq > seen) { seen = frame.event.seq; yield frame }
      }
    } finally { unsubscribe(); signal.removeEventListener('abort', abort); this.shutdown.signal.removeEventListener('abort', abort) }
  }

  async *watchApprovals(parent: ParentIdentity, childId: string | undefined, signal: AbortSignal): AsyncIterable<PendingApproval[]> {
    const matches = ({ record }: StandbyDocument) => record.nativeChild && record.hostProfileId === parent.hostProfileId &&
      record.parentSessionId === parent.parentSessionId && record.workspaceId === parent.workspaceId &&
      record.cwdRealpath === parent.cwdRealpath && (childId === undefined || childId === record.agentId)
    let wake: (() => void) | undefined
    let dirty = true
    const unsubscribe = this.repository.subscribe((doc, events) => {
      if (matches(doc) && events.some(event => ['approval.pending', 'approval.resolved', 'turn.terminal', 'agent.state', 'agent.lifecycle'].includes(event.kind))) {
        dirty = true
        wake?.()
      }
    })
    const abort = () => wake?.()
    signal.addEventListener('abort', abort, { once: true })
    this.shutdown.signal.addEventListener('abort', abort, { once: true })
    let previous = ''
    try {
      while (!signal.aborted && this.accepting) {
        if (!dirty) {
          await new Promise<void>(resolve => { wake = resolve })
          wake = undefined
          continue
        }
        dirty = false
        const approvals = this.repository.list().filter(matches).flatMap(({ record, approvals }) =>
          record.lifecycle !== 'active' || record.parentFrozen ? [] : approvals.filter(approval =>
            approval.state === 'pending' && approval.generation === record.generation &&
            approval.turnId === record.activeTurnId && approval.conversationId === record.conversationId,
          ).map(approval => ({
            approvalId: approval.approvalId, childId: record.agentId, childName: record.name, scope: approval.scope,
            options: approval.options ?? approval.availableDecisions.flatMap(optionId => typeof optionId === 'string' ? [{ optionId }] : []),
          })))
        const next = JSON.stringify(approvals)
        if (next !== previous) { previous = next; yield approvals }
      }
    } finally {
      unsubscribe()
      signal.removeEventListener('abort', abort)
      this.shutdown.signal.removeEventListener('abort', abort)
    }
  }

  queue(parent: ParentIdentity, input: QueueInput): Promise<WriteReceipt> {
    return this.mutate(parent, 'queue', input, async document => {
      const facts: CommitInput['facts'] = []
      if (input.action === 'cancel') {
        const message = document.messages.find(entry => entry.messageId === input.message_id)
        if (!message || message.state !== 'queued') fail('DELIVERY_UNKNOWN', 'Only a queued message can be cancelled.', 'queue.cancel')
        facts.push({ type: 'message.delivery', messageId: message.messageId, state: 'cancelled' })
      } else {
        if (input.action === 'resume') this.requireResumable(document)
        facts.push({ type: 'execution.changed', execution: document.record.activeTurnId ? document.record.execution : input.action === 'pause' ? 'paused' : 'queued', queuePaused: input.action === 'pause' })
      }
      return facts
    }, controller => { if (input.action === 'resume') controller.schedule() })
  }

  private mutate(parent: ParentIdentity, operation: string, input: MutationInput, transition: (document: StandbyDocument) => Promise<CommitInput['facts']>, after?: (controller: AgentController) => void): Promise<WriteReceipt> {
    return this.serialize(async () => {
      const request = this.request(parent, operation, input.request_id, JSON.parse(JSON.stringify(input)) as JsonValue)
      if (request.previous) { this.owned(parent, input.agent_id); return request.previous }
      const document = (await this.writable(parent, input.agent_id))!
      const facts = await transition(document)
      const receipt: WriteReceipt = { agentId: document.record.agentId, requestId: input.request_id as RequestId, accepted: true, deliveryState: operation, revision: document.record.revision + 1 }
      await this.requireActiveParent(parent.parentSessionId)
      const committed = await this.repository.commit(document.record.agentId, { facts, request: { key: request.key, hash: request.hash, receipt } })
      after?.(this.controller(document.record.agentId))
      return { ...receipt, revision: committed.record.revision }
    })
  }

  rename(parent: ParentIdentity, input: RenameInput): Promise<WriteReceipt> {
    this.name(input.name)
    return this.mutate(parent, 'rename', input, async () => [{ type: 'name.changed', name: input.name }])
  }

  stop(parent: ParentIdentity, input: MutationInput): Promise<WriteReceipt> {
    return this.mutate(parent, 'stop', input, async () => [{ type: 'execution.changed', execution: 'stopping', queuePaused: true }], controller => { void controller.interrupt().catch(error => this.report(input.agent_id, 'stop', error)) })
  }

  archive(parent: ParentIdentity, input: MutationInput): Promise<WriteReceipt> {
    return this.mutate(parent, 'archive', input, async document => {
      if (document.record.activeTurnId || document.messages.some(message => ['dispatch_prepared', 'delivery_unknown'].includes(message.state)) || ['starting', 'stopping', 'recovery_required'].includes(document.record.execution)) fail('DELIVERY_UNKNOWN', 'Stop the active turn and reconcile delivery before archiving.', 'archive')
      return [{ type: 'lifecycle.changed', lifecycle: 'archived' }, { type: 'execution.changed', execution: 'paused', queuePaused: true }]
    }, controller => { void controller.dispose().then(() => { if (this.controllers.get(input.agent_id) === controller) this.controllers.delete(input.agent_id) }).catch(error => this.report(input.agent_id, 'archive', error)) })
  }

  restore(parent: ParentIdentity, input: MutationInput): Promise<WriteReceipt> {
    return this.serialize(async () => {
      const request = this.request(parent, 'restore', input.request_id, { agent_id: input.agent_id })
      if (request.previous) { this.owned(parent, input.agent_id); return request.previous }
      if (!this.accepting) fail('AGENT_ARCHIVED', 'Plugin is disposing.', 'lifecycle')
      try {
        if (await realpath(parent.cwdRealpath) !== parent.cwdRealpath || !(await stat(parent.cwdRealpath)).isDirectory()) fail('WORKSPACE_UNAVAILABLE', 'Workspace path changed.', 'workspace')
      } catch { fail('WORKSPACE_UNAVAILABLE', 'Workspace is unavailable.', 'workspace') }
      const document = this.owned(parent, input.agent_id)
      await this.requireActiveParent(parent.parentSessionId)
      await this.thawParent(parent.parentSessionId)
      await this.requireActiveParent(parent.parentSessionId)
      const old = this.controllers.get(input.agent_id)
      if (old) { await old.dispose(); this.controllers.delete(input.agent_id) }
      await this.requireActiveParent(parent.parentSessionId)
      const receipt: WriteReceipt = { agentId: document.record.agentId, requestId: input.request_id as RequestId, accepted: true, deliveryState: 'restored', revision: this.repository.get(input.agent_id).record.revision + 1 }
      const committed = await this.repository.commit(document.record.agentId, { facts: [{ type: 'lifecycle.changed', lifecycle: 'active' }, { type: 'execution.changed', execution: 'paused', queuePaused: true }], request: { key: request.key, hash: request.hash, receipt } })
      return { ...receipt, revision: committed.record.revision }
    })
  }

  reconcile(parent: ParentIdentity, input: ReconcileInput): Promise<WriteReceipt> {
    return this.mutate(parent, 'reconcile', input, async document => {
      if (input.action === 'inspect') { await this.controller(document.record.agentId).inspect(); return [] }
      const message = document.messages.find(entry => entry.messageId === input.message_id)
      if (!message || message.state !== 'delivery_unknown') fail('DELIVERY_UNKNOWN', 'Select an uncertain message to acknowledge.', 'reconcile')
      if (input.action === 'resend') {
        this.text(message.text)
        if (document.messages.filter(entry => entry.state === 'queued').length >= this.dependencies.config.maxPendingMessagesPerAgent) fail('QUEUE_FULL', 'Standby queue is full.', 'reconcile.resend')
        const replacement = { ...message, ...this.newMessage(document.record.agentId, input.request_id, message.text, 'human', 'queue') }
        replacement.replacesMessageId = message.messageId
        replacement.enqueuedSeq = document.record.nextEventSeq
        return [{ type: 'message.accepted', message: replacement }, { type: 'execution.changed', execution: 'paused', queuePaused: true, diagnosticCode: null }]
      }
      return [{ type: 'execution.changed', execution: 'paused', queuePaused: true, diagnosticCode: null }]
    })
  }

  approve(parent: ParentIdentity, input: ApprovalInput, caller: Context): Promise<WriteReceipt> {
    this.dependencies.host.requireOperator(caller)
    return this.serialize(async () => {
      const request = this.request(parent, 'approval.reply', input.request_id, JSON.parse(JSON.stringify(input)) as JsonValue)
      if (request.previous) { this.owned(parent, input.agent_id); return request.previous }
      const document = (await this.writable(parent, input.agent_id))!
      const receipt: WriteReceipt = { agentId: document.record.agentId, requestId: input.request_id as RequestId, accepted: true, deliveryState: 'approval.reply', revision: document.record.revision + 1 }
      await this.approvals.reply(document.record.agentId, document.record.generation, input.approval_id, input.decision, input.request_id, { key: request.key, hash: request.hash, receipt })
      const durable = this.repository.findRequest(request.key, request.hash)
      if (!durable) fail('STORE_WRITE_FAILED', 'Approval receipt is unavailable.', 'approval.receipt')
      return durable
    })
  }

  claim(parent: ParentIdentity, input: MutationInput & { completion_id: string }): Promise<WriteReceipt> {
    return this.mutate(parent, 'claim', input, async document => {
      if (!document.notifications.some(notice => notice.completionId === input.completion_id)) fail('ACCESS_DENIED', 'Completion notice is unavailable.', 'claim')
      return [{ type: 'result.claimed', completionId: input.completion_id }]
    })
  }

  async freezeParent(parentSessionId: string): Promise<void> {
    for (const document of this.repository.list()) if ((document.record.parentSessionId === parentSessionId || (document.record.nativeChild && document.record.agentId === parentSessionId)) && !document.record.parentFrozen) await this.controller(document.record.agentId).freezeParent()
  }

  private async thawParent(parentSessionId: string): Promise<void> {
    for (const document of this.repository.list()) {
      if (document.record.parentSessionId !== parentSessionId || !document.record.parentFrozen) continue
      if (this.dependencies.host.archived(parentSessionId)) return
      if (document.record.nativeChild && this.dependencies.host.archived(document.record.agentId)) continue
      await this.controller(document.record.agentId).thawParent()
    }
  }

  private async checkArchives(): Promise<void> {
    const documents = this.repository.list()
    if (this.dependencies.reportTarget) {
      for (const doc of documents) {
        for (const notice of doc.notifications) {
          if (notice.autoReport && !notice.report) {
            try { await this.deliverReport(doc.record.agentId, notice.turnId) }
            catch (error) { this.report(doc.record.agentId, 'report.retry', error) }
          }
        }
      }
    }
    for (const { record } of documents) {
      if (record.nativeChild && !record.parentFrozen && this.dependencies.host.archived(record.agentId)) {
        await this.controller(record.agentId).freezeParent()
      }
    }
    const parents = new Set(documents.map(document => document.record.parentSessionId))
    for (const parent of parents) {
      if (this.dependencies.host.archived(parent)) await this.freezeParent(parent)
      else await this.thawParent(parent)
    }
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise
    this.accepting = false
    this.shutdown.abort()
    this.unsubscribe()
    clearInterval(this.archiveTimer)
    const owners = Promise.allSettled([
      this.scheduler.dispose(),
      ...[...this.controllers.values()].map(controller => controller.dispose()),
    ])
    this.disposePromise = (async () => {
      await this.writes
      await this.archiveJob
      const results = await owners
      const lateOwners = await Promise.allSettled([...this.controllers.values()].map(controller => controller.dispose()))
      results.push(...lateOwners)
      const ownerFailure = results.find(result => result.status === 'rejected')
      const sinks = await Promise.allSettled([this.approvals.dispose(), this.projector.dispose()])
      const sinkFailure = sinks.find(result => result.status === 'rejected')
      if (ownerFailure?.status === 'rejected') throw ownerFailure.reason
      if (sinkFailure?.status === 'rejected') throw sinkFailure.reason
      await this.repository.close()
    })()
    return this.disposePromise
  }
}
