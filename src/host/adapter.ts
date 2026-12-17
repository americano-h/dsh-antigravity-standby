import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-client-connection'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { homedir } from 'node:os'
import { digest, fail } from './seams.ts'
import { childPermissions, type ChildPermission, type ParentIdentity } from '../types.ts'

interface PermissionPresets {
  names: readonly string[]
  current(session: Agent['session']): string
  resolve(name: string): { sandbox: string }
  set(session: Agent['session'], name: string): void
}

function presetsOf(agent: Agent) {
  return agent.ctx.get('permissionPresets') as PermissionPresets | undefined
}

export function nativePermissions(agent: Agent): ChildPermission[] {
  const presets = presetsOf(agent)
  return childPermissions.filter(permission => permission === 'read-only' || presets?.names.includes(permission))
}

export function nativePermission(agent: Agent): ChildPermission {
  try {
    const presets = presetsOf(agent)
    const current = presets?.current(agent.session)
    const policy = agent.ctx.get('sandboxPolicy') as { overrideOf(session: Agent['session']): string | undefined } | undefined
    const sandbox = policy?.overrideOf(agent.session) ?? (current ? presets?.resolve(current).sandbox : undefined)
    if (sandbox === 'read-only') return 'read-only'
    if (current === 'auto' && presets?.names.includes('auto')) return 'auto'
    if (sandbox === 'workspace-write' || sandbox === 'danger-full-access') return sandbox
  } catch { /* Unknown host policies resolve to read-only. */ }
  return 'read-only'
}
export function applyNativePermission(agent: Agent, permission: ChildPermission): void {
  const presets = presetsOf(agent)
  if (presets?.names.includes(permission)) {
    presets.set(agent.session, permission)
  } else if (permission === 'read-only') {
    const policy = agent.ctx.get('sandboxPolicy') as { overrideOf(session: Agent['session']): string | undefined } | undefined
    if (policy?.overrideOf(agent.session) !== 'read-only') {
      const session = agent.session as unknown as { append(type: 'sandbox/mode', data: { mode: 'read-only'; source: 'delegation' }): void }
      session.append('sandbox/mode', { mode: 'read-only', source: 'delegation' })
    }
    const approval = agent.ctx.get('approval') as { setPolicy(agent: Agent, policy: 'ask'): void } | undefined
    approval?.setPolicy(agent, 'ask')
  } else throw new Error('The host permission preset is unavailable.')
}
export function narrowPermission(current: ChildPermission, requested: ChildPermission): ChildPermission {
  if (requested === current || requested === 'read-only') return requested
  if (requested === 'workspace-write' && (current === 'auto' || current === 'danger-full-access')) return requested
  return 'read-only'
}

/** Profile facts are launcher-owned; this narrow view never imports boot implementation values. */
export interface ProfileFacts { name: string; dir: string; home: string }
export interface StandbyHost {
  readonly profileId: string
  readonly storeRoot: string
  readonly agyHomeFingerprint: string
  identity(agent: Agent | undefined): Promise<ParentIdentity>
  childPermission?(parentId: string, childId: string): ChildPermission
  archived(parentSessionId: string): boolean
  requireOperator(caller: Context): void
}

export function createHostAdapter(ctx: Context, profile: ProfileFacts, selected: (parent: string, child: string) => ChildPermission | null): StandbyHost {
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
    childPermission(parentId, childId) {
      const parent = ctx.agents.get(parentId as Agent['id'])
      if (!parent) return 'read-only'
      const requested = selected(parentId, childId)
      return requested && nativePermissions(parent).includes(requested) ? requested : nativePermission(parent)
    },
    archived(parentSessionId) { return ctx.workspaceRegistry.archivedSessionIds.some(id => id === parentSessionId) },
    requireOperator(caller) {
      if (!caller?.invocation || caller.invocation.peer.principal?.kind !== 'owner') fail('ACCESS_DENIED', 'An authenticated operator invocation is required.', 'remote.operator')
    },
  }
}
