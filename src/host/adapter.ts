import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-client-connection'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { homedir } from 'node:os'
import { digest, fail } from './seams.ts'
import type { ParentIdentity } from '../types.ts'

/** Profile facts are launcher-owned; this narrow view never imports boot implementation values. */
export interface ProfileFacts { name: string; dir: string; home: string }
export interface StandbyHost {
  readonly profileId: string
  readonly storeRoot: string
  readonly agyHomeFingerprint: string
  identity(agent: Agent | undefined): Promise<ParentIdentity>
  canWriteWorkspace?(agent: Agent): boolean
  approveChild?(id: string, reason: string, signal: AbortSignal): Promise<boolean>
  archived(parentSessionId: string): boolean
  requireOperator(caller: Context): void
}

export function createHostAdapter(ctx: Context, profile: ProfileFacts): StandbyHost {
  if (!profile.dir || !profile.home || !profile.name) fail('HOST_VERSION_UNSUPPORTED', 'Launcher profile facts are unavailable.', 'host.profile')
  const profileId = digest(profile.dir)
  return {
    profileId,
    storeRoot: join(profile.dir, 'plugin-data', 'antigravity-standby'),
    agyHomeFingerprint: digest(process.env.ANTIGRAVITY_CLI_HOME ?? join(homedir(), '.gemini', 'antigravity-cli')),
    async identity(agent) {
      if (!agent || typeof agent.id !== 'string' || !agent.id || agent.session.id !== agent.id) fail('ACCESS_DENIED', 'A real host Agent is required.', 'host.identity')
      let cwdRealpath: string
      try {
        const cwd = agent.session.header.cwd
        if (!cwd || !isAbsolute(cwd)) fail('WORKSPACE_UNAVAILABLE', 'Parent workspace path is unavailable.', 'host.cwd')
        cwdRealpath = await realpath(cwd)
        if (!(await stat(cwdRealpath)).isDirectory()) fail('WORKSPACE_UNAVAILABLE', 'Workspace is unavailable.', 'host.cwd')
      } catch { fail('WORKSPACE_UNAVAILABLE', 'Workspace is unavailable.', 'host.cwd') }
      const workspace = ctx.workspaceRegistry.list().find(item => item.sessionIds.includes(agent.id))
      if (!workspace) fail('WORKSPACE_UNAVAILABLE', 'Parent session has no registered workspace.', 'host.workspace')
      return { hostProfileId: profileId, parentSessionId: agent.id, workspaceId: workspace.id, cwdRealpath }
    },
    canWriteWorkspace(agent) {
      const presets = agent.ctx.get('permissionPresets') as { current(session: Agent['session']): string; resolve(name: string): { sandbox?: string } } | undefined
      if (!presets) return false
      try {
        const policy = agent.ctx.get('sandboxPolicy') as { overrideOf(session: Agent['session']): string | undefined } | undefined
        const sandbox = policy?.overrideOf(agent.session) ?? presets.resolve(presets.current(agent.session)).sandbox
        return sandbox === 'workspace-write' || sandbox === 'danger-full-access'
      } catch { return false }
    },
    async approveChild(id, reason, signal) {
      const agent = ctx.agents.get(id as Agent['id'])
      if (!agent || signal.aborted) return false
      const approval = agent.ctx.get('approval') as { request(request: { agent: Agent; toolName: string; reason: string; signal: AbortSignal }): Promise<string> } | undefined
      return await approval?.request({ agent, toolName: 'outsiders_standby_antigravity_run', reason, signal }) === 'allowed-once'
    },
    archived(parentSessionId) { return ctx.workspaceRegistry.archivedSessionIds.some(id => id === parentSessionId) },
    requireOperator(caller) {
      if (!caller?.invocation || caller.invocation.peer.principal?.kind !== 'owner') fail('ACCESS_DENIED', 'An authenticated operator invocation is required.', 'remote.operator')
    },
  }
}
