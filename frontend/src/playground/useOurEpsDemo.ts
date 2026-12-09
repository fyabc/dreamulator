import { useCallback, useEffect, useRef, useState } from 'react'
import type { EpsInputReader } from '../viewers/map/useEpsMapSource'
import type { StockSpectralResolution } from '../eps/stockSpectralGrid'
import type { EpsLiveGrid } from './epsLiveClimate'
import type { EpsMapForcing } from '../eps/mapForcing'
import { initialLayerState } from '../components/map/layerStateInit'
import type { LayerState } from '../components/map/MapLayerPanel'
import type { EpsPreviewFrame, EpsPreviewMonth, EpsPreviewStatus, startEpsPreview } from './epsPreview'

const loadOurEpsDemo = import.meta.env.VITE_OUR_WEB_EPS_PREVIEW === '1'
  ? () => import('./ourEpsPreview') : null

function initialDemoLayers(): LayerState {
  const state = initialLayerState('temperature', false)
  return { layers: { ...state.layers, temperature: 1, winds: 1 } }
}

/** Own the independent run for as long as its world and branch stay open. */
export function useOurEpsDemo(allowed: boolean) {
  const enabled = allowed && loadOurEpsDemo !== null
  const [resolution, setResolution] = useState<StockSpectralResolution>(21)
  const [grid, setGrid] = useState<EpsLiveGrid | null>(null)
  const [visible, setVisible] = useState(false)
  const [status, setStatus] = useState<EpsPreviewStatus | 'idle'>('idle')
  const [result, setResult] = useState<EpsPreviewFrame | null>(null)
  const [recentMonths, setRecentMonths] = useState<EpsPreviewMonth[]>([])
  const [selectedMonth, selectMonth] = useState<EpsPreviewMonth | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [device, setDevice] = useState<string | null>(null)
  const [surface, setSurface] = useState<{ landCells: number; peakM: number } | null>(null)
  const [forcing, setForcing] = useState<EpsMapForcing | null>(null)
  const [layers, setLayers] = useState(initialDemoLayers)
  const [rates, setRates] = useState<{ stepsPerSecond: number; framesPerSecond: number } | null>(null)
  const counters = useRef({ step: 0, frames: 0 })
  const pending = useRef<AbortController | null>(null)
  const control = useRef<ReturnType<typeof startEpsPreview> | null>(null)
  const active = enabled && visible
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
    setError(null)
    setDevice(null)
    setSurface(null)
    setGrid(null)
    setForcing(null)
    setLayers(initialDemoLayers())
  }, [closeWorker])

  useEffect(() => closeWorker, [closeWorker])
  useEffect(() => {
    if (!enabled) exit()
  }, [enabled, exit])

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
  const start = (readInput: EpsInputReader) => {
    if (!enabled || !loadOurEpsDemo) return
    closeWorker()
    const request = new AbortController()
    pending.current = request
    counters.current = { step: 0, frames: 0 }
    setResult(null)
    setRecentMonths([])
    selectMonth(null)
    setSurface(null)
    setGrid(null)
    setForcing(null)
    setDevice(null)
    setError(null)
    setStatus('loading')
    setVisible(true)
    void loadOurEpsDemo().then(({ startOurEpsPreview }) => {
      if (request.signal.aborted) return
      control.current = startOurEpsPreview(readInput(), resolution, {
        status: setStatus, frame: setResult, error: setError, device: setDevice,
        month: month => setRecentMonths(previous => [...previous.slice(-11), month]),
        surface: (landCells, peakM) => setSurface({ landCells, peakM }),
        forcing: setForcing, grid: setGrid,
        step: step => { counters.current.step = step },
      })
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
  return { enabled, active, status, result, months, selectedMonth, selectMonth, displayed: selectedMonth ?? result,
    error, device, surface, forcing, resolution, setResolution, grid, layers, setLayers, rates, countRenderedFrame,
    start, stop, exit, pause: () => control.current?.pause(), resume: () => control.current?.resume() }
}

export type OurEpsDemo = ReturnType<typeof useOurEpsDemo>
