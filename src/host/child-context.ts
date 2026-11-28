import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-subagent'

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
    events: ReturnType<Agent['session']['snapshotEvents']>; inheritedEventCount: number
  }> } | undefined
  if (!query) throw new Error('DSH session history is unavailable.')
  using child = await query.observeSession(id as Agent['id'], { projectionMode: 'none' })
  const turns: string[] = []
  for (const event of child.events.slice(child.inheritedEventCount)) {
    const origin: string | undefined = event.type === 'user/message' ? event.data.source.kind : undefined
    if (origin && !['user', 'agent-message'].includes(origin)) continue
    const message = event.type === 'user/message' ? event.data : event.type === 'assistant/message' ? event.data.message : undefined
    if (!message) continue
    const text = message.content.flatMap(part => {
      if (part.type !== 'text') return []
      // Separate the original assignment from the plugin's fixed routing instruction in transcripts.
      if (origin === 'agent-message' && (
        part.text.startsWith('You are the native intermediary for Antigravity standby for the lifetime of this conversation.') ||
        part.text.startsWith('You are the native intermediary for Codex standby for the lifetime of this conversation.')
      )) {
        return part.text.split('\n\n').slice(1).join('\n\n')
      }
      return part.text
    }).join('\n').trim()
    if (text) turns.push((event.type === 'user/message' ? 'Q' : 'A') + ': ' + text)
  }
  return turns.join('\n\n')
}
