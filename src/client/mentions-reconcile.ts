export const currentSource = 'Antigravity child conversations'
export const otherSource = 'Antigravity other conversations'
export const codexSource = 'Standby child conversations'

export interface MentionCandidateRow {
  name: string
  label?: string
  value?: string
  section?: string
  icon?: unknown
  drill?: boolean
}

export interface MentionSnapshot<Row extends MentionCandidateRow = MentionCandidateRow> {
  open: boolean
  hit?: { trigger?: string } | null
  groups: ReadonlyArray<{ source: string; status?: string; items: readonly Row[] }>
  highlight?: { source: string; index: number } | null
}

// A mention is serialized by the source that owns it. Keep Antigravity's
// rows in our group and let Codex own the shared Other conversations toggle.
export function reconcileMentionGroups<Row extends MentionCandidateRow>(
  menu: MentionSnapshot<Row>,
  params: {
    antigravityIds: ReadonlySet<string>
    allChildIds: ReadonlySet<string>
    subagentsSectionTitle: string
  },
): { nextGroups: MentionSnapshot<Row>['groups']; nextHighlight: MentionSnapshot<Row>['highlight']; others?: readonly Row[] } | null {
  if (!menu.open || menu.hit?.trigger !== '@') return null

  // Both delegation sources normally supply their own section heading.
  const codexEntry = menu.groups.find(g => g.source === 'Standby')
  const agyEntry = menu.groups.find(g => g.source === 'Antigravity Standby')
  if (codexEntry?.items.length && agyEntry?.items.some(item => item.section === 'Standby')) {
    const nextGroups = menu.groups.map(group => group === agyEntry
      ? { ...group, items: group.items.map(item => ({ ...item, section: undefined })) } : group)
    const nested = reconcileMentionGroups({ ...menu, groups: nextGroups }, params)
    return nested ?? { nextGroups, nextHighlight: menu.highlight }
  }

  const codexGroup = menu.groups.find(g => g.source === codexSource)
  const ownGroup = menu.groups.find(g => g.source === currentSource)
  if (codexGroup?.status === 'pending' || ownGroup?.status === 'pending') return null
  if (codexGroup?.items.some(row => row.value === 'expand') && ownGroup) {
    const keep = (row: Row) => !!row.value && params.antigravityIds.has(row.value)
    const own = ownGroup.items.filter(keep)
    const ids = new Set(own.map(row => row.value))
    const shared = codexGroup.items.filter(row => !ids.has(row.value))
      .map(row => own.length && row.section ? { ...row, section: undefined } : row)
    if (shared.length === codexGroup.items.length && shared.every((row, index) => row === codexGroup.items[index]) &&
        own.length === ownGroup.items.length) return null
    let nextHighlight = menu.highlight
    if (nextHighlight && [codexSource, currentSource].includes(nextHighlight.source)) {
      const original = nextHighlight.source === currentSource ? ownGroup : codexGroup
      const selected = original.items[nextHighlight.index]
      if (selected) {
        const source = ids.has(selected.value) ? currentSource : codexSource
        const next = source === currentSource ? own : shared
        const index = next.findIndex(row => row.value === selected.value)
        nextHighlight = index < 0 ? null : { source, index }
      }
    }
    const nextGroups = menu.groups.map(g => g === codexGroup ? { ...g, items: shared }
      : g === ownGroup ? { ...g, items: own } : g)
    return { nextGroups, nextHighlight }
  }

  if (!menu.groups.some(g => g.source === currentSource && g.items.some(row => row.value === 'expand'))) return null
  const refGroup = menu.groups.find(g => g.source === 'reference')
  if (!refGroup || refGroup.status !== 'ready') return null
  const native = refGroup.items.filter(row => row.icon === 'session')
  if (!native.length) return null

  const others = native.filter(row => row.section !== params.subagentsSectionTitle && ![...params.allChildIds].some(id => row.value?.includes(id)))
  const files = refGroup.items.filter(row => row.icon !== 'session')
  const nextGroups = menu.groups.map(g => g === refGroup ? { ...g, items: files } : g)
  const nextHighlight = menu.highlight?.source === 'reference' && menu.highlight.index >= files.length
    ? { source: currentSource, index: 0 } : menu.highlight
  return { nextGroups, nextHighlight, others }
}
