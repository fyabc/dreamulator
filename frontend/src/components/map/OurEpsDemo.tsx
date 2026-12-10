import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { stockSpectralGrids } from '../../eps/stockSpectralGrid'
import type { OurEpsDemo } from '../../playground/useOurEpsDemo'
import { FieldValue } from './MapInspectorFields'

export function EpsTrialControls({ trial, inputReady, inputBlocker, co2AssumedZero, settings, onRun, onRestore }: {
  trial: OurEpsDemo; inputReady: boolean; inputBlocker?: string | null; co2AssumedZero?: true
  settings: (disabled: boolean) => ReactNode; onRun: () => void; onRestore: () => void
}) {
  const { t, i18n } = useTranslation('playground')
  const running = ['loading', 'running', 'pausing', 'paused'].includes(trial.status)
  const saving = trial.checkpointStatus === 'saving'
  const canSave = trial.status === 'running' || trial.status === 'paused'
  const number = (value: number, digits = 1) => value.toLocaleString(i18n.language, { maximumFractionDigits: digits })
  return <div className="space-y-3">
    <p className="text-xs leading-relaxed text-gray-300">{t('epsPreview.world.description')}</p>
    {inputReady && !inputBlocker && co2AssumedZero && <p className="text-xs text-amber-200">{t('ebm.model.eps.missingCo2')}</p>}
    {settings(running)}
    <label className="flex items-center justify-between gap-2 text-xs text-gray-300">
      <span>{t('epsPreview.world.resolution')}</span>
      <select value={trial.resolution} disabled={running}
        onChange={event => trial.setResolution(event.target.value === '42' ? 42 : 21)}
        className="rounded border border-space-border bg-space-surface px-2 py-1.5 text-xs text-gray-200 disabled:opacity-70">
        {Object.values(stockSpectralGrids).map(grid => <option key={grid.truncation} value={grid.truncation}>
          T{grid.truncation} · {grid.longitudes} × {grid.latitudes}
        </option>)}
      </select>
    </label>
    <div className="flex flex-wrap gap-2">
      {running
        ? <button type="button" className="atlas-tool-button min-h-9 text-xs"
            disabled={saving || trial.status === 'loading' || trial.status === 'pausing'}
            onClick={trial.status === 'paused' ? trial.resume : trial.pause}>
            {t(trial.status === 'paused' ? 'epsPreview.resume' : 'epsPreview.pause')}
          </button>
        : <button type="button" className="atlas-tool-button min-h-9 text-xs"
            disabled={!inputReady || Boolean(inputBlocker)} onClick={onRun}>
            {t(trial.status === 'idle' ? 'action.run' : 'action.recompute')}
          </button>}
      {running && <button type="button" className="atlas-tool-button min-h-9 text-xs" disabled={saving} onClick={trial.stop}>{t('epsPreview.stop')}</button>}
      {(canSave || saving) && <button type="button" className="atlas-tool-button min-h-9 text-xs"
        disabled={saving} onClick={() => { void trial.save() }} title={t('epsPreview.checkpoint.help')}>
        {t(saving ? 'epsPreview.checkpoint.saving' : trial.status === 'running' ? 'epsPreview.checkpoint.pauseAndSave' : 'epsPreview.checkpoint.save')}
      </button>}
      {!running && trial.savedCheckpoint && <button type="button" className="atlas-tool-button min-h-9 text-xs"
        disabled={!inputReady} onClick={onRestore}>{t('epsPreview.checkpoint.restore')}</button>}
    </div>
    {trial.savedCheckpoint && <p className="text-xs text-gray-300" title={t('epsPreview.checkpoint.help')}>
      {t('epsPreview.checkpoint.available', { resolution: trial.savedCheckpoint.resolution, step: number(trial.savedCheckpoint.step, 0) })}
    </p>}
    {trial.checkpointStatus && trial.checkpointStatus !== 'saving' &&
      <p role={trial.checkpointStatus === 'saved' ? 'status' : 'alert'} className="text-xs text-gray-300">
        {t(`epsPreview.checkpoint.${trial.checkpointStatus}`)}
      </p>}
    {(!inputReady || inputBlocker) && !running && <p role="status" className="text-xs text-gray-300">
      {t(inputBlocker ? `ebm.error.${inputBlocker}` : 'epsPreview.world.inputUnavailable')}
    </p>}
    {trial.status !== 'idle' && <p role="status" className="text-sm text-gray-100">
      {t(trial.status === 'loading' ? 'epsPreview.world.loading' : `epsPreview.status.${trial.status}`)}
    </p>}
    {trial.error && <details className="text-xs text-gray-300">
      <summary>{t('epsPreview.details')}</summary><p className="mt-1 break-words" role="alert">{trial.error}</p>
    </details>}
    {trial.forcing && <details className="space-y-1 text-xs text-gray-300">
      <summary>{t('epsPreview.world.forcing')}</summary>
      <p data-testid="eps-forcing">{t('epsPreview.world.orbit', {
        flux: number(trial.forcing.stellarFluxWPerM2),
        orbit: number(trial.forcing.orbitalPeriodDays, 4),
        rotation: number(trial.forcing.rotationPeriodDays, 4),
        tilt: number(trial.forcing.obliquityDeg, 2),
        eccentricity: number(trial.forcing.eccentricity, 5),
      })}</p>
      <p>{t('epsPreview.world.atmosphere', {
        pressure: number(trial.forcing.seaLevelPressurePa / 100),
        co2: number(trial.forcing.co2MoleFraction * 1e6),
      })}</p>
    </details>}
    {trial.surface && <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 gap-y-2 border-t border-space-border pt-3 text-xs tabular-nums text-gray-200">
      {trial.grid && <><dt>{t('epsPreview.world.runGrid')}</dt>
        <dd data-testid="eps-grid" className="text-right">{trial.grid.longitudeCount} × {trial.grid.latitudeCentersDeg.length}</dd></>}
      <dt>{t('epsPreview.world.landCells')}</dt><dd data-testid="eps-land-cells" className="text-right">{number(trial.surface.landCells)}</dd>
      <dt>{t('epsPreview.world.peak')}</dt><dd data-testid="eps-peak" className="text-right">{number(trial.surface.peakM)} m</dd>
      <dt>{t('epsPreview.stepRate')}</dt><dd className="text-right">{trial.rates ? number(trial.rates.stepsPerSecond) : '—'}</dd>
      <dt title={t('epsPreview.frameRateHelp')}>{t('epsPreview.frameRate')}</dt><dd className="text-right">{trial.rates ? number(trial.rates.framesPerSecond) : '—'}</dd>
      {trial.device && <><dt>WebGPU</dt><dd className="break-words text-right">{trial.device}</dd></>}
    </dl>}
  </div>
}

/** The default view follows the integrator. Choosing a month holds that completed window. */
export function EpsMapTimeControl({ trial, className }: { trial: OurEpsDemo; className: string }) {
  const { t } = useTranslation('playground')
  return <div role="group" aria-label={t('epsPreview.timeView')}
    className={`shrink-0 items-center gap-0.5 rounded border border-space-border bg-space-bg p-0.5 ${className}`}>
    <button type="button" aria-pressed={!trial.selectedMonth} onClick={() => trial.selectMonth(null)}
      className={`min-h-9 rounded px-2.5 text-xs focus-visible:outline focus-visible:outline-neon-cyan lg:text-sm ${
        trial.selectedMonth ? 'text-gray-300 hover:bg-space-surface' : 'bg-space-surface font-semibold text-gray-100 ring-1 ring-inset ring-neon-cyan/30'}`}>
      {t('epsPreview.current')}
    </button>
    <select aria-label={t('epsPreview.monthly')} disabled={trial.months.length === 0}
      value={trial.selectedMonth?.frame.step ?? ''}
      title={trial.months.length === 0 ? t('epsPreview.firstMonth') : t('epsPreview.monthly')}
      onChange={event => trial.selectMonth(trial.months.find(month => month.frame.step === Number(event.target.value)) ?? null)}
      className={`min-h-9 max-w-36 rounded bg-space-bg px-2 text-xs text-gray-200 focus-visible:outline focus-visible:outline-neon-cyan disabled:opacity-40 lg:text-sm ${
        trial.selectedMonth ? 'ring-1 ring-inset ring-neon-cyan/30' : ''}`}>
      <option value="" disabled>{t('epsPreview.monthly')}</option>
      {trial.months.map(({ frame }) => (
        <option key={frame.step} value={frame.step}>{t('epsPreview.modelMonth', { ...frame.modelDate })}</option>
      ))}
    </select>
  </div>
}

export function EpsMapReadings({ trial, point }: { trial: OurEpsDemo; point: { lat: number; lon: number } | null }) {
  const { t, i18n } = useTranslation('playground')
  const format = (value: number, digits = 2) => value.toLocaleString(i18n.language, { maximumFractionDigits: digits })
  const view = trial.displayed
  const frame = view?.frame
  const date = frame?.modelDate
  const monthly = frame?.kind === 'monthly'
  const sample = point && view ? view.live.sample(point.lat, point.lon, view.frame) : null
  return <div className="space-y-2 border-b border-space-border pb-3 text-xs text-gray-200">
    <EpsMapTimeControl trial={trial} className="flex lg:hidden" />
    <h2 className="font-semibold">{t(monthly ? 'epsPreview.monthly' : 'epsPreview.current')} · EPS</h2>
    <dl className="space-y-1.5 tabular-nums">
      <div><dt className="text-gray-400">{t('epsPreview.time')}</dt>
        <dd>{date ? monthly ? t('epsPreview.modelMonth', { ...date })
          : t('epsPreview.modelTime', { ...date, hour: String(date.hour).padStart(2, '0'),
          minute: String(date.minute).padStart(2, '0') }) : '—'}</dd></div>
      <div className="flex justify-between gap-2">
        <dt>{t(monthly ? 'epsPreview.sampleSteps' : 'epsPreview.step')}</dt>
        <dd data-testid="eps-step">{frame ? format(monthly ? frame.step - frame.fromStep : frame.step, 0) : '—'}</dd>
      </div>
      {sample && <>
        <FieldValue label={t('epsPreview.temperatureShort')}
          hint={t(monthly ? 'epsPreview.world.monthTemperature' : 'epsPreview.world.temperature')}>
          {format(sample.temperatureC)} °C
        </FieldValue>
        <FieldValue label={t('epsPreview.eastWindShort')} hint={t('epsPreview.eastWind')}>
          {format(sample.windEastMs)} m/s
        </FieldValue>
        <FieldValue label={t('epsPreview.northWindShort')} hint={t('epsPreview.northWind')}>
          {format(sample.windNorthMs)} m/s
        </FieldValue>
      </>}
    </dl>
  </div>
}
