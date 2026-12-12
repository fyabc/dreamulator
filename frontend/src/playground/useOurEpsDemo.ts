import { useCallback, useEffect, useRef, useState } from 'react'
import type { EpsInputReader, EpsMapSource } from '../viewers/map/useEpsMapSource'
import { defaultStockSpectralResolution, type StockSpectralResolution } from '../eps/stockSpectralGrid'
import { EpsRasterChangedError, restoreStockMapInput, type StockMapCheckpoint } from '../eps/stockMapCheckpoint'
import { epsTemperatureField, type EpsDisplayTerrain, type EpsKoppenYear, type EpsLiveGrid, type EpsTemperatureKind } from './epsLiveClimate'
import type { EpsMapEnvironment, EpsMapInput } from '../eps/mapSurface'
import type { EpsBalance } from '../eps/stockMapBalance'
import { initialLayerState, withWindSpeedArrows } from '../components/map/layerStateInit'
import type { LayerState } from '../components/map/MapLayerPanel'
import type { EpsPreviewFrame, EpsPreviewMean, EpsPreviewStatus } from './epsPreview'
import type { startOurEpsPreview } from './ourEpsPreview'
import { deleteEpsCheckpoint, loadEpsCheckpoint } from './epsCheckpointStore'
import { encodeStockMapCheckpointFile, readStockMapCheckpointFile } from '../eps/stockMapCheckpointFile'
import { useEpsMapRaster } from '../viewers/map/useEpsMapRaster'
import { downloadBlob } from '../utils/downloadBlob'
import type { GcmInitialization } from '../eps/mapInitialization'
import { useGcmInitializationSettings } from '../stores/gcmInitializationSettings'

const loadOurEpsDemo = import.meta.env.VITE_OUR_WEB_EPS_PREVIEW === '1'
  ? () => import('./ourEpsPreview') : null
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
export function useOurEpsDemo(allowed: boolean, checkpointScope: string | null, source: EpsMapSource | null, autoRestore: boolean) {
  const enabled = allowed && loadOurEpsDemo !== null
  const [resolution, setResolution] = useState<StockSpectralResolution>(defaultStockSpectralResolution)
  const [runResolution, setRunResolution] = useState<StockSpectralResolution | null>(null)
  const [runEnvironment, setRunEnvironment] = useState<EpsMapEnvironment | null>(null)
  const [runSurface, setRunSurface] = useState<EpsMapInput['surface']['kind'] | null>(null)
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
  const [selection, selectPeriod] = useState<EpsPeriodSelection>('current')
  const [error, setError] = useState<string | null>(null)
  const [device, setDevice] = useState<string | null>(null)
  const [surface, setSurface] = useState<{ landCells: number; peakM: number } | null>(null)
  const [selectedLayers, setSelectedLayers] = useState(initialDemoLayers)
  const [smooth, setSmooth] = useState(false)
  const [requestedTemperature, setTemperatureKind] = useState<EpsTemperatureKind>('air2m')
  const [rates, setRates] = useState<{ stepsPerSecond: number; framesPerSecond: number } | null>(null)
  const counters = useRef({ step: 0, frames: 0 })
  const pending = useRef<AbortController | null>(null)
  const control = useRef<ReturnType<typeof startOurEpsPreview> | null>(null)
  const attempted = useRef<string | null>(null)
  const uploadRequest = useRef<AbortController | null>(null)
  const active = enabled && visible
  const runLocked = enabled && ['loading', 'running', 'pausing', 'paused'].includes(status)
  const period: 'current' | 'monthly' | 'annual' = typeof selection === 'number' ? 'monthly' : selection
  const displayed = (selection === 'annual' ? annualMean : typeof selection === 'number' ? monthlyMeans[selection] : result) ?? result
  const frame = displayed?.frame
  const temperatureKind = frame && epsTemperatureField(frame, requestedTemperature) ? requestedTemperature
    : frame && epsTemperatureField(frame, 'air2m') ? 'air2m' : 'lowest'
  const windSpeedAvailable = Boolean(frame && (frame.kind === 'instantaneous' || frame.windSpeedMs))
  const unavailableLayer = !windSpeedAvailable && selectedLayers.layers.windSpeed > 0 ? 'windSpeed'
    : !koppenYear && selectedLayers.layers.koppen > 0 ? 'koppen' : null
  const layers = unavailableLayer
    ? { layers: { ...selectedLayers.layers, [unavailableLayer]: 0, temperature: 1 } } : selectedLayers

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
    if (!enabled || !loadOurEpsDemo || !checkpointScope) return
    const selectedResolution = restart?.resolution ?? resolution
    const initializationStrategy = useGcmInitializationSettings.getState().strategy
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
    setRunEnvironment(null)
    setRunSurface(null)
    setInitialization(null)
    setBalance(null)
    setArchiveYear(null)
    setExportStatus(null)
    setStatus('loading')
    setVisible(true)
    void loadOurEpsDemo().then(async ({ startOurEpsPreview }) => {
      if (request.signal.aborted) return
      const source = await readInput()
      if (request.signal.aborted) return
      const input = restart ? restoreStockMapInput(source, restart) : source
      setRunEnvironment({ radiusM: input.radiusM, gravityMPerS2: input.gravityMPerS2, forcing: input.forcing })
      setRunSurface(input.surface.kind)
      control.current = startOurEpsPreview(input, selectedResolution, checkpointScope, initializationStrategy, {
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
  }, [checkpointScope, closeWorker, enabled, resolution, source?.raster])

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
  return { enabled, active, status, runLocked, result, monthlyMeans, annualMean, selection, period, selectPeriod, displayed, windSpeedAvailable,
    checkpointPending, checkpointInfo, checkpointError: checkpointError ?? (pendingSurface ? 'surfaceUnavailable' : null),
    downloadCheckpoint, uploadCheckpoint, uploading, uploadReady, clearing,
    archiveYear, exportClimate, exportStatus, readClimateArchive,
    error, device, surface, resolution, setResolution, runResolution, runEnvironment, runSurface, initialization, balance, grid, layers, setLayers,
    smooth, setSmooth, terrain, koppenYear, mapRaster, temperatureKind, setTemperatureKind, rates, countRenderedFrame,
    start, stop, exit, clear, pause: () => control.current?.pause(), resume: () => control.current?.resume() }
}

export type OurEpsDemo = ReturnType<typeof useOurEpsDemo>
