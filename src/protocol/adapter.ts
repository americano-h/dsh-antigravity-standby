import type { AgyMode, JsonValue, ReasoningEffort, TurnUsage } from '../types.ts'

export type TurnStatus = 'inProgress' | 'completed' | 'interrupted' | 'failed'

export const acpTurnFailureMessages = {
  THREAD_NOT_FOUND: 'The original Antigravity session is unavailable. Its mapping has been retained.',
  AGY_UPSTREAM_NOT_FOUND: 'Antigravity could not finish this turn because its upstream service returned HTTP 404 (NOT_FOUND). You can continue in this conversation.',
  AGY_MAX_TOKENS: 'Antigravity reached the token limit before completing this turn.',
  AGY_MAX_TURN_REQUESTS: 'Antigravity reached the model request limit before completing this turn.',
  AGY_REFUSAL: 'Antigravity declined to continue this turn.',
  AGY_PERMISSION_DENIED: 'A tool permission request was declined and Antigravity did not return an answer. Continue in the same conversation to summarize the work so far.',
  PROTOCOL_UNSUPPORTED: 'Antigravity ended this turn without a recognized ACP stop reason.',
} as const

/** Trusted process lifetime; never pass a parent tool's short-lived invocation signal. */
export interface AgyLaunchOptions {
  cwd: string
  generation: number
  agyExecutable?: string
  reasoningEffort?: ReasoningEffort
  sandbox?: 'read-only' | 'workspace-write'
  nodeExecutable?: string
  agyWrapper?: string
  signal: AbortSignal
  rpcAckTimeoutMs: number
  graceMs: number
}

export interface AgyCallbacks {
  onNotification(method: string, params: unknown): void | Promise<void>
  /** Opaque local token: the official transport owns the actual wire id and reply Promise. */
  onServerRequest(method: string, params: unknown, requestToken: string): Promise<unknown>
  onExit(): void | Promise<void>
}

export interface NormalizedItem {
  id: string
  type: string
  text?: string
  phase?: 'commentary' | 'final_answer' | null
  payload: Readonly<Record<string, unknown>>
}

export interface NormalizedTurn {
  id: string
  status: TurnStatus
  items: NormalizedItem[]
  error: unknown
  usage?: TurnUsage | null
  promptAcknowledged?: boolean
}

export interface NormalizedSession {
  id: string
  cwd: string
  model: string | null
  defaultModel: string | null
}

export interface AgyConnection {
  readonly runtimeVersion?: string
  readonly activeModel?: string | null
  initialize(): Promise<void>
  startSession(cwd: string, model?: string, effort?: ReasoningEffort): Promise<NormalizedSession>
  resumeSession(conversationId: string, cwd: string, model?: string | null, effort?: ReasoningEffort): Promise<NormalizedSession>
  startTurn(conversationId: string, text: string, overrides?: { model?: string | null; effort?: ReasoningEffort; readOnly?: boolean; mode?: AgyMode }): Promise<NormalizedTurn>
  interrupt(conversationId: string, turnId: string): Promise<void>
  dispose(): Promise<void>
}

export type ConnectionFactory = (options: AgyLaunchOptions, callbacks: AgyCallbacks) => Promise<AgyConnection>

export function protocolObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('PROTOCOL_UNSUPPORTED: expected object')
  return value as Record<string, unknown>
}

export function protocolString(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error('PROTOCOL_UNSUPPORTED: expected nonempty string')
  return value
}

export function normalizeUsage(value: unknown): TurnUsage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const num = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined)
  const inputTokens = num(raw.inputTokens ?? raw.input_tokens)
  const outputTokens = num(raw.outputTokens ?? raw.output_tokens)
  const totalTokens = num(raw.totalTokens ?? raw.total_tokens)
  if (inputTokens === undefined || outputTokens === undefined || totalTokens === undefined) return null
  const cachedReadTokens = num(raw.cachedReadTokens ?? raw.cache_read_tokens)
  const cachedWriteTokens = num(raw.cachedWriteTokens ?? raw.cache_write_tokens)
  const thoughtTokens = num(raw.thoughtTokens ?? raw.thinking_tokens)
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
  }
}

export function normalizeItem(value: unknown): NormalizedItem {
  const item = protocolObject(value)
  const normalized: NormalizedItem = { id: protocolString(item.id), type: protocolString(item.type), payload: item }
  if (item.type === 'agentMessage') {
    if (typeof item.text !== 'string') throw new Error('PROTOCOL_UNSUPPORTED: invalid agent message')
    if (item.phase !== null && item.phase !== undefined && item.phase !== 'commentary' && item.phase !== 'final_answer') {
      throw new Error('PROTOCOL_UNSUPPORTED: invalid message phase')
    }
    normalized.text = item.text
    normalized.phase = item.phase ?? null
  }
  return normalized
}

export function normalizeTurn(value: unknown): NormalizedTurn {
  const turn = protocolObject(value)
  const status = turn.status
  if (status !== 'inProgress' && status !== 'completed' && status !== 'interrupted' && status !== 'failed') {
    throw new Error('PROTOCOL_UNSUPPORTED: invalid turn status')
  }
  if (!Array.isArray(turn.items)) throw new Error('PROTOCOL_UNSUPPORTED: invalid turn items')
  return {
    id: protocolString(turn.id),
    status,
    items: turn.items.map(normalizeItem),
    error: turn.error ?? null,
    usage: normalizeUsage(turn.usage),
    promptAcknowledged: turn.promptAcknowledged === true,
  }
}

export interface AcpPermissionResponse {
  outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' }
}

export function normalizePermissionResponse(params: unknown, value: unknown): AcpPermissionResponse {
  const response = protocolObject(value)
  const outcome = protocolObject(response.outcome)
  if (outcome.outcome === 'cancelled') return { outcome: { outcome: 'cancelled' } }
  if (outcome.outcome !== 'selected' || typeof outcome.optionId !== 'string' || !outcome.optionId) {
    throw new Error('PROTOCOL_UNSUPPORTED: invalid ACP permission outcome')
  }
  const request = protocolObject(params)
  if (Array.isArray(request.options)) {
    const validIds = request.options
      .filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null)
      .map(entry => entry.optionId)
      .filter((id): id is string => typeof id === 'string')
    if (validIds.length > 0 && !validIds.includes(outcome.optionId)) {
      throw new Error('PROTOCOL_UNSUPPORTED: permission optionId not offered')
    }
  }
  return { outcome: { outcome: 'selected', optionId: outcome.optionId } }
}

export function acpPermissionScope(params: Record<string, unknown>): JsonValue {
  const toolCall = typeof params.toolCall === 'object' && params.toolCall !== null && !Array.isArray(params.toolCall)
    ? params.toolCall as Record<string, unknown> : {}
  const review = (value: unknown) => {
    const metadata = (value as { _meta?: { antigravity?: { autoReview?: unknown } } } | null)?._meta
    return metadata?.antigravity?.autoReview
  }
  const autoReview = review(params) ?? review(toolCall)
  return {
    ...(autoReview != null ? { autoReview: autoReview as JsonValue } : {}),
    ...(Array.isArray(toolCall.content) ? { content: toolCall.content as JsonValue } : {}),
    ...(typeof toolCall.toolCallId === 'string' ? { toolCallId: toolCall.toolCallId } : {}),
    ...(typeof toolCall.name === 'string' ? { name: toolCall.name } : {}),
    ...(typeof toolCall.kind === 'string' ? { kind: toolCall.kind } : {}),
    ...(typeof toolCall.title === 'string' ? { title: toolCall.title } : {}),
    ...(toolCall.rawInput !== undefined ? { rawInput: toolCall.rawInput as JsonValue } : {}),
    ...(Array.isArray(toolCall.locations) ? { locations: toolCall.locations as JsonValue } : {}),
  }
}
