import { useTranslation } from 'react-i18next'
import type { OurEpsDemo } from './useOurEpsDemo'
import { maximumStartK, minimumStartK, validStartTemperature } from '../eps/mapInitialization'
import { seawaterFreezingTemperatureK } from '../eps/seaIce'
import { minimumYears } from '../eps/stockMapBalance'
import { validRunPlan } from '../eps/runControl'

const control = 'atlas-workspace-control h-8 min-w-0 rounded border border-space-border bg-space-surface px-2 text-gray-100 focus:border-neon-cyan aria-invalid:border-orange-400'
const row = 'grid grid-cols-[auto_minmax(0,1fr)] items-center gap-2'

export function EpsRunControls({ trial }: { trial: OurEpsDemo }) {
  const { t } = useTranslation('playground')
  const { options, plan, setPlan, earliest, automaticPause, runLocked, initialization } = trial
  const { initial, setInitial } = options
  const editable = !runLocked || trial.status === 'paused'
  const custom = typeof initial === 'object' ? initial : null
  const valid = validRunPlan(plan, earliest)
  const temperature = (value: number) => t('epsPreview.control.temperature', {
    kelvin: Number(value.toFixed(2)), celsius: Number((value - 273.15).toFixed(2)),
  })
  return <div className="space-y-2 border-y border-space-border py-2" data-testid="eps-controls">
    {!runLocked ? <>
      <label className={row}>
        <span>{t('epsPreview.control.start')}</span>
        <select className={control} value={typeof initial === 'string' ? initial : 'custom'}
          onChange={event => {
            const value = event.target.value
            if (value === 'custom') setInitial({ strategy: 'custom', temperatureK: 288 })
            else if (value === 'follow' || value === 'fast' || value === 'fixed288') setInitial(value)
          }}>
          <option value="follow">{t('epsPreview.control.follow', { value: t(`common:settings.gcmInitialization.${options.pref}`) })}</option>
          <option value="fast">{t('common:settings.gcmInitialization.fast')}</option>
          <option value="fixed288">{t('common:settings.gcmInitialization.fixed288')}</option>
          <option value="custom">{t('epsPreview.control.custom')}</option>
        </select>
      </label>
      {custom && <div className="space-y-1.5">
        <label className={row}>
          <span>{t('epsPreview.control.kelvin')}</span>
          <input type="number" className={control + ' text-right'} min={minimumStartK} max={maximumStartK} step="any"
            value={Number.isFinite(custom.temperatureK) ? custom.temperatureK : ''}
            aria-invalid={!validStartTemperature(custom.temperatureK)}
            onChange={event => setInitial({ strategy: 'custom', temperatureK: event.target.valueAsNumber })} />
        </label>
        <div className="flex flex-wrap items-center gap-1">
          {([260, 300] as const).map(k => <button key={k} type="button" className="atlas-tool-button atlas-lab-button"
            onClick={() => setInitial({ strategy: 'custom', temperatureK: k })}>
            {t(k === 260 ? 'epsPreview.control.cold' : 'epsPreview.control.warm', { k })}
          </button>)}
          {validStartTemperature(custom.temperatureK) && <span className="ml-auto text-neon-cyan">
            {Number((custom.temperatureK - 273.15).toFixed(2))} °C
          </span>}
        </div>
        {!validStartTemperature(custom.temperatureK)
          ? <p role="alert" className="text-orange-300">{t('epsPreview.control.range', { min: minimumStartK, max: maximumStartK })}</p>
          : <p className="text-space-muted">{t('epsPreview.control.seed')}</p>}
        {custom.temperatureK < seawaterFreezingTemperatureK && <p className="text-sky-200">
          {t('epsPreview.control.sea', { k: seawaterFreezingTemperatureK })}
        </p>}
      </div>}
    </> : initialization && <div className="flex flex-wrap justify-between gap-1 text-gray-300">
      <span>{t('epsPreview.control.actual')}</span><span>{temperature(initialization.temperatureK)}</span>
    </div>}
    {automaticPause && <p role="status" className={automaticPause.reason === 'limit' ? 'text-orange-300' : 'text-neon-cyan'}>
      {t(`epsPreview.control.paused.${automaticPause.reason}`, { year: automaticPause.year })}
    </p>}
    {editable ? <>
      <label className={row}>
        <span>{t('epsPreview.control.stop')}</span>
        <select className={control} value={plan.mode} onChange={event => {
          const mode = event.target.value
          if (mode === 'continuous') setPlan({ mode })
          if (mode === 'year' || mode === 'balance') setPlan({ mode, untilYear: mode === 'year' ? earliest : Math.max(50, earliest) })
        }}>
          {(['continuous', 'year', 'balance'] as const).map(mode =>
            <option key={mode} value={mode}>{t(`epsPreview.control.mode.${mode}`)}</option>)}
        </select>
      </label>
      {plan.mode !== 'continuous' && <>
        <label className={row}>
          <span>{t(plan.mode === 'year' ? 'epsPreview.control.until' : 'epsPreview.control.cap')}</span>
          <input type="number" className={control + ' text-right'} min={earliest} step="1" aria-invalid={!valid}
            value={Number.isFinite(plan.untilYear) ? plan.untilYear : ''}
            onChange={event => setPlan({ ...plan, untilYear: event.target.valueAsNumber })} />
        </label>
        {!valid && <p role="alert" className="text-orange-300">{t('epsPreview.control.yearRange', { year: earliest })}</p>}
        {plan.mode === 'balance' && <p className="text-space-muted">{t('epsPreview.control.balanceHelp', { count: minimumYears })}</p>}
      </>}
    </> : <p className="text-gray-300">
      {plan.mode === 'continuous' ? t('epsPreview.control.mode.continuous')
        : t(`epsPreview.control.running.${plan.mode}`, { year: plan.untilYear })}
    </p>}
  </div>
}
