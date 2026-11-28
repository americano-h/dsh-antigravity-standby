import React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type { InputTriggerCandidate as Row } from '@deepseek-ai/dsh-client-ui-input-trigger/src/types.ts'
import type { Translate } from './locale.ts'
import { valueOf } from './standby-panel.tsx'
import { currentSource, otherSource, reconcileMentionGroups } from './mentions-reconcile.ts'

export { currentSource, otherSource, codexSource, reconcileMentionGroups } from './mentions-reconcile.ts'
const ANTIGRAVITY_PREFIX = 'a97164a7-a971-8'

type SessionId = Parameters<Context['remote']['antigravityStandby']['children']>[0]
type Controller = ReturnType<Context['inputTriggers']['sessionOf']>

async function isCodexActive(ctx: Context): Promise<boolean> {
  const remote = ctx.remote as unknown as Record<string, { settings?: () => Promise<unknown> } | undefined>
  const codex = remote.codexStandby
  if (typeof codex?.settings !== 'function') return false
  try {
    const res = valueOf(await codex.settings() as Parameters<typeof valueOf>[0]) as { enabled?: boolean }
    return res?.enabled === true
  } catch {
    return false
  }
}

export function registerConversations(ctx: Context, t: Translate) {
  const api = ctx.remote.antigravityStandby
  const nativeText = ctx.locale.bind('reference')
  const states = new Map<SessionId, { controller: Controller; others: readonly Row[] }>()
  const allCatalog = new Map<SessionId, Set<string>>()
  const antigravityCatalog = new Map<SessionId, Set<string>>()

  ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
    name: 'conversation.input.overlay', id: 'antigravity-standby-mentions', order: 2,
  }, function GroupAntigravityConversations({ sessionId }) {
    React.useEffect(() => {
      const scope = ctx.sessions.scope(sessionId)
      if (!scope) return
      const controller = ctx.inputTriggers.sessionOf(scope)
      const state = { controller, others: [] as readonly Row[] }
      states.set(sessionId, state)
      const update = () => {
        const menu = controller.menu.getSnapshot()
        const reconciled = reconcileMentionGroups(menu, {
          antigravityIds: antigravityCatalog.get(sessionId) ?? new Set<string>(),
          allChildIds: allCatalog.get(sessionId) ?? new Set<string>(),
          subagentsSectionTitle: nativeText('section.subagents'),
        })
        if (!reconciled) return
        if (reconciled.others) state.others = reconciled.others
        controller.menu.set({ ...menu, groups: reconciled.nextGroups as typeof menu.groups, highlight: reconciled.nextHighlight as typeof menu.highlight })
      }
      const dispose = controller.menu.subscribe(update)
      update()
      return () => { dispose(); states.delete(sessionId); allCatalog.delete(sessionId); antigravityCatalog.delete(sessionId) }
    }, [sessionId])
    return null
  }))

  ctx.effect(() => ctx.inputTriggers.registerSource({
    trigger: '@', name: currentSource, order: 1, showGroupTitle: false,
    async candidates({ sessionId }, req) {
      if (req.quoted || !valueOf(await api.settings()).enabled) return []
      const rows = valueOf(await api.children(sessionId))
      if (req.signal.aborted) return []
      allCatalog.set(sessionId, new Set(rows.map(row => row.id)))
      antigravityCatalog.set(sessionId, new Set(rows.filter(row => row.antigravity || row.id.startsWith(ANTIGRAVITY_PREFIX)).map(row => row.id)))

      const query = req.query.toLowerCase()
      const codexRunning = await isCodexActive(ctx)
      if (req.signal.aborted) return []
      const section = t('Child conversations')

      if (codexRunning) {
        // Codex Standby already lists direct children + "Other conversations".
        // Emit Antigravity children only when the query matches "antigravity" but not the title,
        // so typing "@anti" still finds them while avoiding duplicate entries at "@".
        if (!query || !'antigravity'.includes(query)) return []
        return rows
          .filter(row => (row.antigravity || row.id.startsWith(ANTIGRAVITY_PREFIX)) && !row.title.toLowerCase().includes(query))
          .map(row => ({ name: 'Antigravity', label: row.title, value: row.id, section, icon: 'session' as const }))
      }

      const children: Row[] = rows.filter(row => {
        const suffix = row.antigravity ? ' Antigravity' : row.codex ? ' Codex' : ''
        return (row.title + suffix).toLowerCase().includes(query)
      }).map(row => ({
        name: row.antigravity ? 'Antigravity' : row.codex ? 'Codex' : row.title,
        label: row.title,
        value: row.id,
        section,
        icon: 'session',
      }))
      return [...children, { name: t('Other conversations'), value: 'expand', section, drill: true }]
    },
    onPick({ session, candidate }) {
      const state = states.get(session.sessionId)
      if (candidate.value === 'expand') {
        const hit = state?.controller.menu.getSnapshot().hit
        if (state && hit) queueMicrotask(() => state.controller.toggleSource(otherSource, hit))
        return 'handled'
      }
      const label = candidate.label || candidate.name
      return { insert: { source: currentSource, ref: JSON.stringify([session.sessionId, candidate.value]), label, appearance: 'session', clipboardText: '@' + label } }
    },
    codec: {
      clipboardText: () => '@' + t('Child conversations'),
      async serialize(ref, signal) {
        signal.throwIfAborted()
        const [parent, child] = JSON.parse(ref) as [SessionId, string]
        if (ctx.sidebarRight.mounted.getSnapshot() !== parent) throw new Error(t('Return to the conversation where you selected Antigravity.'))
        const history = valueOf(await api.readChild(parent, child))
        signal.throwIfAborted()
        return '<referenced_conversation>\n' + history + '\n</referenced_conversation>'
      },
    },
  }))

  ctx.effect(() => ctx.inputTriggers.registerSource({
    trigger: '@', name: otherSource, order: 2, showGroupTitle: false,
    async candidates({ sessionId }) {
      const state = states.get(sessionId)
      if (state?.controller.launcher.getSnapshot() !== otherSource) return []
      return state.others.map(row => ({ ...row, section: t('Other conversations') }))
    },
    onPick({ candidate }) {
      const entry = JSON.parse(candidate.value ?? '{}') as { kind?: string; mention?: string; label?: string }
      if (entry.kind === 'session' && entry.mention && entry.label) return {
        insert: { source: 'reference', ref: entry.mention, label: entry.label, appearance: 'session', clipboardText: entry.mention },
      }
    },
  }))
}
