import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-subagent'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { defineTool, ToolArgsError, validateJsonSchemaValue, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { applyNativePermission, narrowPermission, nativePermission, nativePermissions, type StandbyHost } from '../host/adapter.ts'
import { childPermissions, type ChildPermission } from '../types.ts'
import { realpath } from 'node:fs/promises'
import type { StandbyService } from '../service/standby-service.ts'
import { ANTIGRAVITY_CHILD_PREFIX, rolePrefix } from '../host/child-context.ts'
import { ANTIGRAVITY_PROVIDER, turnOrigin } from '../host/settlement.ts'

export const provider = ANTIGRAVITY_PROVIDER
const permissionField = { type: 'string', enum: [...childPermissions], description: 'Only narrow the active permission for this assignment. Omit to follow the child permission.' } as const
const required = { type: 'string', required: true } as const
const result = { schema: { type: 'json' } as const, render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }] }

/** Trust the child's own durable DSH descriptor. Fork seeds may contain an ancestor's descriptor. */
function binding(agent: Agent) {
  const event = agent.session.snapshotEvents().findLast(e => e.type === 'subagent/descriptor' && agent.session.isOwnSeq(e.seq))
  return event?.type === 'subagent/descriptor' && event.data.mode === 'continuable' && event.data.provider === provider ? event.data : undefined
}

async function currentChildTurn(agent: Agent) {
  const events = await agent.session.readEvents(agent.session.firstLiveSeq)
  const start = events.findLastIndex(e => e.type === 'turn/start' && agent.session.isOwnSeq(e.seq))
  const parent = agent.session.header.parentSession
  if (start >= 0 && parent) {
    const turn = events.slice(start)
    const first = turn.find(event => event.type === 'user/message' &&
      (event.data.source.kind === 'user' || event.data.source.kind === 'agent-message'))
    // DSH prefixes the delegated blocks with the sender's display name.
    // Read only our instruction, never a permission-looking suffix in the task.
    const role = first?.type === 'user/message' && first.data.source.kind === 'agent-message' && first.data.source.senderSessionId === parent
      ? first.data.content.slice(0, 2).find(part => part.type === 'text' && part.text.startsWith(rolePrefix))
      : undefined
    const delegated = role?.type === 'text'
      ? childPermissions.find(permission => role.text.endsWith('\nStandby permission: ' + permission))
      : undefined
    return { seq: events[start].seq, source: turnOrigin(turn, parent), delegated }
  }
}

/** A model-generated relay also wakes the recipient, independently of native settlement. */
export function guardChildRelay({ name, agent }: { name: string; agent?: Agent }) {
  if (name === 'send_message' && agent && binding(agent) && agent.session.header.parentSession) {
    return 'Answer in this child conversation. Its parent can read the reply by referencing this conversation.'
  }
}

export function registerProvider(ctx: Context): void {
  ctx.subagents.registerProvider({
    name: provider, inheritsParentContext: true,
    capabilities: { agentOptions: true, agentPreset: false, outputSchema: false, depthLimit: true },
    continuable: true,
  })
}

export function registerTools(ctx: Context, service: StandbyService, host: StandbyHost, prefix: string): () => void {
  function live(exec: ToolRunContext) {
    exec.signal.throwIfAborted()
    if (!exec.agent) throw new Error('A live DSH session is required.')
    return exec.agent
  }
  const registry = new AgentToolRegistry()
  const disposers: Array<() => void> = []
  function tool(def: ToolDefinition) {
    const parameters = { ...def.parameters, additionalProperties: false }
    disposers.push(registry.register({ ...def, parameters, async execute(args, exec) {
      const errors = validateJsonSchemaValue(parameters, args)
      if (errors.length) throw new ToolArgsError(errors)
      exec.signal.throwIfAborted()
      return def.execute(args, exec)
    } }))
  }
  try {
    tool(defineTool({
      name: prefix + 'create', description: 'Use this tool for [Delegate to Antigravity Standby]. Delegate via a native continuable DSH child. Include the task, current-turn decisions, paths, constraints, references and acceptance criteria. For later work use native send_message to the returned child. Its settlement arrives automatically.',
      parameters: { name: required, prompt: required, permission: permissionField }, output: result,
      async execute(args, exec) {
        const parent = live(exec)
        if (parent.session.header.origin === 'subagent' || ctx.subagents.rootOf(parent) !== parent) throw new Error('Delegate from the main conversation.')
        await host.identity(parent)
        if (!ctx.antigravityStandbySettings.get().enabled) throw new Error('Antigravity standby is disabled.')
        if (!args.name.trim() || !args.prompt.trim()) throw new Error('A title and task are required.')
        const hash = createHash('sha256').update(JSON.stringify([parent.id, exec.callId])).digest('hex')
        // UUID namespace is a presentation hint in the graph. Authorization checks the descriptor.
        const childId = (ANTIGRAVITY_CHILD_PREFIX + hash.slice(0, 3) + '-a' + hash.slice(3, 6) + '-' + hash.slice(6, 18)) as Agent['id']
        const previous = (await ctx.subagents.listDescendants(parent.id, exec.signal)).find(row => row.id === childId && row.parentId === parent.id)
        if (previous) return { childId, name: previous.path ?? childId, accepted: true }
        const requested = args.permission as ChildPermission | undefined
        const inherited = nativePermission(parent)
        if (requested && (!nativePermissions(parent).includes(requested) || narrowPermission(inherited, requested) !== requested)) throw new Error('Delegation cannot increase the main session permission.')
        const role = rolePrefix + ' For each assigned task or direct follow-up, synthesize the relevant history, exact paths, constraints, task and acceptance criteria. Call ' + prefix + 'run once, wait for its result, then answer in the user’s language with findings, paths, checks and outstanding issues. Do not carry out the task yourself. Do not send a separate completion message to the parent. Preserve explicit read-only constraints. Report failed, interrupted or uncertain outcomes as such.' +
          (requested ? '\nStandby permission: ' + requested : '')
        const activation = await ctx.subagents.startActivation({ parent, provider, childId, label: args.name.trim(), delivery: 'parent', maxDepth: 1,
          prompt: [{ type: 'text', text: role }, { type: 'text', text: args.prompt }], signal: exec.signal })
        void activation.result.catch(() => {}) // DSH owns and delivers this activation's final result.
        return { childId: activation.childId, name: activation.name, accepted: true }
      },
    }))
    tool(defineTool({
      name: prefix + 'run', description: 'Only inside a bound Antigravity standby child. Hand off a self-contained brief and await this exact CLI turn. Include relevant evidence, user constraints, paths and acceptance criteria. Set read_only for a no-edit assignment. Report failures, interruptions, partial work and error codes accurately.',
      parameters: { brief: required, read_only: { type: 'boolean' }, permission: permissionField }, output: result,
      async execute(args, exec) {
        const child = live(exec)
        const descriptor = binding(child)
        const root = ctx.subagents.rootOf(child)
        if (!descriptor || root === child || child.session.header.parentSession !== root.id) throw new Error('This tool requires a bound native Antigravity standby child.')
        const parent = await host.identity(root)
        if (!child.session.header.cwd || await realpath(child.session.header.cwd) !== parent.cwdRealpath) throw new Error('The child workspace differs from the parent workspace.')
        const turn = await currentChildTurn(child)
        if (!turn?.source) throw new Error('The origin of this child turn is unavailable.')
        const selected = host.childPermission?.(root.id, child.id) ?? 'read-only'
        const delegated = turn.source === 'parent_agent' && turn.delegated ? narrowPermission(selected, turn.delegated) : selected
        const requested = args.permission as ChildPermission | undefined
        const permission = args.read_only ? 'read-only' : requested ? narrowPermission(delegated, requested) : delegated
        if (!nativePermissions(root).includes(permission)) throw new Error('The requested permission is unavailable.')
        applyNativePermission(child, permission)
        const write = permission !== 'read-only'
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
            { name: descriptor.label, prompt: args.brief, request_id: child.id + ':' + turn.seq, sandbox: write ? 'workspace-write' : 'read-only', delegatedPermission: permission },
            bridge.signal, !write, turn.source,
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
    // DSH publishes agent/created after setup (including the descriptor) but before
    // subagents.rootOf can resolve the new child. Recheck live ownership on execution.
    function assign(agent: Agent) {
      if (agent.session.header.parentSession && binding(agent)) registry.set(agent, [prefix + 'run'])
      else if (agent.session.header.origin !== 'subagent' && ctx.subagents.rootOf(agent) === agent) {
        registry.set(agent, [prefix + 'create'])
      }
    }
    disposers.push(ctx.tools.include(registry))
    disposers.push(ctx.on('agent/created', ({ agent }) => { assign(agent); return undefined }))
    for (const agent of ctx.agents.list()) assign(agent)
  } catch (error) { for (const dispose of disposers.reverse()) dispose(); throw error }
  return () => { for (const dispose of disposers.splice(0).reverse()) dispose() }
}
