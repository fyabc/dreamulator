import { useEffect, useRef, useState } from 'react'
import type { EpsDisplayTerrain, EpsKoppenYear, EpsLiveGrid } from '../../playground/epsLiveClimate'
import type { ClimateRasterTerrain } from './climateDownscale'
import type { EpsRasterReply, EpsRasterRequest } from './epsMapRaster.worker'

/** Prepare the terrain once and queue at most the newest requested full year. */
export function useEpsMapRaster(grid: EpsLiveGrid | null, model: EpsDisplayTerrain | null, raster: ClimateRasterTerrain | null,
  year: EpsKoppenYear | null) {
  const [deltaM, setDeltaM] = useState<Float32Array<ArrayBuffer> | null>(null)
  const [koppen, setKoppen] = useState<Extract<EpsRasterReply, { type: 'koppen' }> | null>(null)
  const [failed, setFailed] = useState<EpsRasterRequest['type'] | null>(null)
  const job = useRef<{ request: (value: EpsKoppenYear) => void } | null>(null)

  useEffect(() => {
    setDeltaM(null)
    setKoppen(null)
    setFailed(null)
    if (!grid || !model || !raster) return
    const worker = new Worker(new URL('./epsMapRaster.worker.ts', import.meta.url), { type: 'module' })
    let activeYear = 0
    let completedYear = 0
    let pending: EpsKoppenYear | null = null
    let stopped = false
    const request = (climate: EpsKoppenYear) => {
      if (stopped || climate.year <= Math.max(activeYear, completedYear)) return
      if (activeYear) {
        pending = climate
        return
      }
      activeYear = climate.year
      setFailed(null)
      worker.postMessage({ type: 'classify', climate } satisfies EpsRasterRequest)
    }
    job.current = { request }
    worker.onerror = () => { stopped = true; setFailed(activeYear ? 'classify' : 'prepare') }
    worker.onmessage = ({ data }: MessageEvent<EpsRasterReply>) => {
      if (data.type === 'terrain') setDeltaM(data.deltaM)
      if (data.type === 'koppen') {
        completedYear = data.year
        activeYear = 0
        setKoppen(data)
      }
      if (data.type === 'error') {
        completedYear = activeYear
        activeYear = 0
        stopped = data.phase === 'prepare'
        setFailed(data.phase)
      }
      if (!activeYear && pending) {
        const next = pending
        pending = null
        request(next)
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
    if (year) job.current?.request(year)
  }, [grid, model, raster, year])

  return { deltaM, koppen, failed }
}
