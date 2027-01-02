import { useMapDisplaySettings, type KoppenBasis } from '../../stores/mapDisplaySettings'
import { useEffect, useRef, useState } from 'react'
import type { EpsDisplayTerrain, EpsKoppenYear, EpsLiveGrid } from '../../playground/epsLiveClimate'
import type { ClimateRasterTerrain } from './climateDownscale'
import type { EpsRasterReply, EpsRasterRequest } from './epsMapRaster.worker'

/** Prepare the terrain once and queue at most the newest requested full year. */
export function useEpsMapRaster(grid: EpsLiveGrid | null, model: EpsDisplayTerrain | null, raster: ClimateRasterTerrain | null,
  year: EpsKoppenYear | null) {
  const [deltaM, setDeltaM] = useState<Float32Array<ArrayBuffer> | null>(null)
  const basis = useMapDisplaySettings(s => s.koppenBasis)
  type Results = Partial<Record<KoppenBasis, Extract<EpsRasterReply, { type: 'koppen' }>>>
  const [results, setResults] = useState<Results>({})
  const [failed, setFailed] = useState<EpsRasterRequest['type'] | null>(null)
  const job = useRef<{ request: (value: EpsKoppenYear, basis: KoppenBasis) => void } | null>(null)

  useEffect(() => {
    setDeltaM(null)
    setResults({})
    setFailed(null)
    if (!grid || !model || !raster) return
    const worker = new Worker(new URL('./epsMapRaster.worker.ts', import.meta.url), { type: 'module' })
    let activeYear = 0
    const completed = { reference: 0, local: 0 }
    let pending: { climate: EpsKoppenYear; basis: KoppenBasis } | null = null
    let stopped = false
    const request = (climate: EpsKoppenYear, basis: KoppenBasis) => {
      if (stopped) return
      pending = null
      if (climate.year <= completed[basis]) return
      if (activeYear) {
        pending = { climate, basis }
        return
      }
      activeYear = climate.year
      setFailed(null)
      worker.postMessage({ type: 'classify', climate, basis } satisfies EpsRasterRequest)
    }
    job.current = { request }
    worker.onerror = () => { stopped = true; setFailed(activeYear ? 'classify' : 'prepare') }
    worker.onmessage = ({ data }: MessageEvent<EpsRasterReply>) => {
      if (data.type === 'terrain') setDeltaM(data.deltaM)
      if (data.type === 'koppen') {
        completed[data.basis] = data.year
        activeYear = 0
        setResults(prev => ({ ...prev, [data.basis]: data }))
      }
      if (data.type === 'error') {
        activeYear = 0
        stopped = data.phase === 'prepare'
        setFailed(data.phase)
      }
      if (!activeYear && pending) {
        const next = pending
        pending = null
        request(next.climate, next.basis)
      }
    }
    worker.postMessage({ type: 'prepare', grid, model, raster } satisfies EpsRasterRequest)
    return () => {
      stopped = true
      worker.terminate()
      job.current = null
    }
  }, [grid, model, raster])

  useEffect(() => {
    if (year) job.current?.request(year, basis)
  }, [grid, model, raster, year, basis])

  return { deltaM, koppen: year ? results[basis] ?? null : null, failed }
}
