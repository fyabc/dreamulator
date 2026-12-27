import { api } from '../../api/client'
import { isStaticMode } from '../../api/mode'
import type { WorldTerrainInput, WorldTerrainRequest, WorldTerrainSample } from '../../workers/worldTerrainSource.worker'
import { terrainSourceFromBuildFiles } from './browserBuildTerrainSource'
import type { PackWindow } from './packCoords'
import type { TerrainConditionGrid } from './terrainConditions'
import { decodeWorldTerrainSource } from './worldTerrainSource'

export type WorldTerrainSelection = { world: string; planet: string; branch: string | null; window: PackWindow;
  browserWorld?: true; climateResult?: string }

// The region viewer can supply the already fetched truth for this selection.
// Never substitute its lower-resolution display fallback for TD input.
type TerrainInputSelection = WorldTerrainSelection & { truthBlob?: Blob }

export async function fetchWorldTerrainInput(selection: TerrainInputSelection, signal: AbortSignal): Promise<WorldTerrainInput | null> {
  const { world, planet, branch, browserWorld, climateResult } = selection
  if (isStaticMode() && !branch) {
    const { getProject } = await import('../../projects/projectStore')
    const project = await getProject(world)
    if (project && !project.published && project.build) {
      const input = await terrainSourceFromBuildFiles(project.build.files, planet)
      if (input) {
        signal.throwIfAborted()
        return input
      }
    }
  }
  let packet: Blob | null
  let png: WorldTerrainRequest['png']
  if (browserWorld) {
    if (!climateResult) return null
    const { getProject } = await import('../../projects/projectStore')
    const result = (await getProject(world))?.climateTrials?.find(({ metadata }) =>
      metadata.id === climateResult && metadata.planet === planet && metadata.branch === branch && metadata.surface.browser_heightmap)
    if (!result?.assets.terrain) throw new Error('Missing conditioning data for the selected climate result')
    packet = result.assets.terrain
    const { elevation_min_m: min, elevation_max_m: max } = result.metadata.surface
    png = { blob: result.assets.elevation, min, max }
  } else {
    packet = await api.getTerrainSource(world, planet, branch, signal)
  }
  if (!packet) return null
  const bytes = await packet.arrayBuffer()
  const source = decodeWorldTerrainSource(bytes)
  if (!source) return null
  const truth = source.truth && (selection.truthBlob ?? await api.getTruthPngBlob(world, planet, branch, signal))
  if (source.truth && !truth) throw new Error('Missing authoritative TD elevation')
  const native = !truth && !png && source.native ? await api.getTerrainNativeElevation(world, planet, branch, source.native, signal) : null
  signal.throwIfAborted()
  return { bytes, native, png, truth }
}

export async function sampleWorldTerrain<T>(input: WorldTerrainInput, sample: WorldTerrainSample, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  const worker = new Worker(new URL('../../workers/worldTerrainSource.worker.ts', import.meta.url), { type: 'module' })
  const workerScope = new AbortController()
  try {
    return await new Promise<T>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true, signal: workerScope.signal })
      worker.onmessage = ({ data }: MessageEvent<T | { error: string }>) => {
        if (typeof data === 'object' && data !== null && 'error' in data) reject(new Error(String(data.error)))
        else resolve(data as T)
      }
      worker.onerror = (event) => reject(new Error(event.message || 'Unable to prepare world TD inputs'))
      worker.onmessageerror = () => reject(new Error('Unable to read world TD inputs'))
      worker.postMessage({ ...input, ...sample } satisfies WorldTerrainRequest, [input.bytes])
    })
  } finally {
    workerScope.abort()
    worker.terminate()
  }
}

export async function loadWorldTerrainConditions(selection: TerrainInputSelection, signal: AbortSignal, coarse = 23,
  origin?: { row: number; col: number }, gridKm?: number) {
  const input = await fetchWorldTerrainInput(selection, signal)
  return input && sampleWorldTerrain<TerrainConditionGrid>(input,
    { kind: 'window', window: selection.window, coarseKm: coarse, origin, gridKm }, signal)
}
