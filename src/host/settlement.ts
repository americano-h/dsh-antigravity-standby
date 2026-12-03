// Compatibility boundary for the exact dsh-subagent peer pinned in package.json.
// DSH routes one completion per activation. An activation can consume several
// native turns, potentially from different senders, before it becomes idle.
import type { MessageRecord, TurnOutcome } from '../types.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SubagentResult } from '@deepseek-ai/dsh-subagent'
import { finalAssistantOutput } from '@deepseek-ai/dsh-subagent/src/assistant-output.ts'
import { epochStopReason } from '@deepseek-ai/dsh-subagent/src/lifecycle.ts'

export const ANTIGRAVITY_PROVIDER = 'antigravity-standby'

type Session = Agent['session']
type Events = ReturnType<Session['snapshotEvents']>
type MessageSource = Extract<Events[number], { type: 'user/message' }>['data']['source']

function origin(source: MessageSource, parent: string) {
  if (source.kind === 'user') return 'human'
  if (source.kind === 'agent-message' && source.senderSessionId === parent) return 'parent_agent'
  return undefined
}

export function turnOrigin(events: Events, parent: string): MessageRecord['source'] | undefined {
  const first = events.find(event => event.type === 'user/message' &&
    (event.data.source.kind === 'user' || event.data.source.kind === 'agent-message'))
  return first?.type === 'user/message' ? origin(first.data.source, parent) : undefined
}

interface Activation {
  provider: string
  kind: string
  accepted: boolean
  delivery: string
  ancestors: string[]
  handle: { agent: Agent }
  outputStart: Session['seq']
}
interface Manager {
  notifySettlement(activation: Activation, result: SubagentResult): void
}

function failedReport(outcome: TurnOutcome): SubagentResult {
  const stopReason: SubagentResult['stopReason'] = outcome.status === 'interrupted' ? 'aborted'
    : outcome.errorCode === 'AGY_MAX_TOKENS' ? 'max-tokens'
    : outcome.errorCode === 'AGY_REFUSAL' ? 'refusal' : 'error'
  const code = outcome.errorCode ? ` (${outcome.errorCode})` : ''
  return {
    stopReason,
    output: outcome.partial && outcome.text ? [{ type: 'text', text: Array.from(outcome.text).slice(0, 3000).join('') }] : [],
    diagnostic: `Antigravity Standby turn ${outcome.turnId}${code}.` + (outcome.selection === 'empty' && outcome.text ? ` ${outcome.text}` : ''),
  }
}

export function installSettlementRouting(runtime: unknown, diagnostic: () => void, readOutcome: (child: string, parent: string, seq: number) => TurnOutcome | undefined): () => void {
  const manager = (runtime as { manager?: Manager }).manager
  if (typeof manager?.notifySettlement !== 'function') throw new Error('Unsupported DSH standby settlement interface.')
  const original = manager.notifySettlement
  const previous = Object.getOwnPropertyDescriptor(manager, 'notifySettlement')
  function route(this: Manager, activation: Activation, terminal: SubagentResult) {
    if (activation.provider !== ANTIGRAVITY_PROVIDER || activation.kind !== 'local') {
      return original.call(this, activation, terminal)
    }
    if (!activation.accepted || activation.delivery !== 'parent') return
    const parent = activation.ancestors.at(-1)
    try {
      const session = activation.handle.agent.session
      if (!parent || parent !== session.header.parentSession || !Number.isSafeInteger(activation.outputStart)) return
      const events = session.snapshotEvents(activation.outputStart)
      const starts = events.flatMap((event, index) => event.type === 'turn/start' ? [index] : [])
      for (const [position, start] of starts.entries()) {
        const turn = events.slice(start, starts[position + 1])
        if (turnOrigin(turn, parent) !== 'parent_agent') continue
        const seq = turn[0]?.seq
        const outcome = typeof seq === 'number' ? readOutcome(activation.handle.agent.id, parent, seq) : undefined
        if (outcome && outcome.status !== 'completed') {
          original.call(this, activation, failedReport(outcome))
          continue
        }
        // Never reuse the epoch-wide output for a mixed epoch: DSH's fallback
        // can otherwise select a preceding private reply when this turn failed.
        const last = position === starts.length - 1
        const result = starts.length === 1 ? terminal : {
          output: finalAssistantOutput(turn) ?? [],
          stopReason: last ? terminal.stopReason : epochStopReason(turn),
        }
        original.call(this, activation, result)
      }
      // Interruptions and denied prompts may settle before any user/message.
      // Preserve the native failure notice only for unambiguously parent input.
      if (!starts.length || starts.length === 1 && !events.some(e => e.type === 'user/message')) {
        const admitted = events.flatMap(e => e.type === 'agent/inbox/spliced' ? e.data.inserted : [])
        if (admitted.length && admitted.every(m => origin(m.source, parent) === 'parent_agent')) {
          original.call(this, activation, { stopReason: terminal.stopReason, output: [] })
        }
      }
    } catch { diagnostic() } // Unclassified or unreadable history must stay local.
  }
  manager.notifySettlement = route
  return () => {
    if (manager.notifySettlement !== route) return
    if (previous) Object.defineProperty(manager, 'notifySettlement', previous)
    else Reflect.deleteProperty(manager, 'notifySettlement')
  }
}
