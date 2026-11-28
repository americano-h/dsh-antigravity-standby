import { useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import en from '../../locale/en.json'
import zh from '../../locale/zh.json'
import ja from '../../locale/ja.json'
import es from '../../locale/es.json'
import fr from '../../locale/fr.json'
import de from '../../locale/de.json'
import ru from '../../locale/ru.json'
import pt from '../../locale/pt.json'

export type MessageKey = keyof typeof en.ui
export type Translate = (key: MessageKey, values?: Record<string, unknown>) => string

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { 'antigravity-standby': MessageKey }
}

export function registerStandbyLocale(ctx: Context) {
  const locale = ctx.locale
  ctx.effect(() => locale.register('antigravity-standby', {
    en: en.ui, zh: zh.ui, ja: ja.ui, es: es.ui, fr: fr.ui, de: de.ui, ru: ru.ui, pt: pt.ui,
  }))
  const subscribe = (listener: () => void) => locale.subscribe(listener)
  const active = () => locale.getSnapshot().active
  return {
    t: locale.bind('antigravity-standby'),
    useLanguage: () => useSyncExternalStore(subscribe, active, active),
  }
}
