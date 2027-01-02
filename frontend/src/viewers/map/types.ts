import type { EpsOnlyLayer } from './epsScalarLayers'
import type { SeasonalClimateLayer } from './seasonalClimate'

/**
 * TypeScript types for the map subsystem.
 * Mirrors the Python models in src/dreamulator/map/models.py.
 */

// ---------------------------------------------------------------------------
// Metadata
// ---------------------------------------------------------------------------

export type MapProjection = 'equirectangular'

export type KoppenProduct = { source: 'observed'; raster: boolean } | { source: 'model'; same_grid_monthly: boolean }

// Published by the static exporter. Legacy snapshots discover availability from the data.
export interface StaticLayerIndex {
  monthly_fields: string[] | null
  yearly: boolean
  settlements: boolean
  network?: boolean
  shipping?: boolean
  naming_regions?: boolean
}

export interface MapMetadata {
  static_layers?: StaticLayerIndex
  elevation_preview?: boolean
  explore_surface?: { sha256: string; bytes: number; elevation_bytes: number }
  asset_sha256?: Record<string, string>
  planet_id: string
  projection: MapProjection
  width: number
  height: number
  elevation_min_m: number
  elevation_max_m: number
  sea_level_m: number
  /** Planet radius the map was built on, km (legacy maps may omit it). */
  radius_km?: number | null
  voronoi_seed: number | null
  /** An imported heightmap has zero cells until its first mesh is built. */
  voronoi_num_cells: number
  pipeline_version?: string | null
  cloud_atlas?: { low_km: number; cirrus_km: number }
  koppen?: KoppenProduct
  browser_heightmap?: true
  /** Attached by the static client to a resolved local build. Never stored in map.yaml. */
  browser_build_revision?: string
  water_overview?: string
  cube_terrain?: {
    projection: 'eac-v1'; revision: string; size: number; preview: number
    frames: number[][][]; offset_m: number; scale_m: number
  }
  region_sheets?: boolean
  simulation_grid?: Pick<import('./cubeProjection').CubeSimulationGrid, 'id' | 'face_size'> & { num_cells: number }
  terrain_product?: import('../../api/resultContract').TerrainProduct
  flight_sheets?: boolean
  native_refinement?: { revision: string; tiles: { '90m': number; '30m': number } }
  elevation_import?: {
    source_resolution: number[]
    output_resolution: number[]
    was_resampled: boolean
  } | null
  /** Elevation truth, the terrain authority, when the world has one.  Imports
   *  that only record the retained source image carry no `encoding`. */
  truth?: {
    source?: string | null
    hash?: string | null
    path?: string | null
    width?: number | null
    height?: number | null
    encoding?: { dtype?: string; offset_m?: number; scale_m?: number } | null
    sea_level_m?: number | null
  } | null
}

// ---------------------------------------------------------------------------
// Voronoi network
// ---------------------------------------------------------------------------

export interface VoronoiCell {
  id: number
  lon: number
  lat: number
  /** Elevation in metres above planetary datum. */
  elevation: number
  moisture: number
  neighbors: number[]
  plate_id: string | null
  biome: string | null
  province_id: string | null

  // Extended fields from CVT mesh (backend VoronoiCell model)
  x?: number
  y?: number
  z?: number
  area_km2?: number
  crust_type?: string
  /** Polar ice sheet thickness (m). Elevation is the ice surface; bed = elevation − this. */
  ice_thickness_m?: number | null
  distance_to_boundary_km?: number
  boundary_type?: string | null
  convergence_rate_cm_yr?: number

  // History-contract orogen fields (stage C, 2026-10): sub-grid relief and
  // convergent-segment history quantities baked into the frozen mesh.
  /** Sub-grid relief: standard deviation of elevation inside the cell (m); land only. */
  relief_std_m?: number | null
  /** Sub-grid peak (m) = cell mean elevation + 3.5 × relief_std_m — already
   *  amplified, display raw and never scale it again. */
  peak_elevation_m?: number | null
  /** Time since collision start on the convergent segment (Myr, history contract). */
  convergent_duration_my?: number | null
  /** Integrated shortening along the convergent segment since collision (km). */
  convergent_run_km?: number | null
  cumulative_convergence_km?: number | null
  cumulative_divergence_km?: number | null
  /** Modelled elevation at the subduction trench axis (m), trench cells only. */
  trench_axis_elevation_m?: number | null

  // Sub-grid island catalog (debt 44): islands below cell resolution.
  island_count?: number | null
  island_peak_m?: number | null
  island_area_frac?: number | null
  temperature_C?: number | null
  temperature_hottest_month_C?: number | null
  temperature_coldest_month_C?: number | null
  precipitation_mm?: number | null
  koppen_class?: string | null
  distance_to_coast_km?: number | null
  ocean_current_east_m_s?: number | null
  ocean_current_north_m_s?: number | null
  sst_anomaly_c?: number | null
  wind_east_m_s?: number | null
  wind_north_m_s?: number | null
  slp_annual_hpa?: number | null
  pressure_anomaly_annual_hpa?: number | null
  /** High ice-cap cell where the reanalysis SLP is a hypothetical reduction
   *  (obs-root only) — greyed out of every pressure-family layer. */
  slp_reduction_unreliable?: boolean | null
  is_lake?: boolean
  water_class?: string
  hotspot_id?: string | null
  landform?: string | null

  // Ecology fields (from EcologyEngine P0)
  npp_gc_m2_yr?: number | null
  domesticable_tags?: string[]

  // Ecology fields (from EcologyEngine P1a)
  soil_type?: string | null
  soil_fertility?: string | null
  biogeographic_province?: string | null

  // Civilization fields (from CivilizationEngine)
  habitable_coast?: boolean | null
  agricultural_core?: boolean | null
  habitability_score?: number | null
  agriculture_score?: number | null
}

/** Screen-space point written by a point projector (CSS pixels). */
export interface ScreenPoint {
  x: number
  y: number
  /** 1 at the centre of the visible disk, fading to 0 at the limb / edge. */
  edgeFade: number
}

/** Optional unit tangent in the local geographic frame and its screen projection. */
export interface ProjectedDirection {
  east: number
  north: number
  dx: number
  dy: number
}

/**
 * Allocation-free dot projector for the particle overlay.  `epoch` increments
 * whenever the camera / viewport changed, letting the overlay clear its
 * screen-space trails instead of smearing them across a moved globe.
 */
export interface PointProjector {
  unproject?: (x: number, y: number) => { lon: number; lat: number } | null
  (lon: number, lat: number, out: ScreenPoint, direction?: ProjectedDirection): boolean
  epoch: number
  /** CSS pixels per radian at the centre of the visible globe. */
  pixelsPerRadian?: number
}

export interface VoronoiNetwork {
  seed: number
  num_cells: number
  relaxation_iterations: number
  cells: VoronoiCell[]
}

// ---------------------------------------------------------------------------
// Tectonic plates
// ---------------------------------------------------------------------------

export type PlateType = 'oceanic' | 'continental' | 'mixed'

export interface PlateVelocity {
  dx: number
  dy: number
}

export interface TectonicPlate {
  id: string
  name: string
  type: PlateType
  cell_ids: number[]
  velocity: PlateVelocity
}

// ---------------------------------------------------------------------------
// Layer types
// ---------------------------------------------------------------------------

export type MapLayerType =
  | 'moisture'
  | 'terrain'
  | 'temperature'
  | 'precipitation'
  | 'temperatureError'
  | 'precipitationError'
  | 'pressureError'
  | 'windError'
  | 'currentError'
  | 'biomes'
  | 'plates'
  | 'provinces'

// ---------------------------------------------------------------------------
// Color modes (for terrain rendering + overlay coloring)
// ---------------------------------------------------------------------------

/**
 * Color modes available in the map viewer.
 * - 'terrain': adaptive hypsometric tint (natural appearance)
 * - 'landsea': binary land/sea
 * - 'plates': color cells by plate_id (categorical colors)
 * - 'boundaries': show boundary_type (convergent=red, divergent=green, transform=yellow)
 */
export type ViewerColorMode = 'terrain' | 'landsea' | 'plates' | 'boundaries' | 'koppen' | 'currents'

/** Layer colour modes shared by the 2D map and 3D globe pages. */
export type ColorMode =
  'satellite' | 'terrain' | 'landsea' | 'plates' | 'boundaries' | 'coastlines' | 'koppen'
  | 'ucc' | 'currents' | 'winds' | 'windSpeed' | 'biomes' | 'npp' | 'domesticable' | 'soil' | 'provinces'
  | 'temperature' | 'precipitation' | 'temperatureError' | 'precipitationError'
  | 'pressureError' | 'windError' | 'currentError' | 'pressure' | 'slp' | 'habitable'
  | 'agriculture' | 'namingRegions' | 'settlements' | 'roads' | 'shipping' | 'districts' | 'rivers' | EpsOnlyLayer | SeasonalClimateLayer

// ---------------------------------------------------------------------------
// Layer visibility state
// ---------------------------------------------------------------------------

export interface LayerConfig {
  id: MapLayerType | 'landsea' | 'voronoi'
  label: string
  visible: boolean
  opacity: number
}

// ---------------------------------------------------------------------------
// CVT mesh (centroidal Voronoi tessellation, from Python backend)
// ---------------------------------------------------------------------------

/** Boundary type between two adjacent plates. */
export type BoundaryType = 'convergent' | 'divergent' | 'transform'

/** A vertex in the CVT mesh (Voronoi polygon corner).
 *  Transformed by adaptCvtMesh() from raw [x,y,z] arrays. */
export interface CVTVertex {
  id: number
  lon: number
  lat: number
}

/** A Voronoi region (polygon) in the CVT mesh.
 *  Transformed by adaptCvtMesh() from raw vertex-index arrays. */
export interface CVTRegion {
  id: number
  vertex_ids: number[]
  plate_id: string | null
  boundaries: Record<string, BoundaryType> | null
}

/** A render-only projection, never a replacement for the analytic mesh. */
export type SurfaceCell = Pick<VoronoiCell,
  'id' | 'elevation' | 'water_class' | 'is_lake' | 'ice_thickness_m' | 'biome' | 'temperature_C' | 'precipitation_mm'
> & ({ x: number; y: number; z: number } | Pick<VoronoiCell, 'x' | 'y' | 'z' | 'lon' | 'lat'>)

export interface SurfaceMesh {
  grid?: import('./cubeProjection').CubeSimulationGrid
  cells: SurfaceCell[]
}

/** Complete CVT mesh output from the backend. */
export interface CVTMesh {
  grid?: SurfaceMesh['grid']
  seed: number
  num_cells: number
  jitter_sigma?: number
  lloyd_iterations?: number
  cells: VoronoiCell[]
  /** Neighbor adjacency is dropped in adaptCvtMesh — no frontend consumer. */
  vertices: CVTVertex[]
  regions: CVTRegion[]
}
