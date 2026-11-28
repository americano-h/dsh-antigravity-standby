import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { createHash } from 'node:crypto'
import type { JsonValue, StandbyErrorReason } from '../types.ts'

/** Throw one public failure type; messages never incorporate raw process diagnostics. */
export function fail(reason: StandbyErrorReason, message: string, stage: string, requiresUserAction = true): never {
  throw new RemoteError(`antigravityStandby/${reason}`, message, { stage, requiresUserAction })
}
export function digest(value: string): string { return createHash('sha256').update(value).digest('hex') }
/** Stable request hashing makes property insertion order irrelevant. */
export function canonical(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value !== null && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key]!)}`).join(',')}}`
  return JSON.stringify(value)
}
export function isObject(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) }
export function asJson(value: unknown): JsonValue {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (Array.isArray(value)) return value.map(asJson)
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, asJson(entry)]))
  return null
}
/** Scope a cursor to its resource and current store lifetime. */
export function encodeCursor(agentId: string, storeGeneration: string, offset: number, kind: string): string {
  return Buffer.from(JSON.stringify({ agentId, storeGeneration, offset, kind })).toString('base64url')
}
export function decodeCursor(cursor: string | undefined, agentId: string, storeGeneration: string, kind: string): number {
  if (!cursor) return 0
  let value: unknown
  try { value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) } catch { fail('ACCESS_DENIED', 'Invalid cursor.', 'cursor') }
  if (!isObject(value) || value.agentId !== agentId || value.storeGeneration !== storeGeneration || value.kind !== kind || typeof value.offset !== 'number' || !Number.isSafeInteger(value.offset) || value.offset < 0) fail('ACCESS_DENIED', 'Cursor belongs to another resource or store lifetime.', 'cursor')
  return value.offset
}
export function pageLimit(value: number | undefined): number {
  if (value === undefined) return 50
  if (!Number.isSafeInteger(value) || value < 1 || value > 200) fail('ACCESS_DENIED', 'Page size must be between 1 and 200.', 'input')
  return value
}
