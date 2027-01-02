import { hashKey } from '@tanstack/react-query'
import { api } from '../../api/client'
import { isStaticMode } from '../../api/mode'
import type { WorldTerrainInput, WorldTerrainRequest, WorldTerrainSample } from '../../workers/worldTerrainSource.worker'
import { terrainSourceFromBuildFiles, terrainSourceFromClimate } from './browserBuildTerrainSource'
import type { PackWindow } from './packCoords'
import type { TerrainConditionGrid } from './terrainConditions'
import { decodeWorldTerrainSource } from './worldTerrainSource'

export type WorldTerrainSelection = { world: string; planet: string; branch: string | null; window: PackWindow;
  browserWorld?: true; climateResult?: string; buildRevision?: string }

// The region viewer can supply the already fetched truth for this selection.
// Never substitute its lower-resolution display fallback for TD input.
type TerrainInputSelection = WorldTerrainSelection & { truthBlob?: Blob }

export async function regionalTrial(world: string, planet: string, branch: string | null, id: string) {
  const { getProject } = await import('../../projects/projectStore')
  const project = await getProject(world)
  const result = project?.climateTrials?.find(({ metadata }) =>
    metadata.id === id && metadata.planet === planet && metadata.branch === branch && metadata.surface.browser_heightmap)
  if (!project || !result) throw new Error('Missing climate result for the selected region')
  const { surface } = result.metadata
  if (!surface.truth?.hash || result.assets.terrain) return { ...result, view: undefined }
  const view = branch ? await (await import('../../projects/branchFiles')).branchView(project, branch, false) : project
  const map = view.build?.maps[planet]
  if (map?.truth?.hash !== surface.truth.hash || map.terrain_product?.cube_sha256 !== surface.terrain_product?.cube_sha256 ||
      map.terrain_product?.authority !== surface.terrain_product?.authority ||
      hashKey([map.elevation_import]) !== hashKey([surface.elevation_import]) ||
      map.truth.encoding?.scale_m !== surface.truth.encoding?.scale_m || map.truth.encoding?.offset_m !== surface.truth.encoding?.offset_m) {
    throw new Error('The saved trial requires a different terrain revision')
  }
  return { ...result, view }
}

async function nativeInput(view: import('../../projects/elevationProject').LocalProject, planet: string,
  branch: string | null, trial?: import('../../api/climateTrials').SavedBrowserEbm): Promise<WorldTerrainInput> {
  const { browserConditioning, browserTruth } = await import('../../projects/browserTerrain')
  const { packet, native } = await browserConditioning(view, planet, branch, trial)
  const bytes = await packet.arrayBuffer()
  const source = decodeWorldTerrainSource(bytes)
  const grid = trial?.metadata.surface.simulation_grid?.id
  if (!source || (trial && source.cells !== trial.metadata.cells) ||
      (grid && (!('grid' in source) || source.grid?.id !== grid))) {
    throw new Error('Invalid regional terrain packet')
  }
  const truth = source.truth && await browserTruth(view, planet, branch)
  if (source.truth && !truth) throw new Error('Missing authoritative TD elevation')
  return { bytes, native, truth }
}

async function trialTerrainInput(world: string, planet: string, branch: string | null, id: string, signal: AbortSignal) {
  const { metadata, assets, view } = await regionalTrial(world, planet, branch, id)
  signal.throwIfAborted()
  // A direct heightmap trial includes a packet bound to the original PNG.
  // Trials on built worlds store the exact mesh and monthly climate instead.
  if (assets.terrain) {
    const bytes = await assets.terrain.arrayBuffer()
    if (decodeWorldTerrainSource(bytes)?.cells !== metadata.cells) throw new Error('Invalid trial terrain packet')
    const { elevation_min_m: min, elevation_max_m: max } = metadata.surface
    return { bytes, native: null, png: { blob: assets.elevation, min, max } }
  }
  // inputs.mesh_sha256 identifies the pre-solver mesh. The archived mesh
  // includes trial output, so check the grid identity and cell count instead.
  if (!assets.mesh || !assets.monthly) throw new Error('Missing trial terrain inputs')
  if (view) return nativeInput(view, planet, branch, { metadata, assets })
  return terrainSourceFromClimate(assets.mesh, assets.monthly, metadata.cells, metadata.surface.simulation_grid?.id)
}

export async function fetchWorldTerrainInput(selection: TerrainInputSelection, signal: AbortSignal): Promise<WorldTerrainInput | null> {
  const { world, planet, branch, browserWorld, climateResult } = selection
  signal.throwIfAborted()
  if (isStaticMode() || browserWorld) {
    if (climateResult) {
      const input = await trialTerrainInput(world, planet, branch, climateResult, signal)
      signal.throwIfAborted()
      return input
    }
    const { getProject } = await import('../../projects/projectStore')
    const project = await getProject(world)
    if (browserWorld && (!project || project.published)) throw new Error('Missing browser world')
    if (project && !project.published) {
      // Use the map's inherited view. The mesh and monthly data need no expansion
      // of unrelated branch caches (settlements and native arrays).
      const view = branch ? await (await import('../../projects/branchFiles')).branchView(project, branch, false) : project
      signal.throwIfAborted()
      if (selection.buildRevision) {
        const { browserBuildRevision } = await import('../../projects/elevationProject')
        if (selection.buildRevision !== browserBuildRevision(view.build, planet)) throw new Error('Stale regional build')
      }
      if (!view.build && !branch) return null // An unbuilt heightmap can still supply elevation.
      const input = view.build?.maps[planet]?.truth?.hash
        ? await nativeInput(view, planet, branch)
        : view.build && await terrainSourceFromBuildFiles(view.build.files, planet)
      signal.throwIfAborted()
      if (!input) throw new Error('Missing conditioning data for the selected build')
      return input
    }
  }
  const packet = await api.getTerrainSource(world, planet, branch, signal)
  if (!packet) return null
  const bytes = await packet.arrayBuffer()
  const source = decodeWorldTerrainSource(bytes)
  if (!source) return null
  const truth = source.truth && (selection.truthBlob ?? await api.getTruthPngBlob(world, planet, branch, signal))
  if (source.truth && !truth) throw new Error('Missing authoritative TD elevation')
  const native = !truth && source.native ? await api.getTerrainNativeElevation(world, planet, branch, source.native, signal) : null
  signal.throwIfAborted()
  return { bytes, native, truth }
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
