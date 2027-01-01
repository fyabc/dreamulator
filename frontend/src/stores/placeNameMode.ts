import { useTranslation } from 'react-i18next'
import { create } from 'zustand'
import type { NameMode } from '../api/placeNames'

const key = 'dreamulator-place-names'
type Preference = 'locale' | 'original'

function initialMode(): Preference {
  try {
    if (localStorage.getItem(key) === 'original') return 'original'
  } catch { /* Storage may be disabled. */ }
  return 'locale'
}

export const usePlaceNameSettings = create<{ mode: Preference; setMode: (value: string) => void }>(set => ({
  mode: initialMode(),
  setMode: mode => {
    if (mode !== 'original' && mode !== 'locale') return
    set({ mode })
    try { localStorage.setItem(key, mode) } catch { /* Keep the session preference. */ }
  },
}))

export function usePlaceNameMode(): NameMode {
  const { i18n } = useTranslation()
  const mode = usePlaceNameSettings(state => state.mode)
  if (mode === 'original') return mode
  const lang = i18n.resolvedLanguage ?? i18n.language
  if (lang?.startsWith('zh')) return 'zh'
  return lang?.startsWith('en') ? 'en' : 'original'
}
