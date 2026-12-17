import type { Context } from '@deepseek-ai/cordis'
import React from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { Button, Input, Switch, IconDragHandleOutlineRegular, IconTrashOutlineRegular, IconPlusOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { agyModes, type StandbySettings, type StandbySettingsInput } from '../types.ts'
import { decorateGraphDetails } from './graph-details.ts'
import { decorateGraph } from './graph-cards.ts'
import { registerModelPicker, ModelOptions, modelsChanged } from './model-picker.tsx'
import { isChildComposer, registerConversations } from './mentions.tsx'
import { registerApprovals } from './approvals.tsx'
import { registerStandbyLocale, type Translate } from './locale.ts'
import { failureText, valueOf } from './standby-panel.tsx'
import logo from '../../icon.png'
import TYPERT_REMOTE from '../../lib/typert.remote-client.js'

export const name = 'antigravity-standby-client'
export const inject = ['remote']
const kind = 'antigravity-standby'

function Logo({ size = 16 }: { size?: number }) {
  return <img src={logo} width={size} height={size} alt="" />
}

export async function apply(ctx: Context): Promise<void> {
  await ctx.remote.$mount(TYPERT_REMOTE)
  ctx.plugin({ name: 'antigravity-standby-surfaces', inject: ['locale', 'slots', 'sessions', 'sidebarRight', 'inputTriggers', 'remote.antigravityStandby'], apply: mount })
}

function mount(ctx: Context): void {
  const { t, useLanguage } = registerStandbyLocale(ctx)
  const api = ctx.remote.antigravityStandby
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: kind, order: 96, label: 'Antigravity Standby',
  }, function SettingsPage() {
    useLanguage()
    return <Settings ctx={ctx} t={t} />
  }))
  ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
    name: 'settings.section.icon', id: kind,
  }, ({ size }) => <Logo size={size} />))

  ctx.effect(() => decorateGraph(ctx.sessions.list, logo), 'antigravity-standby graph cards')
  ctx.effect(() => decorateGraphDetails(logo), 'antigravity-standby graph details')

  ctx.effect(() => ctx.inputTriggers.registerSource({
    trigger: '@', name: 'Antigravity Standby', order: -99, showGroupTitle: false,
    async candidates({ sessionId }, req) {
      if (req.quoted || isChildComposer(ctx, sessionId) || !'antigravity standby'.includes(req.query.toLowerCase()) || !valueOf(await api.settings()).enabled) return []
      return [{ name: 'Antigravity standby', label: 'Antigravity standby', section: 'Standby', icon: Logo }]
    },
    onPick() {
      return { insert: { source: 'Antigravity Standby', ref: 'antigravity', label: 'Antigravity standby', clipboardText: '@Antigravity standby' } }
    },
    codec: {
      clipboardText: () => '@Antigravity standby',
      async serialize() {
        return '[Delegate to Antigravity Standby]'
      },
    },
  }))

  registerModelPicker(ctx, t, useLanguage)
  registerApprovals(ctx, t, useLanguage)
  registerConversations(ctx, t)
}

const defaults: StandbySettingsInput = {
  models: [], enabled: true, model: null, reasoningEffort: null, agyMode: 'accept-edits', agyExecutable: null, maxProcesses: 3, wakeBudget: 5,
}
const efforts = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' } as const
const modeLabels = { default: 'Default', 'accept-edits': 'Accept Edits', auto: 'Auto', plan: 'Plan' } as const

function Settings({ ctx, t }: { ctx: Context; t: Translate }) {
  const api = React.useMemo(() => ctx.remote.antigravityStandby, [ctx])
  const [draft, setDraft] = React.useState<StandbySettings>()
  const [feedback, setFeedback] = React.useState<{ error: true; cause: unknown } | { error: false }>()
  const dragIndex = React.useRef<number | null>(null)
  const [busy, setBusy] = React.useState(false)
  React.useEffect(() => {
    let live = true
    void api.settings().then(valueOf).then(value => { if (live) setDraft(value) }).catch(error => { if (live) setFeedback({ cause: error, error: true }) })
    return () => { live = false }
  }, [api])
  if (!draft) return <p role={feedback?.error ? 'alert' : 'status'}>{feedback?.error ? failureText(feedback.cause, t) : t('Loading…')}</p>
  const disabled = (key: keyof StandbySettingsInput) => busy || draft.locked.includes(key)
  const update = <K extends keyof StandbySettingsInput,>(key: K, value: StandbySettingsInput[K]) => setDraft(old => old && ({ ...old, [key]: value }))
  function moveRow(from: number, to: number) {
    setDraft(old => {
      if (!old?.models || from === to || to < 0 || to >= old.models.length) return old
      const models = [...old.models]
      models.splice(to, 0, ...models.splice(from, 1))
      return { ...old, models }
    })
  }
  const save = async () => {
    setBusy(true); setFeedback(undefined)
    try {
      const { locked: _locked, ...input } = draft
      const ids = input.models?.map(m => m.id.trim()) ?? []
      if (new Set(ids).size !== ids.length) {
        setFeedback({ error: true, cause: t('Model IDs must be unique.') }); return
      }
      const next = valueOf(await api.saveSettings({ ...input, model: input.model?.trim() || null, agyExecutable: input.agyExecutable?.trim() || null }))
      modelsChanged.dispatchEvent(new Event('change'))
      setDraft(next); setFeedback({ error: false })
    } catch (error) { setFeedback({ cause: error, error: true }) }
    finally { setBusy(false) }
  }
  return <form data-antigravity-settings="" style={{ width: '100%', maxWidth: 720 }} onSubmit={event => { event.preventDefault(); void save() }}>
    <h2>Antigravity Standby</h2>
    <p>{t('Defaults apply to subsequent Antigravity turns. Authentication comes from your local Antigravity CLI (agy).')}</p>
    <div style={{ borderTop: '1px solid var(--dsw-alias-border-default, #8885)' }}>
      <SettingRow title={t('Enable Antigravity')} description={t('Disabling pauses new deliveries. History remains available.')}>
        <Switch label={t('Enable Antigravity')} checked={draft.enabled} disabled={disabled('enabled')} onChange={value => update('enabled', value)} />
      </SettingRow>
      <section aria-label={t('Model catalog')}>
        <h3>{t('Model catalog')}</h3>
        {(draft.models ?? []).map((row, index) => {
          const edit = (field: 'id' | 'name', value: string) => setDraft(old => old && ({ ...old,
            model: field === 'id' && row.id && old.model === row.id ? value || null : old.model,
            models: old.models?.map((m, i) => i === index ? { ...m, [field]: value } : m),
          }))
          return <div key={index} data-antigravity-catalog-row="" onDragOver={e => { if (dragIndex.current !== null) e.preventDefault() }}
            onDrop={e => { e.preventDefault(); if (dragIndex.current !== null) moveRow(dragIndex.current, index); dragIndex.current = null }}>
            <Button type="button" variant="ghost" size="sm" disabled={disabled('models')} draggable={!disabled('models')}
              title={t('Reorder model')} aria-label={t('Reorder model')} icon={<IconDragHandleOutlineRegular size={14} />}
              onDragStart={e => { dragIndex.current = index; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', row.id) }}
              onDragEnd={() => { dragIndex.current = null }}
              onKeyDown={e => { if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); moveRow(index, index + (e.key === 'ArrowUp' ? -1 : 1)) } }} />
            <Input required maxLength={128} aria-label={t('Model ID')} placeholder={t('Model ID')} value={row.id}
              disabled={disabled('models') || (disabled('model') && row.id === draft.model)} onChange={e => edit('id', e.target.value)} />
            <Input required maxLength={128} aria-label={t('Display name')} placeholder={t('Display name')} value={row.name}
              disabled={disabled('models')} onChange={e => edit('name', e.target.value)} />
            <Button type="button" variant="ghost" size="sm" icon={<IconTrashOutlineRegular size={15} />} aria-label={t('Remove model')} title={t('Remove model')} disabled={disabled('models') ||
              (disabled('model') && row.id === draft.model)} onClick={() => setDraft(old => old && ({ ...old,
              models: old.models?.filter((_, i) => i !== index), model: old.model === row.id ? null : old.model,
            }))} />
          </div>
        })}
        <Button type="button" icon={<IconPlusOutlineRegular size={14} />} disabled={disabled('models')} onClick={() => update('models', [...draft.models ?? [], { id: '', name: '' }])}>
          {t('Add model')}
        </Button>
      </section>
      <SettingRow title={t('Default model')} description={t('Applied on subsequent turns.')}>
        <select aria-label={t('Default model')} value={draft.model ?? ''} disabled={disabled('model')} onChange={e => update('model', e.target.value || null)}>
          <ModelOptions models={draft.models ?? []} t={t} />
        </select>
      </SettingRow>
      <SettingRow title={t('Default reasoning effort')} description={t('Applied on subsequent turns.')}>
        <select aria-label={t('Default reasoning effort')} value={draft.reasoningEffort ?? ''} disabled={disabled('reasoningEffort')} onChange={event => update('reasoningEffort', (event.target.value || null) as StandbySettingsInput['reasoningEffort'])} style={{ width: '100%', color: 'inherit', background: 'transparent', border: '1px solid var(--dsw-alias-border-default, #8885)', borderRadius: 8, padding: 8 }}>
          <option value="">{t('Inherit CLI settings')}</option>
          {Object.entries(efforts).map(([effort, label]) => <option key={effort} value={effort}>{t(label)}</option>)}
        </select>
      </SettingRow>
      <SettingRow title={t('Antigravity CLI path')} description={t('Leave blank to discover agy on PATH.')}>
        <Input aria-label={t('Antigravity CLI path')} disabled={disabled('agyExecutable')} value={draft.agyExecutable ?? ''} placeholder="agy" onChange={event => update('agyExecutable', event.target.value)} />
      </SettingRow>
      <SettingRow title={t('Antigravity CLI execution mode')} description={t('Read-only turns use Plan. The CLI can act without asking, so use an isolated environment for strict read-only access. Workspace write limits Auto to Accept Edits.')}>
        <select aria-label={t('Antigravity CLI execution mode')} disabled={disabled('agyMode')}
          value={draft.agyMode} onChange={event => update('agyMode', event.target.value as StandbySettingsInput['agyMode'])}>
          {agyModes.map(mode => <option value={mode} key={mode}>{t(modeLabels[mode])}</option>)}
        </select>
      </SettingRow>
      <SettingRow title={t('Maximum concurrent processes')} description={t('1–5 processes across workspaces.')}>
        <Input aria-label={t('Maximum concurrent processes')} type="number" min={1} max={5} required value={draft.maxProcesses || ''} disabled={disabled('maxProcesses')} onChange={event => update('maxProcesses', Number(event.target.value))} />
      </SettingRow>
      <SettingRow title={t('Automatic wake budget')} description={t('0 keeps reports without waking the main agent. Direct messages are always silent.')}>
        <Input aria-label={t('Automatic wake budget')} type="number" min={0} max={100} required value={draft.wakeBudget} disabled={disabled('wakeBudget')} onChange={event => update('wakeBudget', Number(event.target.value))} />
      </SettingRow>
    </div>
    {draft.locked.length > 0 && <p>{t('Some settings are pinned by the profile configuration.')}</p>}
    <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
      <Button type="button" disabled={busy} onClick={() => setDraft(old => {
        if (!old) return old
        const editable = Object.entries(defaults).filter(([key]) => !old.locked.includes(key))
        const reset = { ...old, ...Object.fromEntries(editable) }
        if (old.locked.includes('model') && old.model && !old.locked.includes('models')) reset.models = old.models?.filter(m => m.id === old.model)
        return reset
      })}>{t('Restore defaults')}</Button>
      <Button type="submit" variant="primary" disabled={busy}>{t('Save settings')}</Button>
    </div>
    {feedback && <p role={feedback.error ? 'alert' : 'status'}>{feedback.error ? (typeof feedback.cause === 'string' ? feedback.cause : failureText(feedback.cause, t)) : t('Settings saved')}</p>}
  </form>
}

function SettingRow({ title, description, children }: React.PropsWithChildren<{ title: string; description: string }>) {
  return <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', padding: '12px 0', borderBottom: '1px solid var(--dsw-alias-border-default, #8885)' }}>
    <div><strong>{title}</strong><div style={{ color: 'var(--dsw-alias-label-secondary)', fontSize: 13, lineHeight: 1.55, marginTop: 4 }}>{description}</div></div>
    <div style={{ minWidth: 170 }}>{children}</div>
  </div>
}
