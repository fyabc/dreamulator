import { useTranslation } from 'react-i18next'
import type { ParameterDifference } from './worldParameterWorkspace'

export function ParameterDifferences({ changes }: { changes: readonly ParameterDifference[] }) {
  const { t, i18n } = useTranslation('common')
  const format = new Intl.NumberFormat(i18n.resolvedLanguage, { maximumSignificantDigits: 10 })
  const value = (number: number | null) => number === null ? t('context.emptyParameter') : format.format(number)
  return <ul className="divide-y divide-space-border rounded border border-space-border">
    {changes.map(({ key, label, before, after }) => <li key={key}
      className="flex flex-wrap items-baseline justify-between gap-x-2 px-2 py-1">
      <span>{label}</span>
      <span className="tabular-nums text-amber-200">
        {t('context.parameterDifference', { before: value(before), after: value(after) })}
      </span>
    </li>)}
  </ul>
}
