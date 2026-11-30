import { readLanguage } from '../machine/settings'
import type { Language } from '../machine/types'
import replyEn from '../../prompts/reply-language.en.md'
import replyZh from '../../prompts/reply-language.zh.md'

export const LANGUAGE_ENV = 'AI4KANBAN_LANGUAGE'

export const SYSTEM_LANGUAGE_ZH = replyZh.trim()
export const SYSTEM_LANGUAGE_EN = replyEn.trim()

export const isSystemLanguage = (text: string): boolean => text === SYSTEM_LANGUAGE_ZH || text === SYSTEM_LANGUAGE_EN
export const languageCode = (value: unknown): Language | null => value === 'zh' || value === 'en' ? value : null

export function runLanguage(): Language | null {
  if (process.env[LANGUAGE_ENV] !== undefined) return languageCode(process.env[LANGUAGE_ENV])
  return readLanguage()
}

export const translating = (): boolean => runLanguage() === 'zh'
export const systemLanguage = (language: Language | null): string => language === 'zh' ? SYSTEM_LANGUAGE_ZH : language === 'en' ? SYSTEM_LANGUAGE_EN : ''

export function cloudLanguage(input: { language?: Language | null; test?: boolean }): Language | null {
  return input.test ? null : languageCode(input.language)
}
