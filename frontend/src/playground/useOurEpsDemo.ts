import { useCallback, useEffect, useRef, useState } from 'react'
import type { EpsInputReader } from '../viewers/map/useEpsMapSource'
import { defaultStockSpectralResolution, type StockSpectralResolution } from '../eps/stockSpectralGrid'
import { restoreStockMapInput, stockMapMonthHistory, type StockMapCheckpoint } from '../eps/stockMapCheckpoint'
import type { EpsLiveGrid } from './epsLiveClimate'
import type { EpsMapEnvironment } from '../eps/mapSurface'
import type { EpsBalance } from '../eps/stockMapBalance'
import { initialLayerState } from '../components/map/layerStateInit'
import type { LayerState } from '../components/map/MapLayerPanel'
import type { EpsPreviewFrame, EpsPreviewMonth, EpsPreviewStatus } from './epsPreview'
import type { startOurEpsPreview } from './ourEpsPreview'
import { loadEpsCheckpoint, saveEpsCheckpoint } from './epsCheckpointStore'
import { downloadBlob } from '../utils/downloadBlob'

const loadOurEpsDemo = import.meta.env.VITE_OUR_WEB_EPS_PREVIEW === '1'
  ? () => import('./ourEpsPreview') : null

function initialDemoLayers(): LayerState {
  const state = initialLayerState('temperature', false)
  return { layers: { ...state.layers, temperature: 1, winds: 1 } }
}

/** Own the independent run for as long as its world and branch stay open. */
export function useOurEpsDemo(allowed: boolean, checkpointScope: string | null) {
  const enabled = allowed && loadOurEpsDemo !== null
  const [resolution, setResolution] = useState<StockSpectralResolution>(defaultStockSpectralResolution)
  const [runResolution, setRunResolution] = useState<StockSpectralResolution | null>(null)
  const [runEnvironment, setRunEnvironment] = useState<EpsMapEnvironment | null>(null)
  const [balance, setBalance] = useState<EpsBalance | null>(null)
  const [archiveYear, setArchiveYear] = useState<number | null>(null)
  const [exportStatus, setExportStatus] = useState<'exporting' | 'failed' | null>(null)
  const [grid, setGrid] = useState<EpsLiveGrid | null>(null)
  const [visible, setVisible] = useState(false)
  const [status, setStatus] = useState<EpsPreviewStatus | 'idle'>('idle')
  const [savedCheckpoint, setSavedCheckpoint] = useState<StockMapCheckpoint | null>(null)
  const [checkpointStatus, setCheckpointStatus] = useState<'saving' | 'saved' | 'readError' | 'writeError' | null>(null)
  const [result, setResult] = useState<EpsPreviewFrame | null>(null)
  const [recentMonths, setRecentMonths] = useState<EpsPreviewMonth[]>([])
  const [selectedMonth, selectMonth] = useState<EpsPreviewMonth | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [device, setDevice] = useState<string | null>(null)
  const [surface, setSurface] = useState<{ landCells: number; peakM: number } | null>(null)
  const [layers, setLayers] = useState(initialDemoLayers)
  const [rates, setRates] = useState<{ stepsPerSecond: number; framesPerSecond: number } | null>(null)
  const counters = useRef({ step: 0, frames: 0 })
  const pending = useRef<AbortController | null>(null)
  const control = useRef<ReturnType<typeof startOurEpsPreview> | null>(null)
  const saving = useRef(false)
  const active = enabled && visible
  const runLocked = enabled && ['loading', 'running', 'pausing', 'paused'].includes(status)
  const months = selectedMonth && !recentMonths.includes(selectedMonth) ? [selectedMonth, ...recentMonths] : recentMonths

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
    setRecentMonths([])
    selectMonth(null)
    setStatus('idle')
    setRunResolution(null)
    setRunEnvironment(null)
    setBalance(null)
    setArchiveYear(null)
    setExportStatus(null)
    setCheckpointStatus(null)
    setError(null)
    setDevice(null)
    setSurface(null)
    setGrid(null)
    setLayers(initialDemoLayers())
  }, [closeWorker])

  useEffect(() => closeWorker, [closeWorker])
  useEffect(() => {
    if (!enabled) exit()
  }, [enabled, exit])
  useEffect(() => {
    if (!enabled || !checkpointScope) return
    let active = true
    void loadEpsCheckpoint(checkpointScope).then(value => {
      if (active) setSavedCheckpoint(previous => previous ?? value)
    }).catch(() => {
      if (active) setCheckpointStatus(previous => previous ?? 'readError')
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
  const start = (readInput: EpsInputReader, restart?: StockMapCheckpoint) => {
    if (!enabled || !loadOurEpsDemo) return
    const selectedResolution = restart?.resolution ?? resolution
    closeWorker()
    const request = new AbortController()
    pending.current = request
    counters.current = { step: 0, frames: 0 }
    setResult(null)
    setRecentMonths([])
    selectMonth(null)
    setSurface(null)
    setGrid(null)
    setDevice(null)
    setError(null)
    setCheckpointStatus(null)
    setRunResolution(selectedResolution)
    setRunEnvironment(null)
    setBalance(null)
    setArchiveYear(null)
    setExportStatus(null)
    setStatus('loading')
    setVisible(true)
    void loadOurEpsDemo().then(({ startOurEpsPreview }) => {
      if (request.signal.aborted) return
      const source = readInput()
      const input = restart ? restoreStockMapInput(source, restart) : source
      setRunEnvironment({ radiusM: input.radiusM, gravityMPerS2: input.gravityMPerS2, forcing: input.forcing })
      control.current = startOurEpsPreview(input, selectedResolution, {
        status: setStatus, frame: setResult, error: setError, device: setDevice,
        month: month => setRecentMonths(previous => [...previous.slice(1 - stockMapMonthHistory), month]),
        surface: (landCells, peakM) => setSurface({ landCells, peakM }),
        grid: setGrid,
        archiveReady: setArchiveYear,
        balance: setBalance,
        step: step => { counters.current.step = step },
      }, restart)
    }).catch(reason => {
      if (request.signal.aborted) return
      setError(reason instanceof Error ? reason.message : String(reason))
      setStatus('failed')
    })
  }
  const stop = () => {
    closeWorker()
    setStatus('stopped')
  }
  const save = async () => {
    const worker = control.current
    const request = pending.current
    if (!worker || !request || !checkpointScope || saving.current) return
    saving.current = true
    setCheckpointStatus('saving')
    try {
      const value = await worker.checkpoint()
      await saveEpsCheckpoint(checkpointScope, value)
      if (!request.signal.aborted) {
        setSavedCheckpoint(value)
        setCheckpointStatus('saved')
      }
    } catch {
      if (!request.signal.aborted) setCheckpointStatus('writeError')
    } finally {
      saving.current = false
    }
  }
  const restore = (readInput: EpsInputReader) => {
    if (!savedCheckpoint) return false
    start(readInput, savedCheckpoint)
    return true
  }
  /** Download the selected run's latest complete orbit, leaving the Worker running. */
  const exportClimate = async () => {
    const worker = control.current
    const request = pending.current
    if (!worker || !request || !checkpointScope || !archiveYear || exportStatus === 'exporting') return
    setExportStatus('exporting')
    try {
      const archive = await worker.exportClimate(archiveYear)
      if (!archive) throw new Error('No complete EPS climate window')
      if (request.signal.aborted) return
      const world = (JSON.parse(checkpointScope) as string[])[0]
      downloadBlob(archive, `${world}-eps-year-${archiveYear}.json`)
      setExportStatus(null)
    } catch {
      if (!request.signal.aborted) setExportStatus('failed')
    }
  }
  return { enabled, active, status, runLocked, result, months, selectedMonth, selectMonth, displayed: selectedMonth ?? result,
    savedCheckpoint, checkpointStatus, save, restore,
    archiveYear, exportClimate, exportStatus,
    error, device, surface, resolution, setResolution, runResolution, runEnvironment, balance, grid, layers, setLayers, rates, countRenderedFrame,
    start, stop, exit, pause: () => control.current?.pause(), resume: () => control.current?.resume() }
}

export type OurEpsDemo = ReturnType<typeof useOurEpsDemo>
