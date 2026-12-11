import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { EpsGlobalMeans } from './epsLiveClimate'

export function LabReadoutRow({ label, children, status, title, testId }: {
  label: string; children: ReactNode; status?: true; title?: string; testId?: string
}) {
  return <div className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 text-xs">
    <dt className="text-gray-400" title={title}>{label}</dt>
    <dd className="break-words text-right tabular-nums text-gray-100" role={status ? 'status' : undefined} data-testid={testId}>{children}</dd>
  </div>
}

export function LabClimateMeans({ means, period, temperatureAt2m = true }: {
  means?: EpsGlobalMeans; period: 'live' | 'monthly' | 'annual'; temperatureAt2m?: boolean
}) {
  const { t, i18n } = useTranslation('playground')
  const format = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 1, minimumFractionDigits: 1 })
  return <section className="space-y-1.5 border-t border-space-border pt-2 text-xs">
    <h3 className="flex items-baseline justify-between gap-2 font-semibold text-gray-100">
      {t('workspace.globalMeans')}
      <span className="font-normal text-gray-400">{t(`workspace.meanPeriod.${period}`)}</span>
    </h3>
    <dl className="space-y-1">
      <LabReadoutRow label={t(temperatureAt2m ? 'workspace.meanTemperature2m' : 'workspace.meanTemperature')} testId="lab-global-temperature">
        {means ? `${format.format(means.airTemperature2mC)} °C` : '—'}
      </LabReadoutRow>
      <LabReadoutRow label={t('workspace.meanPrecipitation')} testId="lab-global-precipitation">
        {means ? t('workspace.precipitationRate', { value: format.format(means.precipitationMmPerDay) }) : '—'}
      </LabReadoutRow>
    </dl>
  </section>
}
