import { getPreference, setPreference } from './client-preferences'

import { displayLanguage, displayLanguageKey, type Language } from '../shared/alpha-settings'
export type { Language } from '../shared/alpha-settings'

export function getLanguage(): Language {
  return displayLanguage(getPreference(displayLanguageKey))
}

export function setLanguage(language: Language) {
  return setPreference(displayLanguageKey, language)
}

export function t(zh: string, en: string) {
  return getLanguage() === 'en' ? en : zh
}
