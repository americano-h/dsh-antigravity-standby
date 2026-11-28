import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subprocess'
import type { TypertContribution } from '@deepseek-ai/dsh-typert-registry'
import { PluginConfig as Config, loadConfig, ProfileSettings } from './config.ts'
import { createHostAdapter, type ProfileFacts } from './host/adapter.ts'
import { createCapabilityRegistry } from './host/capabilities.ts'
import { liveReportTarget, registerDeliveryProjection } from './host/reporting.ts'
import { installSettlementRouting } from './host/settlement.ts'
import { fail, isObject } from './host/seams.ts'
import { StandbyRepository } from './persistence/repository.ts'
import { createConnectionFactory } from './protocol/transport.ts'
import { StandbyService } from './service/standby-service.ts'
import { guardChildRelay, registerProvider } from './tools/index.ts'
import * as standbyTools from './tools/preset.ts'
import AntigravityStandby from './service/remote.ts'
import { TYPERT } from '../lib/typert.host.js'

export { Config }
export type { StandbyConfig } from './config.ts'
export * from './types.ts'
export const name = 'antigravity-standby'
export const inject = ['connection', 'subprocess', 'workspaceRegistry', 'typert', 'agents', 'sessions', 'sessionProjections', 'subagents', 'tools']

/** The boot package is launcher-private: inspect the public Context service structurally. */
function profileFacts(ctx: Context): ProfileFacts {
  const value: unknown = ctx.get('profileContext')
  if (!isObject(value) || typeof value.name !== 'string' || typeof value.dir !== 'string' || typeof value.home !== 'string') fail('HOST_VERSION_UNSUPPORTED', 'Launcher profile facts are unavailable.', 'host.profile')
  return { name: value.name, dir: value.dir, home: value.home }
}

export async function apply(ctx: Context, options: unknown): Promise<void> {
  const profile = profileFacts(ctx)
  const config = await loadConfig(options, profile.dir)
  const host = createHostAdapter(ctx, profile)
  const log = ctx.logger('antigravity-standby')
  const delivery = await registerDeliveryProjection(ctx)
  ctx.effect(() => () => delivery.dispose(), 'antigravity-standby delivery projection')
  const repository = await StandbyRepository.open(host.storeRoot)
  const service = new StandbyService({
    host, repository, config, factory: createConnectionFactory(ctx),
    reportTarget: record => liveReportTarget(ctx, record, delivery),
    diagnostic: (agentId, stage, code) => { log.warn('standby=%s stage=%s code=%s', agentId, stage, code) },
  })
  ctx.effect(() => () => service.dispose(), 'antigravity-standby cleanup')
  await service.recover()

  const sharedRegistry = ctx.get('standbyCapabilities') as ReturnType<typeof createCapabilityRegistry> | undefined
  const registry = sharedRegistry ?? createCapabilityRegistry()
  if (!sharedRegistry) ctx.provide('standbyCapabilities', registry)
  ctx.effect(() => registry.register('antigravity', {
    'session.resume': 'supported',
    'turn.steer': 'degraded',
    'turn.interrupt': 'supported',
    'approval.interactive': 'supported',
    'input.request': 'degraded',
    'context.compact': 'unsupported',
    'history.read': 'degraded',
    'progress.events': 'supported',
    'usage.report': 'supported',
    'sandbox.readonly': 'supported',
  }), 'Antigravity standby capabilities')

  ctx.provide('antigravityStandbyHost', host)
  ctx.provide('antigravityStandbyService', service)
  ctx.provide('antigravityStandbySettings', new ProfileSettings(config, options, () => service.refreshSettings()))
  ctx.effect(() => installSettlementRouting(ctx.subagents, () => log.warn('Could not classify standby completion. Result kept in child.')), 'antigravity-standby native settlement')
  ctx.tools.guard(guardChildRelay)
  registerProvider(ctx)
  ctx.plugin(standbyTools, { toolPrefix: config.toolPrefix })
  ctx.typert.register(TYPERT as TypertContribution)
  ctx.plugin(AntigravityStandby)
  ctx.on('workspace/session-stop', async request => { await service.freezeParent(request.sessionId) })
}
