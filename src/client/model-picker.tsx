import React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChildModelOptions, StandbyModel } from '../types.ts'
import type { Translate } from './locale.ts'
import { valueOf, failureText } from './standby-panel.tsx'

export const modelsChanged = new EventTarget()
const prefix = 'a97164a7-a971-8'

export function ModelOptions({ models, t }: { models: StandbyModel[]; t: Translate }) {
  return <><option value="">{t('Inherit CLI settings')}</option>
    {models.filter(m => m.id.trim() && m.name.trim()).map((m, i) => <option value={m.id} key={i}>{m.name}</option>)}</>
}

type SessionId = Parameters<Context['remote']['antigravityStandby']['childModel']>[0]

function Picker({ ctx, parent, child, t }: { ctx: Context; parent: SessionId; child: string; t: Translate }) {
  const [options, setOptions] = React.useState<ChildModelOptions>()
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<unknown>()
  const version = React.useRef(0)
  React.useEffect(() => {
    const load = async () => {
      const token = ++version.current
      try {
        const next = valueOf(await ctx.remote.antigravityStandby.childModel(parent, child))
        if (version.current === token) { setOptions(next); setError(undefined) }
      } catch (cause) { if (version.current === token) setError(cause) }
    }
    void load()
    modelsChanged.addEventListener('change', load)
    window.addEventListener('focus', load)
    return () => { version.current++; modelsChanged.removeEventListener('change', load); window.removeEventListener('focus', load) }
  }, [ctx, parent, child])
  async function select(model: string) {
    setBusy(true)
    try {
      const next = valueOf(await ctx.remote.antigravityStandby.selectChildModel(parent, child, model || null))
      setOptions(next)
      modelsChanged.dispatchEvent(new Event('change'))
    } catch (cause) { setError(cause) }
    finally { setBusy(false) }
  }
  return <span data-antigravity-model-picker="">
    <select aria-label={t('Standby model')} title={t('Standby model')} disabled={!options || busy}
      value={options?.model ?? ''} onChange={e => void select(e.target.value)}>
      <ModelOptions models={options?.models ?? []} t={t} />
    </select>
    {error != null && <span role="alert">{failureText(error, t)}</span>}
  </span>
}

export function registerModelPicker(ctx: Context, t: Translate, useLanguage: () => unknown) {
  ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
    name: 'conversation.input.left', id: 'antigravity-standby-model', order: 0,
  }, function AntigravityStandbyComposer({ useSession }) {
    useLanguage()
    const address = useSession(s => s.subagent?.address)
    if (!address?.childSessionId.startsWith(prefix)) return null
    return <Picker key={address.childSessionId} ctx={ctx} parent={address.parentSessionId} child={address.childSessionId} t={t} />
  }))
  ctx.effect(() => {
    const style = document.createElement('style')
    style.textContent = `
      [class$="_tools"]:has([data-antigravity-model-picker]) > button[class$="_add"],
      [class$="_row"]:has([data-antigravity-model-picker]) [data-slot="conversation.input.permission"],
      [class$="_row"]:has([data-antigravity-model-picker]) [data-slot="conversation.input.model"] { display: none !important; }
      [data-antigravity-model-picker] select { max-width: 100%; border: 0; border-radius: 6px; padding: 3px 4px;
        background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xs-13, inherit); cursor: pointer; }
      [data-antigravity-settings] { color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 22px; }
      [data-antigravity-settings] h2 { margin: 0; font-size: 16px; font-weight: 500; line-height: 24px; }
      [data-antigravity-settings] strong, [data-antigravity-settings] h3 { font-size: 15px; line-height: 1.4; font-weight: 600; }
      [data-antigravity-settings] select, [data-antigravity-settings] input { font-family: inherit; font-size: 14px; }
      [data-antigravity-settings] select { width: 100%; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px;
        color: inherit; background: var(--dsw-alias-bg-layer-1); padding: 6px 8px; }
      [data-antigravity-catalog-row] { display:grid; grid-template-columns:auto minmax(0,1fr) minmax(0,1fr) auto; align-items:center;
        gap:8px; padding:6px; margin-bottom:6px; border:1px solid var(--dsw-alias-border-l2); border-radius:10px; }
    `
    document.head.append(style)
    return () => style.remove()
  })
}
