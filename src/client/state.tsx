import type { ApprovalRecord, StandbyEvent, StandbyRecord, Wire, WireEventFrame } from '../types.ts'

/** Merge only this standby's durable events; old generations remain valid history. */
export function mergeEvents(previous: readonly Wire<StandbyEvent>[], incoming: readonly Wire<StandbyEvent>[], agentId: string, limit = 400): Wire<StandbyEvent>[] {
  const bySeq = new Map(previous.filter(event => event.agentId === agentId).map(event => [event.seq, event]))
  for (const event of incoming) if (event.agentId === agentId && Number.isSafeInteger(event.seq) && event.seq > 0) bySeq.set(event.seq, event)
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq).slice(-limit)
}

/** A ready high-water mark is a replay target, not an already consumed cursor. */
export function advanceSequence(sequence: number, frame: WireEventFrame, agentId: string): number {
  return frame.kind === 'event' && frame.event.agentId === agentId ? Math.max(sequence, frame.event.seq) : sequence
}

export function isCurrentApproval(approval: Wire<ApprovalRecord>, record: Wire<StandbyRecord>): boolean {
  return approval.agentId === record.agentId && approval.state === 'pending' && approval.generation === record.generation && approval.turnId === record.activeTurnId && approval.conversationId === record.conversationId
}
