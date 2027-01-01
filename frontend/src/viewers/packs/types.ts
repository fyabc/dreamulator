/**
 * Region-pack data shapes — the `/api/packs` contract (see
 * `src/dreamulator/api_routes/packs.py`).  Only the fields the viewer
 * consumes are typed; both meta documents keep an index signature because
 * the export pipeline keeps adding diagnostic keys.
 */

import type { WaterMode } from '../../api/terrainWater'

export interface PackLegs {
  color: boolean
  refined: boolean
  carto: boolean
  renders: boolean
  prog: boolean
  gaea: boolean
}

export interface PackSummary {
  name: string
  world: string | null
  planet: string | null
  branch: string | null
  center_lat: number
  center_lon: number
  span_km: number
  mtime: string
  legs: PackLegs
}

export interface PackInputMeta {
  center_lat: number
  center_lon: number
  span_km: number
  radius_km?: number
  grid: { w: number; h: number }
  extent_km: { x: number; y: number }
  km_per_px?: { x: number; y: number }
  source?: { canvas?: string; elevation?: { kind?: string } }
  climate?: {
    biome?: { legend?: Record<string, string>; missing?: number }
    koppen?: { legend?: Record<string, string>; missing?: number }
  }
  [key: string]: unknown
}

export interface PackRefinedMeta {
  regime?: { encoding?: string }
  td_revision?: string | null
  [key: string]: unknown
}

export interface PackMeta {
  input: PackInputMeta
  refined: PackRefinedMeta | null
  height_source?: PackHeightSource | null
  condition_layers?: { source: string[]; grid: string[] }
}

export type PackHeightSource = 'input' | 'refined-out' | 'gaea-out'

export interface ProbeResult {
  row: number
  col: number
  res: { w: number; h: number }
  height_source: 'refined' | 'input' | null
  height_m: number | null
  input_height_m?: number
  biome_code: number | null
  koppen_code: number | null
  river: boolean | null
  lake: boolean | null
  sea_water: boolean | null
  river_flow_accum: number | null
  river_regime: number | null
  offset_km: { x: number; y: number }
}

export type RegionRefinementMode = 'redraw' | 'blend' | 'hydrology'

export type RegionRefinementSource = ({ kind: 'pack'; pack: string } | {
  kind: 'world'; world: string; planet: string; branch: string | null; lat: number; lon: number; span_km: number
  span_km_y?: number
  input_px?: number
  /** Fixed repository tier; when set the job writes tiles into the global store. */
  tier?: '90m' | '30m'
}) & {
  mode?: RegionRefinementMode
  native_resolution_km?: number
  preserve_wavelength_km?: number
  river_threshold?: number
  /** Scale of the model's small relief, 1 to 3, for a redraw only; 1 is a plain redraw. */
  residual_gain?: number
  /** Random seed of the redraw or blend, 0 to 2³¹ − 1; omitted for the server's default. */
  seed?: number
}

export type JointTier = '720m' | '90m' | '30m'
export interface JointRequest {
  kind: 'joint'
  world: string
  planet: string
  branch: string | null
  root: string
  parent: string | null
  lat: number
  lon: number
  span_km: number
  span_km_y: number
  tier: JointTier
  water_mode: WaterMode
  detail: 'spline' | 'td'
}
export interface JointPlan {
  source: JointRequest
  levels: {
    tier: JointTier
    cores: number
    retained: number
    transition: number
    pixels: number
    faces: number[]
    generator: 'valleys' | 'spline' | 'td' | 'e3'
  }[]
  reuse: boolean
  estimate_bytes: number
  free_bytes: number
  memory_bytes: number | null
  limit_bytes: number
  reason: 'memory' | 'model' | 'domain' | 'size' | 'disk' | null
  scale: number | null
}

export interface RegionRefinementPlan {
  joint?: JointPlan | null
  span_km: number
  span_km_y?: number | null
  input_px: number
  output_px: number
  output_px_y?: number | null
  native_scale_km: number | null
  mode: RegionRefinementMode
  native_resolution_km: number | null
  preserve_wavelength_km: number | null
  river_threshold: number | null
  seed: number
  residual_gain: number
  tier?: '90m' | '30m' | null
  center_lat?: number | null
  center_lon?: number | null
}

export interface RegionDevice {
  kind: 'gpu' | 'cpu' | 'unavailable'
  name: string | null
  reason?: string | null
  /** How the TD checkout was located: the DREAMULATOR_TD_DIR variable or an automatic search. */
  location?: 'environment' | 'detected' | null
}

export interface RegionRefinementJob {
  id: string
  plan: RegionRefinementPlan
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'
  stage: 'preparing' | 'terrain' | 'hydrology' | 'publishing'
  progress?: {
    stage: string; done: number; total: number; unit: 'blocks' | 'tiles'
    sub?: { stage: string; step: number } | null
  } | null
  elapsed_seconds: number
  result_pack: string | null
  result_window?: string | null
  result_tier?: string | null
  result_tiles?: number | null
  error: string | null
}

/** A displayable raster layer over the pack window. */
export interface LayerOption {
  id: string
  /** Pack-relative image path, e.g. "refined-out/rivers.png". */
  path: string
  kind: 'base' | 'overlay'
}

/**
 * Vector river segments from /rivers.json: each segment is
 * ``[[y, x], [y, x]]`` in centre-origin km (the map frame), with the
 * relative upstream accumulation driving the √-law stroke width and the
 * 0/1 perennial/non-perennial regime driving the dash.
 */
export interface RiverData {
  segs: number[][][]
  flows: number[]
  regimes: number[]
  flowMax: number
}

export interface TierInfo {
  tier_id: string
  coarse_km: number
  output_m: number
  description: string
}

export interface TileCoverageBox {
  tile_row: number
  tile_col: number
  lat_min: number
  lat_max: number
  lon_min: number
  lon_max: number
  stale?: boolean
  stale_reason?: string | null
}

export interface ChartCoverage {
  chart_id: string
  kind: string
  tiles_count: number
  stale_tiles?: number
  tile_boxes: TileCoverageBox[]
}

export interface ConditioningInfo {
  tier_id: string
  prepared: boolean
  stale: boolean
  stale_reason?: string | null
  global_prepared?: boolean
  built_at?: string | null
  truth_sha256?: string | null
  climate_sha256?: string | null
  charts?: ChartCoverage[]
}

export interface RefinementRepoStatus {
  world: string
  planet_id: string
  tier: string
  profile: string
  conditioning_ready: boolean
  store_initialized: boolean
  total_tiles: number
  stale_tiles?: number
  tiers: TierInfo[]
  charts: ChartCoverage[]
  conditioning?: ConditioningInfo[]
}
