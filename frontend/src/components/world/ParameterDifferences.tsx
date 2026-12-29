import { useTranslation } from 'react-i18next'
import { carbonId, toPpm } from '../../api/parameterRegistry'
import type { ParameterDifference } from './worldParameterWorkspace'

export function ParameterDifferences({ changes, blockingKeys }: {
  changes: readonly ParameterDifference[]
  blockingKeys?: readonly string[]
}) {
  const { t, i18n } = useTranslation('common')
  const format = new Intl.NumberFormat(i18n.resolvedLanguage, { maximumSignificantDigits: 10 })
  const value = (key: string, number: number | null) => number === null ? t('context.emptyParameter')
    : key === carbonId ? `${format.format(toPpm(number))} ppm` : format.format(number)
  return <ul className="divide-y divide-space-border rounded border border-space-border">
    {changes.map(({ key, label, before, after }) => {
      const blocking = blockingKeys?.includes(key)
      return <li key={key} className="flex flex-wrap items-baseline justify-between gap-x-2 px-2 py-1">
        <span className={blocking ? 'text-orange-400' : undefined}>{label}</span>
        <span className={blocking ? 'tabular-nums text-orange-400' : 'tabular-nums text-amber-200'}>
          {t('context.parameterDifference', { before: value(key, before), after: value(key, after) })}
        </span>
      </li>
    })}
  </ul>
}
