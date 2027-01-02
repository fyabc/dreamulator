import { StaticDataError } from './staticDataError'
import { terrainPinned } from '../projects/buildOrigin'
import type { ParameterLabScope, ParameterLabState } from './parameterLab'
import type { LifeSummary } from './lifeSummary'
import { checkedMapResult, simulationCells } from './resultContract'
import type { Addition, Removal, Proposal } from '../stellar/structure'
import type { ClimateSummary } from './climateSummary'
import type { BodyUpdate, OrbitResult, OrbitUpdate } from '../stellar/orbit'
import type { StellarSettings, StellarUpdate } from '../stellar/model'
import type { UpgradeReport, UpgradeRequest } from '../projects/worldUpgrade'
/**
 * Static data client — reads pre-exported JSON from /data/.
 *
 * Used for GitHub Pages deployment where no backend is available.
 * Only supports read operations; write operations throw.
 */

import type { PlateRotation } from '../viewers/map/plateMotion'
import type { BuildGrid, BuildJob, BuildPlan } from './buildJobs'
import type { SystemCatalog } from './catalogAdapter'
import type { CivTerritory, GeoBoundaryCollection } from '../components/civmap/types'
import type { JointRequest, RefinementRepoStatus, RegionRefinementSource } from '../viewers/packs/types'
import type { MapMetadata } from '../viewers/map/types'
import { readBlob, type ReportBytes } from './download'
import { cachedMapAsset } from './staticMapCache'
import type { MapResultMetadata } from './resultContract'
import { decodeMonthlyClimate, type MonthlyClimateData } from './monthlyClimate'
import { decodeYearlyClimate, type YearlyClimateData } from './yearlyClimate'
import { validCells } from '../projects/worldCreation'
import type { StarterFiles, StarterSettings, TemplateInfo } from '../projects/starterWorld'
import type { WorldParameters, WorldParameterUpdate } from './worldParameters'
import type { WorldBranch } from './worldBranches'
import type { ParameterDefaults } from '../projects/worldParameters'
import type { ClimateTrialForcing, ClimateTrialOptions, MapClimateInputs } from './climateTrials'
import { fastClimateBlocker } from './climateSupport'
import { secondsPerClimateDay } from '../climate-core/climateInput'
import type { HeightmapWorld } from '../projects/heightmapWorld'
import { browserBuildClimateSource, browserTrialSource, withSavedPlanet, type BrowserTrialManifest, type BrowserTrialSource } from '../projects/browserTrialSource'
import { browserBuildRevision, hasProjectHeightmap, type LocalProject, type RefinementConditioningRecord } from '../projects/elevationProject'
import type { SkyBackground, SkyCulture, SkyProgress, SkyQuery } from '../viewers/sky/types'
import { settlementDocument, type SettlementPayload } from './settlements'
import type { CityCatalog, CityPlan } from './city'
import type { GalaxyNeighborhood } from './client'
import { readRegionCandidates, readTerrainWaterIndex, readTerrainWaterWindow, type TerrainWaterIndex, type TerrainWaterQuery, type TerrainWaterSite, type TerrainWaterSnapshot } from './terrainWater'
import { readTerrainWaterSite } from './terrainWaterSite'
import { readTerrainPreview } from './terrainPreview'

interface DocumentMeta {
  has_content?: boolean
  filename: string
  title: string
  type: string
  period?: string
  tags?: string[]
  status?: string
  date?: string
}

// Vite replaces BASE_URL at build time with the configured base path
// e.g. '/' for local preview, '/dreamulator/' for GitHub Pages
const DATA_BASE = `${import.meta.env.BASE_URL}data`
const astronomyScope = (name: string, branch?: string | null) =>
  `/worlds/${encodeURIComponent(name)}${branch ? `/branches/${encodeURIComponent(branch)}` : ''}`

// Data URLs are NOT content-hashed, so use conditional revalidation
// (cache: 'no-cache') instead of trusting the browser cache: GitHub Pages
// serves 200s with max-age=600 (stale data after redeploy) and 404s with
// no Cache-Control at all (undefined browser caching — stale 404 replays
// were observed to break map loading). Revalidation costs one cheap
// conditional request per file; unchanged large meshes answer 304.
const FETCH_INIT: RequestInit = { cache: 'no-cache' }

const pendingHeightmaps = new Map<string, Promise<HeightmapWorld | null>>()

// A blocked project store must not make public maps depend on browser storage.
// Only confirmed catalog entries can fall through to the static files on error.
let recoveryCatalog: Promise<string[]> | undefined
// Map layers can request the same inherited inputs concurrently.
const branchReads = new Map<string, Promise<import('../projects/elevationProject').LocalProject>>()

async function browserProject(id: string, branch?: string | null) {
  const { getProject } = await import('../projects/projectStore')
  if (!('indexedDB' in globalThis) && typeof window === 'undefined') return null
  try {
    const project = await getProject(id)
    if (!project || project.published) return null
    if (!branch) return project
    const key = JSON.stringify([id, branch, project.updatedAt])
    const pending = branchReads.get(key)
    if (pending) return pending
    const view = import('../projects/branchFiles').then(module => module.branchView(project, branch, false))
      .finally(() => branchReads.delete(key))
    branchReads.set(key, view)
    return view
  } catch (error) {
    if (!(error instanceof DOMException)) throw error
    recoveryCatalog ??= fetchStaticJson<string[]>('/worlds.json').catch(cause => {
      recoveryCatalog = undefined
      throw cause
    })
    if ((await recoveryCatalog).includes(id)) return null
    throw error
  }
}

// Map and projection views request /stellar and /planets together. Share the
// snapshot decompression only while the two reads are in flight.
type BrowserBodies = Awaited<ReturnType<typeof import('../projects/browserWorldOverview').readBrowserMapBodies>>
const bodyReads = new Map<string, Promise<BrowserBodies | null>>()
function browserBodies(name: string, branch?: string | null) {
  const key = JSON.stringify([name, branch])
  const pending = bodyReads.get(key)
  if (pending) return pending
  const read = browserProject(name, branch).then(async project => {
    if (!project) return null
    const { readBrowserMapBodies } = await import('../projects/browserWorldOverview')
    return readBrowserMapBodies(project)
  }).finally(() => bodyReads.delete(key))
  bodyReads.set(key, read)
  return read
}

// Older heightmap backups and static exports may wrap the array in { plates: [...] }.
function plateRotations(data: unknown): PlateRotation[] {
  if (data == null) return []
  if (typeof data === 'object' && 'schema' in data && data.schema === 'dreamulator.plates.v1') {
    throw new Error('Expected a planet catalog, received inferred plate candidates')
  }
  const rows = typeof data === 'object' && 'plates' in data ? data.plates : data
  if (!Array.isArray(rows) || rows.some(row => typeof row?.id !== 'string')) {
    throw new Error('Invalid plate catalog')
  }
  return rows
}

function browserHeightmap(id: string) {
  const pending = pendingHeightmaps.get(id)
  if (pending) return pending
  const load = browserProject(id).then(async project => {
    if (!project?.creationSnapshot || project.creationKind === 'starter') return null
    return (await import('../projects/heightmapWorld')).importHeightmapWorld(project.creationSnapshot)
  }).finally(() => pendingHeightmaps.delete(id))
  pendingHeightmaps.set(id, load)
  return load
}

async function browserHeightmapClimateSource(world: string, planet: string, branch: string | null): Promise<BrowserTrialSource> {
  const { heightmapPlanet, heightmapEbmSource } = await import('../projects/heightmapWorld')
  const input = !branch && planet === heightmapPlanet ? await browserHeightmap(world) : null
  if (!input) throw new Error('browser_unavailable')
  const catalog = await staticApi.getSystemCatalog(world, branch)
  const body = catalog.bodies?.find(entry => entry.id === planet)
  const host = catalog.stars?.find(entry => entry.id === body?.parent_id)
  const params = { ...input.params,
    luminosity: host?.luminosity_sol ?? input.params.luminosity,
    yearDays: body?.orbit?.period_days ?? input.params.yearDays,
    tiltDeg: body?.physical?.axial_tilt_deg ?? input.params.tiltDeg,
    rotationDays: body?.physical?.rotation_period_days ?? input.params.rotationDays,
    albedo: body?.physical?.albedo ?? input.params.albedo }
  const source = heightmapEbmSource({ ...input, params }, body?.atmosphere, body?.physical)
  if (source.climateInput && host?.temperature_k) source.climateInput.stellarTemperatureK = host.temperature_k
  if (source.climateInput && body?.orbit?.eccentricity != null) source.climateInput.eccentricity = body.orbit.eccentricity
  return { ...source, worldParameters: {
    axial_tilt_deg: source.forcing.axial_tilt_deg, rotation_period_days: source.forcing.rotation_period_days,
  } }
}

// The parameter panel, fast model and EPS can request one archive concurrently.
const pendingInputs = new Map<string, Promise<WorldParameters>>()

function projectInputs(id: string, archive: Blob, updatedAt: number, branch?: string | null) {
  const key = JSON.stringify([id, updatedAt, branch])
  const pending = pendingInputs.get(key)
  if (pending) return pending
  const load = Promise.all([import('../projects/worldParameters'), fetchStaticJson<ParameterDefaults>('/world-grid-defaults.json')])
    .then(([{ readBrowserParameters }, defaults]) => readBrowserParameters(archive, defaults, String(updatedAt)))
    .finally(() => pendingInputs.delete(key))
  pendingInputs.set(key, load)
  return load
}

async function builtTrialSource(project: NonNullable<Awaited<ReturnType<typeof browserProject>>>, planet: string, branch: string | null) {
  if (!project.build) return null
  const source = await browserBuildClimateSource(project.build, planet)
  if (!source || !project.creationSnapshot) return source
  const settings = await projectInputs(project.id, project.creationSnapshot, project.updatedAt, branch)
  return settings.planet?.id === planet ? withSavedPlanet(source, settings.planet) : source
}

async function browserProjectClimateSource(project: Awaited<ReturnType<typeof browserProject>>, world: string,
  planet: string, branch: string | null): Promise<BrowserTrialSource> {
  if (!project) throw new Error('browser_unavailable')
  if (project.build) {
    const built = await builtTrialSource(project, planet, branch)
    if (built) return built
  }
  const { heightmapPlanet } = await import('../projects/heightmapWorld')
  if (project.creationKind !== 'starter' && planet === heightmapPlanet) {
    return browserHeightmapClimateSource(world, planet, branch)
  }
  throw new Error('build_inputs')
}

async function publishedClimateSource(world: string, planet: string, branch: string | null, signal?: AbortSignal) {
  const scope = `/worlds/${encodeURIComponent(world)}${branch ? `/branches/${encodeURIComponent(branch)}` : ''}`
  const directory = `${DATA_BASE}${scope}/maps/${encodeURIComponent(planet)}/`
  const response = await fetch(`${directory}climate_trial.json`, { ...FETCH_INIT, signal })
  if (response.status === 404 || response.headers.get('content-type')?.includes('text/html')) {
    return null
  }
  if (!response.ok) throw new Error('browser_source')
  const data = await response.json() as BrowserTrialManifest
  if (data.version !== 1) return null
  // Older exports keep the planet settings in planets.json.
  if (!data.worldParameters) {
    const planets = await staticApi.getPlanets(world, branch).catch(() => [])
    const authored = planets.find(body => body?.id === planet)
    const hasTilt = Number.isFinite(authored?.axial_tilt_deg)
    const hasRotation = Number.isFinite(authored?.rotation_period_days)
    const catalog = hasTilt && hasRotation
      ? undefined : await staticApi.getSystemCatalog(world, branch).catch(() => undefined)
    const physical = catalog?.bodies?.find(body => body.id === planet)?.physical
    const tilt = hasTilt ? authored.axial_tilt_deg : physical?.axial_tilt_deg
    const rotation = hasRotation ? authored.rotation_period_days : physical?.rotation_period_days
    if (Number.isFinite(tilt) && Number.isFinite(rotation)) {
      data.worldParameters = { axial_tilt_deg: tilt, rotation_period_days: rotation }
    }
  }
  signal?.throwIfAborted()
  return { data, directory }
}

async function browserEbmSource(world: string, planet: string, branch: string | null, signal?: AbortSignal): Promise<BrowserTrialSource> {
  if (typeof Worker === 'undefined' || typeof WebAssembly === 'undefined' || typeof DecompressionStream === 'undefined') {
    throw new Error('browser_incompatible')
  }
  const project = await browserProject(world, branch)
  if (project) {
    const source = await browserProjectClimateSource(project, world, planet, branch)
    signal?.throwIfAborted()
    return source
  }
  const published = await publishedClimateSource(world, planet, branch, signal)
  if (!published) throw new Error('browser_unavailable')
  const { data, directory } = published
  signal?.throwIfAborted()
  return browserTrialSource(data, path => new URL(`${directory}${path}`, document.baseURI).href)
}

async function staticResponse(path: string, signal?: AbortSignal) {
  try {
    return await fetch(`${DATA_BASE}${path}`, signal ? { ...FETCH_INIT, signal } : FETCH_INIT)
  } catch (error) {
    if (signal?.aborted || !(error instanceof TypeError)) throw error
    throw new StaticDataError('network', undefined, error)
  }
}

async function fetchStaticJson<T>(path: string, onMissing?: () => T): Promise<T> {
  const response = await staticResponse(path)
  // Vite can return the SPA shell with status 200 for a missing data file.
  const html = response.ok && response.headers.get('content-type')?.includes('text/html')
  if ((response.status === 404 || html) && onMissing) return onMissing()
  if (!response.ok) throw StaticDataError.response(response.status)
  if (html) throw new StaticDataError('missing')
  try {
    return await response.json() as T
  } catch (error) {
    if (error instanceof SyntaxError) throw new StaticDataError('invalid')
    if (error instanceof TypeError) throw new StaticDataError('network', undefined, error)
    throw error
  }
}

async function fetchStaticBlob(path: string, signal?: AbortSignal): Promise<Blob> {
  const response = await staticResponse(path, signal)
  if (!response.ok) throw StaticDataError.response(response.status)
  return response.blob()
}

/**
 * Branch files the export omitted because they duplicate the root world.
 *
 * The exporter writes ``branches/<branch>/maps/shared.json`` listing those
 * paths (relative to ``maps/``); fetching the root file directly avoids a
 * 404 round trip for every inherited map product.  Cached per world+branch.
 */
const sharedMapFiles = new Map<string, Promise<Set<string>>>()

function sharedBranchFiles(name: string, branch: string): Promise<Set<string>> {
  const key = `${name}::${branch}`
  const cached = sharedMapFiles.get(key)
  if (cached) return cached
  const pending = fetch(
    `${DATA_BASE}/worlds/${encodeURIComponent(name)}/branches/${encodeURIComponent(branch)}/maps/shared.json`,
    FETCH_INIT,
  )
    .then(async response => {
      if (!response.ok) return new Set<string>()
      const list: unknown = await response.json()
      return new Set(
        Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : [],
      )
    })
    .catch(() => new Set<string>())
  sharedMapFiles.set(key, pending)
  return pending
}

async function branchFileIsShared(
  name: string,
  branch: string,
  branchPath: string,
): Promise<boolean> {
  const prefix = '/maps/'
  if (!branchPath.startsWith(prefix)) return false
  return (await sharedBranchFiles(name, branch)).has(branchPath.slice(prefix.length))
}

/**
 * Try fetching JSON from the branch path first, then fall back to root.
 * Returns null if neither path has the data.
 */
async function fetchBranchAwareJson<T>(
  name: string,
  branch: string | null | undefined,
  branchPath: string,
  rootPath: string,
  onError: 'fallback' | 'throw' = 'fallback',
): Promise<T | null> {
  // A missing file can be inherited. Callers that support retry must be able
  // to distinguish a failed download from an absent branch or world file.
  const read = async (path: string) => {
    try {
      return await fetchStaticJson<T | null>(path, () => null)
    } catch (error) {
      if (onError === 'throw') throw error
      return null
    }
  }
  if (branch && !(await branchFileIsShared(name, branch, branchPath))) {
    const data = await read(`/worlds/${name}/branches/${branch}${branchPath}`)
    if (data !== null) return data
  }
  return read(`/worlds/${name}${rootPath}`)
}

// Only release metadata can enable cross-navigation reuse. Requests made
// before metadata arrives simply follow the normal network path.
const assetHashes = new Map<string, Record<string, string>>()

async function fetchBranchAwareBlob(
  name: string,
  branch: string | null | undefined,
  branchPath: string,
  rootPath: string,
  signal?: AbortSignal,
  report?: ReportBytes,
  expectedHash?: string,
): Promise<Blob | null> {
  const [,, planet, file] = branchPath.split('/')
  const digest = expectedHash ?? assetHashes.get(JSON.stringify([name, planet, branch ?? null]))?.[file]
  const download = async (path: string) => {
    const response = await fetch(`${DATA_BASE}${path}`, { ...FETCH_INIT, signal })
    // Only absent assets can inherit the parent world's file. A transient
    // failure must never substitute a different branch's climate or terrain.
    if (response.status === 404 || (response.ok && response.headers.get('content-type')?.includes('text/html'))) return null
    if (!response.ok) throw new Error(`Static data unavailable: ${path} (HTTP ${response.status})`)
    return readBlob(response, report)
  }
  const read = (path: string) => cachedMapAsset(file, digest, () => download(path), signal)
  if (branch && !(await branchFileIsShared(name, branch, branchPath))) {
    const data = await read(`/worlds/${name}/branches/${branch}${branchPath}`)
    if (data !== null) return data
  }
  return read(`/worlds/${name}${rootPath}`)
}

/** Fetch the canonical mesh for a published planet or branch. */
async function fetchBranchAwareMesh(
  name: string,
  branch: string | null | undefined,
  planetId: string,
): Promise<any | null> {
  const meshPath = `/maps/${planetId}/cvt_mesh.msgpack.gz`
  const blob = await fetchBranchAwareBlob(name, branch, meshPath, meshPath)
  if (blob !== null) {
    const { decodeMsgpackUrl } = await import('../workers/msgpackClient')
    const objectUrl = URL.createObjectURL(blob)
    try {
      return await decodeMsgpackUrl(objectUrl, true)
    } finally {
      URL.revokeObjectURL(objectUrl)
    }
  }
  const legacyPath = `/maps/${planetId}/cvt_mesh.json`
  return fetchBranchAwareJson<any>(name, branch, legacyPath, legacyPath)
}

function notAvailable(operation: string): never {
  throw new Error(`${operation} is not available in static mode`)
}

export interface StaticNarrateUsage {
  input_tokens: number
  output_tokens: number
  total_tokens: number
}

async function saveCreationWorld(id: string, title: string, archive: Blob, creationKind?: 'starter') {
  const { addProject } = await import('../projects/projectStore')
  const published = await staticApi.listWorlds()
  if (published.some(world => world.toLowerCase() === id)) throw new DOMException('This world ID is already in use', 'ConstraintError')
  return { id: await addProject({ id, name: title, updatedAt: Date.now(), layers: [], creationSnapshot: archive, creationKind }) }
}

async function readBrowserProduct<T>(file?: Blob): Promise<T | null> {
  if (!file) return null
  const { parse } = await import('yaml')
  return parse(await file.text(), { version: '1.2' }) as T
}

async function conditioningValidity(project: LocalProject, planet: string, branch: string | null, climateResult?: string) {
  // A saved trial owns its climate. Rebuilding the formal world does not replace it.
  if (climateResult) return () => true
  if (!project.published && (project.creationSnapshot || project.build)) {
    const { branchBuild } = await import('../projects/branchFiles')
    const revision = browserBuildRevision(branchBuild(project, branch), planet)
    return (record: RefinementConditioningRecord) => !!revision && record.fingerprint?.buildRevision === revision
  }
  const meta = await staticApi.getMapMeta(project.id, planet, branch).catch(() => null)
  return (record: RefinementConditioningRecord) => !record.fingerprint?.buildRevision &&
    (!record.fingerprint || !meta || (record.fingerprint.radiusKm === meta.radius_km &&
      record.fingerprint.truthWidth === (meta.truth?.width ?? null)))
}

async function worldLayerSummary(world: string, branch: string | null | undefined, layer: 'climate' | 'ecology') {
  const project = await browserProject(world, branch)
  if (project) return readBrowserProduct(project.build?.files.get(`layers/${layer}/derived/${layer}_summary.yaml`))
  return fetchStaticJson(`${astronomyScope(world, branch)}/${layer}.json`)
}

type StarterCatalog = Record<string, StarterFiles & { info: TemplateInfo }>
let catalogRequest: Promise<StarterCatalog> | undefined

// Keep the displayed defaults and the saved inputs from the same export.
function starterCatalog() {
  catalogRequest ??= fetchStaticJson<StarterCatalog>('/starter-templates.json').then(catalog => {
    for (const [id, entry] of Object.entries(catalog)) {
      if (entry.info?.id !== id || !entry.info.precision || !entry.info.parameter_defaults ||
          !entry.info.presets || !validCells(entry.info.num_nodes) ||
          !entry.root || !entry.inputs) throw new Error('Invalid starter template export')
    }
    return catalog
  }).catch(error => {
    catalogRequest = undefined
    throw error
  })
  return catalogRequest
}

export async function prepareStarterArchive(settings: StarterSettings) {
  const [{ exportStarterWorld }, templates] = await Promise.all([import('../projects/starterWorld'), starterCatalog()])
  if (!Object.prototype.hasOwnProperty.call(templates, settings.template)) throw new Error('Unknown starter template')
  return exportStarterWorld(settings, templates[settings.template], new Date().toISOString())
}

export const staticApi = {
  settingFiles: async (name: string): Promise<import('../projects/settingFiles').SettingsFiles> => {
    const { getProject } = await import('../projects/projectStore')
    const project = await getProject(name)
    return project && !project.published ? project.documents ?? {} : {}
  },

  saveSettingFile: async (name: string, change: import('../projects/settingFiles').NoteChange) => {
    const { saveProjectNote } = await import('../projects/projectStore')
    return saveProjectNote(name, change)
  },

  async listTemplates() {
    return Object.values(await starterCatalog()).map(entry => entry.info)
  },
  async setTerrainPin(world: string, pinned: boolean, revision: string) {
    const { setBrowserTerrainPin } = await import('../projects/browserClimateCopy')
    return setBrowserTerrainPin(world, pinned, revision)
  },
  async checkTerrainReuse(world: string, branch: string | null, signal?: AbortSignal): Promise<import('../projects/worldUpgrade').TerrainReuse> {
    const project = await browserProject(world)
    if (branch || !project?.creationSnapshot) return { status: 'unsupported', step: 'origin' }
    const { checkBrowserTerrain } = await import('../projects/browserClimateCopy')
    return checkBrowserTerrain(project, signal ?? new AbortController().signal)
  },
  async checkUpgrade(world: string, branch: string | null, template: string, signal?: AbortSignal): Promise<UpgradeReport> {
    const local = await browserProject(world)
    if (!local) {
      const reports = await fetchStaticJson<Record<string, UpgradeReport>>(`${astronomyScope(world, branch)}/upgrade.json`)
      if (!Object.prototype.hasOwnProperty.call(reports, template)) throw new Error('missing')
      return reports[template]
    }
    const catalog = await starterCatalog()
    if (branch || !local.creationSnapshot || !Object.prototype.hasOwnProperty.call(catalog, template)) throw new Error('missing')
    const { inspectBrowserWorld } = await import('../projects/worldUpgrade')
    return inspectBrowserWorld(local.creationSnapshot, catalog, template,
      new URL(`${import.meta.env.BASE_URL}${__PLAYGROUND_RUNTIME_PATH__}`, document.baseURI).href,
      new URL(`${DATA_BASE}/climate_solver.zip`, document.baseURI).href, signal)
  },
  async createUpgradeCopy(world: string, branch: string | null, request: UpgradeRequest, report: UpgradeReport) {
    const local = await browserProject(world)
    if (branch || !local?.creationSnapshot || local.creationKind !== 'starter') throw new Error('invalid')
    const { copyBrowserWorld } = await import('../projects/worldUpgrade')
    const archive = await copyBrowserWorld(local.creationSnapshot, report, request)
    const { saveReviewedCopy } = await import('../projects/worldImport')
    const published = await staticApi.listWorlds()
    if (published.some(id => id.toLowerCase() === request.name)) throw new Error('exists')
    return { id: await saveReviewedCopy(local, { id: request.name, name: request.name }, archive) }
  },
  async getWorldParameters(id: string, branch: string | null): Promise<WorldParameters> {
    const project = await browserProject(id, branch)
    if (project && id !== 'earth') {
      if (project.creationSnapshot) {
        const parameters = await projectInputs(id, project.creationSnapshot, project.updatedAt, branch)
        const map = parameters.planet && project.build?.maps[parameters.planet.id]
        const row = branch && (await browserProject(id))?.branches?.find(b => b.name === branch)
        const inherited = row && ['climate', 'ecology', 'civilization'].includes(row.fork_layer)
        const reason = terrainPinned(project.build) ? 'terrain_pin' : inherited ? 'inherited' : null
        return { ...parameters, built_cells: simulationCells(map) ?? null, read_only: reason,
          planet: parameters.planet && { ...parameters.planet, read_only: reason } }
      }
      const defaults = await fetchStaticJson<ParameterDefaults>('/world-grid-defaults.json')
      return { ...defaults, num_cells: null, built_cells: null, source: null, revision: null,
        reuses_mesh: false, read_only: 'unavailable', planet: null }
    }
    const root = `/worlds/${encodeURIComponent(id)}`
    const scope = branch ? `${root}/branches/${encodeURIComponent(branch)}` : root
    return fetchStaticJson<WorldParameters>(`${scope}/world-parameters.json`)
  },
  async getParameterLab(id: string, planet: string | null, branch: string | null, scope: ParameterLabScope = 'world'): Promise<ParameterLabState> {
    const root = await browserProject(id)
    if (root?.creationSnapshot && id !== 'earth') {
      const { readLocalLab } = await import('../projects/parameterLab')
      return readLocalLab(root, branch, planet, await fetchStaticJson<ParameterDefaults>('/world-grid-defaults.json'), scope)
    }
    const settings = await staticApi.getWorldParameters(id, branch)
    const selected = planet ?? settings.planet?.id
    const state = scope === 'climate' ? settings.climate_lab : selected && settings.labs?.[selected]
    if (state && state.planet === selected) return { ...state, read_only: true, affected: [], start_layer: null }
    if (scope !== 'world' || selected !== settings.planet?.id) throw new Error('Unknown planet')
    return (await import('../projects/worldParameters')).browserParameterLab(settings, branch)
  },
  async saveParameterLabBranch(id: string, planet: string | null, parent: string | null, name: string,
    changes: Record<string, number>, revision?: { world?: string; climate?: string },
    drafts?: { climate?: Record<string, number>; grid?: import('./worldParameters').WorldGridUpdate }) {
    const { saveLocalLab } = await import('../projects/parameterLab')
    const result = await saveLocalLab(id, parent, planet, await fetchStaticJson<ParameterDefaults>('/world-grid-defaults.json'),
      { world: changes, revision, ...drafts }, name)
    return { ...await staticApi.getParameterLab(id, planet, name), ...result }
  },
  async saveParameterLab(id: string, planet: string | null, branch: string | null, revision: string,
    changes: Record<string, number>, scope: ParameterLabScope = 'world') {
    const { saveLocalLab } = await import('../projects/parameterLab')
    const result = await saveLocalLab(id, branch, planet, await fetchStaticJson<ParameterDefaults>('/world-grid-defaults.json'),
      { world: scope === 'world' ? changes : {}, climate: scope === 'climate' ? changes : undefined, revision: { [scope]: revision } })
    return { ...await staticApi.getParameterLab(id, planet, branch, scope), ...result }
  },
  async getStellarParameters(id: string, branch: string | null): Promise<StellarSettings> {
    const project = await browserProject(id, branch)
    if (!project) {
      const input = await staticApi.getStellarSystem(id, branch)
      return { stars: input.stars ?? [], orbits: input.orbits ?? [], epoch: input.reference_epoch?.label,
        bodies: input.orbit_bodies ?? (await staticApi.getSystemCatalog(id, branch)).bodies?.map(b => ({
          id: b.id, name: b.name, mass_earth: b.physical?.mass_earth, radius_km: b.physical?.radius_km,
        })) ?? [], read_only: true, revision: 'published' }
    }
    if (!project.creationSnapshot) throw new Error('No editable stellar inputs')
    const { readBrowserSystem } = await import('../stellar/storage')
    const row = branch && (await browserProject(id))?.branches?.find(b => b.name === branch)
    const inherited = !!row && !['physics', 'chemistry', 'astronomy'].includes(row.fork_layer)
    return { ...await readBrowserSystem(project.creationSnapshot, project), read_only: id === 'earth' || inherited || terrainPinned(project.build), revision: String(project.updatedAt) }
  },
  async saveStellarParameters(id: string, branch: string | null, update: StellarUpdate | OrbitUpdate | BodyUpdate | Addition | Removal, resolved: OrbitResult[], light?: number, proposal?: Proposal) {
    await staticApi.saveWorldParameters(id, branch, { ...update, resolved, light, proposal })
    return staticApi.getStellarParameters(id, branch)
  },
  async saveWorldParameters(id: string, branch: string | null, settings: WorldParameterUpdate | import('../stellar/storage').SystemEdit) {
    const { getProject, updateProject } = await import('../projects/projectStore')
    const root = await getProject(id)
    const project = branch && root ? await (await import('../projects/branchFiles')).branchView(root, branch) : root
    if (id === 'earth' || !project?.creationSnapshot || project.published) throw new Error('Read-only world')
    if (settings.revision !== String(project.updatedAt)) throw new DOMException('World changed', 'InvalidStateError')
    const [{ writeBrowserParameters }, defaults] = await Promise.all([
      import('../projects/worldParameters'), fetchStaticJson<ParameterDefaults>('/world-grid-defaults.json'),
    ])
    const { busy, useBrowserBuild } = await import('../projects/browserBuildTask')
    if (terrainPinned(project.build) || terrainPinned(root?.build)) throw new Error('terrain_pin')
    const layer = branch && root?.branches?.find(item => item.name === branch)?.fork_layer
    if (layer && ['climate', 'ecology', 'civilization'].includes(layer)) throw new Error('fork')
    const checkLock = () => {
      const task = useBrowserBuild.getState().task
      if (task?.job.world === id && busy(task)) throw new DOMException('Build already active', 'InvalidStateError')
    }
    checkLock()
    const archive = 'structure' in settings
      ? await (await import('../stellar/storage')).writeStructure(project.creationSnapshot, settings, project, settings.proposal)
      : 'resolved' in settings
      ? await (await import('../stellar/storage')).writeBrowserStar(project.creationSnapshot, settings, settings.light, settings.resolved)
      : await writeBrowserParameters(project.creationSnapshot, settings, defaults)
    const { branchDelta, inheritPlanetChanges } = await import('../projects/branchFiles')
    const branches = root && await inheritPlanetChanges(root, branch, archive, project.creationSnapshot)
    if (branch && root && branches) {
      const row = branches.find(b => b.name === branch)!
      const inputs = await branchDelta(project.creationSnapshot, archive, row.inputs)
      checkLock()
      await (await import('../projects/browserBranches')).commitBranches(root,
        branches.map(b => b === row ? { ...row, inputs } : b), checkLock)
      return staticApi.getWorldParameters(id, branch)
    }
    await updateProject(id, current => {
      checkLock()
      if (current.updatedAt !== project.updatedAt || terrainPinned(current.build) !== terrainPinned(project.build) || current.published || !current.creationSnapshot) {
        throw new DOMException('World changed', 'InvalidStateError')
      }
      return { ...current, creationSnapshot: archive, build: root?.build, branches: branches ?? current.branches }
    })
    return staticApi.getWorldParameters(id, branch)
  },
  saveHeightmapWorld: saveCreationWorld,
  async saveStarterWorld(settings: StarterSettings) {
    const archive = await prepareStarterArchive(settings)
    return saveCreationWorld(settings.id, settings.title, archive, 'starter')
  },
  async runBrowserWorldBuild(world: string, signal: AbortSignal, onProgress: Parameters<typeof import('../projects/runBrowserWorldBuild').runBrowserWorldBuild>[4], options?: import('../projects/browserSchedule').Schedule) {
    const { runBrowserWorldBuild, browserBuildResources } = await import('../projects/runBrowserWorldBuild')
    const { runtime, solver } = browserBuildResources()
    return runBrowserWorldBuild(world, runtime, solver, signal, onProgress, options)
  },
  getHeightmapWorld: browserHeightmap,
  // World operations (read-only)
  listWorlds: () => fetchStaticJson<string[]>('/worlds.json'),

  getWorld: (name: string) => fetchStaticJson<any>(`/worlds/${name}/world.json`),

  getWorldSnapshotUrl: (): null => null,

  // Write operations — not available in static mode
  createWorld: () => notAvailable('createWorld'),
  deleteWorld: () => notAvailable('deleteWorld'),
  deleteBranch: async (id: string, name: string) => (await import('../projects/browserBranches')).removeLocalBranch(id, name),
  async reviewProjectCopy(id: string, branch: string | null, full: boolean) {
    return (await import('../projects/projectCopy')).reviewProjectCopy(id, branch, full)
  },
  async createProjectCopy(id: string, branch: string | null, request: import('../projects/projectCopy').CopyRequest) {
    const catalog = await staticApi.listWorlds()
    return (await import('../projects/projectCopy')).createProjectCopy(id, branch, request, catalog)
  },
  validateWorld: async (id: string) => (await import('../projects/browserBranches')).validateLocal(id),

  // Local builds and their live progress snapshots are not available in static mode.
  buildWorld: () => notAvailable('buildWorld'),
  getBuildGrid: async (): Promise<BuildGrid> => notAvailable('getBuildGrid'),
  startBuildJob: async (): Promise<BuildJob> => notAvailable('startBuildJob'),
  getBuildJob: async (): Promise<BuildJob> => notAvailable('getBuildJob'),
  // Published worlds use an exported plan. Browser worlds compare the saved inputs
  // with the last completed build.
  getBuildPlan: async (name: string, branch?: string | null): Promise<BuildPlan | null> => {
    const project = await browserProject(name)
    if (project) {
      if (!project.creationSnapshot) return null
      const { buildSource, schedulePlan } = await import('../projects/browserSchedule')
      return schedulePlan(await buildSource(project, branch, false))
    }
    return fetchBranchAwareJson<BuildPlan>(name, branch, '/build-plan.json', '/build-plan.json')
  },
  getMapClimateInputs: async (world: string, planet: string, branch: string | null): Promise<MapClimateInputs> => {
    const project = await browserProject(world, branch)
    if (project) {
      if (!project.build) return { formalInput: null }
      try {
        const source = await builtTrialSource(project, planet, branch)
        return { formalInput: source?.climateInput ?? null, worldParameters: source?.worldParameters }
      } catch (error) {
        // Like the API client, EPS can fall back to the catalog and raster
        // when built trial inputs are missing.
        if (error instanceof Error && ['build_mesh', 'build_inputs'].includes(error.message)) {
          return { formalInput: null }
        }
        throw error
      }
    }
    const published = await publishedClimateSource(world, planet, branch)
    return { formalInput: published?.data.climateInput ?? null, worldParameters: published?.data.worldParameters }
  },
  getClimateTrialInputs: async (world: string, planet: string, branch: string | null): Promise<ClimateTrialOptions> => {
    const source = await browserEbmSource(world, planet, branch)
    return { ...source.forcing, orbital_period_days: Number(source.config.orbital_period_days),
      co2_mole_fraction: source.co2MoleFraction, climate_input: source.climateInput, world_parameters: source.worldParameters }
  },
  startClimateTrial: async (world: string, planet: string, branch: string | null,
    forcing: Partial<ClimateTrialForcing>, signal: AbortSignal, _purpose: 'trial' | 'build' = 'trial') => {
    const source = await browserEbmSource(world, planet, branch, signal)
    const co2 = forcing.co2_mole_fraction ?? source.co2MoleFraction
    const climateInput = source.climateInput && {
      ...source.climateInput,
      ...(forcing.surface_pressure_hpa != null && { seaLevelPressurePa: forcing.surface_pressure_hpa * 100 }),
      ...(co2 != null && { co2MoleFraction: co2 }),
    }
    const rotation = forcing.rotation_period_days ?? source.forcing.rotation_period_days
    const year = source.climateInput
      ? source.climateInput.orbitalPeriodS / secondsPerClimateDay : Number(source.config.orbital_period_days)
    const blocker = fastClimateBlocker(rotation, year, co2, climateInput,
      forcing.axial_tilt_deg)
    if (blocker) throw new Error(blocker)
    const { startBrowserEbm } = await import('../playground/browserEbm')
    return startBrowserEbm({ config: source.config, cells: source.cells, mesh: source.mesh, forcing: {
      axial_tilt_deg: source.forcing.axial_tilt_deg,
      rotation_period_days: source.forcing.rotation_period_days,
      ...forcing,
    },
      co2MoleFraction: co2,
      climateInput,
      runtime: new URL(`${import.meta.env.BASE_URL}${__PLAYGROUND_RUNTIME_PATH__}`, document.baseURI).href,
      solver: new URL(`${DATA_BASE}/climate_solver.zip`, document.baseURI).href }, signal, { world, planet, branch })
  },
  getClimateTrial: async (id: string) => (await import('../playground/browserEbm')).getBrowserEbm(id),
  getClimateTrialProducts: async (id: string) => (await import('../playground/browserEbm')).getBrowserEbmProducts(id),
  saveClimateTrial: async (world: string, planet: string, id: string, branch: string | null) => {
    const { saveBrowserEbm } = await import('../playground/browserEbm')
    return saveBrowserEbm(id, { world, planet, branch }, async () => {
      const [meta, elevation] = await Promise.all([staticApi.getMapMeta(world, planet, branch), staticApi.getElevationBlob(world, planet, branch)])
      const { planet_id, projection, width, height, elevation_min_m, elevation_max_m, sea_level_m,
        voronoi_seed, voronoi_num_cells, simulation_grid, pipeline_version, elevation_import, browser_heightmap } = meta
      return [{ planet_id, projection, width, height, elevation_min_m, elevation_max_m, sea_level_m,
        voronoi_seed, voronoi_num_cells, simulation_grid, pipeline_version, elevation_import, browser_heightmap,
        ...(browser_heightmap && { truth: meta.truth, terrain_product: meta.terrain_product }) }, elevation]
    })
  },
  saveClimateTrialBranch: async (): Promise<never> => notAvailable('saveClimateTrialBranch'),
  adoptFastClimate: async (): Promise<never> => notAvailable('adoptFastClimate'),
  adoptEpsClimate: async (): Promise<never> => notAvailable('adoptEpsClimate'),
  createBranch: async (id: string, name: string, layer: string, parent: string | null) =>
    (await import('../projects/browserBranches')).createLocalBranch(id, name, layer, parent),
  listSavedClimateTrials: async (world: string) => {
    const { getProject } = await import('../projects/projectStore')
    return (await getProject(world))?.climateTrials?.map(trial => trial.metadata) ?? []
  },
  getSavedClimateTrial: async (world: string, planet: string, branch: string | null, id: string) => {
    const [{ getProject }, { loadSavedBrowserEbm }] = await Promise.all([
      import('../projects/projectStore'), import('../playground/savedBrowserEbm'),
    ])
    const saved = (await getProject(world))?.climateTrials?.find(({ metadata }) =>
      metadata.id === id && metadata.planet === planet && metadata.branch === branch)
    if (!saved) throw new Error('browser_expired')
    return loadSavedBrowserEbm(saved)
  },
  deleteSavedClimateTrial: async (world: string, id: string) => {
    const { deleteBrowserClimateResult } = await import('../projects/projectStore')
    return deleteBrowserClimateResult(world, id)
  },
  getPackElevation: async (): Promise<Blob> => notAvailable('getPackElevation'),
  getPackCondition: async (): Promise<Blob> => notAvailable('getPackCondition'),
  getRegionDevice: async () => notAvailable('getRegionDevice'),
  // The browser repository is the project storage: saved refinement products are
  // its tiles and a prepared conditioning snapshot marks the field ready.
  getRefinementRepoStatus: async (world: string, planet: string, tier = 'browser', profile = 'default',
    branch: string | null = null, window?: { centerLat: number; centerLon: number; extentKmX: number; extentKmY?: number },
    climateResult?: string): Promise<RefinementRepoStatus> => {
    const [{ getProject, refinementConditioningKey, refinementConditioningPrefix }, { browserTileCharts, listBrowserRefinementTiles }] = await Promise.all([
      import('../projects/projectStore'), import('../viewers/packs/browserRefinementTiles'),
    ])
    const project = await getProject(world)
    const charts = browserTileCharts(await listBrowserRefinementTiles({ world, planet, branch, climateResult }), tier)
    const prefix = refinementConditioningPrefix(planet, branch, climateResult)
    const records = (project?.refinementConditioning ?? []).filter(record => record.key.startsWith(prefix))
    const key = window ? refinementConditioningKey(planet, branch, window, climateResult) : null
    const selected = records.filter(record => !key || record.key === key)
    const valid = project && records.length ? await conditioningValidity(project, planet, branch, climateResult) : () => true
    const stale = selected.some(record => !valid(record))
    // A saved refinement result owns a historical snapshot, not a prepared window.
    const prepared = selected.length > 0
    return {
      world,
      planet_id: planet,
      tier,
      profile,
      conditioning_ready: prepared && !stale,
      store_initialized: Boolean(project),
      total_tiles: charts.reduce((total, chart) => total + chart.tiles_count, 0),
      tiers: [
        { tier_id: '90m', coarse_km: 23, output_m: 89.84, description: 'Browser WebGPU refinement products stored in this browser (90 m).' },
        { tier_id: '30m', coarse_km: 7.86, output_m: 30.71, description: 'Browser WebGPU refinement products stored in this browser (30 m).' },
      ],
      charts,
      conditioning: [{
        tier_id: '90m',
        prepared,
        global_prepared: false,
        charts: records
          .map((record, index) => {
            const outdated = !valid(record)
            const [, , windowPart] = record.key.split('|')
            const [centerLat, centerLon, extentKmX, extentKmY] = windowPart.split(',').map(Number)
            const halfLat = (extentKmY ?? extentKmX) / 2 / 111.32
            const halfLon = extentKmX / 2 / (111.32 * Math.max(0.2, Math.cos((centerLat * Math.PI) / 180)))
            return {
              chart_id: 'browser',
              kind: 'browser',
              tiles_count: 1,
              stale_tiles: outdated ? 1 : 0,
              tile_boxes: [{
                stale: outdated,
                tile_row: index,
                tile_col: 0,
                lat_min: centerLat - halfLat,
                lat_max: centerLat + halfLat,
                lon_min: centerLon - halfLon,
                lon_max: centerLon + halfLon,
              }],
            }
          }),
        stale,
        built_at: selected.reduce<string | null>(
          (latest, record) => (latest === null || record.updatedAt > Date.parse(latest) ? new Date(record.updatedAt).toISOString() : latest),
          null,
        ) ?? null,
      }],
    }
  },
  deleteRefinementConditioning: async (world: string, planet: string, _tier: string, branch: string | null = null, climateResult?: string) => {
    const { getProject, updateProject, refinementConditioningPrefix } = await import('../projects/projectStore')
    const prefix = refinementConditioningPrefix(planet, branch, climateResult)
    const project = await getProject(world)
    if (!project?.refinementConditioning?.some(record => record.key.startsWith(prefix))) return { deleted: false }
    await updateProject(world, current => ({ ...current,
      refinementConditioning: current.refinementConditioning?.filter(record => !record.key.startsWith(prefix)),
    }))
    return { deleted: true }
  },
  getRefinementConditioningWindow: async (world: string, planet: string, lat: number, lon: number,
    spanKm: number, _tier: string, branch: string | null = null, spanKmY?: number, climateResult?: string): Promise<Blob | null> => {
    const { getProject, refinementConditioningKey } = await import('../projects/projectStore')
    const project = await getProject(world)
    const key = refinementConditioningKey(planet, branch, { centerLat: lat, centerLon: lon, extentKmX: spanKm, extentKmY: spanKmY ?? spanKm }, climateResult)
    const record = project?.refinementConditioning?.find((item) => item.key === key)
    if (!project || !record) return null
    const valid = await conditioningValidity(project, planet, branch, climateResult)
    if (!valid(record)) return null
    const size = record.snapshot.size
    const sizeY = record.snapshot.sizeY ?? size
    const values = Float32Array.from(record.snapshot.elevation_m)
    // Minimal .npy v1.0 header for a float32 raster (rectangular when sizeY ≠ size).
    const header = `{'descr': '<f4', 'fortran_order': False, 'shape': (${sizeY}, ${size}), }`
    const pad = 64 - ((10 + header.length + 1) % 64)
    const head = new Uint8Array(10 + header.length + pad + 1)
    head.set([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 1, 0])
    new DataView(head.buffer).setUint16(8, header.length + pad + 1, true)
    head.set(new TextEncoder().encode(header), 10)
    head.fill(0x20, 10 + header.length, 10 + header.length + pad)
    head[head.length - 1] = 0x0a
    return new Blob([head, values.buffer as ArrayBuffer])
  },
  deleteRefinementConditioningBlock: async (world: string, planet: string, _tier: string,
    _chartId: string, tileRow: number, _tileCol: number, branch: string | null = null, climateResult?: string) => {
    const { getProject, updateProject, refinementConditioningPrefix } = await import('../projects/projectStore')
    const prefix = refinementConditioningPrefix(planet, branch, climateResult)
    const project = await getProject(world)
    const records = (project?.refinementConditioning ?? []).filter((record) => record.key.startsWith(prefix))
    const target = records[tileRow]
    if (!project || !target) return { deleted: false }
    await updateProject(world, (current) => ({
      ...current,
      refinementConditioning: (current.refinementConditioning ?? []).filter((record) => record.key !== target.key),
    }))
    return { deleted: true }
  },
  deleteRefinementTierTiles: async (world: string, planet: string, tier: string, branch: string | null = null, climateResult?: string) => {
    const { listBrowserRefinementTiles, deleteBrowserRefinementTile } = await import('../viewers/packs/browserRefinementTiles')
    const tiles = (await listBrowserRefinementTiles({ world, planet, branch, climateResult })).filter(tile => tile.tier === tier)
    for (const { id } of tiles) await deleteBrowserRefinementTile(id)
    return { deleted: tiles.length }
  },
  deleteRefinementTile: async (world: string, planet: string, chartId: string, tileRow: number, tileCol: number,
    tier = 'browser', branch: string | null = null, climateResult?: string) => {
    const { listBrowserRefinementTiles, deleteBrowserRefinementTile } = await import('../viewers/packs/browserRefinementTiles')
    const tiles = await listBrowserRefinementTiles({ world, planet, branch, climateResult })
    const target = tiles.find(tile => tile.tier === tier && tile.chartId === chartId && tile.row === tileRow && tile.col === tileCol)
    if (!target) return { deleted: false }
    await deleteBrowserRefinementTile(target.id)
    return { deleted: true }
  },
  getGalaxyNeighborhood: async (world: string, count = 120, branch?: string | null): Promise<GalaxyNeighborhood | null> => {
    const project = await browserProject(world, branch)
    if (project) {
      if (!project.build) return null
      const file = project.build.files.get('layers/astronomy/derived/galaxy_neighborhood.json')
      if (!file) return null
      const data = JSON.parse(await file.text()) as GalaxyNeighborhood
      return count >= data.neighbors.length ? data : { ...data, neighbors: data.neighbors.slice(0, count) }
    }
    return fetchBranchAwareJson<GalaxyNeighborhood | null>(
      world, branch, '/galaxy_neighborhood.json', '/galaxy_neighborhood.json',
    )
  },
  planRegionRefinement: async (_source: RegionRefinementSource | JointRequest) => notAvailable('planRegionRefinement'),
  startRegionRefinement: async (_source: RegionRefinementSource | JointRequest) => notAvailable('startRegionRefinement'),
  getRegionRefinement: async () => notAvailable('getRegionRefinement'),
  cancelRegionRefinement: async () => notAvailable('cancelRegionRefinement'),

  // Data access (branch-aware: fetches from branches/{branch}/ when branch is set)
  getStellarSystem: async (name: string, branch?: string | null) =>
    (await browserBodies(name, branch))?.stellar ?? fetchStaticJson<any>(`${astronomyScope(name, branch)}/stellar.json`),

  getHabitableZones: async (name: string, branch?: string | null) => {
    const project = await browserProject(name, branch)
    if (project) return readBrowserProduct(project.build?.files.get('layers/astronomy/derived/habitable_zones.yaml'))
    return fetchStaticJson<any>(`${astronomyScope(name, branch)}/habitable_zones.json`)
  },

  getPlanets: async (name: string, branch?: string | null) =>
    (await browserBodies(name, branch))?.planets ?? fetchStaticJson<any[]>(`${astronomyScope(name, branch)}/planets.json`, () => []),

  getSystemCatalog: async (name: string, branch?: string | null): Promise<SystemCatalog> => {
    const project = await browserProject(name, branch)
    if (!project) return fetchStaticJson<SystemCatalog>(`${astronomyScope(name, branch)}/system_catalog.json`)
    if (!project.creationSnapshot) return {}
    if (project.build) return await readBrowserProduct<SystemCatalog>(project.build.files.get('layers/astronomy/derived/system_catalog.yaml')) ?? {}
    if (!hasProjectHeightmap(project)) return {}
    const { readBrowserHeightmapCatalog } = await import('../projects/browserWorldOverview')
    return readBrowserHeightmapCatalog(project.creationSnapshot)
  },

  getSky: async (name: string, query: SkyQuery, signal?: AbortSignal, onProgress?: (update: SkyProgress) => void) => {
    const { runBrowserSky } = await import('../viewers/sky/browserSky')
    const project = await browserProject(name, query.branch)
    let catalog: string
    let catalogText: string | undefined
    if (project) {
      const file = project.build?.files.get('layers/astronomy/derived/system_catalog.yaml')
      const catalogDoc = await readBrowserProduct<SystemCatalog>(file)
      if (!file || !catalogDoc) throw new Error('browser_unavailable')
      // The Pyodide solver loads the catalog as JSON; the browser build stores YAML.
      catalogText = JSON.stringify(catalogDoc)
      catalog = `browser://${name}/${file.size}`
    } else {
      catalog = new URL(`${DATA_BASE}${astronomyScope(name, query.branch)}/system_catalog.json`, document.baseURI).href
    }
    return runBrowserSky({ query,
      runtime: new URL(`${import.meta.env.BASE_URL}${__PLAYGROUND_RUNTIME_PATH__}`, document.baseURI).href,
      solver: new URL(`${DATA_BASE}/sky_solver.zip`, document.baseURI).href,
      catalog, catalogText,
    }, signal, onProgress)
  },
  getSkyBackground: async (name: string, branch?: string | null) => {
    const project = await browserProject(name, branch)
    if (project) {
      return readBrowserProduct<SkyBackground>(
        project.build?.files.get('layers/astronomy/derived/sky_background.yaml'),
      )
    }
    return fetchStaticJson<SkyBackground | null>(`${astronomyScope(name, branch)}/sky_background.json`, () => null)
  },
  getSkyCulture: async (name: string, branch?: string | null) => {
    const project = await browserProject(name, branch)
    if (project) {
      return readBrowserProduct<SkyCulture>(
        project.build?.files.get('layers/civilization/derived/sky_culture.yaml'),
      )
    }
    return fetchStaticJson<SkyCulture | null>(`${astronomyScope(name, branch)}/sky_culture.json`, () => null)
  },
  getCivilizationLayer: async (name: string, kind: 'roads' | 'shipping' | 'districts', branch?: string | null) => {
    type Layer = import('./settlements').NetworkLayer
    const project = await browserProject(name, branch)
    if (project) {
      const file = await (await import('../projects/branchFiles')).branchProduct(project.build, `layers/civilization/derived/${kind}.json`)
      return file ? JSON.parse(await file.text()) as Layer | null : null
    }
    return fetchBranchAwareJson<Layer>(name, branch, `/${kind}.json`, `/${kind}.json`)
  },
  getSettlements: async (name: string, branch?: string | null) => {
    const project = await browserProject(name, branch)
    if (project) {
      // The shared browser solver stores names and their provenance in the same v3 document.
      const file = await (await import('../projects/branchFiles')).branchProduct(project.build, 'layers/civilization/derived/settlements.json')
      return file ? settlementDocument(JSON.parse(await file.text())) : null
    }
    return settlementDocument(await fetchBranchAwareJson<SettlementPayload | null>(name, branch, '/settlements.json', '/settlements.json', 'throw'))
  },
  getCities: async (name: string, branch?: string | null): Promise<CityCatalog> => {
    const project = await browserProject(name)
    if (project) return { schema: 'city-catalog-v1', cities: [] }
    const data = await fetchBranchAwareJson<CityCatalog>(
      name, branch, '/cities.json', '/cities.json', 'throw',
    )
    return data ?? { schema: 'city-catalog-v1', cities: [] }
  },
  getCityPlan: async (
    name: string,
    settlementKey: string,
    branch?: string | null,
  ): Promise<CityPlan | null> => {
    const project = await browserProject(name)
    if (project) return null
    const path = `/cities/${encodeURIComponent(settlementKey)}.json`
    return fetchBranchAwareJson<CityPlan>(name, branch, path, path, 'throw')
  },

  // Branches
  branchHistory: async (world: string) => (await import('../projects/browserBranches')).localHistory(world),
  changeHistory: async (world: string, revision: string, change: import('./worldBranches').HistoryChange) =>
    (await import('../projects/browserBranches')).localHistory(world, revision, change),
  async listBranches(name: string): Promise<WorldBranch[]> {
    const project = await browserProject(name)
    if (!project) return fetchStaticJson<WorldBranch[]>(`/worlds/${encodeURIComponent(name)}/branches.json`)
    const { metadata } = await import('../projects/branchFiles')
    return (project.branches ?? []).map(metadata)
  },


  // Legacy civilization documents (delegate to generic layer-documents)
  listCivilizationDocuments: (name: string, branch?: string | null) =>
    staticApi.listLayerDocuments(name, 'civilization', branch),

  getCivilizationDocument: (name: string, filename: string, branch?: string | null) =>
    staticApi.getLayerDocument(name, 'civilization', filename, branch),

  // ---- Layer documents (generalized for any layer) ----

  listLayerDocuments: async (name: string, layer: string, branch?: string | null) => {
    const jsonFile = `/${layer}_documents.json`
    const data = await fetchBranchAwareJson<any>(name, branch, jsonFile, jsonFile)
    if (!data) return [] as DocumentMeta[]
    return data.map((d: Record<string, unknown>) => ({
      filename: d.filename as string,
      title: d.title as string,
      type: d.type as string,
      period: d.period as string | undefined,
      tags: (d.tags as string[]) || [],
      // Status-aware grouping (LayerDocuments designGroups) reads this;
      // older exports lack the field → undefined → treated as active.
      status: (d.status as string) || undefined,
    })) as DocumentMeta[]
  },

  getLayerDocument: async (name: string, layer: string, filename: string, branch?: string | null) => {
    const jsonFile = `/${layer}_documents.json`
    const data = await fetchBranchAwareJson<any[]>(name, branch, jsonFile, jsonFile)
    if (!data) throw new Error(`No ${layer} documents in static data`)
    const doc = data.find((d: any) => d.filename === filename)
    if (!doc) throw new Error(`Document '${filename}' not found`)
    return {
      filename: doc.filename,
      title: doc.title,
      frontmatter: doc.frontmatter || {},
      content: doc.content,
      // Older exports lack the field; treat a missing flag as rendered.
      rendered: doc.rendered !== false,
    }
  },

  // ---- Design documents (non-layer, cross-cutting design notes) ----

  listDesignDocuments: async (name: string, branch?: string | null) => {
    const data = await fetchBranchAwareJson<any>(
      name, branch, '/design-notes_documents.json', '/design-notes_documents.json', 'throw',
    )
    if (!data) return [] as DocumentMeta[]
    return data.map((d: Record<string, unknown>) => ({
      has_content: typeof d.content === 'string' ? !!d.content.trim() : undefined,
      filename: d.filename as string,
      title: d.title as string,
      type: d.type as string,
      period: d.period as string | undefined,
      tags: (d.tags as string[]) || [],
      // Status-aware grouping (LayerDocuments designGroups) reads this;
      // older exports lack the field → undefined → treated as active.
      status: (d.status as string) || undefined,
    })) as DocumentMeta[]
  },

  getDesignDocument: async (name: string, filename: string, branch?: string | null) => {
    const data = await fetchBranchAwareJson<any[]>(
      name, branch, '/design-notes_documents.json', '/design-notes_documents.json', 'throw',
    )
    if (!data) throw new Error('No design documents in static data')
    const doc = data.find((d: any) => d.filename === filename)
    if (!doc) throw new Error(`Document '${filename}' not found`)
    return {
      filename: doc.filename,
      title: doc.title,
      frontmatter: doc.frontmatter || {},
      content: doc.content,
      // Older exports lack the field; treat a missing flag as rendered.
      rendered: doc.rendered !== false,
    }
  },

  getLifeSummary: async (name: string, branch?: string | null): Promise<LifeSummary | null> => {
    const project = await browserProject(name, branch)
    if (project) {
      const file = project.build?.files.get('layers/civilization/derived/life_summary.json')
      return file ? JSON.parse(await file.text()) : null
    }
    return fetchStaticJson<LifeSummary | null>(`${astronomyScope(name, branch)}/life_summary.json`, () => null)
  },

  getClimateSummary: async (name: string, branch?: string | null): Promise<ClimateSummary | null> => {
    const project = await browserProject(name, branch)
    if (project) return readBrowserProduct<ClimateSummary>(project.build?.files.get('layers/climate/derived/climate_summary.yaml'))
    return fetchStaticJson<ClimateSummary | null>(`${astronomyScope(name, branch)}/climate_summary.json`, () => null)
  },

  getClimate: (name: string, branch?: string | null) =>
    worldLayerSummary(name, branch, 'climate'),

  getEcology: (name: string, branch?: string | null) =>
    worldLayerSummary(name, branch, 'ecology'),

  // ---- Map read operations (branch-aware with root fallback) ----

  listMapPlanets: async (name: string, branch?: string | null): Promise<string[]> => {
    const project = await browserProject(name, branch)
    if (project) {

      if (project.build) return Object.keys(project.build.maps)
      return hasProjectHeightmap(project) ? [(await import('../projects/heightmapWorld')).heightmapPlanet] : []
    }
    // The exported index includes inherited planets in the API's branch-first order.
    const result = await fetchBranchAwareJson<string[]>(
      name,
      branch,
      '/maps/maps.json',
      '/maps/maps.json',
      'throw',
    )
    return result ?? []
  },

  getMapMeta: async (name: string, planetId: string, branch?: string | null): Promise<MapResultMetadata> => {
    const project = await browserProject(name, branch)
    if (project) {
      const map = project.build?.maps[planetId]
      if (map) {
        const meta = checkedMapResult({ ...map, browser_heightmap: true,
          browser_build_revision: browserBuildRevision(project.build, planetId) })
        if (meta.terrain_product?.authority !== 'cube' || meta.cube_terrain) return meta
        const { browserCube } = await import('../projects/browserTerrain')
        const { cube } = await browserCube(project, planetId, branch ?? null)
        return checkedMapResult({ ...meta, cube_terrain: cube })
      }
      const { heightmapPlanet, heightmapMapMetadata } = await import('../projects/heightmapWorld')
      const world = !branch && planetId === heightmapPlanet ? await browserHeightmap(name) : null
      if (!world) throw new Error(`No browser map metadata for ${planetId}`)
      return checkedMapResult(heightmapMapMetadata(world))
    }
    const result = await fetchBranchAwareJson<MapResultMetadata>(
      name,
      branch,
      `/maps/${planetId}/meta.json`,
      `/maps/${planetId}/meta.json`,
      'throw',
    )
    if (result === null) throw new Error(`No static map metadata for ${planetId}`)
    checkedMapResult(result)
    assetHashes.set(JSON.stringify([name, planetId, branch ?? null]), result.asset_sha256 ?? {})
    return result
  },

  getTerrainPreview: async (world: string, planet: string, parent: string, branch?: string | null) => {
    if (await browserProject(world)) return null
    return readTerrainPreview(file => staticApi.nativeTerrainUrl(world, planet, `preview/${file}`, branch), planet, parent)
  },

  getRegionCandidates: async (world: string, planet: string, branch?: string | null): Promise<TerrainWaterIndex | null> => {
    if (await browserProject(world)) return null
    return readRegionCandidates(staticApi.nativeTerrainUrl(world, planet, 'windows/index.json', branch), planet)
  },

  flightSheetUrl: (world: string, planet: string, digest: string, branch?: string | null): string => {
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('terrain_water_invalid_digest')
    return new URL(staticApi.nativeTerrainUrl(world, planet, `flights/${digest}.msgpack`, branch),document.baseURI).href
  },

  // Keep the full packet for decodeSheet, including sparse lake levels when available.
  getRegionSheet: async (world: string, planet: string, digest: string, branch?: string | null): Promise<ArrayBuffer> => {
    if (await browserProject(world)) throw new Error('terrain_water_missing')
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('terrain_water_invalid_digest')
    const res = await fetch(staticApi.nativeTerrainUrl(world, planet, `sheets/${digest}.msgpack`, branch))
    if (!res.ok) throw new Error('terrain_water_missing')
    return res.arrayBuffer()
  },

  getRegionOverview: async (world: string, planet: string, parent: string, branch?: string | null, signal?: AbortSignal): Promise<ArrayBuffer> => {
    if (!/^[a-f0-9]{64}$/.test(parent)) throw new Error('terrain_water_invalid_digest')
    const project = await browserProject(world, branch)
    if (project) {
      const file = project.build?.files.get(`maps/${planet}/terrain-pyramid/overview/${parent}.msgpack`)
      if (!file) throw new Error('terrain_water_missing')
      return file.arrayBuffer()
    }
    const res = await fetch(staticApi.nativeTerrainUrl(world, planet, `overview/${parent}.msgpack`, branch), { signal })
    if (!res.ok) throw new Error('terrain_water_missing')
    return res.arrayBuffer()
  },

  getRegionGround: async (world: string, planet: string, digest: string, branch?: string | null, signal?: AbortSignal, tier?: '720m' | '90m' | '30m'): Promise<ArrayBuffer> => {
    if (await browserProject(world)) throw new Error('terrain_water_missing')
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('terrain_water_invalid_digest')
    const res = await fetch(staticApi.nativeTerrainUrl(world, planet, `ground/${digest}${tier ? "." + tier : ""}.msgpack`, branch), { signal })
    if (!res.ok) throw new Error('terrain_water_missing')
    return res.arrayBuffer()
  },

  getTerrainWaterIndex: async (world: string, planet: string, branch?: string | null): Promise<TerrainWaterIndex | null> => {
    if (await browserProject(world)) return null
    return readTerrainWaterIndex(staticApi.nativeTerrainUrl(world, planet, 'windows/index.json', branch), planet)
  },

  getTerrainWaterWindow: async (world: string, planet: string, parent: string, digest: string, branch?: string | null, pair?: string, allowFallback = false, requireStrict = false): Promise<TerrainWaterSnapshot | null> => {
    if (await browserProject(world)) return null
    const url = staticApi.nativeTerrainUrl(world, planet, `windows/${digest}.json`, branch)
    return readTerrainWaterWindow(url, planet, parent, digest, pair, allowFallback, requireStrict)
  },

  queryTerrainWaterSite: async (world: string, planet: string, query: TerrainWaterQuery, branch?: string | null): Promise<TerrainWaterSite> => {
    if (await browserProject(world)) return { revision: query.revision, status: 'missing', distance_km: null }
    const url = staticApi.nativeTerrainUrl(world, planet, `windows/${query.revision}.json`, branch)
    return readTerrainWaterSite(url, planet, query)
  },

  cloudAtlasUrl: (world: string, planet: string, branch?: string | null) => {
    const scope = branch ? `/branches/${encodeURIComponent(branch)}` : ''
    return `${DATA_BASE}/worlds/${encodeURIComponent(world)}${scope}/maps/${encodeURIComponent(planet)}/cloud-atlas.png`
  },

  nativeTerrainUrl: (world: string, planet: string, asset: string, branch?: string | null) => {
    const scope = branch ? `/branches/${encodeURIComponent(branch)}` : ''
    return `${DATA_BASE}/worlds/${encodeURIComponent(world)}${scope}/maps/${encodeURIComponent(planet)}/terrain-pyramid/${asset}`
  },

  getElevationPreview: async (name: string, planet: string, branch?: string | null, signal?: AbortSignal) => {
    if (await browserProject(name)) return null
    const path = '/maps/' + encodeURIComponent(planet) + '/elevation-preview.png'
    return fetchBranchAwareBlob(name, branch, path, path, signal)
  },

  getExploreSurface: async (
    name: string, planet: string, branch: string | null | undefined,
    spec: NonNullable<MapMetadata['explore_surface']>, signal: AbortSignal, report: ReportBytes,
  ) => {
    // Without digest verification use the normal mesh, as on older releases.
    if (!globalThis.crypto?.subtle) return null
    const path = '/maps/' + encodeURIComponent(planet) + '/explore-surface.msgpack.gz'
    const blob = await fetchBranchAwareBlob(name, branch, path, path, signal, report, spec.sha256)
    if (!blob || blob.size !== spec.bytes) throw new Error('Missing or incomplete explorer surface')
    const [{ decodeMsgpackUrl }, { composeExploreSurface }] = await Promise.all([
      import('../workers/msgpackClient'), import('./meshColumns'),
    ])
    const url = URL.createObjectURL(blob)
    try {
      const data = await decodeMsgpackUrl(url, true, 64 * 1024 * 1024)
      signal.throwIfAborted()
      return await composeExploreSurface(data)
    } finally {
      URL.revokeObjectURL(url)
    }
  },

  getElevationBlob: async (name: string, planetId: string, branch?: string | null, report?: ReportBytes, signal?: AbortSignal) => {
    const project = await browserProject(name, branch)
    if (project) {
      const elevation = project.build?.files.get(`maps/${planetId}/terrain/exchange.png`)
      if (elevation) return elevation
      const { heightmapPlanet } = await import('../projects/heightmapWorld')
      const world = !branch && planetId === heightmapPlanet ? await browserHeightmap(name) : null
      if (!world) throw new Error(`No browser elevation data for ${planetId}`)
      // Threshold worlds carry a derived metres raster; range worlds decode their
      // original grey image through the linear map scale.
      return world.elevation ?? world.heightmap.original
    }
    const result = await fetchBranchAwareBlob(
      name,
      branch,
      `/maps/${planetId}/elevation.png`,
      `/maps/${planetId}/elevation.png`,
      signal, report,
    )
    if (result === null) throw new Error(`No static elevation data for ${planetId}`)
    return result
  },

  getCubeTerrain: async (name: string, planet: string, branch: string | null, revision: string, size: number, signal?: AbortSignal) => {
    const project = await browserProject(name, branch)
    if (project) {
      if (project.build?.maps[planet]?.terrain_product?.cube_sha256 !== revision) return null
      const { browserCube } = await import('../projects/browserTerrain')
      const { cube, packets } = await browserCube(project, planet, branch)
      signal?.throwIfAborted()
      return cube.revision === revision ? packets.get(size) ?? null : null
    }
    const path = `/maps/${planet}/cube-${revision}-${size}.bin`
    return fetchBranchAwareBlob(name, branch, path, path, signal)
  },

  getTruthPngBlob: async (name: string, planetId: string, branch?: string | null, signal?: AbortSignal) => {
    const project = await browserProject(name, branch)
    if (project) {
      const { browserTruth } = await import('../projects/browserTerrain')
      const truth = await browserTruth(project, planetId, branch ?? null)
      signal?.throwIfAborted()
      return truth
    }
    const path = `/maps/${planetId}/truth.png`
    return fetchBranchAwareBlob(name, branch, path, path, signal)
  },

  getObservedKoppen: (world: string, planet: string, branch: string | null, signal: AbortSignal) => {
    const scope = branch ? `/branches/${encodeURIComponent(branch)}` : ''
    return fetchStaticBlob(`/worlds/${encodeURIComponent(world)}${scope}/maps/${encodeURIComponent(planet)}/koppen-observed.msgpack.gz`, signal)
  },

  getTerrainSource: async (world: string, planet: string, branch: string | null, signal: AbortSignal) => {
    const project = await browserProject(world, branch)
    if (project) {
      if (!project.build?.maps[planet]?.truth?.hash) return null
      const { browserConditioning } = await import('../projects/browserTerrain')
      const { packet } = await browserConditioning(project, planet, branch)
      signal.throwIfAborted()
      return packet
    }
    // Inherited packets must share the same geometry and climate fields. The
    // shared decoder handles both point coordinates and six-face addressing.
    const path = `/maps/${encodeURIComponent(planet)}/td-source.msgpack`
    const result = await fetchBranchAwareBlob(world, branch, path, path)
    if (result === null) throw new Error(`No static TD source for ${planet}`)
    signal.throwIfAborted()
    return result
  },

  getTerrainNativeElevation: async (world: string, planet: string, branch: string | null, digest: string, signal: AbortSignal) => {
    const project = await browserProject(world, branch)
    if (project) {
      const { browserConditioning } = await import('../projects/browserTerrain')
      const { native, packet } = await browserConditioning(project, planet, branch)
      signal.throwIfAborted()
      const { decodeWorldTerrainSource } = await import('../viewers/packs/worldTerrainSource')
      if (!native || decodeWorldTerrainSource(await packet.arrayBuffer())?.native !== digest) {
        throw new Error('Missing native terrain revision')
      }
      return native
    }
    return fetchStaticBlob(`/worlds/${encodeURIComponent(world)}/td-elevation/${encodeURIComponent(digest)}.bin.gz`, signal)
  },

  getVoronoi: async (name: string, planetId: string, branch?: string | null) => {
    if (await browserProject(name)) return null
    // Preserve grid identity when projecting the shared archive into the legacy network view.
    const raw = await fetchBranchAwareMesh(name, branch, planetId)
    const { composeColumnarMesh, isColumnarMesh } = await import('./meshColumns')
    const cvtData = isColumnarMesh(raw) ? composeColumnarMesh(raw) : raw
    if (cvtData !== null) {
      // Convert CVT mesh cells to VoronoiNetwork format
      return {
        ...(cvtData.grid && { grid: cvtData.grid }),
        seed: cvtData.seed ?? 0,
        num_cells: cvtData.num_cells ?? 0,
        relaxation_iterations: cvtData.lloyd_iterations ?? 0,
        cells: (cvtData.cells || []).map((c: any) => ({
          id: c.id,
          lon: c.lon,
          lat: c.lat,
          x: c.x,
          y: c.y,
          z: c.z,
          elevation: c.elevation,
          moisture: c.moisture ?? 0,
          neighbors: c.neighbors ?? [],
          plate_id: c.plate_id ?? null,
          biome: c.biome ?? null,
          province_id: c.province_id ?? null,
          area_km2: c.area_km2,
          crust_type: c.crust_type,
          distance_to_boundary_km: c.distance_to_boundary_km,
          boundary_type: c.boundary_type ?? null,
          convergence_rate_cm_yr: c.convergence_rate_cm_yr,
          relief_std_m: c.relief_std_m ?? null,
          peak_elevation_m: c.peak_elevation_m ?? null,
          convergent_duration_my: c.convergent_duration_my ?? null,
          convergent_run_km: c.convergent_run_km ?? null,
          cumulative_convergence_km: c.cumulative_convergence_km ?? null,
          cumulative_divergence_km: c.cumulative_divergence_km ?? null,
          trench_axis_elevation_m: c.trench_axis_elevation_m ?? null,
          island_count: c.island_count ?? null,
          island_peak_m: c.island_peak_m ?? null,
          island_area_frac: c.island_area_frac ?? null,
          is_lake: c.is_lake,
          water_class: c.water_class,
        })),
      }
    }

    // Fall back to legacy voronoi.json (old static exports only)
    const legacy = await fetchBranchAwareJson<any>(
      name,
      branch,
      `/maps/${planetId}/voronoi.json`,
      `/maps/${planetId}/voronoi.json`,
    )
    if (legacy !== null) return legacy

    throw new Error(`No static voronoi data for ${planetId}`)
  },

  getCvtMesh: async (name: string, planetId: string, branch?: string | null) => {
    const project = await browserProject(name, branch)
    if (project) {
      const directory = `maps/${planetId}/mesh`
      const file = project.build?.files.get(`${directory}/cvt_mesh.msgpack.gz`)
      if (!file) return null
      const { decodeMsgpackUrl } = await import('../workers/msgpackClient')
      const url = URL.createObjectURL(file)
      try {
        return await decodeMsgpackUrl(url, true)
      } finally {
        URL.revokeObjectURL(url)
      }
    }
    const { mark } = await import('../utils/perf')
    mark('mesh-fetch-start')
    try {
      const result = await fetchBranchAwareMesh(name, branch, planetId)
      if (result === null) throw new Error(`No static CVT mesh data for ${planetId}`)
      return result
    } finally {
      mark('mesh-fetch-end')
    }
  },

  getMonthlyClimate: async (
    name: string,
    planetId: string,
    branch?: string | null,
  ): Promise<MonthlyClimateData | null> => {
    const project = await browserProject(name, branch)
    if (project) {
      const blob = project.build?.files.get(`maps/${planetId}/climate/climate_monthly.msgpack`)
      return blob ? decodeMonthlyClimate(await blob.arrayBuffer()) : null
    }
    const blob = await fetchBranchAwareBlob(
      name,
      branch,
      `/maps/${planetId}/climate_monthly.msgpack`,
      `/maps/${planetId}/climate_monthly.msgpack`,
    )
    if (blob === null) return null
    return decodeMonthlyClimate(await blob.arrayBuffer())
  },

  getYearlyClimate: async (
    name: string,
    planetId: string,
    branch?: string | null,
  ): Promise<YearlyClimateData | null> => {
    const project = await browserProject(name, branch)
    if (project) {
      const blob = project.build?.files.get(`maps/${planetId}/climate/climate_yearly.msgpack`)
      return blob ? decodeYearlyClimate(await blob.arrayBuffer()) : null
    }
    const blob = await fetchBranchAwareBlob(
      name,
      branch,
      `/maps/${planetId}/climate_yearly.msgpack`,
      `/maps/${planetId}/climate_yearly.msgpack`,
    )
    if (blob === null) return null
    return decodeYearlyClimate(await blob.arrayBuffer())
  },

  getPlates: async (name: string, planetId: string, branch?: string | null) => {
    const project = await browserProject(name, branch)
    if (project) {

      const files = project.build?.files
      const file = files?.get(`maps/${planetId}/geology/plates.json`) ?? files?.get(`maps/${planetId}/plates.json`)
      return file ? plateRotations(JSON.parse(await file.text())) : []
    }
    const result = await fetchBranchAwareJson<unknown>(
      name,
      branch,
      `/maps/${planetId}/plates.json`,
      `/maps/${planetId}/plates.json`,
    )
    return plateRotations(result)
  },

  // ---- CivMap read operations ----

  getCivBoundaries: (name: string, level: string) => fetchStaticJson<GeoBoundaryCollection | null>(
    `/worlds/${name}/civmap/${level}.geojson`, () => null,
  ),

  getCivMapping: async (name: string): Promise<Record<string, string[]>> => {
    try {
      return await fetchStaticJson(`/worlds/${name}/civmap/mapping.json`)
    } catch {
      return {}
    }
  },

  getCivTerritory: async (name: string, branch?: string | null): Promise<CivTerritory> => {
    const root = `/worlds/${name}`
    const branchTerritory = branch
      ? await fetchStaticJson<CivTerritory | null>(`${root}/branches/${branch}/civ_territory.json`, () => null)
      : null
    const result = branchTerritory ?? await fetchStaticJson<CivTerritory | null>(`${root}/civ_territory.json`, () => null)
    return result ?? { countries: [], snapshots: [], active_snapshot: null, assignments: {} }
  },

  getCivAvailableLevels: async (name: string): Promise<string[]> => {
    const meta = await fetchStaticJson<{ levels?: Record<string, unknown> }>(
      `/worlds/${name}/civmap/metadata.json`, () => ({}),
    )
    return Object.keys(meta.levels ?? {})
  },

  // CivMap write operations — not available in static mode
  saveCivTerritory: () => notAvailable('saveCivTerritory'),
  upsertCivCountry: () => notAvailable('upsertCivCountry'),
  deleteCivCountry: () => notAvailable('deleteCivCountry'),
  createCivSnapshot: () => notAvailable('createCivSnapshot'),
  updateCivSnapshot: () => notAvailable('updateCivSnapshot'),
  deleteCivSnapshot: () => notAvailable('deleteCivSnapshot'),
  patchCivAssignments: () => notAvailable('patchCivAssignments'),
}
