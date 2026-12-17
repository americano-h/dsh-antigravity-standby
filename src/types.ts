/** Shared domain contract. Plugin identities are separate from host and Antigravity CLI identities. */
/** Remote DTOs erase internal brands while preserving the exact JSON data shape. */
export type Wire<T> = [JsonValue] extends [T] ? JsonValue : T extends AgentId | MessageId | RequestId | ConversationId | TurnId ? string : T extends readonly (infer U)[] ? Wire<U>[] : T extends object ? { [K in keyof T]: Wire<T[K]> } : T

export interface StandbyModel { id: string; name: string }
export interface ChildModelOptions { models: StandbyModel[]; model: string | null }
export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export const agyModes = ['default', 'accept-edits', 'auto', 'plan'] as const
export type AgyMode = typeof agyModes[number]
export const childPermissions = ['read-only', 'workspace-write', 'danger-full-access', 'auto'] as const
export type ChildPermission = typeof childPermissions[number]
export interface ChildPermissionOptions {
  selected: ChildPermission | null
  inherited: ChildPermission
  available: ChildPermission[]
}

export interface StandbySettingsInput {
  models?: StandbyModel[]
  enabled: boolean
  model: string | null
  reasoningEffort: ReasoningEffort | null
  agyMode?: AgyMode
  agyExecutable: string | null
  maxProcesses: number
  wakeBudget: number
}
export interface StandbySettings extends StandbySettingsInput { agyMode: AgyMode; locked: string[] }

export type WireStandbyList = Wire<StandbyList>
export type WireStandbySnapshot = Wire<StandbySnapshot>
export type WireOutputPage = Wire<OutputPage>
export type WireEventPage = Wire<EventPage>
export type WireEventFrame = Wire<EventFrame>
export type WireWriteReceipt = Wire<WriteReceipt>

export type AgentId = string & { readonly __standbyAgent: unique symbol }
export type MessageId = string & { readonly __standbyMessage: unique symbol }
export type RequestId = string & { readonly __standbyRequest: unique symbol }
export type ConversationId = string & { readonly __agyConversation: unique symbol }
export type TurnId = string & { readonly __agyTurn: unique symbol }

export type ExecutionState = 'idle' | 'queued' | 'starting' | 'running' | 'waiting_approval' | 'waiting_input' | 'stopping' | 'paused' | 'recovery_required' | 'unavailable'
export type DeliveryState = 'queued' | 'dispatch_prepared' | 'submitted' | 'steered' | 'completed' | 'failed' | 'cancelled' | 'delivery_unknown'
export type OutcomeStatus = 'completed' | 'failed' | 'interrupted'

export type TurnUsage = {
  inputTokens: number
  outputTokens: number
  cachedReadTokens?: number
  cachedWriteTokens?: number
  thoughtTokens?: number
  totalTokens: number
}

export interface ParentIdentity { hostProfileId: string; parentSessionId: string; workspaceId: string; cwdRealpath: string }

export interface TurnOutcome {
  turnId: TurnId
  status: OutcomeStatus
  text: string
  partial: boolean
  selection: 'final_answer' | 'latest_null_phase' | 'empty'
  errorCode: string | null
  completedAt: string
  usage?: TurnUsage | null
}

export interface StandbyRecord extends ParentIdentity {
  /** Present when the DSH child and bridge share the same durable identity. */
  nativeChild?: boolean
  schemaVersion: 1
  agentId: AgentId
  name: string
  conversationId: ConversationId | null
  agyHomeFingerprint: string
  runtimeVersion: string
  lifecycle: 'active' | 'archived'
  execution: ExecutionState
  queuePaused: boolean
  parentFrozen: boolean
  activeTurnId: TurnId | null
  lastOutcome: TurnOutcome | null
  nextEventSeq: number
  revision: number
  generation: number
  createdAt: string
  updatedAt: string
  actualModel: string | null
  diagnosticCode: string | null
  sandbox?: StandbySandbox
}

export interface MessageRecord {
  model?: string | null
  delegatedPermission?: ChildPermission
  readOnly?: boolean
  messageId: MessageId
  agentId: AgentId
  requestId: RequestId
  source: 'human' | 'parent_agent'
  deliveryMode: 'queue' | 'steer'
  text: string
  state: DeliveryState
  agyTurnId: TurnId | null
  enqueuedSeq: number
  createdAt: string
  replacesMessageId: MessageId | null
}

export interface WriteReceipt { requestId: RequestId; agentId: AgentId; messageId?: MessageId; accepted: boolean; deliveryState: string; revision: number }
export interface RequestEntry { key: string; hash: string; receipt: WriteReceipt }

export interface SideEffectIntent {
  operationId: string
  kind: 'session.start' | 'turn.start' | 'turn.steer' | 'turn.interrupt' | 'approval.reply'
  generation: number
  messageId: MessageId | null
  turnId: TurnId | null
  approvalId: string | null
  state: 'prepared' | 'confirmed' | 'rejected' | 'unknown'
  createdAt: string
}

/** Native decisions remain JSON values; they are validated against the request's offered set. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
export interface ApprovalOption { optionId: string; name?: string; kind?: string }
export interface PendingApproval {
  approvalId: string
  childId: string
  childName: string
  scope: JsonValue
  options: ApprovalOption[]
}

export interface ApprovalRecord {
  approvalId: string
  agentId: AgentId
  conversationId: ConversationId
  turnId: TurnId
  requestToken: string
  generation: number
  kind: 'command' | 'file' | 'question'
  scope: JsonValue
  availableDecisions: JsonValue[]
  options?: ApprovalOption[]
  state: 'pending' | 'reply_prepared' | 'resolved' | 'expired' | 'unknown'
  decision: JsonValue | null
  createdAt: string
}

export interface OutputItem {
  itemId: string
  turnId: TurnId
  kind: string
  phase: string | null
  text: string
  bytesSeen: number
  truncated: boolean
  completed: boolean
  details: JsonValue | null
}

export interface CompletionNotice {
  completionId: string
  turnId: TurnId
  terminalRevision: number
  state: 'pending' | 'claimed'
  createdAt: string
  autoReport?: boolean
  report?: { route: 'wake' | 'silent' | 'budget'; at: string }
}

export type EventKind =
  | 'message.accepted'
  | 'message.delivery'
  | 'agent.state'
  | 'assistant.delta'
  | 'assistant.completed'
  | 'command.started'
  | 'command.output'
  | 'command.completed'
  | 'tool.activity'
  | 'file.changed'
  | 'approval.pending'
  | 'approval.resolved'
  | 'turn.terminal'
  | 'recovery.required'
  | 'output.truncated'
  | 'agent.renamed'
  | 'agent.lifecycle'
  | 'result.claimed'

export interface StandbyEvent {
  eventId: string
  agentId: AgentId
  seq: number
  generation: number
  conversationId: ConversationId | null
  turnId: TurnId | null
  itemId: string | null
  at: string
  kind: EventKind
  data: JsonValue
  recovered?: boolean
}

export interface StandbyDocument {
  record: StandbyRecord
  messages: MessageRecord[]
  intents: SideEffectIntent[]
  approvals: ApprovalRecord[]
  items: OutputItem[]
  outcomes: TurnOutcome[]
  notifications: CompletionNotice[]
  requests: RequestEntry[]
  events: StandbyEvent[]
}

/** Facts describe business transitions; journal replay uses the same reducer as live commits. */
export type StandbyFact =
  | { type: 'created'; record: StandbyRecord; message: MessageRecord }
  | { type: 'message.accepted'; message: MessageRecord }
  | { type: 'message.delivery'; messageId: MessageId; state: DeliveryState; turnId?: TurnId | null; deliveryMode?: 'queue' | 'steer' }
  | { type: 'execution.changed'; execution: ExecutionState; queuePaused?: boolean; activeTurnId?: TurnId | null; generation?: number; parentFrozen?: boolean; diagnosticCode?: string | null }
  | { type: 'session.bound'; runtimeVersion?: string; conversationId: ConversationId; actualModel: string | null }
  | { type: 'intent.prepared'; intent: SideEffectIntent }
  | { type: 'intent.settled'; operationId: string; state: SideEffectIntent['state'] }
  | { type: 'item.updated'; item: OutputItem }
  | { type: 'turn.terminal'; outcome: TurnOutcome; notification: CompletionNotice }
  | { type: 'approval.pending'; approval: ApprovalRecord }
  | { type: 'approval.changed'; approvalId: string; state: ApprovalRecord['state']; decision?: JsonValue | null }
  | { type: 'name.changed'; name: string }
  | { type: 'lifecycle.changed'; lifecycle: StandbyRecord['lifecycle'] }
  | { type: 'result.claimed'; completionId: string }
  | { type: 'result.routed'; completionId: string; route: 'wake' | 'silent' | 'budget' }

export interface CommitInput {
  facts: StandbyFact[]
  events?: Omit<StandbyEvent, 'seq' | 'agentId' | 'eventId' | 'at' | 'conversationId'>[]
  request?: RequestEntry
}

export interface EventPage { agentId: AgentId; generation: number; events: StandbyEvent[]; nextCursor: string | null; highWater: number }
export type EventFrame = { kind: 'ready'; agentId: AgentId; highWater: number; generation: number } | { kind: 'event'; event: StandbyEvent }
export interface StandbySnapshot { record: StandbyRecord; messages: MessageRecord[]; approvals: ApprovalRecord[]; notifications: CompletionNotice[]; outcomes: TurnOutcome[]; waitingReason: string | null }
export interface StandbyList { records: StandbyRecord[]; nextCursor: string | null }
export interface OutputPage { turnId: TurnId | null; partial: boolean; text: string; items: OutputItem[]; nextCursor: string | null; errorCode: string | null }
export interface StandbyErrorDetails { stage: string; requiresUserAction: boolean; operationId?: string; retryAfter?: number }
export type StandbyErrorReason =
  | 'HOST_VERSION_UNSUPPORTED'
  | 'PROTOCOL_UNSUPPORTED'
  | 'RUNTIME_UNAVAILABLE'
  | 'AUTH_REQUIRED'
  | 'ACCESS_DENIED'
  | 'WORKSPACE_UNAVAILABLE'
  | 'QUEUE_FULL'
  | 'REQUEST_ID_CONFLICT'
  | 'THREAD_NOT_FOUND'
  | 'DELIVERY_UNKNOWN'
  | 'APPROVAL_EXPIRED'
  | 'AGENT_ARCHIVED'
  | 'STORE_LOCKED'
  | 'STORE_WRITE_FAILED'
  | 'STORE_CORRUPT'
  | 'PROCESS_EXITED'
  | 'EMPTY_FINAL_OUTPUT'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'antigravityStandby/HOST_VERSION_UNSUPPORTED': StandbyErrorDetails
    'antigravityStandby/PROTOCOL_UNSUPPORTED': StandbyErrorDetails
    'antigravityStandby/RUNTIME_UNAVAILABLE': StandbyErrorDetails
    'antigravityStandby/AUTH_REQUIRED': StandbyErrorDetails
    'antigravityStandby/ACCESS_DENIED': StandbyErrorDetails
    'antigravityStandby/WORKSPACE_UNAVAILABLE': StandbyErrorDetails
    'antigravityStandby/QUEUE_FULL': StandbyErrorDetails
    'antigravityStandby/REQUEST_ID_CONFLICT': StandbyErrorDetails
    'antigravityStandby/THREAD_NOT_FOUND': StandbyErrorDetails
    'antigravityStandby/DELIVERY_UNKNOWN': StandbyErrorDetails
    'antigravityStandby/APPROVAL_EXPIRED': StandbyErrorDetails
    'antigravityStandby/AGENT_ARCHIVED': StandbyErrorDetails
    'antigravityStandby/STORE_LOCKED': StandbyErrorDetails
    'antigravityStandby/STORE_WRITE_FAILED': StandbyErrorDetails
    'antigravityStandby/STORE_CORRUPT': StandbyErrorDetails
    'antigravityStandby/PROCESS_EXITED': StandbyErrorDetails
    'antigravityStandby/EMPTY_FINAL_OUTPUT': StandbyErrorDetails
  }
}

export type StandbySandbox = 'read-only' | 'workspace-write'
export interface CreateInput { request_id: string; name: string; prompt: string; sandbox?: StandbySandbox; delegatedPermission?: ChildPermission }
export interface SendInput { request_id: string; agent_id: string; message: string; delivery_mode?: 'queue' | 'steer'; resume_queue?: boolean; readOnly?: boolean; delegatedPermission?: ChildPermission }
export interface QueueInput { request_id: string; agent_id: string; action: 'pause' | 'resume' | 'cancel'; message_id?: string }
export interface ApprovalInput { request_id: string; agent_id: string; approval_id: string; decision: JsonValue }
export interface MutationInput { request_id: string; agent_id: string }
export interface RenameInput extends MutationInput { name: string }
export interface ReconcileInput extends MutationInput { action: 'inspect' | 'acknowledge' | 'resend'; message_id?: string }

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'antigravity-standby-report': {
      kind: 'antigravity-standby-report'
      form: 'notice'
      summary: string
      standbyId?: string
      turnId?: string
      route?: 'wake' | 'silent' | 'budget'
      status?: TurnOutcome['status']
      excerpt?: string
    }
  }
}
