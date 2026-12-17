import { randomUUID } from 'node:crypto'
import type { StandbyConfig } from '../config.ts'
import type { StandbyRepository } from '../persistence/repository.ts'
import type { AgyConnection, ConnectionFactory, NormalizedTurn } from '../protocol/adapter.ts'
import type { EventProjector } from '../events/projector.ts'
import type { ApprovalBroker } from '../approvals/broker.ts'
import type { StandbyScheduler } from './scheduler.ts'
import type { AgentId, ChildPermission, CommitInput, ConversationId, MessageId, StandbyFact, TurnId, TurnOutcome } from '../types.ts'
import { MIN_VERIFIED_AGY_VERSION } from '../protocol/runtime.ts'
import { narrowPermission } from '../host/adapter.ts'
import { fail, isObject } from '../host/seams.ts'

export interface ControllerDependencies {
  repository: StandbyRepository
  factory: ConnectionFactory
  projector: EventProjector
  approvals: ApprovalBroker
  scheduler: StandbyScheduler
  config: StandbyConfig
  archived: (parentSessionId: string) => boolean
  childPermission?: (parentId: string, childId: string) => ChildPermission
  onError: (agentId: string, stage: string, error: unknown) => void
}

/** Owns a persistent ACP process; never retains a parent tool invocation's cancellation signal. */
export class AgentController {
  private connection: AgyConnection | undefined
  private lifetime: AbortController | undefined
  private pending: Promise<void> = Promise.resolve()
  private notifications: Promise<void> = Promise.resolve()
  private terminalWaiters = new Set<() => void>()
  private launchSettings = ''
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private closed = false
  private closingProcess = false
  private cleanup: Promise<void> | undefined
  private cleanupFailure: unknown
  private disposal: Promise<void> | undefined
  private processClosure: Promise<void> | undefined
  private awaitingStart: { generation: number; conversationId: string; messageId: MessageId; events: { method: string; params: unknown; bytes: number }[]; bytes: number; ready: Promise<void> } | undefined
  private readonly unregisterOwner: () => void

  constructor(readonly agentId: AgentId, private readonly dependencies: ControllerDependencies) {
    this.unregisterOwner = dependencies.scheduler.registerOwner(agentId, () => this.serialize(async () => {
      const record = this.record
      if (this.closed || !this.connection || record.activeTurnId || this.awaitingStart || record.execution === 'starting' || record.execution === 'running' || record.execution === 'waiting_approval' || record.execution === 'waiting_input' || record.execution === 'stopping' || this.document.approvals.some(approval => approval.state === 'pending')) return
      if (dependencies.scheduler.shouldYield(agentId)) { await this.closeProcess(); this.schedule() }
    }))
  }

  private get document() { return this.dependencies.repository.get(this.agentId) }
  private get record() { return this.document.record }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const result = this.pending.then(task)
    this.pending = result.then(() => {}, error => this.dependencies.onError(this.agentId, 'controller', error))
    return result
  }

  private async commit(facts: StandbyFact[], events?: CommitInput['events']): Promise<void> {
    await this.dependencies.repository.commit(this.agentId, { facts, ...(events ? { events } : {}) })
  }

  schedule(): void {
    if (this.closed) return
    if (!this.dependencies.config.enabled) {
      this.dependencies.scheduler.cancel(this.agentId)
      this.armIdle()
      return
    }
    const record = this.record
    if (this.connection && !record.activeTurnId && this.dependencies.scheduler.shouldYield(this.agentId)) {
      void this.serialize(async () => { await this.closeProcess(); this.schedule() }).catch(error => this.dependencies.onError(this.agentId, 'scheduler.yield', error))
      return
    }
    if (record.parentFrozen || record.lifecycle !== 'active' || record.queuePaused || record.activeTurnId || record.execution === 'recovery_required' || record.execution === 'unavailable') return
    if (!this.document.messages.some(message => message.state === 'queued')) { this.armIdle(); return }
    this.clearIdle()
    const first = this.document.messages.find(message => message.state === 'queued')!
    this.dependencies.scheduler.schedule(this.agentId, record.cwdRealpath, () => this.serialize(() => this.dispatchNext()), first.enqueuedSeq)
  }

  private async checkWritable(): Promise<void> {
    if (this.closed) fail('AGENT_ARCHIVED', 'Standby is stopping.', 'controller.closed')
    if (this.dependencies.archived(this.record.parentSessionId)) { await this.freezeParent(); fail('AGENT_ARCHIVED', 'Parent session is archived.', 'parent.archive') }
    if (this.record.parentFrozen || this.record.lifecycle !== 'active') fail('AGENT_ARCHIVED', 'Standby is frozen or archived.', 'controller.lifecycle')
  }

  private async connect(): Promise<AgyConnection> {
    try { return await this.connectOwned() }
    catch (error) { if (!this.cleanupFailure) await this.closeProcess(); throw error }
  }

  private async connectOwned(): Promise<AgyConnection> {
    if (this.cleanup) await this.cleanup
    if (this.cleanupFailure) throw this.cleanupFailure
    const { agyExecutable, agyWrapper, nodeExecutable, reasoningEffort } = this.dependencies.config
    const launchSettings = JSON.stringify([agyExecutable, agyWrapper, nodeExecutable])
    if (this.connection && this.launchSettings !== launchSettings && !this.record.activeTurnId) await this.closeProcess()
    if (this.connection) return this.connection
    if (!this.dependencies.scheduler.hasLease(this.agentId)) await this.dependencies.scheduler.acquire(this.agentId, this.record.cwdRealpath)
    await this.checkWritable()
    const generation = this.record.generation + 1
    await this.dependencies.approvals.invalidate(this.agentId, 'generation-changed')
    await this.commit([{ type: 'execution.changed', execution: 'starting', generation }])
    this.lifetime = new AbortController()
    const connection = await this.dependencies.factory({
      cwd: this.record.cwdRealpath,
      generation,
      signal: this.lifetime.signal,
      agyExecutable,
      ...(agyWrapper ? { agyWrapper } : {}),
      ...(nodeExecutable ? { nodeExecutable } : {}),
      reasoningEffort,
      ...(this.record.nativeChild ? {} : { sandbox: this.record.sandbox }),
      rpcAckTimeoutMs: this.dependencies.config.rpcAckTimeoutMs,
      graceMs: this.dependencies.config.disposeGraceMs,
    }, {
      onNotification: (method, params) => {
        this.notifications = this.notifications.then(() => this.onNotification(generation, method, params)).catch(error => this.handleFailure('notification', error))
        return this.notifications
      },
      onServerRequest: async (method, params, token) => {
        if (this.awaitingStart) await this.awaitingStart.ready
        await this.notifications
        return this.dependencies.approvals.handle(this.agentId, generation, method, params, token)
      },
      onExit: async () => {
        if (this.closed || this.closingProcess || generation !== this.record.generation) return
        await this.handleFailure('process-exit', new Error('Process exited'))
      },
    })
    this.connection = connection
    this.launchSettings = launchSettings
    try {
      await connection.initialize()
      await this.checkWritable()
      const knownSession = this.record.conversationId
      if (knownSession) {
        const session = await connection.resumeSession(knownSession, this.record.cwdRealpath)
        if (session.id !== knownSession) fail('PROTOCOL_UNSUPPORTED', 'Resume returned a different session.', 'session.resume')
        await this.commit([{ type: 'session.bound', ...(connection.runtimeVersion ? { runtimeVersion: connection.runtimeVersion } : {}), conversationId: knownSession, actualModel: session.model }])
      } else {
        if (this.document.intents.some(intent => intent.kind === 'session.start' && intent.state !== 'rejected')) fail('DELIVERY_UNKNOWN', 'Session creation needs reconciliation.', 'session.start')
        const operationId = randomUUID()
        await this.commit([{ type: 'intent.prepared', intent: { operationId, kind: 'session.start', generation, messageId: null, turnId: null, approvalId: null, state: 'prepared', createdAt: new Date().toISOString() } }])
        let attempted = false
        try {
          await this.checkWritable()
          attempted = true
          const session = await connection.startSession(this.record.cwdRealpath)
          await this.commit([
            { type: 'session.bound', ...(connection.runtimeVersion ? { runtimeVersion: connection.runtimeVersion } : {}), conversationId: session.id as ConversationId, actualModel: session.model },
            { type: 'intent.settled', operationId, state: 'confirmed' },
          ])
        } catch (error) {
          if (!attempted || this.definiteRejection(error)) await this.commit([{ type: 'intent.settled', operationId, state: 'rejected' }])
          else await this.markUnknown(operationId)
          throw error
        }
      }
      return connection
    } catch (error) {
      await this.closeProcess()
      throw error
    }
  }

  private async dispatchNext(): Promise<void> {
    try { await this.checkWritable() } catch (error) { await this.closeProcess(); throw error }
    if (!this.dependencies.config.enabled || this.record.queuePaused || this.record.activeTurnId) { if (!this.connection) await this.closeProcess(); return }
    const message = this.document.messages.find(entry => entry.state === 'queued')
    if (!message) { await this.closeProcess(); return }
    let connection: AgyConnection
    const model = message.model === undefined ? (this.dependencies.config.model ?? null) : message.model
    try { connection = await this.connect() } catch (error) { await this.handleFailure('connect', error); return }
    if (!this.dependencies.config.enabled || this.record.queuePaused || this.record.parentFrozen) return
    const conversationId = this.record.conversationId!
    const operationId = randomUUID()
    await this.commit([
      { type: 'message.delivery', messageId: message.messageId, state: 'dispatch_prepared' },
      { type: 'execution.changed', execution: 'starting' },
      { type: 'intent.prepared', intent: { operationId, kind: 'turn.start', generation: this.record.generation, messageId: message.messageId, turnId: null, approvalId: null, state: 'prepared', createdAt: new Date().toISOString() } },
    ])
    let attempted = false
    let releaseStart!: () => void
    const startReady = new Promise<void>(resolve => { releaseStart = resolve })
    try {
      await this.checkWritable()
      this.awaitingStart = { generation: this.record.generation, conversationId, messageId: message.messageId, events: [], bytes: 0, ready: startReady }
      attempted = true
      const live = this.record.nativeChild
        ? this.dependencies.childPermission?.(this.record.parentSessionId, this.agentId) ?? 'read-only'
        : this.record.sandbox ?? 'read-only'
      const permission = message.delegatedPermission ? narrowPermission(live, message.delegatedPermission) : live
      const mode = this.dependencies.config.agyMode
      const turn = await connection.startTurn(conversationId, message.text, {
        model,
        effort: this.dependencies.config.reasoningEffort,
        mode: mode === 'auto' && permission === 'workspace-write' ? 'accept-edits' : mode,
        readOnly: !!message.readOnly || permission === 'read-only',
      })
      const binding = this.notifications.then(async () => {
        const awaiting = this.awaitingStart!
        if (this.record.activeTurnId && this.record.activeTurnId !== turn.id) fail('DELIVERY_UNKNOWN', 'Start acknowledgement names a different turn.', 'turn.start')
        const boundMessage = this.document.messages.find(value => value.messageId === message.messageId)
        if (boundMessage?.agyTurnId && boundMessage.agyTurnId !== turn.id) fail('DELIVERY_UNKNOWN', 'Start acknowledgement differs from the started turn.', 'turn.start')
        const outcome = this.document.outcomes.find(value => value.turnId === turn.id)
        await this.commit([
          { type: 'message.delivery', messageId: message.messageId, state: outcome ? (outcome.status === 'failed' ? 'failed' : outcome.status === 'interrupted' ? 'cancelled' : 'completed') : 'submitted', turnId: turn.id as TurnId },
          { type: 'intent.settled', operationId, state: 'confirmed' },
          ...(!outcome ? [{ type: 'execution.changed' as const, execution: this.boundExecution(), activeTurnId: turn.id as TurnId }] : []),
          { type: 'session.bound', conversationId: conversationId as ConversationId, actualModel: connection.activeModel ?? model ?? this.record.actualModel },
        ])
        this.awaitingStart = undefined
        const buffered = awaiting.events.splice(0)
        awaiting.bytes = 0
        for (const event of buffered) {
          if (this.eventTurnId(event.params) === turn.id) await this.onNotification(this.record.generation, event.method, event.params)
        }
        if (turn.status !== 'inProgress' && !this.document.outcomes.some(value => value.turnId === turn.id)) await this.projectTerminal(turn)
      })
      const settledBinding = binding.catch(async error => {
        this.awaitingStart = undefined
        await this.markUnknown(operationId, message.messageId)
        await this.handleFailure('turn.start', error)
      }).finally(() => releaseStart())
      this.notifications = settledBinding.then(() => undefined, () => undefined)
      await settledBinding
    } catch (error) {
      this.awaitingStart = undefined
      releaseStart()
      const rejected = !attempted || this.definiteRejection(error)
      if (rejected) await this.commit([{ type: 'intent.settled', operationId, state: 'rejected' }])
      else await this.markUnknown(operationId, message.messageId)
      await this.handleFailure('turn.start', error, rejected ? message.messageId : undefined)
    }
  }

  private definiteRejection(error: unknown): boolean {
    return isObject(error) && (typeof error.code === 'number' || (typeof error.code === 'string' && error.code.startsWith('antigravityStandby/')))
  }

  private async markUnknown(operationId: string, messageId?: MessageId): Promise<void> {
    await this.commit([
      { type: 'intent.settled', operationId, state: 'unknown' },
      ...(messageId ? [{ type: 'message.delivery' as const, messageId, state: 'delivery_unknown' as const }] : []),
      { type: 'execution.changed', execution: 'recovery_required', queuePaused: true, diagnosticCode: 'DELIVERY_UNKNOWN' },
    ])
  }

  private eventTurnId(params: unknown): string | undefined {
    if (!isObject(params)) return undefined
    return typeof params.turnId === 'string' ? params.turnId : isObject(params.turn) && typeof params.turn.id === 'string' ? params.turn.id : undefined
  }

  private async onNotification(generation: number, method: string, params: unknown): Promise<void> {
    if (generation !== this.record.generation) return
    if (!this.closed && this.dependencies.archived(this.record.parentSessionId)) await this.freezeParentState()
    if (!isObject(params) || params.conversationId !== this.record.conversationId) return
    const turnId = this.eventTurnId(params)
    if (this.closed && method !== 'turn/completed') return
    const awaiting = this.awaitingStart
    if (!this.record.activeTurnId && awaiting && awaiting.generation === generation && awaiting.conversationId === params.conversationId && turnId) {
      const bytes = Buffer.byteLength(JSON.stringify(params))
      if (awaiting.events.length >= 512 || awaiting.bytes + bytes > 4 * 1024 * 1024) throw new Error('Early turn notification buffer exceeded')
      awaiting.events.push({ method, params: structuredClone(params), bytes }); awaiting.bytes += bytes
      return
    }
    if (turnId === this.record.activeTurnId && ['waiting_approval', 'waiting_input'].includes(this.record.execution) && method.startsWith('item/') && !this.document.approvals.some(approval => approval.state === 'pending')) {
      await this.commit([{ type: 'execution.changed', execution: 'running' }])
    }
    const model = this.connection?.activeModel
    if (method === 'turn/completed' && turnId === this.record.activeTurnId && model && model !== this.record.actualModel) {
      await this.commit([{ type: 'session.bound', conversationId: this.record.conversationId!, actualModel: model }])
    }
    const result = await this.dependencies.projector.project(this.agentId, generation, method, params)
    if (result.terminal) this.afterTerminal()
  }

  private async projectTerminal(turn: NormalizedTurn): Promise<void> {
    const result = await this.dependencies.projector.project(this.agentId, this.record.generation, 'turn/completed', { conversationId: this.record.conversationId, turn })
    if (result.terminal) this.afterTerminal()
  }

  private afterTerminal(): void {
    for (const resolve of this.terminalWaiters) resolve()
    this.terminalWaiters.clear()
    void new Promise<void>(resolve => setImmediate(resolve)).then(() => { this.schedule(); this.armIdle() }).catch(error => this.dependencies.onError(this.agentId, 'terminal.schedule', error))
  }

  /** ACP provides no side-effect-free remote history read; inspect clears stalled state if connection succeeds. */
  inspect(): Promise<void> {
    return this.serialize(async () => {
      await this.checkWritable()
      try {
        if (!this.record.conversationId) fail('THREAD_NOT_FOUND', 'No known Antigravity session is available for inspection.', 'reconcile')
        await this.connect()
        const unresolved = this.document.messages.some(entry => entry.state === 'dispatch_prepared' || entry.state === 'delivery_unknown')
        await this.commit([{ type: 'execution.changed', execution: unresolved ? 'recovery_required' : this.record.activeTurnId ? 'running' : 'paused', queuePaused: true }])
        this.armIdle()
      } catch (error) {
        try { await this.handleFailure('inspect', error) } catch (failure) { this.dependencies.onError(this.agentId, 'inspect.failure', failure) }
        throw error
      }
    })
  }

  /** Settle an active turn that will never receive an ACP terminal notification. */
  private async failActiveTurn(code: string, text: string, execution: 'recovery_required' | 'unavailable' = 'recovery_required'): Promise<void> {
    const turnId = this.record.activeTurnId
    if (!turnId || this.document.outcomes.some(outcome => outcome.turnId === turnId)) return
    const items = this.document.items.filter(item => item.turnId === turnId && item.kind === 'agentMessage')
    const partialText = items.map(item => item.text).filter(Boolean).join('\n')
    const completedAt = new Date().toISOString()
    const outcome: TurnOutcome = {
      turnId, completedAt, status: code === 'INTERRUPTED' ? 'interrupted' : 'failed',
      text: partialText || text, partial: !!partialText,
      selection: partialText ? 'latest_null_phase' : 'empty', errorCode: code,
    }
    const message = this.document.messages.find(item => item.agyTurnId === turnId && item.state === 'submitted')
    const facts: StandbyFact[] = [
      { type: 'execution.changed', execution, queuePaused: true, activeTurnId: null, diagnosticCode: code },
      ...(message ? [{ type: 'message.delivery' as const, messageId: message.messageId, state: 'failed' as const, turnId }] : []),
      { type: 'turn.terminal', outcome, notification: { completionId: `${this.agentId}:${turnId}:${this.record.revision + 1}`, turnId, terminalRevision: this.record.revision + 1, autoReport: !this.record.nativeChild, state: 'pending', createdAt: completedAt } },
    ]
    await this.commit(facts, [{ generation: this.record.generation, turnId, itemId: null, kind: 'turn.terminal', data: { status: outcome.status, code } }])
  }

  private async handleFailure(stage: string, error: unknown, rejected?: MessageId): Promise<void> {
    this.dependencies.onError(this.agentId, stage, error)
    if (this.closed) return
    await this.dependencies.approvals.invalidate(this.agentId, stage)
    const unknown = this.document.intents.some(intent => intent.state === 'prepared' || intent.state === 'unknown')
    const safeCode = isObject(error) && typeof error.code === 'string' && ['antigravityStandby/THREAD_NOT_FOUND', 'antigravityStandby/RUNTIME_UNAVAILABLE', 'antigravityStandby/AUTH_REQUIRED', 'antigravityStandby/PROTOCOL_UNSUPPORTED'].includes(error.code)
      ? error.code.slice('antigravityStandby/'.length) : 'PROCESS_EXITED'
    const state: StandbyFact = {
      type: 'execution.changed',
      execution: unknown || this.record.activeTurnId ? 'recovery_required' : 'unavailable',
      queuePaused: true,
      diagnosticCode: unknown && safeCode === 'PROCESS_EXITED' ? 'DELIVERY_UNKNOWN' : safeCode,
    }
    const queued = this.document.messages.find(message => rejected ? message.messageId === rejected : message.state === 'queued')
    if ((stage === 'connect' || rejected) && !unknown && !this.record.activeTurnId && queued) {
      const turnId = ('startup:' + queued.messageId) as TurnId
      const completedAt = new Date().toISOString()
      const outcome: TurnOutcome = {
        turnId, completedAt, status: 'failed', partial: false, selection: 'empty', errorCode: safeCode,
        text: safeCode === 'THREAD_NOT_FOUND'
          ? '原 Antigravity 会话不可用，已保留会话映射，未另建会话或重发任务。'
          : 'Antigravity 未启动本轮。请核对本机 agy 路径、登录及版本（最低 ' + MIN_VERIFIED_AGY_VERSION + '，可用 agy update 升级）。(' + safeCode + ')',
      }
      await this.dependencies.repository.commit(this.agentId, {
        facts: [state, { type: 'message.delivery', messageId: queued.messageId, state: 'failed' }, { type: 'turn.terminal', outcome, notification: { completionId: turnId, turnId, terminalRevision: this.record.revision + 1, autoReport: !this.record.nativeChild, state: 'pending', createdAt: completedAt } }],
        events: [{ generation: this.record.generation, turnId, itemId: null, kind: 'turn.terminal', data: { status: 'failed', code: safeCode } }],
      })
    } else if (this.record.activeTurnId) {
      await this.failActiveTurn(safeCode, `Antigravity 进程在轮次完成前退出，本轮未完成，已保留部分输出。可续接或重试。 (${safeCode})`, state.execution === 'unavailable' ? 'unavailable' : 'recovery_required')
    } else await this.commit([state])
    this.deferCleanup(stage)
  }

  private deferCleanup(stage: string): void {
    if (this.cleanup || this.cleanupFailure) return
    this.cleanup = new Promise<void>(resolve => setImmediate(resolve)).then(async () => {
      await this.notifications
      await this.closeProcess()
    })
    void this.cleanup.then(() => { this.cleanup = undefined }, error => {
      this.cleanupFailure = error
      this.dependencies.onError(this.agentId, `${stage}.cleanup`, error)
    }).catch(() => {})
  }

  interrupt(): Promise<void> {
    this.dependencies.scheduler.cancel(this.agentId)
    return this.serialize(async () => {
      await this.commit([{ type: 'execution.changed', execution: this.record.activeTurnId ? 'stopping' : 'paused', queuePaused: true }])
      await this.dependencies.approvals.invalidate(this.agentId, 'interrupt')
      const turnId = this.record.activeTurnId
      if (!turnId || !this.connection) { await this.closeProcess(); return }
      const operationId = randomUUID()
      await this.commit([{ type: 'intent.prepared', intent: { operationId, kind: 'turn.interrupt', generation: this.record.generation, messageId: null, turnId, approvalId: null, state: 'prepared', createdAt: new Date().toISOString() } }])
      try {
        await this.connection.interrupt(this.record.conversationId!, turnId)
        await this.settleInterrupt(operationId)
      } catch (error) { await this.markUnknown(operationId); this.dependencies.onError(this.agentId, 'interrupt', error) }
      if (!this.record.activeTurnId) return
      let timer: ReturnType<typeof setTimeout> | undefined
      let resolveWait: (() => void) | undefined
      await new Promise<void>(resolve => {
        resolveWait = resolve
        this.terminalWaiters.add(resolve)
        timer = setTimeout(resolve, this.dependencies.config.interruptGraceMs)
      })
      if (timer) clearTimeout(timer)
      if (resolveWait) this.terminalWaiters.delete(resolveWait)
      if (this.record.activeTurnId) {
        await this.failActiveTurn('INTERRUPTED', '本轮已停止，部分输出已保留。', 'recovery_required')
        await this.closeProcess()
      }
    })
  }

  private parentTransition(task: () => Promise<void>): Promise<void> {
    const result = this.notifications.then(task)
    this.notifications = result.catch(error => this.dependencies.onError(this.agentId, 'parent.lifecycle', error))
    return result
  }

  freezeParent(): Promise<void> { return this.parentTransition(() => this.freezeParentState()) }
  private unsettled(): boolean {
    return !!this.record.activeTurnId || !!this.awaitingStart || this.document.intents.some(intent => intent.state === 'prepared' || intent.state === 'unknown') || this.document.messages.some(message => message.state === 'dispatch_prepared' || message.state === 'delivery_unknown')
  }
  private boundExecution() {
    if (this.record.execution === 'recovery_required' || this.record.execution === 'unavailable') return this.record.execution
    return this.record.parentFrozen || this.record.execution === 'stopping' ? 'stopping' as const : 'running' as const
  }
  private parentExecution(frozen: boolean) {
    if (this.record.execution === 'recovery_required' || this.record.execution === 'unavailable') return this.record.execution
    if (this.unsettled()) return frozen ? 'stopping' as const : this.record.execution
    return 'paused' as const
  }

  private async freezeParentState(): Promise<void> {
    if (this.record.parentFrozen) return
    await this.commit([{ type: 'execution.changed', execution: this.parentExecution(true), parentFrozen: true, queuePaused: true }])
    this.dependencies.scheduler.cancel(this.agentId)
    void this.serialize(async () => {
      await this.dependencies.approvals.invalidate(this.agentId, 'parent-archived')
      if (this.connection && this.record.activeTurnId) {
        const operationId = randomUUID()
        const turnId = this.record.activeTurnId
        await this.commit([{ type: 'intent.prepared', intent: { operationId, kind: 'turn.interrupt', generation: this.record.generation, messageId: null, turnId, approvalId: null, state: 'prepared', createdAt: new Date().toISOString() } }])
        try {
          await this.connection.interrupt(this.record.conversationId!, turnId)
          await this.settleInterrupt(operationId)
        } catch (error) { await this.markUnknown(operationId); this.dependencies.onError(this.agentId, 'archive.interrupt', error) }
      }
      await this.parentTransition(async () => {
        if (!this.unsettled() && this.record.execution === 'stopping') await this.commit([{ type: 'execution.changed', execution: 'paused', queuePaused: true }])
      })
      this.deferCleanup('archive')
    }).catch(error => this.dependencies.onError(this.agentId, 'archive.stop', error))
  }

  private settleInterrupt(operationId: string): Promise<void> {
    return this.parentTransition(async () => {
      const otherUnsettled = this.document.intents.some(intent => intent.operationId !== operationId && (intent.state === 'prepared' || intent.state === 'unknown')) || this.document.messages.some(message => message.state === 'dispatch_prepared' || message.state === 'delivery_unknown')
      await this.commit([
        { type: 'intent.settled', operationId, state: 'confirmed' },
        ...(!this.record.activeTurnId && !otherUnsettled && this.record.execution === 'stopping' ? [{ type: 'execution.changed' as const, execution: 'paused' as const, queuePaused: true }] : []),
      ])
    })
  }

  thawParent(): Promise<void> {
    return this.parentTransition(async () => {
      if (!this.record.parentFrozen || this.dependencies.archived(this.record.parentSessionId)) return
      const execution = this.parentExecution(false)
      if (this.dependencies.archived(this.record.parentSessionId)) return
      await this.commit([{ type: 'execution.changed', execution, parentFrozen: false, queuePaused: true }])
    })
  }

  private clearIdle(): void { if (this.idleTimer) clearTimeout(this.idleTimer); this.idleTimer = undefined }
  private armIdle(): void {
    if (this.closed || !this.connection || this.record.activeTurnId || this.document.messages.some(message => message.state === 'queued') && !this.record.queuePaused) return
    this.clearIdle()
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      this.pending = this.pending.then(async () => { if (!this.record.activeTurnId) await this.closeProcess() }).catch(error => this.dependencies.onError(this.agentId, 'idle.cleanup', error))
    }, this.dependencies.config.idleProcessTtlMs)
    this.idleTimer.unref?.()
  }

  private closeProcess(): Promise<void> {
    if (this.processClosure) return this.processClosure
    this.clearIdle()
    this.closingProcess = true
    const connection = this.connection
    this.processClosure = (async () => {
      this.lifetime?.abort()
      const results = await Promise.allSettled([
        this.dependencies.approvals.invalidate(this.agentId, 'process-closed'),
        connection ? connection.dispose() : Promise.resolve(),
      ])
      const processResult = results[1]!
      if (processResult.status === 'fulfilled') {
        this.connection = undefined
        this.lifetime = undefined
        this.dependencies.scheduler.release(this.agentId)
      }
      const failed = results.find(result => result.status === 'rejected')
      if (failed?.status === 'rejected') throw failed.reason
    })()
    void this.processClosure.then(() => { this.closingProcess = false; this.processClosure = undefined }, error => {
      this.cleanupFailure = error
      this.dependencies.onError(this.agentId, 'process.cleanup', error)
    }).catch(() => {})
    return this.processClosure
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal
    this.closed = true
    this.unregisterOwner()
    this.clearIdle()
    this.dependencies.scheduler.cancel(this.agentId)
    this.lifetime?.abort()
    for (const resolve of this.terminalWaiters) resolve()
    this.terminalWaiters.clear()
    this.disposal = (async () => {
      await this.pending
      if (this.cleanup) await this.cleanup
      await this.closeProcess()
      await this.notifications
      await this.dependencies.projector.flush(this.agentId)
      if (this.record.activeTurnId) await this.failActiveTurn('CHILD_DISPOSED', '子会话已结束，本轮未完成，已保留部分输出。', 'recovery_required')
      else await this.commit([{ type: 'execution.changed', execution: 'paused', queuePaused: true }])
      if (this.cleanupFailure) throw this.cleanupFailure
    })()
    return this.disposal
  }
}
