/**
 * LanguageSwitcher — dropdown to switch the UI language.
 *
 * Persists the choice to localStorage and defaults to the browser language on
 * first load (see i18n/index.ts getInitialLanguage).
 */

import { useTranslation } from 'react-i18next'
import { LANGUAGE_STORAGE_KEY, SUPPORTED_LANGUAGES } from '../i18n'

export default function LanguageSwitcher() {
  const { t, i18n } = useTranslation('common')

  const handleChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const lng = e.target.value
    void i18n.changeLanguage(lng)
    try {
      localStorage.setItem(LANGUAGE_STORAGE_KEY, lng)
    } catch {
      // Ignore storage errors (private mode) — the in-memory switch still works.
    }
  }

  return (
    <select
      value={i18n.language}
      onChange={handleChange}
      aria-label={t('settings.general.title')}
      className="atlas-field w-full max-w-[55%]"
    >
      {SUPPORTED_LANGUAGES.map((l) => (
        <option key={l.code} value={l.code}>
          {l.label}
        </option>
      ))}
    </select>
  )
}
