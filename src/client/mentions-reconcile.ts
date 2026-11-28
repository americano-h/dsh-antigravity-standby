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

/**
 * Pure coexistence reconciler for `@` mentions:
 * - When Codex Standby's group is present, annotate Antigravity children in Codex's group
 *   with `name: 'Antigravity'` (gray suffix) and deduplicate without emitting a second
 *   "Other conversations" toggle.
 * - When Codex Standby is absent/disabled, group direct children first (with gray backend
 *   suffixes) and move non-child sessions from `reference` into `otherSource`.
 */
export function reconcileMentionGroups<Row extends MentionCandidateRow>(
  menu: MentionSnapshot<Row>,
  params: {
    antigravityIds: ReadonlySet<string>
    allChildIds: ReadonlySet<string>
    subagentsSectionTitle: string
  },
): { nextGroups: MentionSnapshot<Row>['groups']; nextHighlight: MentionSnapshot<Row>['highlight']; others?: readonly Row[] } | null {
  if (!menu.open || menu.hit?.trigger !== '@') return null

  const codexGroup = menu.groups.find(g => g.source === codexSource)
  if (codexGroup) {
    let changed = false
    const seenIds = new Set(codexGroup.items.map(item => item.value).filter((v): v is string => typeof v === 'string'))
    const nextGroups = menu.groups.map(group => {
      if (group === codexGroup) {
        const items = group.items.map(item => {
          if (item.value && params.antigravityIds.has(item.value) && item.name !== 'Antigravity') {
            changed = true
            return { ...item, name: 'Antigravity' } as Row
          }
          return item
        })
        return { ...group, items }
      }
      if (group.source === currentSource) {
        const filtered = group.items.filter(item => !item.value || !seenIds.has(item.value))
        if (filtered.length !== group.items.length) {
          changed = true
          return { ...group, items: filtered }
        }
      }
      return group
    })
    return changed ? { nextGroups, nextHighlight: menu.highlight } : null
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
