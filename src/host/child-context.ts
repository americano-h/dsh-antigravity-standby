import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-subagent'

export const rolePrefix = 'You are the native intermediary for Antigravity standby for the lifetime of this conversation.'
const codexRole = 'You are the native intermediary for Codex standby for the lifetime of this conversation.'
export const ANTIGRAVITY_CHILD_PREFIX = 'a97164a7-a971-8'
export const CODEX_CHILD_PREFIX = 'c0de57ab-c0de-8'

/** Catalog membership is the read boundary. The inherited parent prefix is never exported. */
export async function children(ctx: Context, parent: Agent) {
  const rows = await ctx.subagents.listDescendants(parent.id)
  return rows.flatMap(row => row.kind === 'child' && row.parentId === parent.id && row.mode !== 'external'
    ? [{
        id: String(row.id),
        title: row.label || row.id,
        antigravity: row.id.startsWith(ANTIGRAVITY_CHILD_PREFIX),
        codex: row.id.startsWith(CODEX_CHILD_PREFIX),
      }] : [])
}

export async function readChild(ctx: Context, parent: Agent, id: string): Promise<string> {
  const rows = await children(ctx, parent)
  if (!rows.some(row => row.id === id)) throw new Error('The selected conversation is outside this parent session.')
  const query = ctx.get('sessionQuery') as { observeSession(id: Agent['id'], options: { projectionMode: 'none' }): Promise<Disposable & {
    events: Awaited<ReturnType<Agent['session']['readEvents']>>; inheritedEventCount: number
  }> } | undefined
  if (!query) throw new Error('DSH session history is unavailable.')
  using child = await query.observeSession(id as Agent['id'], { projectionMode: 'none' })
  const turns: string[] = []
  for (const event of child.events.slice(child.inheritedEventCount)) {
    const origin: string | undefined = event.type === 'user/message' ? event.data.source.kind : undefined
    if (origin && !['user', 'agent-message'].includes(origin)) continue
    const message = event.type === 'user/message' ? event.data : event.type === 'assistant/message' ? event.data.message : undefined
    if (!message) continue
    const blocks = message.content
    const relay = origin === 'agent-message'
    const roleIndex = relay ? blocks.slice(0, 2).findIndex(part => part.type === 'text' &&
      (part.text.startsWith(rolePrefix) || part.text.startsWith(codexRole))) : -1
    const role = blocks[roleIndex]
    const legacy = role?.type === 'text' ? role.text.split('\n\n').slice(1).join('\n\n') : ''
    // Only the bridge emits a single assignment followed by delivery guidance.
    // Preserve all user text, including a literal copy of an instruction.
    const first = blocks[0]
    const sender = relay && first?.type === 'text' && /^Agent .+ sent a message: $/.test(first.text)
    const visible = roleIndex >= 0 ? blocks.slice(roleIndex + 1, roleIndex + 2) : blocks.slice(sender ? 1 : 0)
    const text = (legacy || visible.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')).trim()
    if (text) turns.push((event.type === 'user/message' ? 'Q' : 'A') + ': ' + text)
  }
  return turns.join('\n\n')
}
