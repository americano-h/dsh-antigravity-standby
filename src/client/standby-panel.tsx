import type { MessageKey, Translate } from './locale.ts'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '../../lib/typert.remote-client.js'

export function failureText(error: unknown, t: Translate): string {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
    const message = 'message' in error && typeof error.message === 'string' ? error.message : ''
    return `${error.code}${message ? `: ${message}` : ''}`
  }
  return t('Connection failed. Refresh to inspect the saved state.')
}

export function valueOf<T>(result: RemoteResult<T>): T {
  if (!result.ok) throw result.error
  return result.value
}

export function stateLabel(state: string, t: Translate): string {
  const labels: Record<string, MessageKey> = {
    idle: 'Idle', queued: 'Queued', starting: 'Connecting', running: 'Working',
    waiting_approval: 'Waiting for approval', waiting_input: 'Waiting for input', stopping: 'Stopping',
    paused: 'Paused', recovery_required: 'Needs review', unavailable: 'Unavailable',
    active: 'Active', archived: 'Archived', completed: 'Completed', failed: 'Failed',
    interrupted: 'Interrupted', dispatch_prepared: 'Submitting', submitted: 'Submitted',
    steered: 'Supplement accepted', cancelled: 'Cancelled', delivery_unknown: 'Delivery needs review',
  }
  const label = labels[state]
  return label ? t(label) : state
}

// Keep TypeScript happy when referencing Context remote types.
export type MainAgentId = Parameters<Context['remote']['antigravityStandby']['status']>[0]
