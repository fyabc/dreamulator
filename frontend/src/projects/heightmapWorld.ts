import { worldMapPath } from './worldRoutes'
import { GRID_H, GRID_W, EARTH_PARAMS, isTemperatureParams, type PlanetParams } from '../playground/temperatureDraft'
import { elevationPng, isJpegBytes, jpegToGrayscalePng, readCreationPng, grayscalePng8, MapImageError, type ElevationRaster } from '../viewers/packs/elevationRaster'
import { hasProjectHeightmap, maxSourceBytes, type LocalProject } from './elevationProject'
import type { SavedClimateTrial } from '../api/climateTrials'
import type { CatalogBody } from '../api/catalogAdapter'
import { secondsPerClimateDay, type ClimateInput } from '../climate-core/climateInput'
import type { MappingDiagnostic } from '../api/elevationImport'
import { resultVersion, type MapResultMetadata } from '../api/resultContract'
import type { BrowserEbmSource } from '../playground/browserEbm'
import { creationMetadata, creationRules, namingPath, namingStyles, type NamingStyle, isCreationSeed, isCreationTitle, isCreationWorldId,
  simulationCells, trimTitle, validCells } from './worldCreation'
import { maxSnapshotBytes, jsonBlob as json, readCreationSnapshot, sha256, writeCreationSnapshot,
  type CreationSnapshot } from './creationSnapshot'
import { worldLayers } from './worldLayers'

export const heightmapCreationPath = 'browser-creation.json'
const experimentDir = 'layers/climate/derived/browser-temperature'
const geologicalInput = 'layers/geological/input'
const artworkPath = geologicalInput + '/source-artwork.bin'
export const heightmapPlanet = 'planet_terra'
const star = 'star_primary'

export type HeightmapInput = {
  original: Blob
  filename: string
  sha256: string
  raster: ElevationRaster & { depth: 8 | 16 }
  converted?: 'jpeg' | 'rgb'
  /** Unmodified upload, only if the simulation PNG differs from the file that was picked. */
  artwork?: Blob
  outline?: 'dark' | 'light'
}
export type SavedTemperature = {
  fingerprint: string
  version: string
  annual: number[]
  monthly: number[][]
}
/**
 * How the creation flow turns grey levels into metres (the same contract as the
 * server's `ElevationMapping`, limited to the two modes the browser can read).
 */
export type HeightmapMapping =
  | { mode: 'range'; min_m: number; max_m: number; sea_level_m: number }
  | { mode: 'threshold'; sea_level: number; max_m: number; seafloor_m: number
      curve: 'linear' | 'gamma'; gamma: number }
export type HeightmapWorld = {
  naming?: NamingStyle
  civilization_level?: 1 | 2
  id: string
  title: string
  created: string
  seed: number
  meshCells: number
  waterFacePixels?: number
  params: PlanetParams
  mapping: HeightmapMapping
  heightmap: HeightmapInput
  /** Derived metres raster for threshold worlds; absent for range worlds. */
  elevation?: Blob
  temperature?: SavedTemperature
}
export const heightmapMapPath = (id: string) => worldMapPath(id, heightmapPlanet)

export function latestHeightmapClimate(project: LocalProject): SavedClimateTrial | undefined {
  let latest: SavedClimateTrial | undefined
  for (const { metadata } of project.climateTrials ?? []) {
    if (metadata.planet !== heightmapPlanet || metadata.branch !== null || !metadata.surface.browser_heightmap) continue
    if (!latest || Date.parse(metadata.saved_at) > Date.parse(latest.saved_at)) latest = metadata
  }
  return latest
}

export function canDefaultToHeightmapClimate(planet: string | undefined, search: URLSearchParams) {
  return (!planet || planet === heightmapPlanet) && !search.get('branch') && !search.has('draft')
    && !search.has('climateResult') && !search.has('result')
    && search.get('trial') !== 'climate' && search.get('creation') !== '1'
}

export function defaultHeightmapClimateSearch(project: LocalProject, search: URLSearchParams) {
  if (project.published || project.build || !hasProjectHeightmap(project)) return null
  const latest = latestHeightmapClimate(project)
  if (!latest) return null
  const next = new URLSearchParams(search)
  next.set('climateResult', latest.id)
  return next
}

export function heightmapMapMetadata(world: HeightmapWorld): MapResultMetadata {
  const { heightmap: { raster } } = world
  const resolution = [raster.width, raster.height]
  const scale = heightmapDisplayScale(world.heightmap, world.mapping)
  return { planet_id: heightmapPlanet, projection: 'equirectangular', width: raster.width, height: raster.height,
    elevation_min_m: scale.minM, elevation_max_m: scale.maxM, sea_level_m: scale.seaLevelM,
    voronoi_seed: null, voronoi_num_cells: 0, elevation_import: { source_resolution: resolution,
      output_resolution: resolution, was_resampled: false }, format_version: resultVersion,
    terrain_product: { source: 'heightmap', authority: 'retained' },
    time: { reference_year_days: 365.25, reference_month_days: 365.25 / 12 }, browser_heightmap: true }
}

export function heightmapEbmSource(
  { params, heightmap, mapping, seed, meshCells }: HeightmapWorld,
  atmosphere?: CatalogBody['atmosphere'],
  physical?: CatalogBody['physical'],
): BrowserEbmSource {
  const co2MoleFraction = atmosphere?.composition?.CO2
  const forcing = { axial_tilt_deg: params.tiltDeg, rotation_period_days: params.rotationDays }
  const radiusEarth = physical?.radius_earth ?? 1
  const gravityMPerS2 = 9.81 * (physical?.mass_earth ?? 1) / radiusEarth ** 2
  const seaLevelPressurePa = 101_325 * (atmosphere?.surface_pressure_atm ?? 1)
  const climateInput: ClimateInput = {
    version: 1,
    rotationPeriodS: params.rotationDays * secondsPerClimateDay,
    orbitalPeriodS: params.yearDays * secondsPerClimateDay,
    stellarFluxWPerM2: 1361 * params.luminosity / params.distanceAu ** 2,
    stellarTemperatureK: 5772,
    obliquityDeg: params.tiltDeg,
    eccentricity: 0,
    radiusM: radiusEarth * 6_371_000,
    gravityMPerS2,
    seaLevelPressurePa,
    co2MoleFraction: co2MoleFraction ?? null,
    periapsisSolarLongitudeDeg: 0,
    epochMeanAnomalyDeg: null,
    legacySubPlanetWarmingK: 0,
  }
  return { cells: simulationCells(meshCells), forcing, mesh: { image: heightmap.original, name: heightmap.filename, sha256: heightmap.sha256, mapping },
    co2MoleFraction, climateInput, config: { seed, num_nodes: meshCells, elevation_source: 'imported',
      sea_level_offset_m: mapping.mode === 'range' ? mapping.sea_level_m : 0,
      stellar_luminosity_sol: params.luminosity,
      orbital_distance_au: params.distanceAu, orbital_period_days: params.yearDays, variable_lapse_rate: params.variableLapse,
      axial_tilt_deg: params.tiltDeg, rotation_period_days: params.rotationDays,
      radius_km: climateInput.radiusM / 1000, gravity_m_s2: gravityMPerS2,
      surface_pressure_hpa: seaLevelPressurePa / 100 } }
}

export async function readHeightmapInput(blob: Blob, name: string): Promise<HeightmapInput> {
  if (!blob.size || blob.size > maxSourceBytes) throw new MapImageError('size')
  const filename = name.trim().slice(0, 200)
  if (!filename) throw new Error('Heightmap name is missing')
  const source = await normalizeHeightmapSource(blob, filename)
  const { raster, png } = await readCreationPng(source.blob)
  if (png.size > maxSourceBytes) throw new MapImageError('size')
  const converted = source.convertedFromJpeg ? 'jpeg' : png !== blob ? 'rgb' : undefined
  return { original: png, filename: source.filename, sha256: await sha256(png), raster,
    ...(converted && { converted, artwork: blob }) }
}

export function isBinaryOutline({ raster }: HeightmapInput) {
  let black = false
  let white = false
  for (const value of raster.values) {
    if (value === 0) black = true
    else if (value === 65535) white = true
    else return false
  }
  return black && white
}

/** Mid-grey splits antialiased ink from paper. Never infer relief from edge pixels. */
export function outlineRaster(input: HeightmapInput, darkLand: boolean): HeightmapInput['raster'] {
  const { width, height, values } = input.raster
  const mask = new Float32Array(values.length)
  for (let i = 0; i < mask.length; i++) mask[i] = (values[i] < 32768) === darkLand ? 65535 : 0
  return { width, height, values: mask, depth: 8 }
}

export async function prepareOutline(input: HeightmapInput, raster: HeightmapInput['raster'], darkLand: boolean): Promise<HeightmapInput> {
  const samples = new Uint8Array(raster.values.length)
  for (let i = 0; i < samples.length; i++) samples[i] = raster.values[i] ? 255 : 0
  const original = await grayscalePng8(raster.width, raster.height, samples)
  return { ...input, raster, original, sha256: await sha256(original),
    artwork: input.artwork ?? input.original, outline: darkLand ? 'dark' : 'light' }
}

async function normalizeHeightmapSource(blob: Blob, filename: string) {
  if (!isJpegBytes(new Uint8Array(await blob.slice(0, 3).arrayBuffer()))) {
    return { blob, filename, convertedFromJpeg: false }
  }
  const png = await jpegToGrayscalePng(blob)
  return { blob: png, filename: filename.replace(/\.jpe?g$/i, '.png'), convertedFromJpeg: true }
}

/** The range mapping described by the elevation fields of the planet parameters. */
export function rangeMapping(params: Pick<PlanetParams, 'elevMinM' | 'elevMaxM' | 'seaLevelM'>): HeightmapMapping {
  return { mode: 'range', min_m: params.elevMinM, max_m: params.elevMaxM, sea_level_m: params.seaLevelM }
}

const finiteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

export function isHeightmapMapping(value: unknown): value is HeightmapMapping {
  const m = value as Record<string, unknown> | null
  if (!m || typeof m !== 'object') return false
  if (m.mode === 'range') {
    return finiteNumber(m.min_m) && finiteNumber(m.max_m) && finiteNumber(m.sea_level_m) && m.min_m < m.max_m
  }
  if (m.mode === 'threshold') {
    return finiteNumber(m.sea_level) && m.sea_level >= 0 && m.sea_level < 1 && finiteNumber(m.max_m) &&
      m.max_m > 0 && finiteNumber(m.seafloor_m) && m.seafloor_m < 0 &&
      (m.curve === 'linear' || m.curve === 'gamma') && finiteNumber(m.gamma) && m.gamma > 0
  }
  return false
}

/** Read a stored mapping; snapshots written before the field existed are range mappings. */
export function readHeightmapMapping(value: unknown, params: Pick<PlanetParams, 'elevMinM' | 'elevMaxM' | 'seaLevelM'>): HeightmapMapping {
  if (value === undefined || value === null) return rangeMapping(params)
  if (!isHeightmapMapping(value)) throw new Error('Invalid heightmap mapping')
  return value
}

/** The threshold curve's fraction: 0 at the sea threshold, 1 at full scale. */
function thresholdFraction(value: number, mapping: Extract<HeightmapMapping, { mode: 'threshold' }>) {
  const u = Math.min(1, Math.max(0, (value - mapping.sea_level) / (1 - mapping.sea_level)))
  return mapping.curve === 'gamma' ? u ** mapping.gamma : u
}

/** Exact metres range and land share over the full source raster (not a preview sample). */
export function heightmapStats(input: HeightmapInput, mapping: HeightmapMapping) {
  const { values } = input.raster
  if (!values.length) return null
  const span = mapping.mode === 'range' ? mapping.max_m - mapping.min_m : 0
  let min = Infinity
  let max = -Infinity
  let land = 0
  for (const raw of values) {
    const value = raw / 65535
    let metres: number
    let isLand: boolean
    if (mapping.mode === 'range') {
      metres = mapping.min_m + value * span
      isLand = metres > mapping.sea_level_m
    } else {
      isLand = value > mapping.sea_level
      metres = isLand ? mapping.max_m * thresholdFraction(value, mapping) : mapping.seafloor_m
    }
    if (metres < min) min = metres
    if (metres > max) max = metres
    if (isLand) land++
  }
  return { minM: min, maxM: max, landShare: land / values.length }
}

/** Smallest and largest source grey values as fractions of full scale. */
function rasterExtremes(input: HeightmapInput) {
  let low = Infinity
  let high = -Infinity
  for (const value of input.raster.values) {
    if (value < low) low = value
    if (value > high) high = value
  }
  return { low: low / 65535, high: high / 65535 }
}

/**
 * Display scale for the map raster: the metres range `map.yaml` records and the
 * shader's linear decoding uses.  Range worlds use the declared scale.  Threshold
 * worlds use the actual extent of their metres raster (sea floor to the highest
 * land pixel the image reaches); a flat tone expands by 1 m on each side so the
 * range stays valid.
 */
export function heightmapDisplayScale(input: HeightmapInput, mapping: HeightmapMapping) {
  if (mapping.mode === 'range') {
    return { minM: mapping.min_m, maxM: mapping.max_m, seaLevelM: mapping.sea_level_m }
  }
  const { low, high } = rasterExtremes(input)
  let minM = low <= mapping.sea_level ? mapping.seafloor_m : mapping.max_m * thresholdFraction(low, mapping)
  let maxM = high > mapping.sea_level ? mapping.max_m * thresholdFraction(high, mapping) : mapping.max_m
  if (!(minM < maxM)) {
    minM -= 1
    maxM += 1
  }
  return { minM, maxM, seaLevelM: 0 }
}

export function isHeightmapParams(params: unknown): params is PlanetParams {
  return isTemperatureParams(params) && params.luminosity > 0 && Number.isFinite(params.elevMaxM - params.elevMinM)
}

function canonicalParams(params: PlanetParams) {
  return Object.fromEntries((Object.keys(EARTH_PARAMS) as (keyof PlanetParams)[]).map(key => [key, params[key]])) as PlanetParams
}

/**
 * Fingerprint of everything a temperature result depends on.  Range mappings are
 * already covered by the planet parameters; a threshold mapping is folded in only
 * in that mode, so temperatures saved before threshold worlds existed still match.
 */
export function temperatureInputFingerprint(input: HeightmapInput, params: PlanetParams, mapping?: HeightmapMapping) {
  const threshold = mapping && mapping.mode !== 'range' ? { mapping } : {}
  return sha256(json({ source: input.sha256, projection: 'equirectangular', registration: 'pixel_center_north_up',
    sampler: 'containing-pixel-v1', grid: [GRID_W, GRID_H], params: canonicalParams(params), ...threshold }))
}

export function heightmapGrid(input: HeightmapInput, mapping: HeightmapMapping, width = GRID_W, height = GRID_H) {
  const source = input.raster
  const elevations = new Float64Array(width * height)
  const land = new Uint8Array(elevations.length)
  const span = mapping.mode === 'range' ? mapping.max_m - mapping.min_m : 0
  for (let row = 0; row < height; row++) {
    const sourceRow = Math.floor((row + 0.5) / height * source.height) * source.width
    for (let column = 0; column < width; column++) {
      const raw = source.values[sourceRow + Math.floor((column + 0.5) / width * source.width)] / 65535
      const index = row * width + column
      if (mapping.mode === 'range') {
        const value = mapping.min_m + raw * span
        elevations[index] = value
        land[index] = Number(value > mapping.sea_level_m)
      } else {
        const isLand = raw > mapping.sea_level
        elevations[index] = isLand ? mapping.max_m * thresholdFraction(raw, mapping) : mapping.seafloor_m
        land[index] = Number(isLand)
      }
    }
  }
  return { width, height, values: elevations, land }
}

/**
 * Mapping advice for the browser creation flow, mirroring the backend's
 * `_mapping_diagnostics`: the codes and numbers are the same, so both import
 * journeys render one wording.  Every entry is computed from the raster and the
 * parameters; suggestions only name values the author can type into the form.
 */
export function heightmapDiagnostics(input: HeightmapInput, mapping: HeightmapMapping): MappingDiagnostic[] {
  const { values, depth } = input.raster
  if (!values.length) return []
  let low = Infinity
  let high = -Infinity
  for (const value of values) {
    if (value < low) low = value
    if (value > high) high = value
  }
  const levels = depth === 8 ? 255 : 65535
  const tolerance = 65535 / levels
  let darkest = 0
  for (const value of values) if (value <= low + tolerance) darkest++
  const share = darkest / values.length
  const lowFraction = low / 65535
  const highFraction = high / 65535

  if (mapping.mode === 'threshold') {
    if (highFraction <= mapping.sea_level) {
      return [{ code: 'threshold_all_sea', brightest: highFraction, thresh: mapping.sea_level, levels }]
    }
    if (lowFraction > mapping.sea_level) {
      return [{ code: 'threshold_all_land', darkest: lowFraction, thresh: mapping.sea_level, levels }]
    }
    const reach = thresholdFraction(highFraction, mapping)
    if (!(reach > 0 && reach < 0.9)) return []
    return [{ code: 'threshold_reach', reach_m: mapping.max_m * reach, reach_share: reach,
      max_m: mapping.max_m, suggested_white_m: mapping.max_m / reach }]
  }

  const span = mapping.max_m - mapping.min_m
  if (!(span > 0)) return []
  const bottom = mapping.min_m + lowFraction * span
  const top = mapping.min_m + highFraction * span
  const suggested = high > 0 ? mapping.min_m + span / highFraction : undefined
  const darkestLevel: MappingDiagnostic = { code: 'range_darkest_share', share,
    level: Math.round(low / 65535 * levels), levels }
  const addSuggestion = (entry: MappingDiagnostic) => {
    if (suggested !== undefined) entry.suggested_white_m = suggested
    return entry
  }
  if (top <= mapping.sea_level_m) {
    return [addSuggestion({ code: 'range_all_sea', brightest: highFraction, top_m: top,
      sea_m: mapping.sea_level_m, min_m: mapping.min_m, max_m: mapping.max_m }),
    ...(high > low && share >= 0.5 ? [darkestLevel] : [])]
  }
  if (bottom > mapping.sea_level_m) {
    return [{ code: 'range_all_land', darkest: lowFraction, bottom_m: bottom, sea_m: mapping.sea_level_m,
      min_m: mapping.min_m, max_m: mapping.max_m }]
  }
  return [
    ...(highFraction - lowFraction < 0.9
      ? [addSuggestion({ code: 'range_grey_use', low: lowFraction, high: highFraction, top_m: top,
        max_m: mapping.max_m })]
      : []),
    ...(high > low && share >= 0.5 ? [darkestLevel] : []),
  ]
}

/**
 * The threshold to prefill when switching to threshold mode: the darkest grey level,
 * so by default only that tone (for most images, pure black) is sea.
 */
export function thresholdSeaLevel(input: HeightmapInput): number {
  const { depth, values } = input.raster
  let low = Infinity
  for (const value of values) if (value < low) low = value
  const levels = depth === 8 ? 255 : 65535
  return Math.round(low / 65535 * levels) / levels
}

function validGrid(values: unknown): values is number[] {
  return Array.isArray(values) && values.length === GRID_W * GRID_H && values.every(Number.isFinite)
}

function readTemperature(value: unknown): SavedTemperature {
  const data = value as Partial<SavedTemperature> | null
  if (!data || typeof data.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(data.fingerprint) ||
    typeof data.version !== 'string' || !/^[\w.+-]{1,100}$/.test(data.version) || !validGrid(data.annual) ||
    !Array.isArray(data.monthly) || data.monthly.length !== 12 || !data.monthly.every(validGrid)) {
    throw new Error('Invalid saved temperature experiment')
  }
  return { fingerprint: data.fingerprint, version: data.version, annual: data.annual, monthly: data.monthly }
}

function validateCreation({ civilization_level, naming, id, title, created, seed, meshCells, waterFacePixels, params, mapping }: HeightmapWorld) {
  if (waterFacePixels !== undefined && !creationRules.grid.terrainFaces.includes(waterFacePixels)) throw new Error('Invalid drainage resolution')
  if (civilization_level !== undefined && ![1, 2].includes(civilization_level)) throw new Error('Invalid civilization grid')
  if ((naming !== undefined && !namingStyles.includes(naming)) || !isCreationWorldId(id) || !isCreationTitle(title) ||
    typeof created !== 'string' || !Number.isFinite(Date.parse(created)) ||
    !isCreationSeed(seed) ||
    !validCells(meshCells) || !isHeightmapParams(params) ||
    !isHeightmapMapping(mapping)) {
    throw new Error('Invalid heightmap world settings')
  }
}

/**
 * The metres raster a threshold world carries for the map: the original grey values
 * mapped through the threshold contract, encoded against the world's display scale.
 * Range worlds keep their original image, which the linear scale already decodes.
 */
async function thresholdElevationPng(input: HeightmapInput, mapping: Extract<HeightmapMapping, { mode: 'threshold' }>) {
  const { width, height } = input.raster
  const source = input.raster.values
  const metres = new Float32Array(width * height)
  for (let index = 0; index < metres.length; index++) {
    const value = source[index] / 65535
    metres[index] = value > mapping.sea_level ? mapping.max_m * thresholdFraction(value, mapping) : mapping.seafloor_m
  }
  const { minM, maxM } = heightmapDisplayScale(input, mapping)
  return elevationPng({ width, height, values: metres }, {
    source: input.filename, projection: 'equirectangular', registration: 'pixel_center_north_up',
    encoding: 'linear_uint16', min_m: minM, max_m: maxM,
  }, { min: minM, max: maxM })
}

async function worldFiles(world: HeightmapWorld) {
  validateCreation(world)
  const { id, created, seed, meshCells, heightmap, mapping, temperature } = world
  const title = trimTitle(world.title)
  const params = canonicalParams(world.params)
  if (temperature && (readTemperature(temperature).fingerprint !== await temperatureInputFingerprint(heightmap, params, mapping))) {
    throw new Error('Temperature result does not match the current world inputs')
  }
  const scale = heightmapDisplayScale(heightmap, mapping)
  const files = new Map<string, Blob>()
  const put = (path: string, value: unknown) => files.set(path, json(value))
  const dimensions = [heightmap.raster.width, heightmap.raster.height]
  if (world.naming || world.civilization_level) put(namingPath, { naming: world.naming, grid_level: world.civilization_level })
  put('world.yaml', {
    metadata: creationMetadata(id, title, created, [], creationRules.heightmapTag),
    seed: { seed }, planet_ids: [heightmapPlanet],
    layers: Object.fromEntries(worldLayers
      .map(layer => [layer, { engine: layer, configured: ['astronomy', 'geological'].includes(layer) }])),
  })
  const system = __EARTHLIKE_SYSTEM__
  const primary = system.stars[0]
  put('layers/astronomy/input/stellar.yaml', {
    ...system, name: title,
    stars: [{ ...primary, id: star, name: 'Primary', luminosity: params.luminosity,
      radius: params.luminosity === primary.luminosity ? primary.radius : undefined }],
    orbits: [{ ...system.orbits[0], body_id: heightmapPlanet, parent_id: star, semi_major_axis_au: params.distanceAu }],
    bodies: [{ ...system.bodies[0], id: heightmapPlanet, name: title }],
  })
  put(`${geologicalInput}/planets.yaml`, { planets: [{
    // The imported raster supplies the coastline, not the procedural ocean coverage target.
    ...__EARTHLIKE_PLANET__, hydrosphere: undefined, id: heightmapPlanet, name: title, orbits: star,
    rotation_period_days: params.rotationDays, axial_tilt_deg: params.tiltDeg, albedo: params.albedo,
  }] })
  put(`${geologicalInput}/terrain_config.yaml`, { num_nodes: meshCells, seed, truth_face_pixels: world.waterFacePixels })
  put(`${geologicalInput}/elevation_imports.yaml`, { [heightmapPlanet]: { sha256: heightmap.sha256, provenance: {
    source_format: `png-${heightmap.raster.depth}bit`, source_filename: heightmap.filename, source_resolution: dimensions,
    output_resolution: dimensions, mapping, imported_at: created,
    ...(heightmap.outline ? { notes: 'Hand-drawn outline with assumed uniform land and sea heights' }
      : heightmap.converted ? { notes: 'Converted ' + heightmap.converted + ' to grayscale PNG' } : {}),
  } } })
  files.set(`${geologicalInput}/elevation_sources/${heightmap.sha256}.bin`, heightmap.original)
  put(`maps/${heightmapPlanet}/map.yaml`, { planet_id: heightmapPlanet, projection: 'equirectangular',
    width: dimensions[0], height: dimensions[1], elevation_min_m: scale.minM, elevation_max_m: scale.maxM,
    sea_level_m: scale.seaLevelM, data_model: { layout_version: 1 } })
  if (mapping.mode === 'threshold') {
    files.set(`maps/${heightmapPlanet}/terrain/exchange.png`, await thresholdElevationPng(heightmap, mapping))
  }
  if (heightmap.artwork) files.set(artworkPath, heightmap.artwork)
  put(heightmapCreationPath, { civilization_level: world.civilization_level, naming: world.naming, converted: heightmap.converted, outline: heightmap.outline,
    artworkSha256: heightmap.artwork && await sha256(heightmap.artwork), version: 1, id, title, created, seed, meshCells, waterFacePixels: world.waterFacePixels, filename: heightmap.filename,
    sha256: heightmap.sha256, params, mapping, temperature: Boolean(temperature) })
  if (temperature) {
    put(`${experimentDir}/metadata.json`, { model: 'browser-temperature', version: temperature.version,
      planet: heightmapPlanet, fingerprint: temperature.fingerprint, unit: 'degC', calendar: 'model-month-january-first',
      projection: 'equirectangular', registration: 'pixel_center_north_up', grid: [GRID_W, GRID_H] })
    put(`${experimentDir}/temperature.json`, temperature)
  }
  return files
}

export async function exportHeightmapWorld(world: HeightmapWorld): Promise<Blob> {
  const files = await worldFiles(world)
  // The local importer and browser both bound the uncompressed creation archive at 38 MiB.
  const bytes = [...files.values()].reduce((sum, file) => sum + file.size, 0)
  if (bytes + 32 * 1024 > maxSnapshotBytes) throw new MapImageError('archive')
  return writeCreationSnapshot(world.id, files)
}

export async function importHeightmapWorld(blob: Blob): Promise<HeightmapWorld> {
  return readHeightmapSnapshot(await readCreationSnapshot(blob))
}

export async function readHeightmapSnapshot({ id, files, parse }: CreationSnapshot): Promise<HeightmapWorld> {
  const data = await parse(heightmapCreationPath)
  const world = await readHeightmapWorldParts(id, data,
    async () => {
      const original = files.get(`${geologicalInput}/elevation_sources/${data?.sha256}.bin`)
      if (!original) throw new Error('Original heightmap is missing')
      return original
    }, () => parse(`${experimentDir}/temperature.json`),
    async () =>
      files.get(`maps/${heightmapPlanet}/terrain/exchange.png`) ??
      files.get(`maps/${heightmapPlanet}/elevation.png`))
  if (data.naming !== undefined || data.civilization_level !== undefined || files.has(namingPath)) {
    const settings = await parse(namingPath)
    if (!settings || settings.naming !== world.naming || settings.grid_level !== world.civilization_level ||
        Object.keys(settings).length !== Number(!!world.naming) + Number(!!world.civilization_level) || !Object.keys(settings).length) {
      throw new Error('Settlement naming does not match the snapshot')
    }
  }
  if (data.artworkSha256 !== undefined) {
    const artwork = files.get(artworkPath)
    if (!artwork || artwork.size > maxSourceBytes || await sha256(artwork) !== data.artworkSha256) {
      throw new Error('Original artwork does not match the snapshot')
    }
    world.heightmap.artwork = artwork
  }
  return world
}

export async function readHeightmapWorldParts(id: string, value: unknown,
  readOriginal: () => Promise<Blob>, readResult: () => Promise<unknown>,
  readElevation?: () => Promise<Blob | undefined>) {
  const data = value as (Omit<HeightmapWorld, 'heightmap' | 'temperature' | 'mapping' | 'elevation'> & {
    version: number; filename: string; sha256: string; temperature: boolean; mapping?: unknown; outline?: unknown; converted?: unknown
  }) | null
  if (data?.id !== id || data.version !== 1 || typeof data.filename !== 'string' || typeof data.temperature !== 'boolean' ||
    typeof data.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(data.sha256)) throw new Error('Unsupported heightmap world snapshot')
  const mapping = readHeightmapMapping(data.mapping, data.params)
  const [original, temperature, elevation] = await Promise.all([
    readOriginal(),
    data.temperature ? readResult().then(readTemperature) : undefined,
    readElevation && mapping.mode === 'threshold' ? readElevation() : undefined,
  ])
  if (mapping.mode === 'threshold' && readElevation && !elevation) throw new Error('Derived elevation raster is missing')
  const world: HeightmapWorld = { id, civilization_level: data.civilization_level, naming: data.naming, title: data.title, created: data.created, seed: data.seed, meshCells: data.meshCells,
    waterFacePixels: data.waterFacePixels, params: data.params, mapping, heightmap: await readHeightmapInput(original, data.filename), elevation, temperature }
  if (data.outline === 'dark' || data.outline === 'light') world.heightmap.outline = data.outline
  if (data.converted === 'jpeg' || data.converted === 'rgb') world.heightmap.converted = data.converted
  validateCreation(world)
  if (world.heightmap.sha256 !== data.sha256 || (world.temperature &&
    world.temperature.fingerprint !== await temperatureInputFingerprint(world.heightmap, world.params, world.mapping))) {
    throw new Error('Snapshot inputs do not match the saved experiment')
  }
  return world
}
