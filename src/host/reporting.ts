import type { Context } from '@deepseek-ai/cordis'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { StandbyRecord, TurnOutcome } from '../types.ts'

export type ReportRoute = 'wake' | 'silent' | 'budget'
type DeliveryState = { lastHuman: number; receipts: Record<string, ReportRoute> }

/** Rebuild the recipient's receipts from its own durable inbox, including silent messages. */
export function registerDeliveryProjection(ctx: Context) {
  return ctx.sessionProjections.register<'antigravityStandbyDelivery', DeliveryState>({
    key: 'antigravityStandbyDelivery', stateVersion: 1,
    stateSchema: z.object({ lastHuman: z.number(), receipts: z.record(z.string(), z.enum(['wake', 'silent', 'budget'])) }),
    init: () => ({ lastHuman: 0, receipts: {} }),
    apply(state, event) {
      if (event.type === 'user/message' && event.data.source.kind === 'user') return { ...state, lastHuman: event.time }
      if (event.type !== 'agent/inbox/spliced') return state
      let next = state
      for (const message of event.data.inserted) {
        const source = message.source
        if (source.kind !== 'antigravity-standby-report' || !source.standbyId || !source.turnId || !source.route) continue
        const key = source.standbyId + '/' + source.turnId
        if (!next.receipts[key]) next = { ...next, receipts: { ...next.receipts, [key]: source.route } }
      }
      return next
    },
  })
}

export function liveReportTarget(ctx: Context, record: StandbyRecord, delivery: ProjectionHandle<DeliveryState>) {
  const parent = ctx.agents.get(record.parentSessionId as Agent['id'])
  if (!parent || ctx.workspaceRegistry.archivedSessionIds.some(id => id === parent.id)) return
  return {
    lastHuman: delivery.stateOf(parent.session).lastHuman,
    async deliver(outcome: TurnOutcome, wake: boolean, route: ReportRoute): Promise<ReportRoute | null> {
      if (ctx.agents.get(parent.id) !== parent || ctx.workspaceRegistry.archivedSessionIds.some(id => id === parent.id)) return null
      const key = record.agentId + '/' + outcome.turnId
      const existing = delivery.stateOf(parent.session).receipts[key]
      if (existing) {
        if (!await ctx.sessions.flush(parent.session)) throw new Error('Parent session has no durability listener')
        return existing
      }
      const label = 'Antigravity Standby ' + record.name + ' · ' + outcome.status
      const excerpt = Array.from(outcome.text.trim()).slice(0, 3000).join('')
      const message = createUserMessage({
        source: { kind: 'antigravity-standby-report', form: 'notice', summary: boundContextSummary(label), standbyId: record.agentId, turnId: outcome.turnId, route, status: outcome.status, excerpt },
        content: [{
          type: 'text',
          text: `[${label}] Standby ${record.agentId}, turn ${outcome.turnId}. The following is a report from Antigravity.\n${excerpt}`,
        }],
      })
      if (!wake) parent.inject(message)
      else if (parent.status === 'idle') parent.followup(message)
      else parent.steer(message)
      if (!await ctx.sessions.flush(parent.session)) throw new Error('Parent session has no durability listener')
      return route
    },
  }
}
