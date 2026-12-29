import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { EpsInputReader, EpsMapSource } from '../viewers/map/useEpsMapSource'
import { defaultStockSpectralResolution, type StockSpectralResolution } from '../eps/stockSpectralGrid'
import { EpsRasterChangedError, restoreStockMapInput, stockMapCheckpointTimestep, type StockMapCheckpoint } from '../eps/stockMapCheckpoint'
import { defaultStockMapTimestepMinutes, type StockMapTimestepMinutes } from '../eps/stockMapCalendar'
import { epsTemperatureField, type EpsDisplayTerrain, type EpsKoppenYear, type EpsLiveGrid } from './epsLiveClimate'
import type { EpsMapEnvironment, EpsMapInput } from '../eps/mapSurface'
import type { EpsBalance } from '../eps/stockMapBalance'
import { activeMainLayerId, initialLayerState, withWindSpeedArrows } from '../components/map/layerStateInit'
import type { LayerState } from '../components/map/MapLayerPanel'
import { epsLayerFields, epsSeasonalSource, hasEpsMapField, isEpsScalarLayer, isEpsTemperatureField,
  type EpsMapField, type EpsPeriod, type EpsScalarLayer } from '../viewers/map/epsScalarLayers'
import type { EpsPreviewFrame, EpsPreviewMean, EpsPreviewStatus } from './epsPreview'
import type { startOurEpsPreview } from './ourEpsPreview'
import { deleteEpsCheckpoint, loadEpsCheckpoint } from './epsCheckpointStore'
import { encodeStockMapCheckpointFile, readStockMapCheckpointFile } from '../eps/stockMapCheckpointFile'
import { useEpsMapRaster } from '../viewers/map/useEpsMapRaster'
import { downloadBlob } from '../utils/downloadBlob'
import type { GcmInitialization } from '../eps/mapInitialization'
import { useEpsRunOptions } from './useEpsRunOptions'
import { continuous, nextRunPlan, validRunPlan, type AutomaticPause, type RunPlan } from '../eps/runControl'
import { climateMonths, isSeasonalClimateLayer, seasonalClimateGroup, seasonalClimateLayers } from '../viewers/map/seasonalClimate'

type CheckpointInfo = { step: number; year?: number }
type CheckpointError = 'readError' | 'writeError' | 'uploadError' | 'downloadError' | 'clearError' | 'surfaceUnavailable' | 'surfaceChanged'
type EpsPeriodSelection = 'current' | 'annual' | number

/** Prefer the terrain used by the saved run, even when the map displays another source. */
function checkpointReader(source: EpsMapSource | null, checkpoint: StockMapCheckpoint) {
  if (checkpoint.surfaceKind === 'raster' && !checkpoint.rasterSource) return source?.legacyRaster
  return checkpoint.surfaceKind ? source?.readers[checkpoint.surfaceKind] : source?.legacyRead
}

function initialDemoLayers(): LayerState {
  const state = initialLayerState('temperature', false)
  return { layers: { ...state.layers, temperature: 1 } }
}

/** Own the independent run for as long as its world and branch stay open. */
export function useOurEpsDemo(enabled: boolean, checkpointScope: string | null, source: EpsMapSource | null, autoRestore: boolean) {
  const [resolution, setResolution] = useState<StockSpectralResolution>(defaultStockSpectralResolution)
  const [timestepMinutes, setTimestepMinutes] = useState<StockMapTimestepMinutes>(defaultStockMapTimestepMinutes)
  const [runTimestepMinutes, setRunTimestepMinutes] = useState<StockMapTimestepMinutes | null>(null)
  const [runResolution, setRunResolution] = useState<StockSpectralResolution | null>(null)
  const [runEnvironment, setRunEnvironment] = useState<EpsMapEnvironment | null>(null)
  const [runSurface, setRunSurface] = useState<EpsMapInput['surface']['kind'] | null>(null)
  const options = useEpsRunOptions(checkpointScope)
  const [runPlan, setRunPlan] = useState<RunPlan>(continuous)
  const [automaticPause, setAutomaticPause] = useState<AutomaticPause | null>(null)
  const [initialization, setInitialization] = useState<GcmInitialization | null>(null)
  const [balance, setBalance] = useState<EpsBalance | null>(null)
  const [archiveYear, setArchiveYear] = useState<number | null>(null)
  const [exportStatus, setExportStatus] = useState<'exporting' | 'failed' | null>(null)
  const [grid, setGrid] = useState<EpsLiveGrid | null>(null)
  const [runRaster, setRunRaster] = useState<EpsMapSource['raster']>(null)
  const [terrain, setTerrain] = useState<EpsDisplayTerrain | null>(null)
  const [koppenYear, setKoppenYear] = useState<EpsKoppenYear | null>(null)
  const mapRaster = useEpsMapRaster(grid, terrain, runRaster, koppenYear)
  const [visible, setVisible] = useState(false)
  const [status, setStatus] = useState<EpsPreviewStatus | 'idle'>('idle')
  const [checkpointLookup, setCheckpointLookup] = useState<{ scope: string; value: StockMapCheckpoint | null } | null>(null)
  const [checkpointInfo, setCheckpointInfo] = useState<CheckpointInfo | null>(null)
  const [checkpointError, setCheckpointError] = useState<CheckpointError | null>(null)
  const [uploading, setUploading] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [result, setResult] = useState<EpsPreviewFrame | null>(null)
  const [monthlyMeans, setMonthlyMeans] = useState<Partial<Record<number, EpsPreviewMean>>>({})
  const [annualMean, setAnnualMean] = useState<EpsPreviewMean | null>(null)
  const [requestedPeriod, selectPeriod] = useState<EpsPeriodSelection>('current')
  const [error, setError] = useState<string | null>(null)
  const [device, setDevice] = useState<string | null>(null)
  const [surface, setSurface] = useState<{ landCells: number; peakM: number } | null>(null)
  const [selectedLayers, setSelectedLayers] = useState(initialDemoLayers)
  const [smooth, setSmooth] = useState(false)
  const [mapFields, setMapFields] = useState<Partial<Record<EpsScalarLayer, EpsMapField>>>({})
  const [diagnosticLevel, setDiagnosticLevel] = useState(1)
  const [rates, setRates] = useState<{ stepsPerSecond: number; framesPerSecond: number } | null>(null)
  const counters = useRef({ step: 0, frames: 0 })
  const pending = useRef<AbortController | null>(null)
  const control = useRef<ReturnType<typeof startOurEpsPreview> | null>(null)
  const attempted = useRef<string | null>(null)
  const uploadRequest = useRef<AbortController | null>(null)
  const active = enabled && visible
  const runLocked = enabled && ['loading', 'running', 'pausing', 'paused'].includes(status)
  const requestedLayer = activeMainLayerId(selectedLayers)
  const viewAt = (time: EpsPeriodSelection) => time === 'annual' ? annualMean : typeof time === 'number' ? monthlyMeans[time] : result
  const newestMonth = (field: EpsMapField | null) => Object.values(monthlyMeans).reduce<EpsPreviewMean | null>((latest, view) =>
    view && hasEpsMapField(view.frame, field) && (!latest || view.frame.step > latest.frame.step) ? view : latest, null)
  const hasMapField = (field: EpsMapField) => hasEpsMapField(result?.frame, field) ||
    hasEpsMapField(annualMean?.frame, field) || Boolean(newestMonth(field))
  const seasonSources = useMemo(() => ({
    temperatureRange: epsSeasonalSource('temperatureRange', monthlyMeans, koppenYear),
    driestMonthPrecipitation: epsSeasonalSource('driestMonthPrecipitation', monthlyMeans, koppenYear),
  }), [monthlyMeans, koppenYear])
  const availableLayers = [
    ...(Object.keys(epsLayerFields) as EpsScalarLayer[]).filter(layer => epsLayerFields[layer].some(hasMapField)),
    ...seasonalClimateLayers.filter(layer => seasonSources[layer] !== null),
  ]
  const unavailableLayer = (isEpsScalarLayer(requestedLayer) || isSeasonalClimateLayer(requestedLayer))
    && requestedLayer !== 'temperature' && !availableLayers.includes(requestedLayer)
    ? requestedLayer : requestedLayer === 'koppen' && !koppenYear ? requestedLayer : null
  const layers = unavailableLayer
    ? { layers: { ...selectedLayers.layers, [unavailableLayer]: 0, temperature: 1 } } : selectedLayers
  const activeLayer = unavailableLayer ? 'temperature' : requestedLayer
  const seasonSource = isSeasonalClimateLayer(activeLayer) ? seasonSources[activeLayer] : null
  const seasonalValues = useMemo(() => seasonSource ? Float32Array.from({ length: seasonSource.cells }, (_, cell) => seasonSource.valueAt(cell)) : null,
    [seasonSource])
  const scalarLayer = isEpsScalarLayer(activeLayer) ? activeLayer : seasonalClimateGroup(activeLayer)
  const mapFieldOptions: readonly EpsMapField[] = scalarLayer ? epsLayerFields[scalarLayer] : []
  const rememberedField = scalarLayer ? mapFields[scalarLayer] : undefined
  const mapField = seasonSource ? null : rememberedField && hasMapField(rememberedField)
    ? rememberedField : mapFieldOptions.find(hasMapField) ?? mapFieldOptions[0] ?? null
  const hasDataAt = (time: EpsPeriodSelection) => mapField
    ? hasEpsMapField(viewAt(time)?.frame, mapField) : time === 'current' || Boolean(viewAt(time))
  const selection = seasonSource ? (annualMean ? 'annual' : climateMonths) : mapField && !hasDataAt(requestedPeriod)
    ? newestMonth(mapField)?.frame.month ?? (hasDataAt('annual') ? 'annual' : 'current') : requestedPeriod
  const selectMapField = (field: EpsMapField) => {
    if (scalarLayer && mapFieldOptions.includes(field) && hasMapField(field)) {
      setMapFields(previous => ({ ...previous, [scalarLayer]: field }))
    }
  }
  const period: EpsPeriod = typeof selection === 'number' ? 'monthly' : selection
  const displayed = viewAt(selection) ?? result
  const frame = displayed?.frame
  const preferredTemperature = mapFields.temperature ?? null
  const requestedTemperature = isEpsTemperatureField(mapField) ? mapField
    : isEpsTemperatureField(preferredTemperature) ? preferredTemperature : 'air2m'
  const temperatureKind = frame && epsTemperatureField(frame, requestedTemperature) ? requestedTemperature
    : frame && epsTemperatureField(frame, 'air2m') ? 'air2m' : 'lowest'
  const showLowestWind = mapField !== 'layerWind' && mapField !== 'jet'

  /** Turn on arrows on first selecting wind speed. Subsequent arrow changes are independent. */
  const setLayers = useCallback((next: LayerState) => {
    setSelectedLayers(previous => withWindSpeedArrows(previous, next))
  }, [])
  const checkpointPending = enabled && Boolean(checkpointScope && checkpointLookup?.scope !== checkpointScope)
  const stored = checkpointLookup?.scope === checkpointScope ? checkpointLookup?.value : null
  const pendingSurface = autoRestore && stored && attempted.current !== checkpointScope && source?.read
    && !source.meshLoading && !checkpointReader(source, stored)
  const uploadReady = Boolean(source?.read && !source.meshLoading)

  const closeWorker = useCallback(() => {
    pending.current?.abort()
    pending.current = null
    control.current?.close()
    control.current = null
  }, [])
  const exit = useCallback(() => {
    closeWorker()
    setVisible(false)
    setResult(null)
    setMonthlyMeans({})
    setAnnualMean(null)
    selectPeriod('current')
    setStatus('idle')
    setRunResolution(null)
    setRunTimestepMinutes(null)
    setRunEnvironment(null)
    setRunSurface(null)
    setInitialization(null)
    setBalance(null)
    setArchiveYear(null)
    setExportStatus(null)
    uploadRequest.current?.abort()
    uploadRequest.current = null
    setUploading(false)
    setCheckpointError(null)
    setError(null)
    setDevice(null)
    setSurface(null)
    setGrid(null)
    setTerrain(null)
    setRunRaster(null)
    setKoppenYear(null)
    setSelectedLayers(initialDemoLayers())
  }, [closeWorker])

  useEffect(() => () => {
    closeWorker()
    uploadRequest.current?.abort()
  }, [closeWorker])
  useEffect(() => {
    if (!enabled) exit()
  }, [enabled, exit])
  useEffect(() => {
    if (!enabled || !checkpointScope) return
    let active = true
    void loadEpsCheckpoint(checkpointScope).then(value => {
      if (active) {
        setCheckpointLookup({ scope: checkpointScope, value })
        setCheckpointInfo(value && { step: value.step, year: value.savedYear })
      }
    }).catch(() => {
      if (active) {
        setCheckpointLookup({ scope: checkpointScope, value: null })
        setCheckpointInfo(null)
        setCheckpointError('readError')
      }
    })
    return () => { active = false }
  }, [enabled, checkpointScope])

  useEffect(() => {
    if (!active || status !== 'running') {
      setRates(null)
      return
    }
    let previous = { ...counters.current }
    let previousMs = performance.now()
    const interval = setInterval(() => {
      const current = counters.current
      const now = performance.now()
      const seconds = (now - previousMs) / 1000
      setRates({ stepsPerSecond: (current.step - previous.step) / seconds,
        framesPerSecond: (current.frames - previous.frames) / seconds })
      previous = { ...current }
      previousMs = now
    }, 1000)
    return () => clearInterval(interval)
  }, [active, status])

  const countRenderedFrame = useCallback(() => { counters.current.frames++ }, [])
  const start = useCallback((readInput: EpsInputReader, restart?: StockMapCheckpoint, persistRestart = false) => {
    if (!enabled || !checkpointScope) return
    const selectedResolution = restart?.resolution ?? resolution
    const selectedTimestep = restart ? stockMapCheckpointTimestep(restart) : timestepMinutes
    if (!restart && !options.valid) return
    const plan = restart ? restart.runPlan ?? continuous : options.plan
    setRunPlan(plan)
    setAutomaticPause(null)
    attempted.current = checkpointScope
    closeWorker()
    const request = new AbortController()
    pending.current = request
    counters.current = { step: 0, frames: 0 }
    setResult(null)
    setMonthlyMeans({})
    setAnnualMean(null)
    selectPeriod('current')
    setSurface(null)
    setGrid(null)
    setTerrain(null)
    setRunRaster(source?.raster ?? null)
    setKoppenYear(null)
    setDevice(null)
    setError(null)
    setCheckpointError(null)
    setRunResolution(selectedResolution)
    setRunTimestepMinutes(selectedTimestep)
    setRunEnvironment(null)
    setRunSurface(null)
    setInitialization(null)
    setBalance(null)
    setArchiveYear(null)
    setExportStatus(null)
    setStatus('loading')
    setVisible(true)
    // Fetch the worker launcher only when starting or resuming a run.
    void import('./ourEpsPreview').then(async ({ startOurEpsPreview }) => {
      if (request.signal.aborted) return
      const source = await readInput()
      if (request.signal.aborted) return
      const input = restart ? restoreStockMapInput(source, restart) : source
      setRunEnvironment({ radiusM: input.radiusM, gravityMPerS2: input.gravityMPerS2, forcing: input.forcing })
      setRunSurface(input.surface.kind)
      control.current = startOurEpsPreview(input, selectedResolution, selectedTimestep, checkpointScope, options.start, plan, {
        paused: reason => {
          setAutomaticPause(reason)
          setRunPlan(current => nextRunPlan(current, reason))
        },
        status: setStatus, frame: setResult, error: setError, device: setDevice,
        initialization: setInitialization,
        mean: mean => {
          const { month } = mean.frame
          if (month === null) setAnnualMean(mean)
          else setMonthlyMeans(previous => ({ ...previous, [month]: mean }))
        },
        surface: (landCells, peakM) => setSurface({ landCells, peakM }),
        grid: setGrid,
        terrain: setTerrain,
        koppenYear: setKoppenYear,
        archiveReady: setArchiveYear,
        balance: setBalance,
        checkpointSaved: value => {
          setCheckpointInfo(value)
          setCheckpointError(null)
        },
        checkpointWriteError: () => setCheckpointError('writeError'),
        step: step => { counters.current.step = step },
      }, restart, persistRestart)
    }).catch(reason => {
      if (request.signal.aborted) return
      if (reason instanceof EpsRasterChangedError) setCheckpointError('surfaceChanged')
      else setError(reason instanceof Error ? reason.message : String(reason))
      setStatus('failed')
    })
  }, [checkpointScope, closeWorker, enabled, resolution, timestepMinutes, source?.raster, options.valid, options.start, options.plan])

  useEffect(() => {
    if (!autoRestore || !enabled || !checkpointScope || !stored || uploading || attempted.current === checkpointScope) return
    const read = checkpointReader(source, stored)
    if (read) start(read, stored)
  }, [autoRestore, checkpointScope, enabled, source, start, stored, uploading])

  const stop = () => {
    closeWorker()
    setStatus('stopped')
  }

  /** Stop the writer before deleting the committed checkpoint for this scope. */
  const clear = async () => {
    if (!checkpointScope || clearing) return
    setClearing(true)
    attempted.current = checkpointScope
    exit()
    try {
      await deleteEpsCheckpoint(checkpointScope)
      setCheckpointLookup({ scope: checkpointScope, value: null })
      setCheckpointInfo(null)
    } catch {
      setCheckpointError('clearError')
    } finally {
      setClearing(false)
    }
  }

  /** Export the latest committed checkpoint without contacting the running Worker. */
  const downloadCheckpoint = async () => {
    if (!checkpointScope) return
    try {
      const value = await loadEpsCheckpoint(checkpointScope)
      if (!value) throw new Error('No EPS checkpoint')
      const world = (JSON.parse(checkpointScope) as string[])[0]
      downloadBlob(encodeStockMapCheckpointFile(value), `${world}-eps-step-${value.step}.ckpt`)
      setCheckpointError(null)
    } catch {
      setCheckpointError('downloadError')
    }
  }

  /** Restore a portable checkpoint and persist it after the Worker validates it. */
  const uploadCheckpoint = async (file: File) => {
    if (!uploadReady || !source || !checkpointScope || runLocked || clearing || uploadRequest.current) return false
    const request = new AbortController()
    uploadRequest.current = request
    setUploading(true)
    setCheckpointError(null)
    try {
      const value = await readStockMapCheckpointFile(file)
      if (request.signal.aborted) return false
      const read = checkpointReader(source, value)
      if (!read) {
        setCheckpointError('surfaceUnavailable')
        return false
      }
      start(read, value, true)
      return true
    } catch {
      if (!request.signal.aborted) setCheckpointError('uploadError')
      return false
    } finally {
      if (uploadRequest.current === request) {
        uploadRequest.current = null
        setUploading(false)
      }
    }
  }
  /** Read a completed orbit from the selected run, leaving the Worker running. */
  const readClimateArchive = async (year: number) => {
    const worker = control.current
    const request = pending.current
    if (!worker || !request) return null
    const archive = await worker.exportClimate(year)
    return request.signal.aborted ? null : archive
  }
  /** Download the selected run's latest complete orbit. */
  const exportClimate = async () => {
    const request = pending.current
    if (!request || !checkpointScope || !archiveYear || exportStatus === 'exporting') return
    setExportStatus('exporting')
    try {
      const archive = await readClimateArchive(archiveYear)
      if (request.signal.aborted) return
      if (!archive) throw new Error('No complete EPS climate window')
      const world = (JSON.parse(checkpointScope) as string[])[0]
      downloadBlob(archive, `${world}-eps-year-${archiveYear}.json`)
      setExportStatus(null)
    } catch {
      if (!request.signal.aborted) setExportStatus('failed')
    }
  }
  const earliest = result?.frame.modelDate.year ?? 1
  const canResume = validRunPlan(runPlan, earliest)
  const resume = () => {
    if (!canResume) return
    setAutomaticPause(null)
    control.current?.resume(runPlan)
  }
  return { options, plan: runLocked ? runPlan : options.plan, setPlan: runLocked ? setRunPlan : options.setPlan,
    earliest: runLocked ? earliest : 1, automaticPause: runLocked ? automaticPause : null, canResume,
    enabled, active, status, runLocked, result, monthlyMeans, annualMean, selection, period, selectPeriod, displayed,
    checkpointPending, checkpointInfo, checkpointError: checkpointError ?? (pendingSurface ? 'surfaceUnavailable' : null),
    downloadCheckpoint, uploadCheckpoint, uploading, uploadReady, clearing,
    archiveYear, exportClimate, exportStatus, readClimateArchive,
    error, device, surface, resolution, setResolution, runResolution, timestepMinutes, setTimestepMinutes, runTimestepMinutes,
    runEnvironment, runSurface, initialization, balance, grid, layers, setLayers,
    smooth, setSmooth, terrain, koppenYear, mapRaster, temperatureKind, rates, countRenderedFrame, showLowestWind,
    availableLayers, mapField, mapFieldOptions, hasMapField, selectMapField, hasDataAt, diagnosticLevel, setDiagnosticLevel, seasonalValues,
    start, stop, exit, clear, pause: () => control.current?.pause(), resume }
}

export type OurEpsDemo = ReturnType<typeof useOurEpsDemo>
