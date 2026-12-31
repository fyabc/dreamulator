import { EpsRunControls } from '../../playground/EpsRunControls'
import { useId, useMemo, useRef, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { defaultStockSpectralResolution, stockSpectralGrids } from '../../eps/stockSpectralGrid'
import { defaultStockMapTimestepMinutes, stockMapTimestepsMinutes, validStockMapTimestep } from '../../eps/stockMapCalendar'
import { secondsPerClimateDay } from '../../climate-core/climateInput'
import type { OurEpsDemo } from '../../playground/useOurEpsDemo'
import { ColdMonthsRow, FieldGroup, FieldValue, HottestColdestRow, KoppenField, TemperatureRow, WindDetail } from './MapInspectorFields'
import { describeUccYear } from '../../climate-core/uccDescriptors'
import { useExperimentalStore } from '../../stores/experimentalStore'
import { useMapDisplaySettings } from '../../stores/mapDisplaySettings'
import ClimateDescription from './ClimateDescription'
import { LabStartButton } from '../../playground/LabStartButton'
import { LabRunSection } from '../../playground/LabRunSection'
import { LabClimateMeans, LabReadoutRow } from '../../playground/LabReadout'
import { KoppenBasisControl } from './KoppenBasisControl'
import type { DataTexture } from 'three'
import AtlasIcon from '../AtlasIcon'
import { epsWindSpeedAt, type EpsMeanFrame } from '../../playground/epsLiveClimate'
import MonthlyBarChart from './MonthlyBarChart'
import { epsDiagnosticScale, epsMapFieldLabel, epsScalarScale, hasEpsMapField, isEpsHydrologyLayer,
  type EpsHydrologyLayer, type EpsMapField } from '../../viewers/map/epsScalarLayers'
import type { MonthlyLayer } from './climateTime'
import { epsDiagnosticLevels, epsMapDiagnosticValues, isEpsMapDiagnostic } from '../../eps/mapDiagnostics'
import { SIGMA_CENTERS } from '../../eps/sigmaColumn'
import { scalarColor } from '../../viewers/map/scalarLayers'
import { activeMainLayerId, withClimateVariable } from './layerStateInit'
import { isSeasonalClimateLayer, seasonalClimateGroup, seasonalLayerByGroup, type SeasonalClimateLayer } from '../../viewers/map/seasonalClimate'
import { isMarineKoppenBand } from '../../viewers/map/koppenDownscale'
import { MapFieldSelect } from './MapFieldSelect'

export function EpsRunBar({ trial, inputReady, inputBlocker, onRun, onUpload, onClear, settings, adoption }: {
  trial: OurEpsDemo
  inputReady: boolean
  inputBlocker: string | null
  onRun: () => void
  onUpload: (file: File) => Promise<void>
  onClear: () => void
  settings: ReactNode
  adoption: ReactNode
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
  const canExport = (trial.status === 'running' || resume) && trial.archiveYear !== null
  const canClear = trial.active || trial.checkpointInfo || trial.checkpointError === 'clearError'
  const exporting = trial.exportStatus === 'exporting'
  return <section aria-label={t('epsPreview.runBar.title')} className="space-y-2.5 text-xs">
    <LabRunSection>
      <div className="flex flex-wrap items-center gap-1.5">
        <LabStartButton label={running ? t(resume ? 'epsPreview.resume' : 'epsPreview.pause') : undefined}
          disabled={running ? trial.status === 'loading' || trial.status === 'pausing' || (resume && !trial.canResume)
            : !trial.options.valid || !inputReady || Boolean(inputBlocker) || trial.checkpointPending || trial.uploading || trial.clearing}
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
      </div>
      {adoption}
      <EpsRunControls trial={trial} />
      <dl className="space-y-1">
        <LabReadoutRow label={t('workspace.runStatus')} status>{t('epsPreview.status.' + trial.status)}</LabReadoutRow>
        {trial.device && <LabReadoutRow label="GPU" title={t('epsPreview.runBar.location')} testId="eps-gpu">{trial.device}</LabReadoutRow>}
        {date && <LabReadoutRow label={t('epsPreview.time')} testId="eps-run-date">{t('epsPreview.modelTime', {
          ...date, hour: String(date.hour).padStart(2, '0'), minute: String(date.minute).padStart(2, '0'),
        })}</LabReadoutRow>}
        {trial.rates && trial.runTimestepMinutes && <LabReadoutRow label={t('epsPreview.runBar.speed')}
          title={`${number(trial.rates.stepsPerSecond)} ${t('epsPreview.runBar.stepsPerSecond')}`}>
          {number(trial.rates.stepsPerSecond * trial.runTimestepMinutes * 60 / secondsPerClimateDay, 2)} {t('epsPreview.runBar.modelDaysPerSecond')}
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
      {trial.period !== 'current' && !hasEpsMapField(trial.displayed?.frame, 'windSpeed') &&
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
        {trial.runSurface && <LabReadoutRow label={t('epsPreview.world.surfaceSource')}>
          {t(`epsPreview.world.surface.${trial.runSurface}`)}
        </LabReadoutRow>}
        <LabReadoutRow label={t('epsPreview.world.landCells')} testId="eps-land-cells">{number(trial.surface.landCells, 0)}</LabReadoutRow>
        <LabReadoutRow label={t('epsPreview.world.peak')} testId="eps-peak">{number(trial.surface.peakM, 0)} m</LabReadoutRow>
        {trial.initialization && <LabReadoutRow label={t('common:settings.gcmInitialization.label')} testId="eps-initialization">
          {trial.initialization.strategy === 'custom' ? t('epsPreview.control.custom')
            : t(`common:settings.gcmInitialization.${trial.initialization.strategy}`)}
          {trial.initialization.strategy !== 'fixed288' && ` · ${number(trial.initialization.temperatureK - 273.15)} °C`}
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
    <legend data-parameter-label-modified={value !== defaultStockSpectralResolution || undefined}
      className="atlas-parameter-text mb-1 font-medium text-gray-300">{t('epsPreview.world.resolution')}</legend>
    <div className="grid grid-cols-2 gap-1 rounded border border-space-border bg-space-bg p-1">
      {Object.values(stockSpectralGrids).map(grid => <label key={grid.truncation} className="cursor-pointer">
        <input type="radio" name={name} value={grid.truncation} checked={value === grid.truncation}
          onChange={() => onChange(grid.truncation)} className="peer sr-only" />
        <span data-parameter-modified={value === grid.truncation && value !== defaultStockSpectralResolution || undefined}
          className="atlas-parameter-text flex min-h-7 flex-wrap items-center justify-center gap-x-1 rounded px-1 tabular-nums text-gray-300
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

export function EpsTimestepPicker({ value, onChange }: {
  value: OurEpsDemo['timestepMinutes']; onChange: OurEpsDemo['setTimestepMinutes']
}) {
  const { t } = useTranslation('playground')
  const modified = value !== defaultStockMapTimestepMinutes || undefined
  return <label className="flex items-center justify-between gap-2" title={t('epsPreview.world.timestepHelp')}>
    <span data-parameter-label-modified={modified} className="atlas-parameter-text font-medium text-gray-300">
      {t('epsPreview.world.timestep')}
    </span>
    <select value={value} data-parameter-modified={modified}
      className="atlas-parameter-text min-h-7 rounded border border-space-border bg-space-bg px-2 tabular-nums text-gray-200 disabled:opacity-75"
      onChange={event => {
        const minutes = Number(event.target.value)
        if (validStockMapTimestep(minutes)) onChange(minutes)
      }}>
      {stockMapTimestepsMinutes.map(minutes => <option key={minutes} value={minutes}>
        {t('epsPreview.world.timestepMinutes', { count: minutes })}
      </option>)}
    </select>
  </label>
}

const modelMonths = Array.from({ length: 12 }, (_, index) => index + 1)

/** Select the field and sampling period for the active EPS climate layer. */
export function EpsMapViewControls({ trial, texture }: { trial: OurEpsDemo; texture: DataTexture | null }) {
  const { t } = useTranslation('playground')
  const layer = activeMainLayerId(trial.layers)
  const group = seasonalClimateGroup(layer)
  const seasonal = isSeasonalClimateLayer(layer) ? layer : null
  const field = trial.mapField
  const days = trial.runEnvironment?.forcing.orbitalPeriodDays
  if (layer === 'koppen' && days && trial.koppenYear) return <div className="map-topic-controls flex items-center gap-1">
    <KoppenBasisControl days={days} texture={texture} pending={!texture} />
  </div>
  const selected = seasonal ?? field
  if (!selected) return null
  const options: { value: EpsMapField | SeasonalClimateLayer; label: string; title?: string; disabled: boolean }[] =
    trial.mapFieldOptions.map(value => ({ value, label: t(epsMapFieldLabel(value, true)),
      title: t(epsMapFieldLabel(value)), disabled: !trial.hasMapField(value) }))
  if (group) {
    const variable = seasonalLayerByGroup[group]
    options.push({ value: variable, label: t(`help:layer.${variable}.label`), disabled: !trial.availableLayers.includes(variable) })
  }
  const levels = isEpsMapDiagnostic(field) ? epsDiagnosticLevels(field) : 1
  const showMonth = trial.period === 'monthly'
  const monthsAvailable = modelMonths.some(trial.hasDataAt)
  const currentAvailable = trial.hasDataAt('current')
  const annualAvailable = trial.hasDataAt('annual')
  const segment = 'min-h-9 rounded px-2 text-xs focus-visible:outline focus-visible:outline-neon-cyan lg:text-sm'
  const active = 'bg-space-surface font-semibold text-gray-100 ring-1 ring-inset ring-neon-cyan/30'
  const idle = 'text-gray-300 hover:bg-space-surface disabled:opacity-40 disabled:hover:bg-transparent'
  const monthOptions = modelMonths.map(month => (
    <option key={month} value={month} disabled={!trial.hasDataAt(month)}>{t('epsPreview.calendarMonth', { month })}</option>
  ))
  return <div className="atlas-eps-controls inline-flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
    <MapFieldSelect value={selected} options={options} ariaLabel={t('epsPreview.world.mapField')} onChange={value => {
      if (isSeasonalClimateLayer(value)) {
        trial.setLayers(withClimateVariable(trial.layers, value))
      } else {
        if (seasonal && group) trial.setLayers(withClimateVariable(trial.layers, group))
        trial.selectMapField(value)
      }
    }} />
    {levels > 1 && <select aria-label={t('epsPreview.diagnostics.level')}
      className={`atlas-eps-level ${segment} border border-space-border bg-space-bg text-gray-200`}
      value={trial.diagnosticLevel} onChange={event => trial.setDiagnosticLevel(Number(event.target.value))}>
      {SIGMA_CENTERS.map((sigma, index) => <option key={sigma} value={index + 1}>σ {sigma.toFixed(2)}</option>)}
    </select>}
    {!seasonal && <select className={`atlas-eps-period ${segment} border border-space-border bg-space-bg text-gray-200`}
      aria-label={t('epsPreview.timeView')} value={trial.selection} onChange={event => {
        const value = event.target.value
        trial.selectPeriod(value === 'current' || value === 'annual' ? value : Number(value))
      }}>
      <option value="current" disabled={!currentAvailable}>{t('epsPreview.current')}</option>
      <optgroup label={t('epsPreview.monthly')} disabled={!monthsAvailable}>{monthOptions}</optgroup>
      <option value="annual" disabled={!annualAvailable}>{t('epsPreview.annual')}</option>
    </select>}
    {!seasonal && <div role="group" aria-label={t('epsPreview.timeView')}
      className="inline-flex shrink-0 items-center gap-0.5 rounded border border-space-border bg-space-bg p-0.5">
      <button type="button" aria-pressed={trial.period === 'current'} disabled={!currentAvailable}
        title={currentAvailable ? undefined : t('epsPreview.diagnostics.currentUnavailable')}
        onClick={() => trial.selectPeriod('current')} className={`${segment} ${trial.period === 'current' ? active : idle}`}>
        {t('epsPreview.current')}
      </button>
      <select aria-label={t('epsPreview.monthly')} disabled={!monthsAvailable}
        value={showMonth ? trial.selection : ''}
        title={t(monthsAvailable ? 'epsPreview.monthly' : 'epsPreview.firstMonth')}
        onChange={event => trial.selectPeriod(Number(event.target.value))}
        className={`${segment} min-w-0 max-w-36 ${showMonth ? active : `bg-space-bg ${idle}`}`}>
        <option value="" hidden disabled>{t('epsPreview.monthly')}</option>
        {monthOptions}
      </select>
      <button type="button" aria-pressed={trial.period === 'annual'} disabled={!annualAvailable}
        title={t(annualAvailable ? 'epsPreview.annual' : 'epsPreview.firstAnnualMean')}
        onClick={() => trial.selectPeriod('annual')} className={`${segment} ${trial.period === 'annual' ? active : idle}`}>
        {t('epsPreview.annual')}
      </button>
    </div>}
  </div>
}

type EpsPoint = { lat: number; lon: number }
type SampleEpsTemperature = (lat: number, lon: number, mean?: EpsMeanFrame) => number | null
type SampleEpsHydrology = (layer: EpsHydrologyLayer, lat: number, lon: number, mean?: EpsMeanFrame) => number | null
type SampleEpsDiagnostic = (lat: number, lon: number, mean?: EpsMeanFrame) => number | null

/** Use the active field's monthly averages and the same point sampler as the map. */
function EpsMonthlyChart({ trial, point, sampleTemperature, sampleHydrology, sampleDiagnostic }: {
  trial: OurEpsDemo; point: EpsPoint | null; sampleTemperature: SampleEpsTemperature; sampleHydrology: SampleEpsHydrology
  sampleDiagnostic: SampleEpsDiagnostic
}) {
  const { t } = useTranslation('map')
  const field = trial.mapField
  if (!field) return null
  const diagnostic = isEpsMapDiagnostic(field) ? field : null
  const kind = trial.temperatureKind
  const index = point && trial.displayed?.live.cellIndex(point.lat, point.lon)
  const means = modelMonths.map(month => {
    const frame = trial.monthlyMeans[month]?.frame
    if (!frame) return NaN
    const means = frame.mapGlobalMeans
    if (diagnostic) return (point ? sampleDiagnostic(point.lat, point.lon, frame)
      : epsMapDiagnosticValues(frame.diagnosticGlobalMeans, diagnostic, trial.diagnosticLevel)?.[0]) ?? NaN
    if (isEpsHydrologyLayer(field)) {
      if (point) return sampleHydrology(field, point.lat, point.lon, frame) ?? NaN
      return (field === 'precipitation' ? means?.precipitationMm : means?.seaLevelPressureHpa) ?? NaN
    }
    if (field === 'windSpeed') return (index == null ? means?.windSpeedMs : epsWindSpeedAt(frame, index)) ?? NaN
    if (point) return sampleTemperature(point.lat, point.lon, frame) ?? NaN
    if (kind === 'air2m') return frame.globalMeans?.airTemperature2mC ?? NaN
    return (kind === 'lowest' ? means?.lowestTemperatureC : means?.surfaceTemperatureC) ?? NaN
  })
  if (!means.some(Number.isFinite)) {
    return <p className="text-[11px] text-gray-400">{t('playground:epsPreview.firstMonth')}</p>
  }
  const label = t(epsMapFieldLabel(field))
  const title = point
    ? t('time.cellValue', { layer: label, lat: point.lat.toFixed(1), lon: point.lon.toFixed(1) })
    : t('time.globalMean', { layer: label })
  const annualAvailable = trial.hasDataAt('annual')
  const currentAvailable = trial.hasDataAt('current')
  const pressure = field === 'slp' ? epsScalarScale(field, 'monthly', trial.runEnvironment?.forcing.seaLevelPressurePa)
    : field === 'surfacePressure' ? epsDiagnosticScale(field, trial.runEnvironment?.forcing.seaLevelPressurePa) : null
  const standardLayer: MonthlyLayer = isEpsHydrologyLayer(field) || field === 'windSpeed' ? field : 'temperature'
  const scale = diagnostic && epsDiagnosticScale(diagnostic, trial.runEnvironment?.forcing.seaLevelPressurePa)
  const style = scale ? { layer: 'epsDiagnostics' as const,
    unit: scale.unit === 'mm/day' ? t('playground:epsPreview.world.precipitationRateUnit') : scale.unit,
    color: (value: number) => scalarColor(scale, value) }
    : { layer: standardLayer, color: pressure ? (value: number) => scalarColor(pressure, value) : undefined }
  return <MonthlyBarChart
    series={{ ...style, means, title, first: 0, labelAt: month => t('playground:epsPreview.calendarMonth', { month: month + 1 }),
      baseline: pressure ? Math.min(...means.filter(Number.isFinite)) - 1 : undefined }}
    selectedIndex={typeof trial.selection === 'number' ? trial.selection - 1 : null}
    onSelectMonth={month => trial.selectPeriod(month + 1)}
    onClearMonth={annualAvailable || currentAvailable ? () => trial.selectPeriod(annualAvailable ? 'annual' : 'current') : undefined}
    returnHint={annualAvailable ? undefined : t(currentAvailable ? 'playground:epsPreview.chartReturnCurrent' : 'time.chartHint')}
  />
}

/** Show the run controls above the monthly chart and keep point readings in the cell inspector. */
export function EpsMapReadings({ trial, point, sampleTemperature, sampleHydrology, sampleDiagnostic, koppenYear }: { trial: OurEpsDemo;
  point: EpsPoint | null; sampleTemperature: SampleEpsTemperature; sampleHydrology: SampleEpsHydrology;
  sampleDiagnostic: SampleEpsDiagnostic; koppenYear?: number }) {
  const { t, i18n } = useTranslation('playground')
  const basis = useMapDisplaySettings(s => s.koppenBasis)
  const koppen = trial.layers.layers.koppen > 0
  const frame = koppen ? trial.result?.frame : trial.displayed?.frame
  const date = frame?.kind === 'instantaneous' ? frame.modelDate : undefined
  const mean = frame?.kind === 'mean' ? frame : undefined
  const showingDiagnostic = isEpsMapDiagnostic(trial.mapField)
  const periods = (showingDiagnostic ? mean?.diagnosticPeriods : mean?.periods) ?? 0
  const sampleSteps = showingDiagnostic ? mean?.diagnosticSampleSteps : mean?.sampleSteps
  const paused = trial.status === 'paused'
  const pausing = trial.status === 'pausing'
  const period = koppen ? 'current' : trial.period
  return <div className="space-y-2 border-b border-space-border pb-3 text-xs text-gray-200">
    <section data-testid="eps-map-status" data-run-status={trial.status} className="space-y-1.5">
      <div className="flex min-h-6 items-center justify-between gap-2">
        <h2 className="font-semibold">{t(trial.seasonalValues ? 'map:legend.fullSeason' : `epsPreview.${period}`)} · EPS</h2>
        {(trial.status === 'running' || paused || pausing) && (
          <button type="button" disabled={pausing || (paused && !trial.canResume)} onClick={paused ? trial.resume : trial.pause}
            title={pausing ? t('epsPreview.status.pausing') : undefined}
            className="min-h-6 shrink-0 rounded border border-space-border px-1.5 text-[11px] leading-none text-gray-200
              hover:bg-space-surface focus-visible:outline focus-visible:outline-neon-cyan disabled:opacity-50">
            {t(paused ? 'epsPreview.resumeMap' : 'epsPreview.pause')}
          </button>
        )}
      </div>
      <dl className="space-y-1 tabular-nums">
        <div className="flex justify-between gap-1">
          <dt className="shrink-0 text-gray-500">{t(mean ? 'epsPreview.samplePeriod' : 'epsPreview.time')}</dt>
          <dd className="text-right">{mean
            ? t(mean.month === null ? 'epsPreview.annualSamples' : 'epsPreview.monthSamples', { month: mean.month, count: periods })
            : date ? t('epsPreview.mapModelTime', { ...date, hour: String(date.hour).padStart(2, '0'),
              minute: String(date.minute).padStart(2, '0') }) : '—'}</dd>
        </div>
        <FieldValue label={t(mean ? 'epsPreview.sampleSteps' : 'epsPreview.step')}>
          <span data-testid="eps-step">{frame ? (sampleSteps ?? frame.step).toLocaleString(i18n.language) : '—'}</span>
        </FieldValue>
      </dl>
    </section>
    {koppen ? <p role="status">
      {koppenYear ? t('epsPreview.world.koppenYear', { year: koppenYear }) : t('epsPreview.world.koppenPreparing')}
      {koppenYear != null && <span className="mt-1 block text-xs text-gray-400">{t(basis === 'local' ? 'epsPreview.world.koppenLocalBasis' : 'epsPreview.world.koppenRainBasis')}</span>}
    </p> : <EpsMonthlyChart trial={trial} point={point} sampleTemperature={sampleTemperature}
      sampleHydrology={sampleHydrology} sampleDiagnostic={sampleDiagnostic} />}
  </div>
}

/** Show the displayed EPS snapshot's point values in the shared climate section. */
export function EpsCellClimate({ trial, point, sampleTemperature, sampleHydrology, sampleDiagnostic, sampleSeasonal, koppen, terrainLand }: {
  terrainLand?: boolean
  trial: OurEpsDemo; point: EpsPoint; sampleTemperature: SampleEpsTemperature; sampleHydrology: SampleEpsHydrology
  sampleDiagnostic: SampleEpsDiagnostic
  sampleSeasonal: (lat: number, lon: number) => number | null
  koppen: { code: string; year: number } | null
}) {
  const { t } = useTranslation('playground')
  const experimental = useExperimentalStore(state => state.experimental)
  const showComponents = useMapDisplaySettings(state => state.inspectorDetails.climate === true)
  const koppenLayer = trial.layers.layers.koppen > 0
  const period = koppenLayer ? 'annual' : trial.period
  const view = koppenLayer ? trial.annualMean : trial.displayed
  const index = view?.live.cellIndex(point.lat, point.lon)
  const land = index == null ? undefined : trial.terrain?.land[index]
  const year = trial.koppenYear
  const yearLabel = year && t('epsPreview.world.koppenYearShort', { year: year.year })
  const kind = trial.temperatureKind
  const description = useMemo(() => {
    if (!experimental || !year || index == null || land == null) return null
    return describeUccYear(year.months.map(month => month.airTemperature2mK[index] - 273.15),
      year.months.map(month => month.precipitationMm[index]), year.months.map(month => month.durationDays), land === 1)
  }, [experimental, year, index, land])
  const extremes = useMemo(() => {
    if (period !== 'annual' || !year || index == null) return null
    const values = year.months.map(month => {
      const field = kind === 'air2m' ? month.airTemperature2mK : kind === 'surface'
        ? month.surfaceTemperatureK : month.lowestLayerTemperatureK
      return (field?.[index] ?? NaN) - 273.15
    })
    return values.every(Number.isFinite) ? {
      maxC: Math.max(...values), minC: Math.min(...values), coldMonths: values.filter(value => value < 0).length,
    } : null
  }, [year, index, kind, period])
  const koppenLand = koppen && koppen.code !== 'Ocean' && !isMarineKoppenBand(koppen.code)
  const classification = koppen && <>
    <KoppenField code={koppen.code} basis={t('epsPreview.world.koppenYearShort', { year: koppen.year })} />
    {terrainLand != null && terrainLand !== koppenLand && <div><dd className="text-xs text-gray-400">
      {t(terrainLand ? 'epsPreview.world.koppenMarineCell' : 'epsPreview.world.koppenLandCell')}
    </dd></div>}
  </>
  const climateLabel = t('map:inspector.climate')
  const layer = activeMainLayerId(trial.layers)
  const value = isSeasonalClimateLayer(layer) ? sampleSeasonal(point.lat, point.lon) : null
  const seasonal = isSeasonalClimateLayer(layer) && <FieldValue label={t(`help:layer.${layer}.label`)}
    hint={t(`help:layer.${layer}.desc`)}>
    {value != null && Number.isFinite(value) ? `${value.toFixed(1)} ${layer === 'temperatureRange'
      ? '°C' : t('epsPreview.world.precipitationRateUnit')}` : '—'}
  </FieldValue>
  const sample = view?.live.sample(point.lat, point.lon, view.frame)
  if (!view || !sample) return classification && <FieldGroup icon="climate" defaultOpen label={climateLabel}>
    {classification}
  </FieldGroup>

  const { frame } = view
  const mean = frame.kind === 'mean' ? frame : undefined
  const precipitation = sampleHydrology('precipitation', point.lat, point.lon, koppenLayer ? mean : undefined)
  const seaLevelPressure = sampleHydrology('slp', point.lat, point.lon, koppenLayer ? mean : undefined)
  const speed = epsWindSpeedAt(frame, sample.index)
  const temperature = sampleTemperature(point.lat, point.lon, koppenLayer ? mean : undefined)
  const field = isEpsMapDiagnostic(trial.mapField) ? trial.mapField : null
  const diagnostic = field ? sampleDiagnostic(point.lat, point.lon) : null
  const diagnosticUnit = field && epsDiagnosticScale(field).unit
  const periodLabel = mean?.month != null ? t('epsPreview.calendarMonth', { month: mean.month }) : t(`epsPreview.${period}`)
  return <>
    <FieldGroup icon="climate" defaultOpen label={`${climateLabel} · ${periodLabel}`}>
      {classification}
      {seasonal}
      {field && diagnostic != null && Number.isFinite(diagnostic) && <FieldValue label={t(epsMapFieldLabel(field))}>
        {diagnostic.toFixed(1)} {diagnosticUnit === 'mm/day' ? t('epsPreview.world.precipitationRateUnit') : diagnosticUnit}
      </FieldValue>}
      {temperature !== null && <TemperatureRow monthly={period === 'monthly'} value={temperature}
        label={t(`epsPreview.world.temperatureFields.${kind}`)} />}
      {extremes && <>
        {land === 0 && <ColdMonthsRow count={extremes.coldMonths} />}
        <HottestColdestRow maxC={extremes.maxC} minC={extremes.minC}
          hint={`${t('map:tooltip.hottestColdest')} · ${yearLabel}`} />
      </>}
      {precipitation !== null && (period === 'current'
        ? <FieldValue label={t('epsPreview.world.precipitationLabels.current')}>
          {precipitation.toFixed(1)} {t('epsPreview.world.precipitationRateUnit')}
        </FieldValue>
        : <FieldValue label={t('map:inspector.precipTotal')}
          hint={t(period === 'annual' ? 'epsPreview.world.annualPrecipitationHelp' : 'epsPreview.world.monthPrecipitationHelp')}>
          {Math.round(precipitation)} mm
        </FieldValue>)}
      {seaLevelPressure != null && <FieldValue label={t('map:inspector.slpAbsolute')}>
        {seaLevelPressure.toFixed(1)} hPa
      </FieldValue>}
      <WindDetail u={sample.windEastMs} v={sample.windNorthMs} speed={speed} showComponents={showComponents}
        composite={mean != null && speed === undefined}
        speedHint={speed === undefined ? undefined : mean?.windSpeedPeriods != null && mean.windSpeedPeriods !== mean.periods
          ? t('epsPreview.windSpeedSamples', { count: mean.windSpeedPeriods })
          : t(`epsPreview.world.windSpeedLabels.${period}`)} />
    </FieldGroup>
    {experimental && (description
      ? <ClimateDescription defaultOpen values={description.values} classification={description.classification}
          basis={yearLabel ?? undefined} precipHint={t('epsPreview.world.annualPrecipitationHelp')} />
      : <p className="ml-4 text-[10px] italic text-gray-500">{t('epsPreview.world.firstClimateDescription')}</p>)}
  </>
}
