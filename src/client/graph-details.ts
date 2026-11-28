// Better Sidebar 0.33 renders a native transcript button, a menu and an
// optional diagnostics button. Keep the native controls while isolating
// Antigravity detail icons from sibling standby plugins.
const footer = '[class$="_popFoot"]'
const more = '[class$="_jumpMore"]'
const menu = '[role="menu"]'
const detail = '[role="dialog"] [class$="_popCard"]'
const standbyNode = '[data-graph-node^="a97164a7-a971-8"]'
const detailAttr = 'data-antigravity-standby-graph-detail'

export function decorateGraphDetails(logo: string) {
  const style = document.createElement('style')
  style.textContent = `
    ${detail} ${footer}:has(> ${more}) { align-items: center; flex-wrap: wrap; gap: 6px; }
    ${detail} ${footer} > button:first-child { flex: 1 0 max-content; white-space: nowrap; }
    ${detail} ${footer} > ${more} {
      position: relative; display: inline-flex; flex: 0 0 28px; width: 28px;
    }
    ${detail} ${more} > button,
    ${detail} ${footer} > button[class*="_popActionIcon"] {
      box-sizing: border-box; width: 28px; flex: 0 0 28px;
      padding-inline: 0; align-items: center; justify-content: center;
    }
    ${detail} ${more} > ${menu} {
      position: absolute; inset: auto 0 calc(100% + 6px) auto; z-index: 4;
      box-sizing: border-box; display: flex; flex-direction: column;
      width: max-content; min-width: 152px; padding: 4px;
      background: var(--dsw-alias-bg-layer-1);
      border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px;
      box-shadow: var(--dsw-shadow-lv3);
    }
    ${detail} ${more} [role="menuitem"] {
      box-sizing: border-box; width: 100%; white-space: nowrap; justify-content: flex-start;
    }
    body[${detailAttr}] ${detail}:has(${more}) [class$="_popGlyph"] {
      display: inline-flex; width: 14px; height: 14px; flex: none;
      background: center / contain no-repeat url(${JSON.stringify(logo)});
    }
    body[${detailAttr}] ${detail}:has(${more}) [class$="_popGlyph"] > svg { visibility: hidden; }
  `
  document.head.append(style)

  function click(event: MouseEvent) {
    if (!(event.target instanceof Element)) return
    const card = event.target.closest('[data-graph-node]')
    if (card || !event.target.closest(detail)) {
      document.body.toggleAttribute(detailAttr, !!card?.matches(standbyNode))
    }
    if (event.defaultPrevented) return
    const item = event.target.closest('button[role="menuitem"]')
    const dropdown = item?.parentElement
    const group = dropdown?.parentElement
    if (!item || !dropdown?.matches(menu) || !group?.matches(more) || !group.parentElement?.matches(footer) || !group.closest(detail)) return

    const mainLabel = group.querySelector(':scope > button[aria-haspopup="menu"]')?.getAttribute('aria-label')
    const items = Array.from(dropdown.querySelectorAll(':scope > button[role="menuitem"]'))
    const main = items.find(option => option.textContent?.trim() === mainLabel)
    const transcript = group.previousElementSibling
    if (items.length !== 2 || !main || item === main || !(transcript instanceof HTMLButtonElement) || transcript.disabled) return
    event.preventDefault()
    event.stopPropagation()
    transcript.click()
  }
  document.addEventListener('click', click, true)
  return () => {
    document.removeEventListener('click', click, true)
    document.body.removeAttribute(detailAttr)
    style.remove()
  }
}
