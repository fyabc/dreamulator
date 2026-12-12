import { useId, useRef, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { stockSpectralGrids } from '../../eps/stockSpectralGrid'
import type { OurEpsDemo } from '../../playground/useOurEpsDemo'
import { FieldValue } from './MapInspectorFields'
import { LabStartButton } from '../../playground/LabStartButton'
import { LabRunSection } from '../../playground/LabRunSection'
import { LabClimateMeans, LabReadoutRow } from '../../playground/LabReadout'
import AtlasIcon from '../AtlasIcon'
import { epsTemperatureField, epsWindSpeedAt } from '../../playground/epsLiveClimate'

export function EpsRunBar({ trial, inputReady, inputBlocker, viewing, onRun, onUpload, onShow, onClear, settings }: {
  trial: OurEpsDemo
  inputReady: boolean
  inputBlocker: string | null
  viewing: boolean
  onRun: () => void
  onUpload: (file: File) => Promise<void>
  onShow: () => void
  onClear: () => void
  settings: ReactNode
}) {
  const { t, i18n } = useTranslation('playground')
  const checkpointFile = useRef<HTMLInputElement>(null)
  const downloads = useRef<HTMLDetailsElement>(null)
  const running = trial.runLocked
  const number = (value: number, digits = 1) => value.toLocaleString(i18n.language, { maximumFractionDigits: digits })
  const frame = trial.result?.frame
  const date = frame?.modelDate
  const button = 'atlas-tool-button atlas-lab-button'
  const resume = trial.status === 'paused'
  const canShow = !viewing && Boolean(trial.result)
  const canExport = (trial.status === 'running' || resume) && trial.archiveYear !== null
  const canClear = trial.active || trial.checkpointInfo || trial.checkpointError === 'clearError'
  const exporting = trial.exportStatus === 'exporting'
  return <section aria-label={t('epsPreview.runBar.title')} className="space-y-2.5 text-xs">
    <LabRunSection>
      <div className="flex flex-wrap items-center gap-1.5">
        <LabStartButton label={running ? t(resume ? 'epsPreview.resume' : 'epsPreview.pause') : undefined}
          disabled={running ? trial.status === 'loading' || trial.status === 'pausing'
            : !inputReady || Boolean(inputBlocker) || trial.checkpointPending || trial.uploading || trial.clearing}
          onClick={running ? resume ? trial.resume : trial.pause : onRun} />
        {!trial.clearing && (trial.checkpointInfo || canExport) ? <details ref={downloads} className="relative"
          onKeyDown={event => {
            if (event.key !== 'Escape' || !event.currentTarget.open) return
            event.preventDefault()
            event.stopPropagation()
            event.currentTarget.open = false
            event.currentTarget.querySelector('summary')?.focus()
          }}>
          <summary className={`${button} cursor-pointer list-none`}>
            {t(exporting ? 'epsPreview.runBar.exportingClimate' : 'epsPreview.runBar.download')}
            <AtlasIcon name="chevronDown" className="size-3" />
          </summary>
          <div className="absolute left-0 top-full z-10 mt-1 grid w-max max-w-56 gap-1 rounded border border-space-border bg-space-panel p-1 shadow-lg">
            <button type="button" className={button} disabled={!trial.checkpointInfo}
              onClick={() => {
                if (downloads.current) downloads.current.open = false
                void trial.downloadCheckpoint()
              }}>{t('epsPreview.checkpoint.download')}</button>
            <button type="button" className={button} disabled={!canExport || exporting}
              title={canExport ? t('epsPreview.runBar.exportClimateYear', { year: trial.archiveYear }) : t('epsPreview.runBar.exportClimateUnavailable')}
              onClick={() => {
                if (downloads.current) downloads.current.open = false
                void trial.exportClimate()
              }}>{t('epsPreview.runBar.exportClimate')}</button>
          </div>
        </details> : <button type="button" className={button} disabled
          title={t('epsPreview.runBar.exportClimateUnavailable')}>{t('epsPreview.runBar.download')}</button>}
        <button type="button" className={button} disabled={running || !trial.uploadReady || trial.checkpointPending || trial.uploading || trial.clearing}
          onClick={() => checkpointFile.current?.click()} title={t('epsPreview.checkpoint.uploadHelp')}>
          {t(trial.uploading ? 'epsPreview.checkpoint.uploading' : 'epsPreview.checkpoint.upload')}
        </button>
        <input ref={checkpointFile} type="file" accept=".ckpt" hidden onChange={event => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (file) void onUpload(file)
        }} />
        {running && <button type="button" className={button} onClick={trial.stop}>{t('epsPreview.stop')}</button>}
        <button type="button" className={button} disabled={!canClear || trial.clearing} onClick={onClear}
          title={t('epsPreview.runBar.clearHelp')}>{t(trial.clearing ? 'epsPreview.runBar.clearing' : 'epsPreview.runBar.clear')}</button>
        {canShow && <button type="button" className={button} onClick={onShow}>{t('epsPreview.runBar.show')}</button>}
      </div>
      <dl className="space-y-1">
        <LabReadoutRow label={t('workspace.runStatus')} status>{t('epsPreview.status.' + trial.status)}</LabReadoutRow>
        {trial.device && <LabReadoutRow label="GPU" title={t('epsPreview.runBar.location')} testId="eps-gpu">{trial.device}</LabReadoutRow>}
        {date && <LabReadoutRow label={t('epsPreview.time')} testId="eps-run-date">{t('epsPreview.modelTime', {
          ...date, hour: String(date.hour).padStart(2, '0'), minute: String(date.minute).padStart(2, '0'),
        })}</LabReadoutRow>}
        {trial.rates && <LabReadoutRow label={t('epsPreview.runBar.speed')}>
          {number(trial.rates.stepsPerSecond)} {t('epsPreview.runBar.stepsPerSecond')}
          {' · '}{number(trial.rates.framesPerSecond)} {t('epsPreview.runBar.framesPerSecond')}
        </LabReadoutRow>}
        {trial.balance && <LabReadoutRow label={t('epsPreview.balance.label')} title={t('epsPreview.balance.help')} testId="eps-balance">
          {trial.balance.status === 'collecting' ? t('epsPreview.balance.collecting', { count: trial.balance.yearsNeeded })
            : trial.balance.status === 'unavailable' ? t('epsPreview.balance.unavailable')
              : t('epsPreview.balance.' + trial.balance.status, { drift: number(trial.balance.driftWPerM2PerYear * 1000, 2) })}
        </LabReadoutRow>}
        {!trial.clearing && (trial.active || trial.checkpointInfo) && <LabReadoutRow label={t('epsPreview.checkpoint.latest')}
          title={t('epsPreview.checkpoint.help')} testId="eps-last-checkpoint">
          {trial.checkpointInfo?.year != null ? t('epsPreview.checkpoint.savedYear', { year: trial.checkpointInfo.year })
            : trial.checkpointInfo ? t('epsPreview.checkpoint.savedStep', { step: number(trial.checkpointInfo.step, 0) })
              : t('epsPreview.checkpoint.firstYear')}
        </LabReadoutRow>}
      </dl>
      {trial.error && <p className="break-words text-red-200" role="alert">{trial.error}</p>}
      {trial.initialization?.fallback === 'zeroCo2' &&
        <p className="text-amber-200" role="status">{t('epsPreview.initialization.zeroCo2')}</p>}
      {trial.period !== 'current' && !trial.windSpeedAvailable &&
        <p className="text-gray-400">{t('epsPreview.windSpeedUnavailable')}</p>}
      {trial.exportStatus === 'failed' && <p role="alert" className="text-red-200">{t('epsPreview.runBar.exportFailed')}</p>}
      {trial.checkpointError &&
        <p role="alert" className="text-amber-200">
          {t(`epsPreview.checkpoint.${trial.checkpointError}`)}
        </p>}
      {!running && (!inputReady || inputBlocker) && <p role="status" className="text-amber-200">
        {t(inputBlocker ? `ebm.error.${inputBlocker}` : 'epsPreview.world.inputUnavailable')}
      </p>}
    </LabRunSection>
    {trial.result && <LabClimateMeans means={trial.displayed?.frame.globalMeans} period={trial.period === 'current' ? 'live' : trial.period} />}
    {trial.grid && trial.surface && <details className="group border-t border-space-border pt-1">
      <summary className="flex min-h-7 cursor-pointer list-none items-center gap-2 text-xs text-gray-300 hover:text-neon-cyan focus-visible:outline focus-visible:outline-neon-cyan">
        <AtlasIcon name="chevronDown" className="size-3.5 -rotate-90 group-open:rotate-0" />
        {t('epsPreview.runBar.details')}
      </summary>
      <dl className="space-y-1 pb-1">
        <LabReadoutRow label={t('epsPreview.world.runGrid')} testId="eps-grid">T{trial.runResolution} · {trial.grid.longitudeCount} × {trial.grid.latitudeCentersDeg.length}</LabReadoutRow>
        <LabReadoutRow label={t('epsPreview.world.landCells')} testId="eps-land-cells">{number(trial.surface.landCells, 0)}</LabReadoutRow>
        <LabReadoutRow label={t('epsPreview.world.peak')} testId="eps-peak">{number(trial.surface.peakM, 0)} m</LabReadoutRow>
        {trial.initialization && <LabReadoutRow label={t('common:settings.gcmInitialization.label')} testId="eps-initialization">
          {t(`common:settings.gcmInitialization.${trial.initialization.strategy}`)}
          {trial.initialization.strategy === 'fast' && ` · ${number(trial.initialization.temperatureK - 273.15)} °C`}
        </LabReadoutRow>}
        {frame && <LabReadoutRow label={t('epsPreview.step')}>{number(frame.step, 0)}</LabReadoutRow>}
      </dl>
    </details>}
    {settings}
  </section>
}

export function EpsResolutionPicker({ value, onChange }: {
  value: OurEpsDemo['resolution']; onChange: OurEpsDemo['setResolution']
}) {
  const { t } = useTranslation('playground')
  const name = useId()
  return <fieldset>
    <legend className="atlas-parameter-text mb-1 font-medium text-gray-300">{t('epsPreview.world.resolution')}</legend>
    <div className="grid grid-cols-2 gap-1 rounded border border-space-border bg-space-bg p-1">
      {Object.values(stockSpectralGrids).map(grid => <label key={grid.truncation} className="cursor-pointer">
        <input type="radio" name={name} value={grid.truncation} checked={value === grid.truncation}
          onChange={() => onChange(grid.truncation)} className="peer sr-only" />
        <span className="atlas-parameter-text flex min-h-7 flex-wrap items-center justify-center gap-x-1 rounded px-1 tabular-nums text-gray-300
          hover:bg-space-surface peer-checked:bg-space-surface peer-checked:text-gray-100
          peer-checked:ring-1 peer-checked:ring-inset peer-checked:ring-neon-cyan/50
          peer-focus-visible:outline peer-focus-visible:outline-neon-cyan peer-disabled:cursor-not-allowed peer-disabled:opacity-75 max-md:min-h-8">
          <span className="font-semibold">T{grid.truncation}</span>
          <span>{grid.longitudes} × {grid.latitudes}</span>
        </span>
      </label>)}
    </div>
  </fieldset>
}

const modelMonths = Array.from({ length: 12 }, (_, index) => index + 1)

/** Switch between the latest step and the running climate averages. */
export function EpsMapTimeControl({ trial, className }: { trial: OurEpsDemo; className: string }) {
  const { t } = useTranslation('playground')
  const showMonth = trial.period === 'monthly'
  const monthsAvailable = modelMonths.some(month => trial.monthlyMeans[month])
  const segment = 'min-h-9 rounded px-2 text-xs focus-visible:outline focus-visible:outline-neon-cyan lg:text-sm'
  const active = 'bg-space-surface font-semibold text-gray-100 ring-1 ring-inset ring-neon-cyan/30'
  const idle = 'text-gray-300 hover:bg-space-surface disabled:opacity-40 disabled:hover:bg-transparent'
  return <div role="group" aria-label={t('epsPreview.timeView')}
    className={`shrink-0 items-center gap-0.5 rounded border border-space-border bg-space-bg p-0.5 ${className}`}>
    <button type="button" aria-pressed={trial.period === 'current'} onClick={() => trial.selectPeriod('current')}
      className={`${segment} ${trial.period === 'current' ? active : idle}`}>
      {t('epsPreview.current')}
    </button>
    <select aria-label={t('epsPreview.monthly')} disabled={!monthsAvailable}
      value={showMonth ? trial.selection : ''}
      title={t(monthsAvailable ? 'epsPreview.monthly' : 'epsPreview.firstMonth')}
      onChange={event => trial.selectPeriod(Number(event.target.value))}
      className={`${segment} min-w-0 max-w-36 ${showMonth ? active : `bg-space-bg ${idle}`}`}>
      <option value="" hidden disabled>{t('epsPreview.monthly')}</option>
      {modelMonths.map(month => (
        <option key={month} value={month} disabled={!trial.monthlyMeans[month]}>{t('epsPreview.calendarMonth', { month })}</option>
      ))}
    </select>
    <button type="button" aria-pressed={trial.period === 'annual'} disabled={!trial.annualMean}
      title={t(trial.annualMean ? 'epsPreview.annual' : 'epsPreview.firstAnnualMean')}
      onClick={() => trial.selectPeriod('annual')} className={`${segment} ${trial.period === 'annual' ? active : idle}`}>
      {t('epsPreview.annual')}
    </button>
  </div>
}

/** Select the height of the temperature shown on the EPS map. */
export function EpsTemperatureControls({ trial }: { trial: OurEpsDemo }) {
  const { t } = useTranslation('playground')
  const frame = trial.displayed?.frame
  return <div role="group" aria-label={t('epsPreview.world.temperatureField')}
    className="mt-1 flex flex-wrap items-center gap-0.5 rounded border border-space-border bg-space-bg p-0.5">
    {(['air2m', 'surface', 'lowest'] as const).map(kind => {
      const available = frame && epsTemperatureField(frame, kind)
      return <button key={kind} type="button" aria-pressed={trial.temperatureKind === kind} disabled={!available}
        title={available ? t(`epsPreview.world.temperatureFields.${kind}`) : t('epsPreview.world.temperatureUnavailable')}
        onClick={() => trial.setTemperatureKind(kind)}
        className="rounded px-1.5 py-1 text-[11px] text-gray-300 hover:bg-space-surface focus-visible:outline focus-visible:outline-neon-cyan aria-pressed:bg-space-surface aria-pressed:text-neon-cyan disabled:opacity-40">
        {t(`epsPreview.world.temperatureFieldsShort.${kind}`)}
      </button>
    })}
  </div>
}

export function EpsMapReadings({ trial, point, sampleTemperature, koppenYear }: { trial: OurEpsDemo;
  point: { lat: number; lon: number } | null; sampleTemperature: (lat: number, lon: number) => number | null; koppenYear?: number }) {
  const { t, i18n } = useTranslation('playground')
  const format = (value: number, digits = 2) => value.toLocaleString(i18n.language, { maximumFractionDigits: digits })
  const view = trial.displayed
  const frame = view?.frame
  const date = frame?.kind === 'instantaneous' ? frame.modelDate : undefined
  const mean = frame?.kind === 'mean' ? frame : undefined
  const surfaceClimate = mean?.surfaceClimate
  const sample = point && view ? view.live.sample(point.lat, point.lon, view.frame) : null
  const speed = sample && frame ? epsWindSpeedAt(frame, sample.index) : undefined
  const temperature = point ? sampleTemperature(point.lat, point.lon) : null
  if (trial.layers.layers.koppen > 0) return <p role="status" className="border-b border-space-border pb-3 text-xs text-gray-200">
    {koppenYear ? t('epsPreview.world.koppenYear', { year: koppenYear }) : t('epsPreview.world.koppenPreparing')}
  </p>
  return <div className="space-y-2 border-b border-space-border pb-3 text-xs text-gray-200">
    <EpsMapTimeControl trial={trial} className="flex lg:hidden" />
    <h2 className="font-semibold">{t(`epsPreview.${trial.period}`)} · EPS</h2>
    <dl className="space-y-1.5 tabular-nums">
      <div><dt className="text-gray-400">{t(mean ? 'epsPreview.samplePeriod' : 'epsPreview.time')}</dt>
        <dd>{mean ? t(mean.month === null ? 'epsPreview.annualSamples' : 'epsPreview.monthSamples',
          { month: mean.month, count: mean.periods })
          : date ? t('epsPreview.modelTime', { ...date, hour: String(date.hour).padStart(2, '0'),
            minute: String(date.minute).padStart(2, '0') }) : '—'}</dd></div>
      <div className="flex justify-between gap-2">
        <dt>{t(mean ? 'epsPreview.sampleSteps' : 'epsPreview.step')}</dt>
        <dd data-testid="eps-step">{frame ? format(mean?.sampleSteps ?? frame.step, 0) : '—'}</dd>
      </div>
      {sample && <>
        {speed !== undefined && <FieldValue label={t('help:layer.windSpeed.label')}
          hint={mean?.windSpeedPeriods != null && mean.windSpeedPeriods !== mean.periods
            ? t('epsPreview.windSpeedSamples', { count: mean.windSpeedPeriods })
            : t(`epsPreview.world.windSpeedLabels.${trial.period}`)}>
          {format(speed)} m/s
        </FieldValue>}
        {temperature !== null && <FieldValue label={t(`epsPreview.world.temperatureFields.${trial.temperatureKind}`)}>
          {format(temperature)} °C
        </FieldValue>}
        {surfaceClimate && <>
          <FieldValue label={t(trial.period === 'annual' ? 'epsPreview.world.annualPrecipitation' : 'epsPreview.world.monthPrecipitation')}
            hint={t(trial.period === 'annual' ? 'epsPreview.world.annualPrecipitationHelp' : 'epsPreview.world.monthPrecipitationHelp')}>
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
