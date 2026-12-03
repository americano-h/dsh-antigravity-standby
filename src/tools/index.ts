import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-subagent'
import { defineTool, ToolArgsError, validateJsonSchemaValue, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { applyNativePermission, nativePermission, nativePermissions, type StandbyHost } from '../host/adapter.ts'
import { childPermissions, type ChildPermission } from '../types.ts'
import type { StandbyService } from '../service/standby-service.ts'
import { ANTIGRAVITY_PROVIDER, turnOrigin } from '../host/settlement.ts'
import { ANTIGRAVITY_CHILD_PREFIX } from '../host/child-context.ts'

export const provider = ANTIGRAVITY_PROVIDER
const required = { type: 'string', required: true } as const
const result = { schema: { type: 'json' } as const, render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }] }

/** Trust the child's own durable DSH descriptor. Fork seeds may contain an ancestor's descriptor. */
function binding(agent: Agent) {
  const event = agent.session.snapshotEvents().findLast(e => e.type === 'subagent/descriptor' && agent.session.isOwnSeq(e.seq))
  return event?.type === 'subagent/descriptor' && event.data.mode === 'continuable' && event.data.provider === provider ? event.data : undefined
}

function currentChildTurn(agent: Agent) {
  const events = agent.session.snapshotEvents()
  const start = events.findLastIndex(e => e.type === 'turn/start' && agent.session.isOwnSeq(e.seq))
  const parent = agent.session.header.parentSession
  if (start >= 0 && parent) return { seq: events[start].seq, source: turnOrigin(events.slice(start), parent) }
}

/** A model-generated relay also wakes the recipient, independently of native settlement. */
export function guardChildRelay({ name, agent }: { name: string; agent?: Agent }) {
  if (name === 'send_message' && agent && binding(agent) && currentChildTurn(agent)?.source !== 'parent_agent') {
    return 'Answer in this child conversation. Its parent can read the reply by referencing this conversation.'
  }
}

export function registerProvider(ctx: Context): void {
  ctx.subagents.registerProvider({
    name: provider, inheritsParentContext: true,
    capabilities: { agentOptions: true, agentPreset: false, outputSchema: false, depthLimit: true },
    async prepareContinuable(request) {
      const fork = ctx.subagents.getProvider('fork')
      if (!fork?.inheritsParentContext || !fork.prepareContinuable) throw new Error('DSH fork provider is unavailable.')
      return fork.prepareContinuable(request)
    },
  })
}

export function registerTools(ctx: Context, service: StandbyService, host: StandbyHost, prefix: string): () => void {
  function live(exec: ToolRunContext) {
    exec.signal.throwIfAborted()
    if (!exec.agent) throw new Error('A live DSH session is required.')
    return exec.agent
  }
  const disposers: Array<() => void> = []
  function tool(def: ToolDefinition) {
    const parameters = { ...def.parameters, additionalProperties: false }
    disposers.push(ctx.tools.register({ ...def, parameters, async execute(args, exec) {
      const errors = validateJsonSchemaValue(parameters, args)
      if (errors.length) throw new ToolArgsError(errors)
      exec.signal.throwIfAborted()
      return def.execute(args, exec)
    } }, { when: ({ agent }) => def.name === prefix + 'run' ? !!binding(agent) : ctx.subagents.rootOf(agent) === agent }))
  }
  try {
    tool(defineTool({
      name: prefix + 'create',
      description: 'Use this tool for [Delegate to Antigravity Standby]. Delegate via a native continuable DSH child. Include the task, current-turn decisions, paths, constraints, references and acceptance criteria. For later work use native send_message to the returned child. Its settlement arrives automatically.',
      parameters: { name: required, prompt: required, permission: { type: 'string', enum: [...childPermissions], description: 'Omit to inherit the main session. Set only when explicitly requested. A tool call can narrow the parent permission; the operator can change it in the child composer.' } }, output: result,
      async execute(args, exec) {
        const parent = live(exec)
        if (ctx.subagents.rootOf(parent) !== parent) throw new Error('Delegate from the main conversation.')
        await host.identity(parent)
        if (!ctx.antigravityStandbySettings.get().enabled) throw new Error('Antigravity standby is disabled.')
        if (!args.name.trim() || !args.prompt.trim()) throw new Error('A title and task are required.')
        const hash = createHash('sha256').update(JSON.stringify([parent.id, exec.callId])).digest('hex')
        const childId = (ANTIGRAVITY_CHILD_PREFIX + hash.slice(0, 3) + '-a' + hash.slice(3, 6) + '-' + hash.slice(6, 18)) as Agent['id']
        const previous = (await ctx.subagents.listDescendants(parent.id, exec.signal)).find(row => row.id === childId && row.parentId === parent.id)
        if (previous) return { childId, name: previous.path ?? childId, accepted: true }
        const permission = args.permission as ChildPermission | undefined
        if (permission) {
          const inherited = nativePermission(parent)
          if (!nativePermissions(parent).includes(permission) || (permission !== inherited && permission !== 'read-only' &&
              !(permission === 'workspace-write' && (inherited === 'danger-full-access' || inherited === 'auto')))) {
            throw new Error('This delegation cannot increase the parent permission. The operator can select a different child permission.')
          }
          await ctx.antigravityStandbySettings.selectPermission(parent.id, childId, permission)
        }
        const role = 'You are the native intermediary for Antigravity standby for the lifetime of this conversation. For each assigned task or direct follow-up, synthesize the relevant history, exact paths, constraints, task and acceptance criteria. Call ' + prefix + 'run once, wait for its result, then answer in the user’s language with findings, paths, checks and outstanding issues. Do not carry out the task yourself. Do not send a separate completion message to the parent. Preserve explicit read-only constraints.'
        const activation = await ctx.subagents.startActivation({
          parent, provider, childId, label: args.name.trim(), delivery: 'parent', maxDepth: 1,
          prompt: [{ type: 'text', text: role }, { type: 'text', text: args.prompt }], signal: exec.signal,
        })
        void activation.result.catch(() => {})
        return { childId: activation.childId, name: activation.name, accepted: true }
      },
    }))
    tool(defineTool({
      name: prefix + 'run',
      description: 'Only inside a bound Antigravity standby child. Hand off a self-contained brief and await this exact CLI turn. Include relevant evidence, user constraints, paths and acceptance criteria. Set read_only for a no-edit assignment. For a failed or interrupted result, report the status, error code and any partial work. Report task completion only after a completed result satisfies the acceptance criteria.',
      parameters: { brief: required, read_only: { type: 'boolean' } }, output: result,
      async execute(args, exec) {
        const child = live(exec)
        const descriptor = binding(child)
        const root = ctx.subagents.rootOf(child)
        if (!descriptor || root === child || child.session.header.parentSession !== root.id) throw new Error('This tool requires a bound native Antigravity standby child.')
        const parent = await host.identity(root)
        const permission = host.childPermission?.(root.id, child.id) ?? 'read-only'
        applyNativePermission(child, permission)
        const turn = currentChildTurn(child)
        if (!turn?.source) throw new Error('The origin of this child turn is unavailable.')
        const bridge = new AbortController()
        const forward = () => bridge.abort(exec.signal.reason)
        exec.signal.addEventListener('abort', forward, { once: true })
        // The host does not abort a tool when its child session is stopped or
        // disposed without cancelling the turn. Stop waiting as soon as the
        // bound child is no longer running instead of leaving the call pending.
        const watchdog = setInterval(() => {
          if (child.status !== 'running') bridge.abort(new Error('CHILD_INACTIVE'))
        }, 1000)
        watchdog.unref?.()
        try {
          const outcome = await service.runInChild(
            parent, child.id,
            { name: descriptor.label, prompt: args.brief, request_id: child.id + ':' + turn.seq, sandbox: 'workspace-write' },
            bridge.signal, !!args.read_only, turn.source,
          )
          return {
            status: outcome.status,
            turnId: outcome.turnId,
            text: outcome.text.slice(0, 24000),
            partial: outcome.partial || outcome.text.length > 24000,
            errorCode: outcome.errorCode,
            ...(outcome.usage ? { usage: outcome.usage } : {}),
          }
        } catch (error) {
          if (bridge.signal.aborted && !exec.signal.aborted) throw new Error('Standby bridge closed because the child conversation is no longer running.')
          throw error
        } finally {
          clearInterval(watchdog)
          exec.signal.removeEventListener('abort', forward)
        }
      },
    }))
  } catch (error) { for (const dispose of disposers.reverse()) dispose(); throw error }
  return () => { for (const dispose of disposers.splice(0).reverse()) dispose() }
}
