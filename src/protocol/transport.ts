import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { JsonRpcLineTransport, JsonRpcResponseError } from '@deepseek-ai/dsh-sdk-protocol'
import { fail, isObject } from '../host/seams.ts'
import { createRuntimeResolver } from './runtime.ts'
import type { ReasoningEffort, TurnUsage } from '../types.ts'
import {
  normalizePermissionResponse, normalizeUsage, protocolObject, protocolString,
  type AgyCallbacks, type AgyConnection, type AgyLaunchOptions, type ConnectionFactory,
  type NormalizedItem, type NormalizedSession, type NormalizedTurn,
} from './adapter.ts'

interface AcpConfigOption {
  id: string
  category?: string
  currentValue?: string
  options?: Array<{ value: string; name?: string }>
}

interface ActiveTurnState {
  id: string
  conversationId: string
  text: string
  items: Map<string, NormalizedItem>
}

const EFFORT_SUFFIX = /-(?:low|medium|high|xhigh|max)$/
const { name, version } = createRequire(import.meta.url)('dsh-antigravity-standby/package.json') as { name: string; version: string }

/** Production factory uses only public package exports and the host-owned subprocess range. */
export function createConnectionFactory(ctx: { subprocess: Pick<Context['subprocess'], 'resolveExecutable' | 'spawn'> }): ConnectionFactory {
  const resolveRuntime = createRuntimeResolver(ctx.subprocess)
  return async (options, callbacks) => {
    validateOptions(options)
    const runtime = await resolveRuntime(options)
    if (options.signal.aborted) fail('PROCESS_EXITED', 'Antigravity 启动已取消。', 'runtime.cancel', false)
    let handle: SubprocessHandle
    try {
      handle = ctx.subprocess.spawn({
        argv: [...runtime.command, 'acp', '--sandbox'],
        cwd: options.cwd,
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
        graceMs: options.graceMs,
        signal: options.signal,
      })
    } catch {
      fail('RUNTIME_UNAVAILABLE', '本地 agy acp 启动失败，请检查 Antigravity CLI 安装与配置。', 'runtime.start')
    }
    return new ManagedAcpConnection(handle, options, callbacks, runtime.version)
  }
}

function validateOptions(options: AgyLaunchOptions): void {
  protocolString(options.cwd)
  if (!Number.isSafeInteger(options.generation) || options.generation < 1) throw new Error('Invalid process generation')
  for (const value of [options.rpcAckTimeoutMs, options.graceMs]) {
    if (!Number.isFinite(value) || value <= 0 || value > 2_147_483_647) throw new Error('Invalid process timing')
  }
  if (options.signal.aborted) throw new Error('PROCESS_EXITED: lifetime already cancelled')
}

/** Callbacks belong to this connection; all outstanding server replies expire with its lifetime. */
export class ManagedAcpConnection implements AgyConnection {
  private readonly transport: JsonRpcLineTransport | undefined
  private readonly lifetime = new AbortController()
  private readonly owned = new Set<Promise<void>>()
  private readonly cleanupErrors: string[] = []
  private readonly doneObserved: Promise<void>
  private initialization: Promise<void> | undefined
  private disposal: Promise<void> | undefined
  private ready = false
  runtimeVersion?: string
  private exited = false
  private disposing = false
  private defaultModelId: string | null = null
  private currentModelId: string | null = null
  private defaultThoughtLevel: string | null = null
  private currentThoughtLevel: string | null = null
  private currentModeId: string | null = null
  private configOptions: AcpConfigOption[] = []
  private activeTurn: ActiveTurnState | undefined

  get activeModel(): string | null {
    return this.currentModelId
  }

  constructor(
    private readonly handle: SubprocessHandle,
    private readonly options: AgyLaunchOptions,
    private readonly callbacks: AgyCallbacks,
    resolvedVersion?: string,
  ) {
    validateOptions(options)
    this.runtimeVersion = resolvedVersion
    handle.stderr?.on('error', this.onStreamError)
    handle.stderr?.resume()
    handle.stdin?.on('error', this.onStreamError)
    handle.stdout?.on('error', this.onStreamError)
    handle.stdout?.on('end', this.onStreamEnd)
    if (handle.stdin && handle.stdout) {
      this.transport = new JsonRpcLineTransport(handle.stdout, handle.stdin)
      this.transport.onNotification((method, params) => {
        if (this.disposing || this.lifetime.signal.aborted) return
        this.handleAcpNotification(method, params)
      })
      this.transport.onRequest((method, params) => this.handleServerRequest(method, params))
      this.transport.start()
    }
    this.doneObserved = handle.done.then(
      () => this.processExited(),
      () => { this.cleanupErrors.push('subprocess outcome failed'); return this.processExited() },
    ).catch(() => { this.cleanupErrors.push('exit callback failed') })
    options.signal.addEventListener('abort', this.onAbort, { once: true })
    if (options.signal.aborted) this.onAbort()
  }

  initialize(): Promise<void> {
    this.initialization ??= this.handshake()
    return this.initialization
  }

  private async handshake(): Promise<void> {
    const response = protocolObject(await this.send('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name, title: 'standby · Antigravity', version },
    }))
    if (isObject(response.agentInfo) && typeof response.agentInfo.version === 'string' && response.agentInfo.version) {
      this.runtimeVersion = response.agentInfo.version
    }
    this.ready = true
  }

  private async send(method: string, params: object, timeoutMs: number | null = this.options.rpcAckTimeoutMs): Promise<unknown> {
    const transport = this.transportRequired()
    const acknowledgement = new AbortController()
    const abort = (): void => acknowledgement.abort(new Error('PROCESS_EXITED: connection closed'))
    this.lifetime.signal.addEventListener('abort', abort, { once: true })
    const timer = timeoutMs === null ? undefined : setTimeout(() => acknowledgement.abort(new Error('DELIVERY_UNKNOWN: RPC acknowledgement timeout')), timeoutMs)
    try {
      return await transport.request(method, params, acknowledgement.signal)
    } catch (error) {
      if (error instanceof JsonRpcResponseError) {
        if (error.code === -32000 && /auth/i.test(error.message)) {
          fail('AUTH_REQUIRED', 'Antigravity CLI 未登录或凭证已过期，请在终端运行 agy acp --login。', 'session.auth')
        }
        if (method === 'session/resume' && error.code === -32603) {
          fail('THREAD_NOT_FOUND', 'The original Antigravity session is unavailable. Its mapping has been retained.', 'session.resume')
        }
        throw new JsonRpcResponseError(error.code, error.message || 'Antigravity rejected the request', error.data)
      }
      if (acknowledgement.signal.aborted) throw acknowledgement.signal.reason
      throw new Error('DELIVERY_UNKNOWN: RPC transport failure')
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      this.lifetime.signal.removeEventListener('abort', abort)
    }
  }

  private transportRequired(): JsonRpcLineTransport {
    if (this.disposing || this.lifetime.signal.aborted) throw new Error('PROCESS_EXITED: connection closed')
    if (!this.transport) throw new Error('RUNTIME_UNAVAILABLE: missing protocol streams')
    return this.transport
  }

  private requireReady(): void {
    if (!this.ready) throw new Error('PROTOCOL_UNSUPPORTED: initialize required')
  }

  private captureSessionConfig(response: Record<string, unknown>): void {
    if (isObject(response.models) && typeof response.models.currentModelId === 'string' && response.models.currentModelId) {
      this.defaultModelId ??= response.models.currentModelId
      this.currentModelId = response.models.currentModelId
    }
    if (isObject(response.modes) && typeof response.modes.currentModeId === 'string' && response.modes.currentModeId) {
      this.currentModeId = response.modes.currentModeId
    }
    if (Array.isArray(response.configOptions)) {
      this.updateConfigOptions(response.configOptions, true)
    }
  }

  private updateConfigOptions(raw: unknown[], initial: boolean): void {
    const parsed: AcpConfigOption[] = []
    for (const entry of raw) {
      if (!isObject(entry) || typeof entry.id !== 'string') continue
      const options = Array.isArray(entry.options)
        ? entry.options.filter(isObject).filter(opt => typeof opt.value === 'string').map(opt => ({
            value: opt.value as string,
            ...(typeof opt.name === 'string' ? { name: opt.name } : {}),
          }))
        : undefined
      const currentValue = typeof entry.currentValue === 'string' ? entry.currentValue : undefined
      parsed.push({
        id: entry.id,
        ...(typeof entry.category === 'string' ? { category: entry.category } : {}),
        ...(currentValue !== undefined ? { currentValue } : {}),
        ...(options ? { options } : {}),
      })
      if (entry.id === 'thought_level' && currentValue) {
        if (initial) this.defaultThoughtLevel ??= currentValue
        this.currentThoughtLevel = currentValue
      }
      if (entry.id === 'mode' && currentValue) {
        this.currentModeId = currentValue
      }
    }
    if (parsed.length) this.configOptions = parsed
  }

  private async applyModelAndEffort(sessionId: string, selectedModel: string | null | undefined, effort: ReasoningEffort | undefined): Promise<void> {
    const targetModel = selectedModel === null ? this.defaultModelId : selectedModel
    if (targetModel && targetModel !== this.currentModelId) {
      await this.send('session/set_model', { sessionId, modelId: targetModel })
      this.currentModelId = targetModel
    }
    const effectiveEffort = effort ?? (selectedModel === null ? (this.defaultThoughtLevel as ReasoningEffort | null) ?? undefined : undefined)
    if (!effectiveEffort) return
    // If a catalog model explicitly carries an effort suffix (e.g. gemini-3.8-flash-low),
    // avoid overriding it unless the user selected "inherit CLI" or an unsuffixed model.
    if (selectedModel && EFFORT_SUFFIX.test(selectedModel)) return
    const thoughtOption = this.configOptions.find(opt => opt.id === 'thought_level')
    if (thoughtOption?.options && !thoughtOption.options.some(opt => opt.value === effectiveEffort)) return
    if (this.currentThoughtLevel === effectiveEffort) return
    const response = await this.send('session/set_config_option', { sessionId, configId: 'thought_level', value: effectiveEffort })
    if (isObject(response) && Array.isArray(response.configOptions)) {
      this.updateConfigOptions(response.configOptions, false)
    } else {
      this.currentThoughtLevel = effectiveEffort
    }
  }

  async startSession(cwd: string, model?: string, effort?: ReasoningEffort): Promise<NormalizedSession> {
    this.requireReady()
    const response = protocolObject(await this.send('session/new', { cwd, mcpServers: [] }))
    const sessionId = protocolString(response.sessionId)
    this.captureSessionConfig(response)
    await this.applyModelAndEffort(sessionId, model, effort)
    return { id: sessionId, cwd, model: this.currentModelId ?? model ?? null, defaultModel: this.defaultModelId }
  }

  async resumeSession(conversationId: string, cwd: string, model?: string | null, effort?: ReasoningEffort): Promise<NormalizedSession> {
    this.requireReady()
    const response = protocolObject(await this.send('session/resume', { sessionId: conversationId, cwd, mcpServers: [] }))
    if (response.sessionId !== undefined && response.sessionId !== conversationId) {
      throw new Error('PROTOCOL_UNSUPPORTED: session resume identity mismatch')
    }
    this.captureSessionConfig(response)
    await this.applyModelAndEffort(conversationId, model, effort)
    return { id: conversationId, cwd, model: this.currentModelId ?? null, defaultModel: this.defaultModelId }
  }

  async startTurn(conversationId: string, text: string, overrides?: { model?: string | null; effort?: ReasoningEffort; readOnly?: boolean }): Promise<NormalizedTurn> {
    this.requireReady()
    if (this.activeTurn) throw new Error('PROTOCOL_UNSUPPORTED: turn already in progress')
    const modeId = overrides?.readOnly || this.options.sandbox === 'read-only' ? 'plan' : 'accept-edits'
    if (this.currentModeId !== modeId) {
      await this.send('session/set_mode', { sessionId: conversationId, modeId })
      this.currentModeId = modeId
    }
    await this.applyModelAndEffort(conversationId, overrides?.model, overrides?.effort ?? this.options.reasoningEffort)

    const turnId = randomUUID()
    const turnState: ActiveTurnState = { id: turnId, conversationId, text: '', items: new Map() }
    this.activeTurn = turnState

    const promptPromise = this.send('session/prompt', { sessionId: conversationId, prompt: [{ type: 'text', text }] }, null)
    this.observe(promptPromise.then(
      result => this.finishPrompt(turnState, result),
      error => this.failPrompt(turnState, error),
    ), 'session/prompt lifecycle failed')

    return { id: turnId, status: 'inProgress', items: [], error: null }
  }

  private emit(method: string, params: unknown): void {
    if (this.disposing || this.lifetime.signal.aborted) return
    this.observe(this.callOwned(() => this.callbacks.onNotification(method, params)), 'notification callback failed')
  }

  private finishPrompt(turnState: ActiveTurnState, rawResult: unknown): void {
    if (this.activeTurn !== turnState) return
    this.activeTurn = undefined
    const result = isObject(rawResult) ? rawResult : {}
    const stopReason = typeof result.stopReason === 'string' ? result.stopReason : 'end_turn'
    const status = stopReason === 'cancelled' ? 'interrupted' : 'completed'
    const usage: TurnUsage | null = normalizeUsage(result.usage)
    const items = this.collectTurnItems(turnState)
    this.emit('turn/completed', {
      conversationId: turnState.conversationId,
      turn: {
        id: turnState.id,
        status,
        items: items.map(item => item.payload),
        error: null,
        usage,
      },
    })
  }

  private failPrompt(turnState: ActiveTurnState, error: unknown): void {
    if (this.activeTurn !== turnState) return
    this.activeTurn = undefined
    if (this.disposing || this.lifetime.signal.aborted) return
    const items = this.collectTurnItems(turnState)
    const errorPayload = error instanceof JsonRpcResponseError
      ? { message: error.message, code: error.code }
      : { message: error instanceof Error ? error.message : String(error) }
    this.emit('turn/completed', {
      conversationId: turnState.conversationId,
      turn: {
        id: turnState.id,
        status: 'failed',
        items: items.map(item => item.payload),
        error: errorPayload,
        usage: null,
      },
    })
  }

  private collectTurnItems(turnState: ActiveTurnState): NormalizedItem[] {
    const items = [...turnState.items.values()]
    if (turnState.text) {
      const msgId = `${turnState.id}:msg`
      const payload = { id: msgId, type: 'agentMessage', text: turnState.text, phase: 'final_answer' as const }
      items.push({ id: msgId, type: 'agentMessage', text: turnState.text, phase: 'final_answer', payload })
    }
    return items
  }

  private handleAcpNotification(method: string, params: unknown): void {
    if (method !== 'session/update' || !isObject(params) || !isObject(params.update)) return
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined
    const update = params.update
    const kind = update.sessionUpdate
    if (kind === 'config_option_update' && Array.isArray(update.configOptions)) {
      this.updateConfigOptions(update.configOptions, false)
      return
    }
    const turn = this.activeTurn
    if (!turn || (sessionId && sessionId !== turn.conversationId)) return

    if (kind === 'agent_message_chunk' && isObject(update.content) && update.content.type === 'text' && typeof update.content.text === 'string') {
      const delta = update.content.text
      turn.text += delta
      this.emit('item/agentMessage/delta', {
        conversationId: turn.conversationId,
        turnId: turn.id,
        itemId: `${turn.id}:msg`,
        delta,
      })
      return
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const toolCallId = typeof update.toolCallId === 'string' && update.toolCallId ? update.toolCallId : undefined
      if (!toolCallId) return
      const statusRaw = typeof update.status === 'string' ? update.status : 'in_progress'
      const completed = statusRaw === 'completed' || statusRaw === 'failed' || statusRaw === 'cancelled'
      const status = statusRaw === 'completed' ? 'completed' : statusRaw === 'failed' || statusRaw === 'cancelled' ? 'failed' : 'inProgress'
      const toolKind = typeof update.kind === 'string' ? update.kind : ''
      const toolName = typeof update.name === 'string' ? update.name : ''
      const title = typeof update.title === 'string' ? update.title : toolName || 'tool'
      const rawOutput = typeof update.rawOutput === 'string'
        ? update.rawOutput
        : update.rawOutput !== undefined ? JSON.stringify(update.rawOutput) : undefined

      let itemPayload: Record<string, unknown>
      if (toolKind === 'execute' || toolName === 'run_command') {
        const rawInput = isObject(update.rawInput) ? update.rawInput : isObject(update.args) ? update.args : {}
        const command = typeof rawInput.CommandLine === 'string' ? rawInput.CommandLine : title
        itemPayload = {
          id: toolCallId,
          type: 'commandExecution',
          command,
          cwd: this.options.cwd,
          status,
          ...(rawOutput !== undefined ? { aggregatedOutput: rawOutput } : {}),
        }
      } else {
        itemPayload = {
          id: toolCallId,
          type: 'dynamicToolCall',
          tool: toolName || title,
          status,
          ...(update.rawInput !== undefined ? { input: update.rawInput } : {}),
          ...(rawOutput !== undefined ? { text: rawOutput } : {}),
        }
      }
      turn.items.set(toolCallId, { id: toolCallId, type: itemPayload.type as string, payload: itemPayload })
      this.emit(completed ? 'item/completed' : 'item/started', {
        conversationId: turn.conversationId,
        turnId: turn.id,
        item: itemPayload,
      })
    }
  }

  async interrupt(conversationId: string, _turnId: string): Promise<void> {
    this.requireReady()
    const transport = this.transportRequired()
    transport.notify('session/cancel', { sessionId: conversationId })
    await transport.flush()
  }

  private async handleServerRequest(method: string, params: unknown): Promise<unknown> {
    this.transportRequired()
    if (method !== 'session/request_permission') {
      throw new Error('PROTOCOL_UNSUPPORTED: server request unsupported')
    }
    const request = protocolObject(params)
    protocolString(request.sessionId)
    const response = this.callOwned(async () => {
      try {
        return await this.callbacks.onServerRequest(method, request, randomUUID())
      } catch (error) {
        if (isObject(error) && error.code === 'antigravityStandby/APPROVAL_EXPIRED') {
          return { outcome: { outcome: 'cancelled' } }
        }
        throw error
      }
    })
    this.observe(response, 'server request callback failed')
    try {
      return normalizePermissionResponse(request, await response)
    } catch {
      return { outcome: { outcome: 'cancelled' } }
    }
  }

  private callOwned<T>(callback: () => T | Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => reject(new Error('PROCESS_EXITED: callback expired'))
      if (this.lifetime.signal.aborted) { onAbort(); return }
      this.lifetime.signal.addEventListener('abort', onAbort, { once: true })
      Promise.resolve().then(() => {
        if (this.lifetime.signal.aborted) throw new Error('PROCESS_EXITED: callback expired')
        return callback()
      }).then(
        value => { this.lifetime.signal.removeEventListener('abort', onAbort); resolve(value) },
        error => { this.lifetime.signal.removeEventListener('abort', onAbort); reject(error) },
      ).catch(() => { this.cleanupErrors.push('callback observer failed') })
    })
  }

  private observe(promise: Promise<unknown>, failure: string): void {
    const observed = promise.then(() => {}, () => {
      if (!this.disposing && !this.lifetime.signal.aborted) {
        this.cleanupErrors.push(failure)
        this.onStreamError()
      }
    })
    this.owned.add(observed)
    observed.then(() => this.owned.delete(observed)).catch(() => { this.cleanupErrors.push('callback settlement failed') })
  }

  private readonly onStreamEnd = (): void => { this.onAbort() }
  private readonly onStreamError = (): void => {
    this.cleanupErrors.push('protocol stream failed')
    this.expire()
    try { this.handle.terminate() } catch { this.cleanupErrors.push('managed termination failed') }
  }
  private readonly onAbort = (): void => {
    this.expire()
    try { this.handle.terminate() } catch { this.cleanupErrors.push('managed termination failed') }
  }
  private expire(): void {
    this.lifetime.abort(new Error('PROCESS_EXITED: connection closed'))
    this.transport?.close()
  }
  private async processExited(): Promise<void> {
    this.expire()
    if (!this.exited) {
      this.exited = true
      await this.callbacks.onExit()
    }
  }

  dispose(): Promise<void> {
    this.disposal ??= this.disposeOwned()
    return this.disposal
  }

  private async disposeOwned(): Promise<void> {
    this.disposing = true
    this.expire()
    this.options.signal.removeEventListener('abort', this.onAbort)
    // Close stdin first so `agy acp` cleanly terminates its embedded Language Server (R5).
    try { this.handle.stdin?.end() } catch {}
    try { this.handle.terminate() } catch { this.cleanupErrors.push('managed termination failed') }
    try {
      if (!await this.handle.waitForExit()) this.cleanupErrors.push('managed range remains live')
    } catch { this.cleanupErrors.push('managed exit observation failed') }
    await this.doneObserved
    await Promise.all(this.owned)
    this.handle.stdin?.off('error', this.onStreamError)
    this.handle.stdout?.off('error', this.onStreamError)
    this.handle.stdout?.off('end', this.onStreamEnd)
    this.handle.stderr?.off('error', this.onStreamError)
    if (this.cleanupErrors.length > 0) throw new Error(`Antigravity cleanup failed: ${[...new Set(this.cleanupErrors)].join('; ')}`)
  }
}
