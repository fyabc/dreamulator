import { useEffect, useMemo, useRef, useState } from 'react'
import type { KoppenBasis } from '../../stores/mapDisplaySettings'
import type { MonthlyClimateData } from '../../api/monthlyClimate'
import type { YearlyClimateData } from '../../api/yearlyClimate'
import type { ClimateRasterTerrain } from './climateDownscale'
import { hasKoppenMonths } from './koppenDownscale'
import { onIdleMap } from './mapIdle'
import { loadCellIdMap } from './useCellIdMap'
import { makeTexture } from './layerBakes'
import type { CVTMesh } from './types'
import type { ClimateClassWorkerInput } from './climateClassDownscale.worker'
import { uccDownscaleSettings } from './uccDownscale'

// Immutable source arrays are replaced when a query or a trial is refreshed.
// Weak identities let us retain one RGBA image per requested basis without retaining its source
// grid, the ID raster or the worker's copy of the per-cell records.
const identities = new WeakMap<object, number>()
let nextIdentity = 1
function version(source: object | undefined | null) {
  if (!source) return 0
  if (!identities.has(source)) identities.set(source, nextIdentity++)
  return identities.get(source)!
}

export function climateClassKey(scope: string, kind: 'koppen' | 'ucc' | null,
  mesh: CVTMesh | null, monthly: MonthlyClimateData | null, yearly: YearlyClimateData | null,
  native: ClimateRasterTerrain | null, sea: number, meshWidth: number, meshHeight: number,
  width: number, height: number) {
  return JSON.stringify([scope, kind, version(mesh), version(monthly?.tMonthly), version(monthly?.pMonthly),
    kind === 'ucc' ? [version(yearly), version(monthly)] : null, version(native?.elevation),
    native?.width, native?.height, native?.minM, native?.maxM, native?.seaLevelM,
    sea, meshWidth, meshHeight, width, height])
}

export function useClimateClassDownscale(kind: 'koppen' | 'ucc' | null, enabled: boolean,
  warmKoppen: boolean,
  monthly: MonthlyClimateData | null, yearly: YearlyClimateData | null,
  scope: string, mesh: CVTMesh | null, cellIds: Uint32Array | null, meshWidth: number, meshHeight: number,
  seaLevelM: number, native: ClimateRasterTerrain | null,
  outputWidth = Math.min(meshWidth, 4096), outputHeight = Math.min(meshHeight, 2048),
  rainScale = 1) {
  const basis: KoppenBasis = rainScale === 1 ? 'reference' : 'local'
  const ucc = useMemo(() => kind === 'ucc' && monthly ? uccDownscaleSettings(monthly, yearly) : null,
    [kind, monthly, yearly])
  const available = useMemo(() => !!(kind && mesh && monthly && hasKoppenMonths(monthly, mesh.cells.length) &&
    (kind === 'ucc' ? ucc : mesh.cells.some(cell => cell.koppen_class || Number.isFinite(cell.temperature_coldest_month_C)))),
    [kind, mesh, monthly, ucc])
  const width = Math.min(outputWidth, 4096), height = Math.min(outputHeight, 2048)
  const key = climateClassKey(JSON.stringify([scope, rainScale]), kind, mesh, monthly, yearly, native,
    seaLevelM, meshWidth, meshHeight, width, height)
  type Entry = { key: string; pixels: Uint8Array | null; speculative?: boolean }
  const [results, setResults] = useState<Partial<Record<KoppenBasis, Entry>>>({})
  const cache = results[basis]
  // A failed warm-up never disables a user's explicit request.
  const failedWarmup = cache?.key === key && cache.speculative && !cache.pixels
  const result = cache?.key === key && !failedWarmup ? cache : null
  const pending = useRef<Worker | null>(null)
  // Turning smoothing off hides the picture but doesn't invalidate its inputs.
  useEffect(() => () => {
    pending.current?.terminate()
    pending.current = null
  }, [key])

  useEffect(() => {
    if (!available || !mesh || !monthly || pending.current || result) return
    const setResult = (entry: Entry) => setResults(prev => ({ ...prev, [basis]: entry }))
    const start = (ids: Uint32Array) => {
      if (pending.current) return
      let worker: Worker
      try {
        worker = new Worker(new URL('./climateClassDownscale.worker.ts', import.meta.url), { type: 'module' })
      } catch {
        if (enabled) setResult({ key, pixels: null })
        return
      }
      pending.current = worker
      const finish = (pixels: Uint8Array | null) => {
        if (pending.current !== worker) return
        worker.terminate()
        pending.current = null
        setResult({ key, pixels, speculative: !enabled })
      }
      worker.onmessage = ({ data }: MessageEvent<Uint8Array | null>) => finish(data)
      worker.onerror = worker.onmessageerror = () => finish(null)
      const common = {
        cells: mesh.cells.map(({ id, elevation, water_class, is_lake, koppen_class }) =>
          ({ id, elevation, water_class, is_lake, koppen_class })),
        cellIds: ids, meshWidth, meshHeight, width, height, seaLevelM, native,
        tMonthly: monthly.tMonthly, pMonthly: monthly.pMonthly,
      }
      const input: ClimateClassWorkerInput = ucc ? { ...common, kind: 'ucc', ...ucc } : { ...common, kind: 'koppen', rainScale }
      try {
        worker.postMessage(input)
      } catch {
        finish(null)
      }
    }
    if (enabled) {
      if (cellIds) start(cellIds)
      return
    }
    if (failedWarmup || !warmKoppen || kind !== 'koppen' || typeof Worker === 'undefined') return
    return onIdleMap(() => loadCellIdMap(mesh, meshWidth, meshHeight, true), start)
  }, [key, basis, rainScale, kind, enabled, warmKoppen, failedWarmup, available, result, mesh, monthly, cellIds,
    meshWidth, meshHeight, width, height, seaLevelM, native, ucc])

  const rasterCoast = !!native
  const texture = useMemo(() => result?.pixels
    ? makeTexture(result.pixels, width, height, { nearestMag: true, rasterCoast, showLakes: true }) : null,
    [result, width, height, rasterCoast])
  useEffect(() => () => texture?.dispose(), [texture])

  return { texture: enabled && cellIds ? texture : null, available: Boolean(available && (!result || result.pixels)),
    pending: Boolean(available && enabled && (!cellIds || !result)) }
}
