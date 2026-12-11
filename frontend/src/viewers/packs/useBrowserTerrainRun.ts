/**
 * useBrowserTerrainRun — one run of the browser backend: its progress, its
 * result and cancellation. The run only progresses while the browser backend
 * is the one shown; leaving it cancels the run.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { HardwareGpu } from '../../compute/webGpuDevice'
import type { ElevationRaster } from './elevationRaster'
import type { TerrainConditionGrid } from './terrainConditions'
import type { TerrainProgress } from './terrainRefinement'
import type { TerrainRecipe } from './terrainRecommendation'
import { loadTerrainRefinement, terrainModelHash, terrainModelUrl } from './terrainModelSource'

export type CoarseTiming = readonly [firstMs: number, secondMs?: number]

export type ProgressState = {
  kind: 'running' | 'cancelling'
  progress: TerrainProgress
  startedAt: number
  phaseStartedAt: number
  cacheUnavailable: boolean
  coarseTiming?: CoarseTiming
}

export type TerrainRunState = ProgressState | { kind: 'idle' | 'cancelled' } |
  { kind: 'error'; progress: TerrainProgress; deviceLost: boolean; coarseTiming?: CoarseTiming } |
  { kind: 'completed'; elapsed: number; cacheUnavailable: boolean; coarseTiming?: CoarseTiming }

export interface BrowserTerrainJob {
  raster: ElevationRaster
  spanKm: number
  sea: number
  recipe: TerrainRecipe
  conditioning?: TerrainConditionGrid
}

export function useBrowserTerrainRun(active: boolean, scope?: string) {
  const controller = useRef<AbortController | null>(null)
  const [state, setState] = useState<TerrainRunState>({ kind: 'idle' })
  const cancel = useCallback(() => {
    controller.current?.abort()
    setState((current) => current.kind === 'running' ? { ...current, kind: 'cancelling' } : current)
  }, [])
  useEffect(() => () => {
    controller.current?.abort()
    controller.current = null
  }, [])
  useEffect(() => { if (!active) cancel() }, [active, cancel])
  // A run belongs to the selection it was started for.
  useEffect(() => { cancel() }, [scope, cancel])

  const run = async (job: BrowserTerrainJob, gpu: HardwareGpu,
    onResult: (raster: ElevationRaster, conditioning: TerrainConditionGrid | undefined) => void) => {
    if (controller.current) return
    const task = new AbortController()
    controller.current = task
    const startedAt = performance.now()
    let phaseStartedAt = startedAt
    let cacheUnavailable = false
    let coarseTiming: CoarseTiming | undefined
    let latest: TerrainProgress = { phase: 'prepare' }
    setState({ kind: 'running', progress: latest, startedAt, phaseStartedAt, cacheUnavailable })
    try {
      const base = new URL(`${terrainModelUrl.replace(/\/$/, '')}/`, new URL(import.meta.env.BASE_URL, window.location.href))
      if (base.protocol !== 'https:' && !(base.protocol === 'http:' && base.origin === window.location.origin)) {
        throw new Error('Invalid TD asset origin')
      }
      const { runTerrainRefinement } = await loadTerrainRefinement()
      task.signal.throwIfAborted()
      const result = await runTerrainRefinement({ base: base.href, hash: terrainModelHash, ...job }, gpu, task.signal, (progress) => {
        if (controller.current !== task || task.signal.aborted) return
        if (progress.phase !== latest.phase || progress.stage !== latest.stage) phaseStartedAt = performance.now()
        if (progress.phase === 'initialize' && !progress.reusable) cacheUnavailable = true
        if (progress.phase === 'tiles' && progress.stage === 'coarse' && progress.done === 0 && progress.inference?.status === 'completed') {
          const { done, runMs } = progress.inference
          if (done === 1) coarseTiming = [runMs]
          else if (done === 2 && coarseTiming) coarseTiming = [coarseTiming[0], runMs]
        }
        latest = progress
        setState({ kind: 'running', progress, startedAt, phaseStartedAt, cacheUnavailable, coarseTiming })
      })
      if (controller.current === task && !task.signal.aborted) {
        onResult(result, job.conditioning)
        setState({ kind: 'completed', elapsed: performance.now() - startedAt, cacheUnavailable, coarseTiming })
      }
    } catch (error) {
      if (controller.current === task) {
        if (!task.signal.aborted) console.error('Browser terrain refinement failed', error)
        setState(task.signal.aborted ? { kind: 'cancelled' } : { kind: 'error', progress: latest, coarseTiming,
          deviceLost: error instanceof DOMException && error.name === 'WebGpuDeviceLostError' })
      }
    } finally {
      if (controller.current === task) {
        if (task.signal.aborted) setState({ kind: 'cancelled' })
        task.abort()
        controller.current = null
      }
    }
  }
  return { state, run, cancel, busy: state.kind === 'running' || state.kind === 'cancelling' }
}
