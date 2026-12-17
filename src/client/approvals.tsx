import React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PendingApproval } from '../types.ts'
import type { Translate } from './locale.ts'
import { failureText, valueOf } from './standby-panel.tsx'

type SessionId = Parameters<Context['remote']['antigravityStandby']['approve']>[0]

function ApprovalCard({ approval, onChoose, t }: { approval: PendingApproval; onChoose(optionId: string): Promise<void>; t: Translate }) {
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<unknown>()
  const scope = approval.scope
  const tool = scope && typeof scope === 'object' && !Array.isArray(scope) ? scope : {}
  const title = [tool.title, tool.name, tool.kind].find(value => typeof value === 'string' && value.trim()) as string | undefined
  const details = { autoReview: tool.autoReview, locations: tool.locations, input: tool.rawInput, changes: tool.content }
  const limited = approval.options.some(option => option.kind !== 'allow_once' && option.kind !== 'reject_once')
  async function choose(optionId: string) {
    setBusy(true); setError(undefined)
    try { await onChoose(optionId) }
    catch (error) { setError(error); setBusy(false) }
  }
  return <section data-antigravity-approval="" aria-label={t('Antigravity approval requested')} style={{
    border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-1)', padding: 12, borderRadius: 10, marginBottom: 8,
  }}>
    <strong>{t('Antigravity approval requested')} · {approval.childName}</strong>
    {title && <div style={{ overflowWrap: 'anywhere' }}>{title}</div>}
    {Object.values(details).some(value => value != null) && <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 140, overflow: 'auto' }}>
      {JSON.stringify(details, null, 2)}
    </pre>}
    {limited && <div>{t('Only one-time decisions are available here.')}</div>}
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
      {approval.options.map(option => <Button key={option.optionId} type="button" disabled={busy || (option.kind !== 'allow_once' && option.kind !== 'reject_once')}
        onClick={() => void choose(option.optionId)}>{option.name || option.optionId}</Button>)}
    </div>
    {error != null && <div role="alert">{failureText(error, t)}</div>}
  </section>
}

function ApprovalQueue({ ctx, parent, child, t }: { ctx: Context; parent: SessionId; child: string | null; t: Translate }) {
  const [pending, setPending] = React.useState<PendingApproval[]>([])
  const [offline, setOffline] = React.useState(false)
  React.useEffect(() => {
    let disposed = false
    const stream = ctx.remote.$stream<PendingApproval[]>({
      name: 'antigravity-standby-approvals',
      open: signal => ctx.remote.antigravityStandby.watchApprovals(parent, child, signal),
      ended: () => new Error('Standby approval stream ended.'),
      carrierFailed: () => { if (!disposed) setOffline(true) },
    })
    async function receive() {
      try {
        for await (const item of stream) {
          if (disposed || item.signal.aborted) continue
          setOffline(false)
          setPending(item.value)
          item.accept()
        }
      } catch { if (!disposed) setOffline(true) }
    }
    void receive()
    return () => { disposed = true; void stream.dispose().catch(() => {}) }
  }, [ctx, parent, child])
  return <>
    {offline && pending.length > 0 && <p role="status">{t('Reconnecting to Antigravity approvals')}</p>}
    {!offline && pending.map(approval => <ApprovalCard key={approval.approvalId} approval={approval} t={t} onChoose={async decision => {
      valueOf(await ctx.remote.antigravityStandby.approve(parent, approval.childId, crypto.randomUUID(), approval.approvalId, decision))
      setPending(rows => rows.filter(row => row.approvalId !== approval.approvalId))
    }} />)}
  </>
}

export function registerApprovals(ctx: Context, t: Translate, useLanguage: () => unknown) {
  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock', id: 'antigravity-standby-approvals',
  }, function AntigravityApprovals({ sessionId, useSession }) {
    useLanguage()
    const address = useSession(s => s.subagent?.address)
    if (address && !address.childSessionId.startsWith('a97164a7-a971-8')) return null
    const parent = address?.parentSessionId ?? sessionId
    const child = address?.childSessionId ?? null
    return <ApprovalQueue key={parent + '/' + (child ?? '')} ctx={ctx} parent={parent} child={child} t={t} />
  }))
}
