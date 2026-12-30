import { useEffect, useMemo, useState } from 'react'
import type { MonthlyClimateData } from '../../api/monthlyClimate'
import type { YearlyClimateData } from '../../api/yearlyClimate'
import type { ClimateRasterTerrain } from './climateDownscale'
import { hasKoppenMonths } from './koppenDownscale'
import { makeTexture } from './layerBakes'
import type { CVTMesh } from './types'
import type { ClimateClassWorkerInput } from './climateClassDownscale.worker'
import { uccDownscaleSettings } from './uccDownscale'

export function useClimateClassDownscale(kind: 'koppen' | 'ucc' | null, enabled: boolean,
  monthly: MonthlyClimateData | null, yearly: YearlyClimateData | null,
  mesh: CVTMesh | null, cellIds: Uint32Array | null, meshWidth: number, meshHeight: number,
  seaLevelM: number, native: ClimateRasterTerrain | null,
  outputWidth = Math.min(meshWidth, 4096), outputHeight = Math.min(meshHeight, 2048)) {
  const ucc = useMemo(() => kind === 'ucc' && monthly ? uccDownscaleSettings(monthly, yearly) : null,
    [kind, monthly, yearly])
  const available = useMemo(() => !!(kind && mesh && monthly && hasKoppenMonths(monthly, mesh.cells.length) &&
    (kind === 'ucc' ? ucc : mesh.cells.some(cell => cell.koppen_class || Number.isFinite(cell.temperature_coldest_month_C)))),
    [kind, mesh, monthly, ucc])
  const input = useMemo<ClimateClassWorkerInput | null>(() => {
    if (!available || !enabled || !mesh || !cellIds || !monthly) return null
    const common = {
      cells: mesh.cells.map(({ id, elevation, water_class, is_lake, koppen_class }) => ({ id, elevation, water_class, is_lake, koppen_class })),
      cellIds, meshWidth, meshHeight, width: Math.min(outputWidth, 4096), height: Math.min(outputHeight, 2048),
      seaLevelM, native, tMonthly: monthly.tMonthly, pMonthly: monthly.pMonthly,
    }
    return ucc ? { ...common, kind: 'ucc', ...ucc } : { ...common, kind: 'koppen' }
  }, [available, enabled, ucc, mesh, cellIds, monthly, meshWidth, meshHeight, seaLevelM, native, outputWidth, outputHeight])
  const [cachedResult, setResult] = useState<{ input: ClimateClassWorkerInput; pixels: Uint8Array | null } | null>(null)
  const result = cachedResult?.input === input ? cachedResult : null

  useEffect(() => {
    if (!input || !enabled || result) return
    const worker = new Worker(new URL('./climateClassDownscale.worker.ts', import.meta.url), { type: 'module' })
    const finish = (pixels: Uint8Array | null) => {
      worker.terminate()
      setResult({ input, pixels })
    }
    worker.onmessage = ({ data }: MessageEvent<Uint8Array | null>) => finish(data)
    worker.onerror = () => finish(null)
    worker.postMessage(input)
    return () => worker.terminate()
  }, [input, enabled, result])

  const texture = useMemo(() => result?.pixels
    ? makeTexture(result.pixels, result.input.width, result.input.height, { nearestMag: true, rasterCoast: !!result.input.native, showLakes: true }) : null, [result])
  useEffect(() => () => texture?.dispose(), [texture])

  return { texture: enabled ? texture : null, available: Boolean(available && (!result || result.pixels)),
    pending: Boolean(input && enabled && !result) }
}
