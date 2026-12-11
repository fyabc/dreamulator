import { useId, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { stockSpectralGrids } from '../../eps/stockSpectralGrid'
import type { OurEpsDemo } from '../../playground/useOurEpsDemo'
import { FieldValue } from './MapInspectorFields'
import { LabStartButton } from '../../playground/LabStartButton'
import { LabRunSection } from '../../playground/LabRunSection'

export function EpsRunBar({ trial, inputReady, inputBlocker, viewing, onRun, onRestore, onShow, onClear, settings }: {
  trial: OurEpsDemo
  inputReady: boolean
  inputBlocker: string | null
  viewing: boolean
  onRun: () => void
  onRestore: () => void
  onShow: () => void
  onClear: () => void
  settings: ReactNode
}) {
  const { t, i18n } = useTranslation('playground')
  const [detailsOpen, setDetailsOpen] = useState(false)
  const detailsId = useId()
  const running = ['loading', 'running', 'pausing', 'paused'].includes(trial.status)
  const saving = trial.checkpointStatus === 'saving'
  const canSave = trial.status === 'running' || trial.status === 'paused'
  const number = (value: number, digits = 1) => value.toLocaleString(i18n.language, { maximumFractionDigits: digits })
  const frame = trial.result?.frame
  const date = frame?.modelDate
  const button = 'atlas-tool-button min-h-9 text-xs'
  const resume = trial.status === 'paused'
  const canShow = !viewing && Boolean(trial.result)
  const canExport = Boolean(trial.archiveYear && (trial.status === 'running' || resume))
  return <section aria-label={t('epsPreview.runBar.title')} className="space-y-3 text-xs">
    <LabRunSection>
      <div className="flex flex-wrap items-center gap-1.5">
        <LabStartButton label={running ? t(resume ? 'epsPreview.resume' : 'epsPreview.pause') : undefined}
          disabled={running ? saving || trial.status === 'loading' || trial.status === 'pausing' : !inputReady || Boolean(inputBlocker)}
          onClick={running ? resume ? trial.resume : trial.pause : onRun} />
        <button type="button" className={button} disabled={!canSave || saving}
          onClick={() => { void trial.save() }} title={t('epsPreview.checkpoint.help')}>
          {t(saving ? 'epsPreview.checkpoint.saving' : trial.status === 'running' ? 'epsPreview.checkpoint.pauseAndSave' : 'epsPreview.checkpoint.save')}
        </button>
        <button type="button" className={button} disabled={running || !inputReady || !trial.savedCheckpoint}
          onClick={onRestore} title={trial.savedCheckpoint ? t('epsPreview.checkpoint.available', {
            resolution: trial.savedCheckpoint.resolution, step: number(trial.savedCheckpoint.step, 0),
          }) : undefined}>{t('epsPreview.checkpoint.restore')}</button>
        <button type="button" className={button} disabled={!trial.active || saving} onClick={() => {
          setDetailsOpen(false)
          onClear()
        }} title={t('epsPreview.runBar.clearHelp')}>{t('epsPreview.runBar.clear')}</button>
      </div>
      <dl className="space-y-1">
        <div className="flex items-baseline justify-between gap-3">
          <dt className="shrink-0 text-gray-400">{t('workspace.runStatus')}</dt>
          <dd role="status" className="text-right text-gray-100">{t('epsPreview.status.' + trial.status)}</dd>
        </div>
        {date && <div className="flex items-baseline justify-between gap-3">
          <dt className="shrink-0 text-gray-400">{t('epsPreview.time')}</dt>
          <dd className="text-right tabular-nums text-gray-100" data-testid="eps-run-date">{t('epsPreview.modelTime', {
            ...date, hour: String(date.hour).padStart(2, '0'), minute: String(date.minute).padStart(2, '0'),
          })}</dd>
        </div>}
        {trial.rates && <div className="flex items-baseline justify-between gap-3">
          <dt className="shrink-0 text-gray-400">{t('epsPreview.runBar.speed')}</dt>
          <dd className="text-right tabular-nums text-gray-100">
            {number(trial.rates.stepsPerSecond)} {t('epsPreview.runBar.stepsPerSecond')}
            {' · '}{number(trial.rates.framesPerSecond)} {t('epsPreview.runBar.framesPerSecond')}
          </dd>
        </div>}
      </dl>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="mr-auto text-gray-300">EPS T{trial.runResolution ?? trial.resolution}</span>
        {running && <button type="button" className={button} disabled={saving} onClick={trial.stop}>{t('epsPreview.stop')}</button>}
        {(trial.forcing || trial.error) && <button type="button" className={button} aria-expanded={detailsOpen}
          aria-controls={detailsId} onClick={() => setDetailsOpen(open => !open)}>{t('epsPreview.runBar.details')}</button>}
      </div>
      {(trial.forcing || trial.error) && <div id={detailsId} hidden={!detailsOpen}
        className="max-h-[24dvh] space-y-1 overflow-auto border border-space-border bg-space-bg p-2 text-gray-300">
        <p>{t('epsPreview.runBar.location')}</p>
        {trial.forcing && <>
          <p data-testid="eps-forcing">{t('epsPreview.world.orbit', {
            flux: number(trial.forcing.stellarFluxWPerM2), orbit: number(trial.forcing.orbitalPeriodDays, 4),
            rotation: number(trial.forcing.rotationPeriodDays, 4), tilt: number(trial.forcing.obliquityDeg, 2),
            eccentricity: number(trial.forcing.eccentricity, 5),
          })}</p>
          <p>{t('epsPreview.world.atmosphere', {
            pressure: number(trial.forcing.seaLevelPressurePa / 100), co2: number(trial.forcing.co2MoleFraction * 1e6),
          })}</p>
        </>}
        {trial.surface && <p>
          {trial.grid && <span data-testid="eps-grid">{trial.grid.longitudeCount} × {trial.grid.latitudeCentersDeg.length} · </span>}
          {t('epsPreview.world.landCells')}: <span data-testid="eps-land-cells">{number(trial.surface.landCells)}</span>
          {' · '}{t('epsPreview.world.peak')}: <span data-testid="eps-peak">{number(trial.surface.peakM)} m</span>
        </p>}
        {frame && <p className="tabular-nums">
          {t('epsPreview.step')}: {number(frame.step, 0)}
        </p>}
        {trial.device && <p className="break-words">{trial.device}</p>}
        {trial.error && <p className="break-words text-amber-200" role="alert">{trial.error}</p>}
      </div>}
      {trial.checkpointStatus && trial.checkpointStatus !== 'saving' &&
        <p role={trial.checkpointStatus === 'saved' ? 'status' : 'alert'} className="text-gray-300">
          {t(`epsPreview.checkpoint.${trial.checkpointStatus}`)}
        </p>}
      {!running && (!inputReady || inputBlocker) && <p role="status" className="text-amber-200">
        {t(inputBlocker ? `ebm.error.${inputBlocker}` : 'epsPreview.world.inputUnavailable')}
      </p>}
    </LabRunSection>
    {(canShow || canExport || trial.exportStatus === 'failed') && <section className="space-y-2 border-t border-space-border pt-2.5">
      <h3 className="font-semibold text-gray-100">{t('workspace.trialResults')}</h3>
      <div className="flex flex-wrap items-center gap-1.5">
        {canShow && <button type="button" className={button} onClick={onShow}>{t('epsPreview.runBar.show')}</button>}
        {canExport && <button type="button" className={button}
          disabled={trial.exportStatus === 'exporting'} onClick={() => { void trial.exportClimate() }}>
          {t('epsPreview.runBar.exportClimate', { year: trial.archiveYear })}
        </button>}
      </div>
      {trial.exportStatus === 'failed' && <p role="alert" className="text-red-200">{t('epsPreview.runBar.exportFailed')}</p>}
    </section>}
    {settings}
  </section>
}

export function EpsResolutionPicker({ value, onChange }: {
  value: OurEpsDemo['resolution']; onChange: OurEpsDemo['setResolution']
}) {
  const { t } = useTranslation('playground')
  return <label className="flex items-center justify-between gap-2 text-xs text-gray-300">
    <span>{t('epsPreview.world.resolution')}</span>
    <select value={value} onChange={event => onChange(event.target.value === '42' ? 42 : 21)}
      className="rounded border border-space-border bg-space-surface px-2 py-1.5 text-xs text-gray-200">
      {Object.values(stockSpectralGrids).map(grid => <option key={grid.truncation} value={grid.truncation}>
        T{grid.truncation} · {grid.longitudes} × {grid.latitudes}
      </option>)}
    </select>
  </label>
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
  const surfaceClimate = monthly ? frame.surfaceClimate : undefined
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
        <FieldValue label={t(surfaceClimate ? 'epsPreview.world.lowestLayerShort' : 'epsPreview.temperatureShort')}
          hint={t(monthly ? 'epsPreview.world.monthTemperature' : 'epsPreview.world.temperature')}>
          {format(sample.temperatureC)} °C
        </FieldValue>
        {surfaceClimate && <>
          <FieldValue label={t('epsPreview.world.monthSurfaceTemperature')} hint={t('epsPreview.world.monthSurfaceTemperatureHelp')}>
            {format(surfaceClimate.airTemperature2mK[sample.index] - 273.15)} °C
          </FieldValue>
          <FieldValue label={t('epsPreview.world.monthPrecipitation')} hint={t('epsPreview.world.monthPrecipitationHelp')}>
            {format(surfaceClimate.precipitationMm[sample.index])} mm
          </FieldValue>
        </>}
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
