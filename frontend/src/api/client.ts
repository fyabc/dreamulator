import type { LifeSummary } from './lifeSummary'
import { validTrialGrid } from './climateTrials'
import type { Addition, Removal, Proposal } from '../stellar/structure'
import type { ClimateSummary } from './climateSummary'
import type { BodyUpdate, OrbitResult, OrbitUpdate } from '../stellar/orbit'
import type { StellarSettings, StellarUpdate } from '../stellar/model'
import type { UpgradeReport, UpgradeRequest } from '../projects/worldUpgrade'
import { isStaticMode } from './mode'
import type { PlateRotation } from '../viewers/map/plateMotion'
import { checkedMapResult, type MapResultMetadata } from './resultContract'
import { staticApi } from './staticClient'
import { readRegionCandidates, readTerrainWaterIndex, readTerrainWaterWindow, type TerrainWaterIndex, type TerrainWaterQuery, type TerrainWaterSite, type TerrainWaterSnapshot } from './terrainWater'
import { readTerrainPreview } from './terrainPreview'
import type { SystemCatalog } from './catalogAdapter'
import type { BuildGrid, BuildJob, BuildOptions, BuildPlan, BuildSummary } from './buildJobs'
import type { ParameterLabScope, ParameterLabState } from './parameterLab'
import { worldParametersPath, type WorldGridUpdate, type WorldParameters, type WorldParameterUpdate } from './worldParameters'
import type { BranchHistory, HistoryChange, WorldBranch } from './worldBranches'
import { mappingFormFields } from './elevationImport'
import type {
  ElevationImportResponse,
  ElevationImportTarget,
  ElevationMapping,
  ElevationPreviewResponse,
} from './elevationImport'
import { decodeMonthlyClimate, type MonthlyClimateData } from './monthlyClimate'
import { decodeYearlyClimate, type YearlyClimateData } from './yearlyClimate'
import type { ClimateTrialForcing, ClimateTrialJob, ClimateTrialOptions, ClimateTrialProducts, ClimateTrialResult, MapClimateInputs, SavedClimateTrial } from './climateTrials'
import i18n from '../i18n'
import type { CVTMesh, CVTVertex, CVTRegion, VoronoiCell } from '../viewers/map/types'
import type { PackHeightSource, PackMeta, PackSummary, ProbeResult, RefinementRepoStatus, RegionDevice, RegionRefinementJob,
  JointRequest, RegionRefinementPlan, RegionRefinementSource, RiverData } from '../viewers/packs/types'
import type { SkyBackground, SkyCulture, SkyEphemerisResult, SkyProgress, SkyQuery } from '../viewers/sky/types'
import { settlementDocument, type SettlementDocument, type SettlementPayload } from './settlements'
import type { CityCatalog, CityPlan } from './city'
import type { TemplateInfo } from '../projects/starterWorld'
import { resolveStarter, type StarterInput } from '../projects/worldCreation'

const base = import.meta.env.BASE_URL
export const API_BASE = `${base.startsWith('/') ? base.replace(/\/$/, '') : ''}/api`

function climateTrialsPath(world: string, planet: string) {
  return `/worlds/${encodeURIComponent(world)}/maps/${encodeURIComponent(planet)}/climate-trials`
}

function savedClimatePath(world: string, id?: string) {
  return `/worlds/${encodeURIComponent(world)}/climate-results${id ? `/${encodeURIComponent(id)}` : ''}`
}

/**
 * URL for a pack image served by /api/packs/{pack}/image/{path} — used
 * directly as an <img>/imageOverlay src (no fetch involved).
 */
export function packImageUrl(pack: string, path: string): string {
  return `${API_BASE}/packs/${encodeURIComponent(pack)}/image/${path}`
}

/** URL of the server-rendered topo composite (compose_rgb, no furniture). */
export function packTopoUrl(pack: string, original = false): string {
  return `${API_BASE}/packs/${encodeURIComponent(pack)}/topo.png${original ? '?source=input' : ''}`
}

// ---------------------------------------------------------------------------
// MessagePack CVT mesh loading (worker-based, non-blocking)
// ---------------------------------------------------------------------------

import { decodeMsgpackUrl } from '../workers/msgpackClient'
import type { ReportBytes } from './download'
import { composeColumnarMesh, composeColumnarMeshAsync, isColumnarMesh, readSimulationGrid } from './meshColumns'
import { mark } from '../utils/perf'

/** Fetch CVT mesh as MessagePack, decoded in a Web Worker (non-blocking). */
function fetchCvtMeshMsgPack(
  name: string,
  planetId: string,
  query: string,
): Promise<any> {
  const url = `${API_BASE}/worlds/${encodeURIComponent(name)}/maps/${encodeURIComponent(planetId)}/cvt-mesh${query}${query ? '&' : '?'}fmt=msgpack`
  mark('mesh-fetch-start')
  // gunzip=true: canonical meshes arrive as application/gzip (the worker
  // sniffs the magic bytes; plain msgpack passes through).
  return (decodeMsgpackUrl(url, true) as Promise<any>).finally(() => mark('mesh-fetch-end'))
}

// CVT mesh adapter — converts backend raw format to frontend typed format
// ---------------------------------------------------------------------------

/**
 * Adapt the raw backend CVT mesh JSON to the frontend CVTMesh type.
 *
 * Backend sends:
 * - vertices: [[x,y,z], ...] — raw 3D Cartesian arrays on unit sphere
 * - regions:  [[v0,v1,...], ...] — raw vertex index arrays
 * - cells:    VoronoiCell objects (full property set)
 *
 * Frontend expects:
 * - vertices: CVTVertex[] — {id, lon, lat}
 * - regions:  CVTRegion[] — {id, vertex_ids, plate_id, boundaries}
 */
function adaptCvtMesh(raw: any): CVTMesh | null {
  if (!raw || !raw.cells) return null

  // Vertices: worker-packed Float64Array (transferable handoff) or legacy
  // [x,y,z] arrays from the JSON fallback path → {id, lon, lat}
  let vertices: CVTVertex[]
  if (raw.verticesFlat instanceof Float64Array) {
    const flat: Float64Array = raw.verticesFlat
    vertices = new Array(flat.length / 3)
    for (let i = 0; i < vertices.length; i++) {
      const x = flat[i * 3]
      const y = flat[i * 3 + 1]
      const z = flat[i * 3 + 2]
      const r = Math.sqrt(x * x + y * y + z * z)
      vertices[i] = {
        id: i,
        lat: Math.asin(Math.max(-1, Math.min(1, y / Math.max(r, 1e-12)))) * (180 / Math.PI),
        lon: Math.atan2(z, x) * (180 / Math.PI),
      }
    }
  } else {
    vertices = (raw.vertices || []).map((v: number[], i: number) => {
      const [x, y, z] = v
      const r = Math.sqrt(x * x + y * y + z * z)
      const lat =
        Math.asin(Math.max(-1, Math.min(1, y / Math.max(r, 1e-12)))) *
        (180 / Math.PI)
      const lon = Math.atan2(z, x) * (180 / Math.PI)
      return { id: i, lon, lat }
    })
  }

  // Regions: worker-packed flat Int32Array + offsets, or legacy index arrays
  // → {id, vertex_ids, plate_id, boundaries}
  let regions: CVTRegion[]
  if (raw.regionsFlat instanceof Int32Array && raw.regionOffsets instanceof Uint32Array) {
    const flat: Int32Array = raw.regionsFlat
    const offsets: Uint32Array = raw.regionOffsets
    regions = new Array(offsets.length - 1)
    for (let i = 0; i < regions.length; i++) {
      regions[i] = {
        id: i,
        vertex_ids: Array.from(flat.subarray(offsets[i], offsets[i + 1])),
        plate_id: (raw.cells[i] as VoronoiCell | undefined)?.plate_id ?? null,
        boundaries: null,
      }
    }
  } else {
    regions = (raw.regions || []).map((r: number[], i: number) => ({
      id: i,
      vertex_ids: r,
      plate_id: (raw.cells[i] as VoronoiCell | undefined)?.plate_id ?? null,
      boundaries: null,
    }))
  }

  // adjacency is intentionally dropped: no frontend consumer reads it and
  // cloning the 200k-key dict cost ~0.4 s per load (2026-09-29 profile).
  return {
    ...(raw.grid !== undefined && { grid: readSimulationGrid(raw.grid, raw.cells.length) }),
    seed: raw.seed ?? 0,
    num_cells: raw.num_cells ?? 0,
    jitter_sigma: raw.jitter_sigma,
    lloyd_iterations: raw.lloyd_iterations,
    cells: (raw.cells ?? []) as VoronoiCell[],
    vertices,
    regions,
  }
}

/** adaptCvtMesh wrapped with perf marks (main-thread vertex conversion). */
async function timedAdaptCvtMesh(raw: any): Promise<CVTMesh | null> {
  mark('mesh-adapt-start')
  try {
    return isColumnarMesh(raw) ? await composeColumnarMeshAsync(raw) : adaptCvtMesh(raw)
  } finally {
    mark('mesh-adapt-end')
  }
}

interface ApiResponse<T> {
  ok: boolean
  data: T
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

async function responseError(response: Response): Promise<ApiError> {
  const status = response.status
  const body = await response.json().catch(() => null)
  const message = body?.detail || body?.error
  const unavailable = status >= 500 || status === 429
  return new ApiError(status, message || (unavailable
    ? i18n.t('worlds:status.staticData.unavailable', { status })
    : `HTTP ${status}`))
}

async function fetchJson<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}${url}`, {
    headers: {
      'Content-Type': 'application/json',
      ...options?.headers,
    },
    ...options,
  })

  if (!response.ok) {
    throw await responseError(response)
  }

  // Handle 204 No Content
  if (response.status === 204) {
    return undefined as T
  }

  const body = await response.json()

  // Unwrap { ok, data } envelope if present
  if (body && typeof body === 'object' && 'ok' in body && 'data' in body) {
    return (body as ApiResponse<T>).data
  }

  return body as T
}

// ---------------------------------------------------------------------------
// SSE narration (API mode only)
// ---------------------------------------------------------------------------

export interface NarrateUsage {
  input_tokens: number
  output_tokens: number
  total_tokens: number
}

export interface NarrateStreamOptions {
  branch?: string
  model?: string
  maxTokens?: number
}

/**
 * Stream narration for a world via SSE.
 * Returns a cleanup function that aborts the stream when called.
 * Only available in API mode — throws in static mode.
 */
export function narrateWorldStream(
  name: string,
  onDelta: (text: string) => void,
  onDone: (usage: NarrateUsage) => void,
  onError: (error: string) => void,
  options?: NarrateStreamOptions,
): () => void {
  if (isStaticMode()) {
    onError('AI narration is not available in static mode')
    return () => {}
  }

  const controller = new AbortController()

  ;(async () => {
    try {
      const response = await fetch(`${API_BASE}/worlds/${name}/narrate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          branch: options?.branch ?? null,
          model: options?.model ?? null,
          max_tokens: options?.maxTokens ?? 32768,
        }),
        signal: controller.signal,
      })

      if (!response.ok) {
        onError((await responseError(response)).message)
        return
      }

      if (!response.body) { onError(i18n.t('narrate.emptyResponse')); return }
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''

      while (true) {
        const { done, value } = await reader.read()
        if (done) break

        buffer += decoder.decode(value, { stream: true })
        const events = buffer.split('\n\n')
        buffer = events.pop() || ''

        for (const event of events) {
          if (!event.trim() || event.startsWith(':')) continue

          const typeMatch = event.match(/^event:\s*(.+)$/m)
          const dataMatch = event.match(/^data:\s*(.+)$/m)
          if (!typeMatch || !dataMatch) continue

          const eventType = typeMatch[1].trim()
          const data = JSON.parse(dataMatch[1])

          if (eventType === 'delta') {
            onDelta(data.text)
          } else if (eventType === 'done') {
            onDone(data as NarrateUsage)
          } else if (eventType === 'error') {
            onError(data.detail || 'Unknown error')
          }
        }
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return
      onError(err instanceof Error ? err.message : String(err))
    }
  })()

  return () => controller.abort()
}

// ---------------------------------------------------------------------------
// Unified API object — delegates to static or live API based on mode
// ---------------------------------------------------------------------------

/** Fetch a binary blob from the API. */
async function fetchBlob(url: string, signal?: AbortSignal): Promise<Blob> {
  const response = await fetch(`${API_BASE}${url}`, { signal })
  if (!response.ok) {
    throw await responseError(response)
  }
  return response.blob()
}

/** POST a file plus form fields; throws with the server's `detail` on failure. */
async function fetchForm<T>(
  url: string,
  file: Blob,
  fields: Record<string, string>,
  signal?: AbortSignal,
): Promise<T> {
  const formData = new FormData()
  formData.append('file', file)
  for (const [key, value] of Object.entries(fields)) formData.append(key, value)
  const response = await fetch(`${API_BASE}${url}`, { method: 'POST', body: formData, signal })
  if (!response.ok) {
    const error = await response.json().catch(() => ({ detail: `HTTP ${response.status}` }))
    const detail = typeof error.detail === 'string' ? error.detail : JSON.stringify(error.detail)
    throw new Error(detail || `HTTP ${response.status}`)
  }
  return (await response.json()) as T
}

/** Write operations that are only available in API mode. */
const liveOnlyApi = {
  createWorld: (name: string, template?: string, seed?: number, title?: string, num_cells?: number, parameters?: Record<string, number>, plate_algorithm?: StarterInput['plate_algorithm'], naming?: StarterInput['naming'], civilization_level?: 1 | 2, truth_face_pixels?: number) =>
    fetchJson<any>('/worlds', {
      method: 'POST',
      body: JSON.stringify({ name, template, seed, title, num_cells, parameters, plate_algorithm, naming, civilization_level, truth_face_pixels }),
    }),

  deleteWorld: (name: string) =>
    fetchJson<void>(`/worlds/${name}`, { method: 'DELETE' }),

  deleteBranch: (world: string, branch: string) =>
    fetchJson<void>(`/worlds/${encodeURIComponent(world)}/branches/${encodeURIComponent(branch)}`, { method: 'DELETE' }),

  validateWorld: (name: string) =>
    fetchJson<{ ok: boolean; errors: string[] }>(`/worlds/${name}/validate`),

  buildWorld: (name: string, engine?: string, options: Omit<BuildOptions, 'engine'> = {}) =>
    fetchJson<BuildSummary>(`/worlds/${encodeURIComponent(name)}/build`, {
      method: 'POST',
      body: JSON.stringify({ ...options, engine }),
    }),

  getBuildGrid: (name: string, branch?: string | null) => {
    const query = branch ? `?branch=${encodeURIComponent(branch)}` : ''
    return fetchJson<BuildGrid>(`/worlds/${encodeURIComponent(name)}/build-grid${query}`, {
      cache: 'no-store',
    })
  },

  startBuildJob: (name: string, options: BuildOptions = {}) =>
    fetchJson<BuildJob>(`/worlds/${encodeURIComponent(name)}/build-jobs`, {
      method: 'POST',
      body: JSON.stringify(options),
    }),

  getBuildPlan: (name: string, branch?: string | null): Promise<BuildPlan> => {
    const query = branch ? `?branch=${encodeURIComponent(branch)}` : ''
    return fetchJson<BuildPlan>(`/worlds/${encodeURIComponent(name)}/build-plan${query}`, {
      cache: 'no-store',
    })
  },

  getBuildJob: (name: string, jobId: string): Promise<BuildJob> =>
    fetchJson<BuildJob>(`/worlds/${encodeURIComponent(name)}/build-jobs/${encodeURIComponent(jobId)}`, {
      cache: 'no-store',
    }),

  getParameterLab: (name: string, planet: string | null, branch: string | null, scope: ParameterLabScope = 'world') => {
    const query = new URLSearchParams()
    if (planet) query.set('planet', planet)
    if (branch) query.set('branch', branch)
    if (scope === 'climate') query.set('scope', scope)
    const suffix = query.size ? `?${query}` : ''
    return fetchJson<ParameterLabState>(`/worlds/${encodeURIComponent(name)}/parameter-lab${suffix}`, {
      cache: 'no-store',
    })
  },

  saveParameterLab: (
    name: string,
    planet: string | null,
    branch: string | null,
    revision: string,
    values: Record<string, number>,
    scope: ParameterLabScope = 'world',
  ) => {
    const query = new URLSearchParams()
    if (planet) query.set('planet', planet)
    if (branch) query.set('branch', branch)
    if (scope === 'climate') query.set('scope', scope)
    const suffix = query.size ? `?${query}` : ''
    return fetchJson<ParameterLabState>(`/worlds/${encodeURIComponent(name)}/parameter-lab${suffix}`, {
      method: 'PUT',
      body: JSON.stringify({ revision, values }),
    })
  },

  saveParameterLabBranch: (
    name: string,
    planet: string | null,
    branch: string | null,
    branchName: string,
    values: Record<string, number>,
    revision?: { world?: string; climate?: string },
    drafts?: { climate?: Record<string, number>; grid?: WorldGridUpdate },
  ) => {
    const query = new URLSearchParams()
    if (planet) query.set('planet', planet)
    if (branch) query.set('branch', branch)
    const suffix = query.size ? `?${query}` : ''
    return fetchJson<ParameterLabState>(
      `/worlds/${encodeURIComponent(name)}/parameter-lab/branch${suffix}`,
      { method: 'POST', body: JSON.stringify({ name: branchName, values,
        revision: revision?.world, climate_revision: revision?.climate,
        climate_values: drafts?.climate, grid: drafts?.grid }) },
    )
  },

  // ---- Map write operations ----

  saveElevation: (world: string, planetId: string, pngBlob: Blob, branch?: string | null) => {
    const formData = new FormData()
    formData.append('file', pngBlob, 'elevation.png')
    const params = branch ? `?branch=${encodeURIComponent(branch)}` : ''
    return fetch(`${API_BASE}/worlds/${world}/maps/${planetId}/elevation${params}`, {
      method: 'POST',
      body: formData,
    }).then((r) => r.json())
  },

  /**
   * Import a heightmap under an explicit mapping.  A null mapping lets the
   * backend choose (the map's own scale); the response `mapping` is what was used.
   */
  importElevation: (
    world: string,
    planetId: string,
    file: File,
    branch?: string | null,
    mapping: ElevationMapping | null = null,
    notes?: string,
  ) => {
    const fields = mappingFormFields(mapping)
    if (notes) fields.notes = notes
    const params = branch ? `?branch=${encodeURIComponent(branch)}` : ''
    return fetchForm<ElevationImportResponse>(
      `/worlds/${encodeURIComponent(world)}/maps/${encodeURIComponent(planetId)}/import-elevation${params}`,
      file,
      fields,
    )
  },

  /**
   * Preview an import without writing anything.  Without a target (a world
   * that does not exist yet) the output keeps the source size.
   */
  previewElevationImport: (
    file: File,
    mapping: ElevationMapping | null,
    target: ElevationImportTarget | null = null,
    signal?: AbortSignal,
  ) => {
    const qs = new URLSearchParams()
    if (target) {
      qs.set('world', target.world)
      qs.set('planet_id', target.planetId)
      if (target.branch) qs.set('branch', target.branch)
    }
    const query = qs.toString() ? `?${qs.toString()}` : ''
    return fetchForm<ElevationPreviewResponse>(
      `/elevation-preview${query}`,
      file,
      mappingFormFields(mapping),
      signal,
    )
  },

  uploadGeographyRaster: (world: string, file: File, branch?: string | null) => {
    const formData = new FormData()
    formData.append('file', file)
    const params = branch ? `?branch=${encodeURIComponent(branch)}` : ''
    return fetch(`${API_BASE}/worlds/${world}/geography-raster${params}`, {
      method: 'POST',
      body: formData,
    }).then((r) => r.json())
  },

  saveVoronoi: (world: string, planetId: string, network: any, branch?: string | null) => {
    const params = branch ? `?branch=${encodeURIComponent(branch)}` : ''
    return fetchJson<any>(`/worlds/${world}/maps/${planetId}/voronoi${params}`, {
      method: 'POST',
      body: JSON.stringify(network),
    })
  },

  savePlates: (world: string, planetId: string, plates: any[], branch?: string | null) => {
    const params = branch ? `?branch=${encodeURIComponent(branch)}` : ''
    return fetchJson<any>(`/worlds/${world}/maps/${planetId}/plates${params}`, {
      method: 'POST',
      body: JSON.stringify(plates),
    })
  },

  generateTerrain: (
    world: string,
    planetId: string,
    params: Record<string, any> = {},
    branch?: string | null,
  ) => {
    const qs = branch ? `?branch=${encodeURIComponent(branch)}` : ''
    return fetchJson<any>(`/worlds/${world}/maps/${planetId}/generate${qs}`, {
      method: 'POST',
      body: JSON.stringify(params),
    })
  },

  deleteMap: (world: string, planetId: string, branch?: string | null) => {
    const params = branch ? `?branch=${encodeURIComponent(branch)}` : ''
    return fetchJson<void>(`/worlds/${world}/maps/${planetId}${params}`, {
      method: 'DELETE',
    })
  },
}

/** Read operations available in both modes. */
const readApi = {
  settingFiles: (name: string) => isStaticMode()
    ? staticApi.settingFiles(name)
    : fetchJson<import('../projects/settingFiles').SettingsFiles>(
      '/worlds/' + encodeURIComponent(name) + '/setting-files', { cache: 'no-store' }),

  saveSettingFile: (name: string, change: import('../projects/settingFiles').NoteChange) => isStaticMode()
    ? staticApi.saveSettingFile(name, change)
    : fetchJson<void>('/worlds/' + encodeURIComponent(name) + '/setting-files',
      { method: 'PUT', body: JSON.stringify(change) }),

  listWorlds: () =>
    isStaticMode() ? staticApi.listWorlds() : fetchJson<string[]>('/worlds'),

  getWorld: (name: string) =>
    isStaticMode() ? staticApi.getWorld(name) : fetchJson<any>(`/worlds/${name}`),

  getWorldSnapshotUrl: (name: string) =>
    isStaticMode() ? staticApi.getWorldSnapshotUrl() : `${API_BASE}/worlds/${encodeURIComponent(name)}/snapshot`,

  getStellarSystem: (name: string, branch?: string | null) =>
    isStaticMode()
      ? staticApi.getStellarSystem(name, branch)
      : fetchJson<any>(
          `/worlds/${name}/stellar${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`,
        ),

  getPlanets: (name: string, branch?: string | null) =>
    isStaticMode()
      ? staticApi.getPlanets(name, branch)
      : fetchJson<any[]>(
          `/worlds/${name}/planets${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`,
        ),

  getSystemCatalog: (name: string, branch?: string | null) =>
    isStaticMode()
      ? staticApi.getSystemCatalog(name, branch)
      : fetchJson<SystemCatalog>(
          `/worlds/${name}/system-catalog${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`,
        ),

  getHabitableZones: (name: string, branch?: string | null) =>
    isStaticMode()
      ? staticApi.getHabitableZones(name, branch)
      : fetchJson<any>(
          `/worlds/${name}/habitable-zones${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`,
        ),

  getLifeSummary: (name: string, branch?: string | null) =>
    isStaticMode()
      ? staticApi.getLifeSummary(name, branch)
      : fetchJson<LifeSummary>(
          `/worlds/${encodeURIComponent(name)}/life-summary${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`,
        ),

  getClimateSummary: (name: string, branch?: string | null) =>
    isStaticMode()
      ? staticApi.getClimateSummary(name, branch)
      : fetchJson<ClimateSummary | null>(
          `/worlds/${encodeURIComponent(name)}/climate/summary${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`,
        ),

  getClimate: (name: string, branch?: string | null) =>
    isStaticMode()
      ? staticApi.getClimate(name, branch)
      : fetchJson<any>(
          `/worlds/${name}/climate${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`,
        ),

  getEcology: (name: string, branch?: string | null) =>
    isStaticMode()
      ? staticApi.getEcology(name, branch)
      : fetchJson<any>(
          `/worlds/${name}/ecology${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`,
        ),

  getPlanet: (name: string, planetId: string) =>
    isStaticMode()
      ? Promise.reject(new Error('getPlanet not available in static mode'))
      : fetchJson<any>(`/worlds/${name}/planets/${planetId}`),

  listBranches: (name: string) =>
    isStaticMode()
      ? staticApi.listBranches(name)
      : fetchJson<WorldBranch[]>(`/worlds/${encodeURIComponent(name)}/branches`),

  // Legacy civilization document methods (delegate to generic layer-documents)
  listCivilizationDocuments: (name: string, branch?: string | null) =>
    readApi.listLayerDocuments(name, 'civilization', branch),

  getCivilizationDocument: (name: string, filename: string, branch?: string | null) =>
    readApi.getLayerDocument(name, 'civilization', filename, branch),

  // ---- Layer documents (generalized for any layer) ----

  listLayerDocuments: (name: string, layer: string, branch?: string | null) =>
    isStaticMode()
      ? staticApi.listLayerDocuments(name, layer, branch)
      : fetchJson<any[]>(
          `/worlds/${name}/layer-documents/${layer}${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`,
        ),

  getLayerDocument: (name: string, layer: string, filename: string, branch?: string | null) =>
    isStaticMode()
      ? staticApi.getLayerDocument(name, layer, filename, branch)
      : fetchJson<any>(
          `/worlds/${name}/layer-documents/${layer}/${encodeURIComponent(filename)}${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`,
        ),

  // ---- Design documents (non-layer, cross-cutting design notes) ----

  listDesignDocuments: (name: string, branch?: string | null) =>
    isStaticMode()
      ? staticApi.listDesignDocuments(name, branch)
      : fetchJson<any[]>(
          `/worlds/${name}/design-documents${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`,
        ),

  getDesignDocument: (name: string, filename: string, branch?: string | null) =>
    isStaticMode()
      ? staticApi.getDesignDocument(name, filename, branch)
      : fetchJson<any>(
          `/worlds/${name}/design-documents/${encodeURIComponent(filename)}${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`,
        ),

  // ---- Map read operations ----

  // Both backends return the complete, branch-first map list.
  listMapPlanets: (name: string, branch?: string | null) =>
    isStaticMode()
      ? staticApi.listMapPlanets(name, branch)
      : fetchJson<string[]>(
          `/worlds/${name}/maps${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`,
        ),

  // Static exports may also include a layer index for on-demand loading.
  getMapMeta: (name: string, planetId: string, branch?: string | null) =>
    isStaticMode()
      ? staticApi.getMapMeta(name, planetId, branch)
      : fetchJson<MapResultMetadata>(
          `/worlds/${name}/maps/${planetId}/meta${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`,
        ).then(checkedMapResult),

  getTerrainPreview: (world: string, planet: string, parent: string, branch?: string | null) => {
    if (isStaticMode()) return staticApi.getTerrainPreview(world, planet, parent, branch)
    return readTerrainPreview(file => readApi.nativeTerrainUrl(world, planet, `preview/${file}`, branch), planet, parent)
  },

  getRegionCandidates: async (world: string, planet: string, branch?: string | null): Promise<TerrainWaterIndex | null> => {
    if (isStaticMode()) return staticApi.getRegionCandidates(world, planet, branch)
    return readRegionCandidates(readApi.nativeTerrainUrl(world, planet, 'sheets/index.json', branch), planet)
  },

  flightSheetUrl: (world: string, planet: string, digest: string, branch?: string | null): string => {
    if (isStaticMode()) return staticApi.flightSheetUrl(world, planet, digest, branch)
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('terrain_water_invalid_digest')
    return new URL(readApi.nativeTerrainUrl(world, planet, `flights/${digest}.msgpack`, branch),document.baseURI).href
  },

  // Keep the full packet for decodeSheet, including sparse lake levels when available.
  getRegionSheet: async (world: string, planet: string, digest: string, branch?: string | null): Promise<ArrayBuffer> => {
    if (isStaticMode()) return staticApi.getRegionSheet(world, planet, digest, branch)
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('terrain_water_invalid_digest')
    const res = await fetch(readApi.nativeTerrainUrl(world, planet, `sheets/${digest}.msgpack`, branch))
    if (!res.ok) throw new Error('terrain_water_missing')
    return res.arrayBuffer()
  },

  // water_overview pins the same validated packet for global and regional views.
  getRegionOverview: async (world: string, planet: string, parent: string, branch?: string | null, signal?: AbortSignal): Promise<ArrayBuffer> => {
    if (isStaticMode()) return staticApi.getRegionOverview(world, planet, parent, branch, signal)
    if (!/^[a-f0-9]{64}$/.test(parent)) throw new Error('terrain_water_invalid_digest')
    const res = await fetch(readApi.nativeTerrainUrl(world, planet, `overview/${parent}.msgpack`, branch), { signal })
    if (!res.ok) throw new Error('terrain_water_missing')
    return res.arrayBuffer()
  },

  getRegionGround: async (world: string, planet: string, digest: string, branch?: string | null, signal?: AbortSignal, tier?: '720m' | '90m' | '30m'): Promise<ArrayBuffer> => {
    if (isStaticMode()) return staticApi.getRegionGround(world, planet, digest, branch, signal, tier)
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('terrain_water_invalid_digest')
    const res = await fetch(readApi.nativeTerrainUrl(world, planet, `ground/${digest}${tier ? "." + tier : ""}.msgpack`, branch), { signal })
    if (!res.ok) throw new Error('terrain_water_missing')
    return res.arrayBuffer()
  },

  getTerrainWaterIndex: (world: string, planet: string, branch?: string | null): Promise<TerrainWaterIndex | null> => {
    if (isStaticMode()) return staticApi.getTerrainWaterIndex(world, planet, branch)
    return readTerrainWaterIndex(readApi.nativeTerrainUrl(world, planet, 'windows/index.json', branch), planet)
  },

  getTerrainWaterWindow: (world: string, planet: string, parent: string, digest: string, branch?: string | null, pair?: string, allowFallback = false, requireStrict = false): Promise<TerrainWaterSnapshot | null> => {
    if (isStaticMode()) return staticApi.getTerrainWaterWindow(world, planet, parent, digest, branch, pair, allowFallback, requireStrict)
    const url = readApi.nativeTerrainUrl(world, planet, `windows/${digest}.json`, branch)
    return readTerrainWaterWindow(url, planet, parent, digest, pair, allowFallback, requireStrict)
  },

  queryTerrainWaterSite: (world: string, planet: string, query: TerrainWaterQuery, branch?: string | null) => {
    if (isStaticMode()) return staticApi.queryTerrainWaterSite(world, planet, query, branch)
    const suffix = branch ? `?branch=${encodeURIComponent(branch)}` : ''
    return fetchJson<TerrainWaterSite>(
      `/worlds/${encodeURIComponent(world)}/maps/${encodeURIComponent(planet)}/terrain-pyramid/site${suffix}`,
      { method: 'POST', body: JSON.stringify(query) },
    )
  },

  cloudAtlasUrl: (world: string, planet: string, branch?: string | null) => {
    if (isStaticMode()) return staticApi.cloudAtlasUrl(world, planet, branch)
    const query = branch ? `?branch=${encodeURIComponent(branch)}` : ''
    return `${API_BASE}/worlds/${encodeURIComponent(world)}/maps/${encodeURIComponent(planet)}/cloud-atlas.png${query}`
  },

  nativeTerrainUrl: (world: string, planet: string, asset: string, branch?: string | null) => {
    if (isStaticMode()) return staticApi.nativeTerrainUrl(world, planet, asset, branch)
    const query = branch ? `?branch=${encodeURIComponent(branch)}` : ''
    return `${API_BASE}/worlds/${encodeURIComponent(world)}/maps/${encodeURIComponent(planet)}/terrain-pyramid/${asset}${query}`
  },

  getElevationPreview: (name: string, planet: string, branch?: string | null, signal?: AbortSignal) =>
    isStaticMode()
      ? staticApi.getElevationPreview(name, planet, branch, signal)
      : fetchBlob('/worlds/' + encodeURIComponent(name) + '/maps/' + encodeURIComponent(planet) +
          '/elevation?preview=true' + (branch ? '&branch=' + encodeURIComponent(branch) : ''), signal),

  getExploreSurface: (...args: Parameters<typeof staticApi.getExploreSurface>) =>
    isStaticMode() ? staticApi.getExploreSurface(...args) : null,

  getElevationBlob: (name: string, planetId: string, branch?: string | null, report?: ReportBytes, signal?: AbortSignal) =>
    isStaticMode()
      ? staticApi.getElevationBlob(name, planetId, branch, report, signal)
      : fetchBlob(
          `/worlds/${name}/maps/${planetId}/elevation${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`,
        ),

  getCubeTerrain: (name: string, planet: string, branch: string | null, revision: string, size: number, signal?: AbortSignal) =>
    isStaticMode() ? staticApi.getCubeTerrain(name, planet, branch, revision, size, signal) : fetchBlob(
      `/worlds/${encodeURIComponent(name)}/maps/${encodeURIComponent(planet)}/cube/${revision}/${size}${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`, signal,
    ),

  /** Elevation truth as a 16-bit PNG (the browser rendition of terrain/truth.tif). */
  getTruthPngBlob: (name: string, planetId: string, branch?: string | null, signal?: AbortSignal) =>
    isStaticMode()
      ? staticApi.getTruthPngBlob(name, planetId, branch, signal)
      : fetchBlob(
          `/worlds/${encodeURIComponent(name)}/maps/${encodeURIComponent(planetId)}/truth${
            branch ? `?branch=${encodeURIComponent(branch)}` : ''
          }`,
          signal,
        ),

  getObservedKoppen: (world: string, planet: string, branch: string | null, signal: AbortSignal) =>
    isStaticMode() ? staticApi.getObservedKoppen(world, planet, branch, signal) : fetchBlob(
      `/worlds/${encodeURIComponent(world)}/maps/${encodeURIComponent(planet)}/koppen-observed${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`, signal,
    ),

  // Both transports pass the TD packet to decodeWorldTerrainSource for grid validation.
  getTerrainSource: (world: string, planet: string, branch: string | null, signal: AbortSignal) =>
    isStaticMode() ? staticApi.getTerrainSource(world, planet, branch, signal) : fetchBlob(
      `/worlds/${encodeURIComponent(world)}/maps/${encodeURIComponent(planet)}/td-source${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`, signal),

  getTerrainNativeElevation: (world: string, planet: string, branch: string | null, digest: string, signal: AbortSignal) =>
    isStaticMode() ? staticApi.getTerrainNativeElevation(world, planet, branch, digest, signal) : fetchBlob(
      `/worlds/${encodeURIComponent(world)}/maps/${encodeURIComponent(planet)}/td-native-elevation/${encodeURIComponent(digest)}${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`, signal),

  getVoronoi: (name: string, planetId: string, branch?: string | null) =>
    isStaticMode()
      ? staticApi.getVoronoi(name, planetId, branch)
      : fetchJson<any>(
          `/worlds/${name}/maps/${planetId}/voronoi${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`,
        ),

  getPlates: (name: string, planetId: string, branch?: string | null) =>
    isStaticMode()
      ? staticApi.getPlates(name, planetId, branch)
      : fetchJson<PlateRotation[]>(
          `/worlds/${name}/maps/${planetId}/plates${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`,
        ),

  getCvtMesh: (name: string, planetId: string, branch?: string | null): Promise<CVTMesh | null> => {
    if (isStaticMode()) return staticApi.getCvtMesh(name, planetId, branch).then(timedAdaptCvtMesh)
    const query = branch ? `?branch=${encodeURIComponent(branch)}` : ''
    return fetchCvtMeshMsgPack(name, planetId, query)
      .then(timedAdaptCvtMesh)
      .catch(() => fetchJson<any>(`/worlds/${name}/maps/${planetId}/cvt-mesh${query}`).then(timedAdaptCvtMesh))
  },

  getMonthlyClimate: (
    name: string,
    planetId: string,
    branch?: string | null,
  ): Promise<MonthlyClimateData | null> => {
    if (isStaticMode()) {
      return staticApi.getMonthlyClimate(name, planetId, branch)
    }
    const query = branch ? `?branch=${encodeURIComponent(branch)}` : ''
    mark('monthly-fetch-start')
    return fetch(`${API_BASE}/worlds/${encodeURIComponent(name)}/maps/${encodeURIComponent(planetId)}/climate-monthly${query}`)
      .then(r => {
        if (r.status === 404) return null
        if (!r.ok) throw new Error(`HTTP ${r.status}`)
        return r.arrayBuffer()
      })
      .then((buf) => {
        mark('monthly-fetch-end')
        if (buf === null) return null
        mark('monthly-decode-start')
        try {
          return decodeMonthlyClimate(buf)
        } finally {
          mark('monthly-decode-end')
        }
      })
  },

  getYearlyClimate: (
    name: string,
    planetId: string,
    branch?: string | null,
  ): Promise<YearlyClimateData | null> => {
    if (isStaticMode()) {
      return staticApi.getYearlyClimate(name, planetId, branch)
    }
    const query = branch ? `?branch=${encodeURIComponent(branch)}` : ''
    mark('yearly-fetch-start')
    return fetch(`${API_BASE}/worlds/${encodeURIComponent(name)}/maps/${encodeURIComponent(planetId)}/climate-yearly${query}`)
      .then((r) => r.arrayBuffer())
      .then((buf) => {
        mark('yearly-fetch-end')
        mark('yearly-decode-start')
        try {
          return decodeYearlyClimate(buf)
        } finally {
          mark('yearly-decode-end')
        }
      })
      .catch(() => null)
  },

  // ---- Region packs (/packs QA page) — API-only dev tool by design; the
  // pack root is a gitignored local directory that never reaches the static
  // export, so there is no staticClient mirror. The page guards static mode.

  listPacks: () => fetchJson<PackSummary[]>('/packs'),

  getPackMeta: (pack: string) =>
    fetchJson<PackMeta>(`/packs/${encodeURIComponent(pack)}/meta`),

  getPackElevation: (pack: string, source: PackHeightSource) => isStaticMode()
    ? staticApi.getPackElevation()
    : fetchBlob(`/packs/${encodeURIComponent(pack)}/elevation.npy?source=${encodeURIComponent(source)}`),

  getPackCondition: (pack: string, source: 'source' | 'grid', field: string) => isStaticMode()
    ? staticApi.getPackCondition()
    : fetchBlob(`/packs/${encodeURIComponent(pack)}/condition.npy?${new URLSearchParams({ source, field })}`),

  getPackRivers: (pack: string) =>
    fetchJson<RiverData>(`/packs/${encodeURIComponent(pack)}/rivers.json`),

  probePack: (pack: string, lat: number, lon: number) =>
    fetchJson<ProbeResult>(
      `/packs/${encodeURIComponent(pack)}/probe?lat=${lat}&lon=${lon}`,
    ),

  getRegionDevice: () => isStaticMode() ? staticApi.getRegionDevice() : fetchJson<RegionDevice>('/region-refinement/device'),
  planRegionRefinement: (source: RegionRefinementSource | JointRequest) => isStaticMode() ? staticApi.planRegionRefinement(source)
    : fetchJson<RegionRefinementPlan>('/region-refinement/plan', { method: 'POST', body: JSON.stringify(source) }),
  startRegionRefinement: (source: RegionRefinementSource | JointRequest) => isStaticMode() ? staticApi.startRegionRefinement(source)
    : fetchJson<RegionRefinementJob>('/region-refinement/jobs', { method: 'POST', body: JSON.stringify(source) }),
  getRegionRefinement: (id: string) => isStaticMode() ? staticApi.getRegionRefinement()
    : fetchJson<RegionRefinementJob>(`/region-refinement/jobs/${encodeURIComponent(id)}`),
  cancelRegionRefinement: (id: string) => isStaticMode() ? staticApi.cancelRegionRefinement()
    : fetchJson<RegionRefinementJob>(`/region-refinement/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),
  getRefinementRepoStatus: (world: string, planet: string, tier = '90m', profile = 'default', branch?: string | null,
    window?: { centerLat: number; centerLon: number; extentKmX: number; extentKmY?: number }, climateResult?: string) => {
    if (isStaticMode()) return staticApi.getRefinementRepoStatus(world, planet, tier, profile, branch ?? null, window, climateResult)
    const params = new URLSearchParams({ tier, profile })
    if (branch) params.set('branch', branch)
    return fetchJson<RefinementRepoStatus>(
      `/worlds/${encodeURIComponent(world)}/maps/${encodeURIComponent(planet)}/refinement-repo/status?${params}`
    )
  },

  prepareRefinementConditioning: (world: string, planet: string, branch?: string | null, tier = '90m',
    scope: 'global' | 'window' = 'global', window?: { lat: number; lon: number; spanKm: number; spanKmY?: number }) => {
    const params = new URLSearchParams({ tier, scope })
    if (branch) params.set('branch', branch)
    if (scope === 'window' && window) {
      params.set('lat', String(window.lat))
      params.set('lon', String(window.lon))
      params.set('span_km', String(window.spanKm))
      if (window.spanKmY !== undefined && window.spanKmY !== window.spanKm) params.set('span_km_y', String(window.spanKmY))
    }
    return fetchJson<{ conditioning_ready: boolean; truth_sha256?: string; blocks_written?: number }>(
      `/worlds/${encodeURIComponent(world)}/maps/${encodeURIComponent(planet)}/refinement-repo/prepare?${params}`,
      { method: 'POST' },
    )
  },

  deleteRefinementConditioningBlock: (world: string, planet: string, tier: string, chartId: string,
    tileRow: number, tileCol: number, branch?: string | null, climateResult?: string) => {
    if (isStaticMode()) {
      return staticApi.deleteRefinementConditioningBlock(world, planet, tier, chartId, tileRow, tileCol, branch ?? null, climateResult)
    }
    const params = new URLSearchParams()
    if (branch) params.set('branch', branch)
    const q = params.size ? `?${params}` : ''
    return fetchJson<{ deleted: boolean }>(
      `/worlds/${encodeURIComponent(world)}/maps/${encodeURIComponent(planet)}/refinement-repo/conditioning/${encodeURIComponent(tier)}/${encodeURIComponent(chartId)}/${tileRow}/${tileCol}${q}`,
      { method: 'DELETE' },
    )
  },

  deleteRefinementConditioning: (world: string, planet: string, tier: string, branch?: string | null, climateResult?: string) => {
    if (isStaticMode()) return staticApi.deleteRefinementConditioning(world, planet, tier, branch ?? null, climateResult)
    const params = new URLSearchParams()
    if (branch) params.set('branch', branch)
    const q = params.size ? `?${params}` : ''
    return fetchJson<{ deleted: boolean }>(
      `/worlds/${encodeURIComponent(world)}/maps/${encodeURIComponent(planet)}/refinement-repo/conditioning/${encodeURIComponent(tier)}${q}`,
      { method: 'DELETE' },
    )
  },

  deleteRefinementTierTiles: (world: string, planet: string, tier: string, branch?: string | null, climateResult?: string) => {
    if (isStaticMode()) return staticApi.deleteRefinementTierTiles(world, planet, tier, branch ?? null, climateResult)
    const params = new URLSearchParams({ tier, profile: 'default' })
    if (branch) params.set('branch', branch)
    return fetchJson<{ deleted: number }>(
      `/worlds/${encodeURIComponent(world)}/maps/${encodeURIComponent(planet)}/refinement-repo/tiles?${params}`,
      { method: 'DELETE' },
    )
  },

  deleteRefinementTile: (
    world: string,
    planet: string,
    chartId: string,
    tileRow: number,
    tileCol: number,
    tier = '90m',
    branch?: string | null,
    climateResult?: string,
  ) => {
    if (isStaticMode()) return staticApi.deleteRefinementTile(world, planet, chartId, tileRow, tileCol, tier, branch ?? null, climateResult)
    const params = new URLSearchParams({ tier, profile: 'default' })
    if (branch) params.set('branch', branch)
    return fetchJson<{ deleted: boolean }>(
      `/worlds/${encodeURIComponent(world)}/maps/${encodeURIComponent(planet)}/refinement-repo/tiles/${encodeURIComponent(chartId)}/${tileRow}/${tileCol}?${params}`,
      { method: 'DELETE' },
    )
  },

  refineRefinementWindow: (
    world: string,
    planet: string,
    lat: number,
    lon: number,
    spanKm: number,
    tier: '90m' | '30m' = '90m',
    branch?: string | null,
    spanKmY?: number,
  ) => {
    const params = new URLSearchParams({
      lat: String(lat),
      lon: String(lon),
      span_km: String(spanKm),
      tier,
    })
    if (spanKmY !== undefined && spanKmY !== spanKm) params.set('span_km_y', String(spanKmY))
    if (branch) params.set('branch', branch)
    return fetchJson<{ tier: string; tiles_hit: number; tiles_computed: number }>(
      `/worlds/${encodeURIComponent(world)}/maps/${encodeURIComponent(planet)}/refinement-repo/refine?${params}`,
      { method: 'POST' },
    )
  },
  getRefinementConditioningWindow: async (
    world: string,
    planet: string,
    lat: number,
    lon: number,
    spanKm: number,
    tier: string,
    size = 512,
    branch?: string | null,
    spanKmY?: number,
    sizeY?: number,
    climateResult?: string,
  ): Promise<Blob | null> => {
    if (isStaticMode()) {
      return staticApi.getRefinementConditioningWindow(world, planet, lat, lon, spanKm, tier, branch ?? null, spanKmY, climateResult)
    }
    const params = new URLSearchParams({
      lat: String(lat), lon: String(lon), span_km: String(spanKm), tier, size: String(size),
    })
    if (spanKmY !== undefined && spanKmY !== spanKm) params.set('span_km_y', String(spanKmY))
    if (sizeY !== undefined) params.set('size_y', String(sizeY))
    if (branch) params.set('branch', branch)
    const response = await fetch(
      `${API_BASE}/worlds/${encodeURIComponent(world)}/maps/${encodeURIComponent(planet)}/refinement-repo/conditioning-window?${params}`,
    )
    if (response.status === 204) return null
    if (!response.ok) throw new Error(`conditioning-window ${response.status}`)
    return response.blob()
  },

  getRefinementRepoWindow: async (
    world: string,
    planet: string,
    lat: number,
    lon: number,
    spanKm: number,
    tier: string,
    size = 512,
    branch?: string | null,
    spanKmY?: number,
    sizeY?: number,
  ): Promise<Blob | null> => {
    if (isStaticMode() || tier === 'truth') return null
    const params = new URLSearchParams({
      lat: String(lat),
      lon: String(lon),
      span_km: String(spanKm),
      tier,
      size: String(size),
    })
    if (spanKmY !== undefined && spanKmY !== spanKm) params.set('span_km_y', String(spanKmY))
    if (sizeY !== undefined) params.set('size_y', String(sizeY))
    if (branch) params.set('branch', branch)
    const res = await fetch(
      `${API_BASE}/worlds/${encodeURIComponent(world)}/maps/${encodeURIComponent(planet)}/refinement-repo/window?${params}`,
    )
    if (res.status === 204) return null
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res.blob()
  },

  getGalaxyNeighborhood: (world: string, count = 120, branch?: string | null) => {
    if (isStaticMode()) return staticApi.getGalaxyNeighborhood(world, count, branch)
    const query = new URLSearchParams({ count: String(count) })
    if (branch) query.set('branch', branch)
    return fetchJson<GalaxyNeighborhood>(`/worlds/${encodeURIComponent(world)}/galaxy-neighborhood?${query}`)
  },

  getSky: (name: string, params: SkyQuery, signal?: AbortSignal, onProgress?: (update: SkyProgress) => void) => isStaticMode()
    ? staticApi.getSky(name, params, signal, onProgress)
    : fetchJson<SkyEphemerisResult>(
      `/worlds/${encodeURIComponent(name)}/sky?${skyQueryString(params)}`,
      { signal },
    ),

  getSkyBackground,

  getSkyCulture,

  getSettlements,
  getCivilizationLayer,

  getCities,

  getCityPlan,
}

/** Build the sky endpoint query string (exported for the fast-path fetch). */
export function skyQueryString(params: SkyQuery): string {
  const q = new URLSearchParams()
  if (params.from) q.set('from', params.from)
  if (params.lat !== undefined) q.set('lat', String(params.lat))
  if (params.lon !== undefined) q.set('lon', String(params.lon))
  if (params.at !== undefined) q.set('at', String(params.at))
  if (params.targets && params.targets.length > 0) q.set('targets', params.targets.join(','))
  if (params.includeEvents !== undefined) q.set('include_events', String(params.includeEvents))
  if (params.branch) q.set('branch', params.branch)
  return q.toString()
}

/** Latest-wins slider fast path (include_events=false), abortable; bypasses
 *  react-query so drags never churn its cache (probeSeq precedent). */
/** The static universe setting (neighbour stars / DSOs / band / event hooks).
 *  Time- and observer-independent: fetched once per world+branch and rotated
 *  into the observer frame client-side, so look-around stays fetch-free. */
async function getSkyBackground(name: string, branch?: string | null): Promise<SkyBackground | null> {
  if (isStaticMode()) return staticApi.getSkyBackground(name, branch)
  const qs = branch ? `?branch=${encodeURIComponent(branch)}` : ''
  const response = await fetch(`${API_BASE}/worlds/${encodeURIComponent(name)}/sky/background${qs}`)
  if (response.status === 404) return null
  if (!response.ok) {
    throw await responseError(response)
  }
  return (await response.json()) as SkyBackground | null
}

/** The civilization layer's star lore (asterism figures + per-star culture
 *  names).  Static per world+branch like the background; the client joins it
 *  against the background catalogue by id — positions are never duplicated. */
async function getSkyCulture(name: string, branch?: string | null): Promise<SkyCulture | null> {
  if (isStaticMode()) return staticApi.getSkyCulture(name, branch)
  const qs = branch ? `?branch=${encodeURIComponent(branch)}` : ''
  const response = await fetch(`${API_BASE}/worlds/${encodeURIComponent(name)}/sky/culture${qs}`)
  if (response.status === 404) return null
  if (!response.ok) {
    throw await responseError(response)
  }
  return (await response.json()) as SkyCulture | null
}

/** Generated city plan catalog for a world+branch (city-plan-v1). */
async function getCities(
  name: string,
  branch?: string | null,
): Promise<CityCatalog> {
  if (isStaticMode()) return staticApi.getCities(name, branch)
  const qs = branch ? `?branch=${encodeURIComponent(branch)}` : ''
  const response = await fetch(`${API_BASE}/worlds/${encodeURIComponent(name)}/cities${qs}`)
  if (response.status === 404) return { schema: 'city-catalog-v1', cities: [] }
  if (!response.ok) {
    throw await responseError(response)
  }
  return (await response.json()) as CityCatalog
}

/** One city plan by settlement URL key; null when it has not been generated. */
async function getCityPlan(
  name: string,
  settlementKey: string,
  branch?: string | null,
): Promise<CityPlan | null> {
  if (isStaticMode()) return staticApi.getCityPlan(name, settlementKey, branch)
  const qs = branch ? `?branch=${encodeURIComponent(branch)}` : ''
  const response = await fetch(
    `${API_BASE}/worlds/${encodeURIComponent(name)}/cities/${encodeURIComponent(settlementKey)}${qs}`,
  )
  if (response.status === 404) return null
  if (!response.ok) {
    throw await responseError(response)
  }
  return (await response.json()) as CityPlan
}

/** Optional graph data is loaded independently from the settlement catalog. */
async function getCivilizationLayer(name: string, kind: 'roads' | 'shipping' | 'districts', branch?: string | null) {
  if (isStaticMode()) return staticApi.getCivilizationLayer(name, kind, branch)
  const qs = branch ? `?branch=${encodeURIComponent(branch)}` : ''
  const response = await fetch(`${API_BASE}/worlds/${encodeURIComponent(name)}/civilization/${kind}${qs}`)
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return await response.json() as import('./settlements').NetworkLayer | null
}

async function getSettlements(
  name: string,
  branch?: string | null,
): Promise<SettlementDocument | null> {
  if (isStaticMode()) return staticApi.getSettlements(name, branch)
  const qs = branch ? `?branch=${encodeURIComponent(branch)}` : ''
  const response = await fetch(`${API_BASE}/worlds/${encodeURIComponent(name)}/settlements${qs}`)
  if (response.status === 404) return null
  if (!response.ok) {
    throw await responseError(response)
  }
  return settlementDocument(await response.json() as SettlementPayload | null)
}

export async function fetchSkyFast(
  name: string,
  params: Parameters<typeof api.getSky>[1],
  signal?: AbortSignal,
): Promise<SkyEphemerisResult> {
  if (isStaticMode()) return staticApi.getSky(name, { ...params, includeEvents: false }, signal)
  const response = await fetch(
    `${API_BASE}/worlds/${encodeURIComponent(name)}/sky?${skyQueryString({ ...params, includeEvents: false })}`,
    { signal, headers: { 'Content-Type': 'application/json' } },
  )
  if (!response.ok) {
    throw await responseError(response)
  }
  return (await response.json()) as SkyEphemerisResult
}

async function getClimateProducts(path: string): Promise<ClimateTrialProducts> {
  const [meshPayload, monthlyBlob, yearlyBlob] = await Promise.all([
    decodeMsgpackUrl(`${API_BASE}${path}/mesh`, true),
    fetchBlob(`${path}/monthly`),
    fetch(`${API_BASE}${path}/yearly`).then(response => {
      if (response.status === 404) return null
      if (!response.ok) throw new ApiError(response.status, `HTTP ${response.status}`)
      return response.arrayBuffer()
    }),
  ])
  const mesh = composeColumnarMesh(meshPayload)
  const monthly = decodeMonthlyClimate(await monthlyBlob.arrayBuffer())
  const yearly = yearlyBlob ? decodeYearlyClimate(yearlyBlob) : null
  if (!validTrialGrid(mesh, monthly, yearly)) {
    throw new Error('Invalid climate trial grid')
  }
  return { mesh, monthly, yearly }
}

export interface GalaxyContext {
  name: string
  morphology: 'barred_spiral' | 'spiral' | 'elliptical'
  arm_count: number
  disk_radius_kpc: number
  bulge_radius_kpc: number
  host_galactocentric_kpc: number
  host_azimuth_deg: number
  host_z_kpc: number
  arm_pitch_deg: number
}

export interface NeighborStar {
  id: string
  name: string
  spectral_class: 'O' | 'B' | 'A' | 'F' | 'G' | 'K' | 'M'
  mass_solar: number
  luminosity_solar: number
  abs_magnitude: number
  apparent_magnitude: number
  distance_ly: number
  x_ly: number
  y_ly: number
  z_ly: number
  ra_deg: number
  dec_deg: number
  color_hex: string
}

export interface GalaxyNeighborhood {
  schema_version: string
  seed: number
  radius_ly: number
  galaxy: GalaxyContext
  host_star_name: string
  host_spectral_class: string
  neighbors: NeighborStar[]
}

export const api = {
  // Browser jobs use the same layer choices as native builds, but stay cancellable in this tab.
  runBrowserWorldBuild: staticApi.runBrowserWorldBuild,

  getClimateTrialInputs: (world: string, planet: string, branch: string | null) => isStaticMode()
    ? staticApi.getClimateTrialInputs(world, planet, branch)
    : fetchJson<ClimateTrialOptions>(`${climateTrialsPath(world, planet)}/inputs${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`, { cache: 'no-store' }),

  getMapClimateInputs: async (world: string, planet: string, branch: string | null): Promise<MapClimateInputs> => {
    if (isStaticMode()) return staticApi.getMapClimateInputs(world, planet, branch)
    try {
      const options = await api.getClimateTrialInputs(world, planet, branch)
      return { formalInput: options.climate_input ?? null, worldParameters: options.world_parameters }
    } catch (error) {
      // EPS can use existing catalog and raster data before there is a trial mesh.
      if (error instanceof ApiError && error.status === 409 &&
          ['build_mesh', 'build_inputs'].includes(error.message)) return { formalInput: null }
      throw error
    }
  },

  startClimateTrial: (world: string, planet: string, branch: string | null, forcing: Partial<ClimateTrialForcing>, signal: AbortSignal) => isStaticMode()
    ? staticApi.startClimateTrial(world, planet, branch, forcing, signal)
    : fetchJson<ClimateTrialJob>(climateTrialsPath(world, planet), { method: 'POST', body: JSON.stringify({ branch, forcing }) }),

  getClimateTrial: (world: string, planet: string, id: string, signal?: AbortSignal) => isStaticMode()
    ? staticApi.getClimateTrial(id)
    : fetchJson<ClimateTrialJob>(`${climateTrialsPath(world, planet)}/${encodeURIComponent(id)}`, { cache: 'no-store', signal }),

  getClimateTrialProducts: (world: string, planet: string, id: string) => isStaticMode()
    ? staticApi.getClimateTrialProducts(id)
    : getClimateProducts(`${climateTrialsPath(world, planet)}/${encodeURIComponent(id)}/products`),

  saveClimateTrial: (world: string, planet: string, id: string, branch: string | null) => isStaticMode()
    ? staticApi.saveClimateTrial(world, planet, id, branch)
    : fetchJson<SavedClimateTrial>(`${climateTrialsPath(world, planet)}/${encodeURIComponent(id)}/save`, { method: 'POST' }),

  saveClimateTrialBranch: (world: string, planet: string, id: string, name: string) => isStaticMode()
    ? staticApi.saveClimateTrialBranch()
    : fetchJson<{ name: string }>(`${climateTrialsPath(world, planet)}/${encodeURIComponent(id)}/branch`,
      { method: 'POST', body: JSON.stringify({ name }) }),

  adoptFastClimate: (world: string, planet: string, id: string, newBranch?: string, saveParameters = false) => {
    if (isStaticMode()) return staticApi.adoptFastClimate()
    const query = new URLSearchParams()
    if (newBranch) query.set('new_branch', newBranch)
    if (saveParameters) query.set('save_trial_parameters', 'true')
    return fetchJson<BuildJob>(
      `${climateTrialsPath(world, planet)}/${encodeURIComponent(id)}/adopt${query.size ? `?${query}` : ''}`,
      { method: 'POST' },
    )
  },

  adoptEpsClimate: (world: string, planet: string, branch: string | null, archive: Blob, newBranch?: string, saveParameters = false) => {
    if (isStaticMode()) return staticApi.adoptEpsClimate()
    const query = new URLSearchParams()
    if (branch) query.set('branch', branch)
    if (newBranch) query.set('new_branch', newBranch)
    if (saveParameters) query.set('save_trial_parameters', 'true')
    return fetchForm<BuildJob>(
      `/worlds/${encodeURIComponent(world)}/maps/${encodeURIComponent(planet)}/eps-climate${query.size ? `?${query}` : ''}`,
      archive, {},
    )
  },

  branchHistory: (world: string) => isStaticMode()
    ? staticApi.branchHistory(world)
    : fetchJson<BranchHistory>(`/worlds/${encodeURIComponent(world)}/branch-history`, { cache: 'no-store' }),

  changeHistory: (world: string, revision: string, change: HistoryChange) => isStaticMode()
    ? staticApi.changeHistory(world, revision, change)
    : fetchJson<BranchHistory>(`/worlds/${encodeURIComponent(world)}/branch-history`, {
      method: 'POST', body: JSON.stringify({ ...change, revision }),
    }),

  createBranch: (world: string, name: string, forkLayer: string, parent: string | null) => isStaticMode()
    ? staticApi.createBranch(world, name, forkLayer, parent)
    : fetchJson<{ name: string }>(`/worlds/${encodeURIComponent(world)}/branches`, {
      method: 'POST', body: JSON.stringify({ name, fork_layer: forkLayer, parent }),
    }),

  listSavedClimateTrials: (world: string) => isStaticMode()
    ? staticApi.listSavedClimateTrials(world)
    : fetchJson<SavedClimateTrial[]>(savedClimatePath(world), { cache: 'no-store' }),

  getSavedClimateTrial: async (world: string, planet: string, branch: string | null, id: string): Promise<ClimateTrialResult> => {
    if (isStaticMode()) return staticApi.getSavedClimateTrial(world, planet, branch, id)
    const path = savedClimatePath(world, id)
    const metadata = await fetchJson<SavedClimateTrial>(path, { cache: 'no-store' })
    if (metadata.planet !== planet || metadata.branch !== branch) throw new Error('Saved climate trial source does not match')
    const [products, elevation] = await Promise.all([getClimateProducts(`${path}/products`), fetchBlob(`${path}/products/elevation`)])
    if (metadata.cells !== products.mesh.cells.length) throw new Error('Invalid saved climate grid')
    return { ...products, forcing: metadata.inputs.forcing, saved: { metadata, elevation } }
  },

  deleteSavedClimateTrial: (world: string, id: string) => isStaticMode()
    ? staticApi.deleteSavedClimateTrial(world, id)
    : fetchJson<void>(savedClimatePath(world, id), { method: 'DELETE' }),
  ...readApi,

  listTemplates: () => isStaticMode() ? staticApi.listTemplates() : fetchJson<TemplateInfo[]>('/templates'),

  setTerrainPin(world: string, pinned: boolean, revision: string) {
    if (isStaticMode()) return staticApi.setTerrainPin(world, pinned, revision)
    return fetchJson<{ pinned: boolean }>(`/worlds/${encodeURIComponent(world)}/upgrade/terrain`,
      { method: 'PUT', body: JSON.stringify({ pinned, revision }) })
  },

  checkTerrainReuse(world: string, branch: string | null, signal?: AbortSignal) {
    if (isStaticMode()) return staticApi.checkTerrainReuse(world, branch, signal)
    const query = branch ? '?' + new URLSearchParams({ branch }) : ''
    return fetchJson<import('../projects/worldUpgrade').TerrainReuse>(
      `/worlds/${encodeURIComponent(world)}/upgrade/terrain${query}`, { cache: 'no-store', signal })
  },

  reviewProjectCopy(world: string, branch: string | null, full: boolean) {
    if (isStaticMode()) return staticApi.reviewProjectCopy(world, branch, full)
    const query = new URLSearchParams({ full: String(full) })
    if (branch) query.set('branch', branch)
    return fetchJson<import('../projects/projectCopy').CopyReview>(
      `/worlds/${encodeURIComponent(world)}/copy?${query}`, { cache: 'no-store' })
  },

  createProjectCopy(world: string, branch: string | null, request: import('../projects/projectCopy').CopyRequest) {
    if (isStaticMode()) return staticApi.createProjectCopy(world, branch, request)
    const query = branch ? '?' + new URLSearchParams({ branch }) : ''
    return fetchJson<{ id: string }>(`/worlds/${encodeURIComponent(world)}/copy${query}`,
      { method: 'POST', body: JSON.stringify(request) })
  },

  // Only the live server can report the local input inventory and free space.
  // Browser projects are reviewed directly in their own IndexedDB store.
  checkUpgrade(world: string, branch: string | null, template: string, signal?: AbortSignal): Promise<UpgradeReport> {
    if (isStaticMode()) return staticApi.checkUpgrade(world, branch, template, signal)
    const query = new URLSearchParams({ template })
    if (branch) query.set('branch', branch)
    return fetchJson<UpgradeReport>(`/worlds/${encodeURIComponent(world)}/upgrade?${query}`, { cache: 'no-store', signal })
  },

  createUpgradeCopy(world: string, branch: string | null, request: UpgradeRequest, report: UpgradeReport) {
    if (isStaticMode()) return staticApi.createUpgradeCopy(world, branch, request, report)
    const query = branch ? '?' + new URLSearchParams({ branch }) : ''
    return fetchJson<{ id: string }>(`/worlds/${encodeURIComponent(world)}/upgrade${query}`,
      { method: 'POST', body: JSON.stringify(request) })
  },

  async saveStarterWorld(input: StarterInput) {
    const settings = resolveStarter(input, input.plate_algorithm === 'material')
    if (isStaticMode()) return staticApi.saveStarterWorld(settings)
    await liveOnlyApi.createWorld(settings.id, settings.template, settings.seed, settings.title, settings.num_cells, settings.parameters, settings.plate_algorithm, settings.naming, settings.civilization_level, settings.truth_face_pixels)
    return { id: settings.id }
  },

  saveHeightmapWorld: (id: string, title: string, archive: Blob) => isStaticMode()
    ? staticApi.saveHeightmapWorld(id, title, archive)
    : fetchForm<{ id: string }>('/worlds/from-heightmap', new File([archive], 'world.tar.gz'), {}),

  async getHeightmapWorld(id: string) {
    if (isStaticMode()) return staticApi.getHeightmapWorld(id)
    const path = `/worlds/${encodeURIComponent(id)}/heightmap-creation`
    const { readHeightmapWorldParts } = await import('../projects/heightmapWorld')
    const metadata = await fetchJson<unknown>(`${path}/manifest.json`).catch(error => {
      if (error instanceof ApiError && error.status === 404) return null
      throw error
    })
    return metadata ? readHeightmapWorldParts(id, metadata, () => fetchBlob(`${path}/heightmap.png`),
      () => fetchJson<unknown>(`${path}/temperature.json`)) : null
  },

  // Write operations — only work in API mode, gracefully fail in static mode
  createWorld: (...args: Parameters<typeof liveOnlyApi.createWorld>) =>
    isStaticMode()
      ? Promise.reject(new Error('Not available in static mode'))
      : liveOnlyApi.createWorld(...args),

  deleteWorld: (...args: Parameters<typeof liveOnlyApi.deleteWorld>) =>
    isStaticMode()
      ? Promise.reject(new Error('Not available in static mode'))
      : liveOnlyApi.deleteWorld(...args),

  deleteBranch: (...args: Parameters<typeof liveOnlyApi.deleteBranch>) =>
    isStaticMode() ? staticApi.deleteBranch(...args) : liveOnlyApi.deleteBranch(...args),

  validateWorld: (...args: Parameters<typeof liveOnlyApi.validateWorld>) =>
    isStaticMode()
      ? staticApi.validateWorld(...args)
      : liveOnlyApi.validateWorld(...args),

  buildWorld: (...args: Parameters<typeof liveOnlyApi.buildWorld>) =>
    isStaticMode()
      ? Promise.reject(new Error('Not available in static mode'))
      : liveOnlyApi.buildWorld(...args),

  getBuildGrid: (...args: Parameters<typeof liveOnlyApi.getBuildGrid>) =>
    isStaticMode() ? staticApi.getBuildGrid() : liveOnlyApi.getBuildGrid(...args),

  getStellarParameters: (name: string, branch: string | null) => isStaticMode()
    ? staticApi.getStellarParameters(name, branch)
    : fetchJson<StellarSettings>(stellarPath(name, branch), { cache: 'no-store' }),

  saveStellarParameters: (name: string, branch: string | null, update: StellarUpdate | OrbitUpdate | BodyUpdate | Addition | Removal, resolved: OrbitResult[], light?: number, proposal?: Proposal) => isStaticMode()
    ? staticApi.saveStellarParameters(name, branch, update, resolved, light, proposal)
    : fetchJson<StellarSettings>(stellarPath(name, branch), { method: 'PUT', body: JSON.stringify(update) }),

  getWorldParameters: (name: string, branch: string | null) => isStaticMode()
    ? staticApi.getWorldParameters(name, branch)
    : fetchJson<WorldParameters>(worldParametersPath(name, branch), { cache: 'no-store' }),

  saveWorldParameters: (name: string, branch: string | null, update: WorldParameterUpdate): Promise<WorldParameters> => isStaticMode()
    ? staticApi.saveWorldParameters(name, branch, update)
    : fetchJson<WorldParameters>(worldParametersPath(name, branch), { method: 'PUT', body: JSON.stringify(update) }),

  startBuildJob: (...args: Parameters<typeof liveOnlyApi.startBuildJob>) =>
    isStaticMode() ? staticApi.startBuildJob() : liveOnlyApi.startBuildJob(...args),

  getBuildJob: (...args: Parameters<typeof liveOnlyApi.getBuildJob>) =>
    isStaticMode() ? staticApi.getBuildJob() : liveOnlyApi.getBuildJob(...args),

  getBuildPlan: (...args: Parameters<typeof liveOnlyApi.getBuildPlan>) =>
    isStaticMode() ? staticApi.getBuildPlan(...args) : liveOnlyApi.getBuildPlan(...args),

  // Map write operations
  saveElevation: (...args: Parameters<typeof liveOnlyApi.saveElevation>) =>
    isStaticMode()
      ? Promise.reject(new Error('Not available in static mode'))
      : liveOnlyApi.saveElevation(...args),

  importElevation: (...args: Parameters<typeof liveOnlyApi.importElevation>) =>
    isStaticMode()
      ? Promise.reject(new Error('Not available in static mode'))
      : liveOnlyApi.importElevation(...args),

  previewElevationImport: (...args: Parameters<typeof liveOnlyApi.previewElevationImport>) =>
    isStaticMode()
      ? Promise.reject(new Error('Not available in static mode'))
      : liveOnlyApi.previewElevationImport(...args),

  uploadGeographyRaster: (...args: Parameters<typeof liveOnlyApi.uploadGeographyRaster>) =>
    isStaticMode()
      ? Promise.reject(new Error('Not available in static mode'))
      : liveOnlyApi.uploadGeographyRaster(...args),

  saveVoronoi: (...args: Parameters<typeof liveOnlyApi.saveVoronoi>) =>
    isStaticMode()
      ? Promise.reject(new Error('Not available in static mode'))
      : liveOnlyApi.saveVoronoi(...args),

  savePlates: (...args: Parameters<typeof liveOnlyApi.savePlates>) =>
    isStaticMode()
      ? Promise.reject(new Error('Not available in static mode'))
      : liveOnlyApi.savePlates(...args),

  generateTerrain: (...args: Parameters<typeof liveOnlyApi.generateTerrain>) =>
    isStaticMode()
      ? Promise.reject(new Error('Not available in static mode'))
      : liveOnlyApi.generateTerrain(...args),

  deleteMap: (...args: Parameters<typeof liveOnlyApi.deleteMap>) =>
    isStaticMode()
      ? Promise.reject(new Error('Not available in static mode'))
      : liveOnlyApi.deleteMap(...args),

  getParameterLab: (...args: Parameters<typeof liveOnlyApi.getParameterLab>) =>
    isStaticMode()
      ? staticApi.getParameterLab(...args)
      : liveOnlyApi.getParameterLab(...args),

  saveParameterLab: (...args: Parameters<typeof liveOnlyApi.saveParameterLab>) =>
    isStaticMode()
      ? staticApi.saveParameterLab(...args)
      : liveOnlyApi.saveParameterLab(...args),

  saveParameterLabBranch: (...args: Parameters<typeof liveOnlyApi.saveParameterLabBranch>) =>
    isStaticMode()
      ? staticApi.saveParameterLabBranch(...args)
      : liveOnlyApi.saveParameterLabBranch(...args),
}

function stellarPath(world: string, branch: string | null) {
  return '/worlds/' + encodeURIComponent(world) + '/stellar-parameters' + (branch ? '?branch=' + encodeURIComponent(branch) : '')
}
