export interface TerrainWaterRejection {
  revision: string
  tier: '720m' | '90m' | '30m'
  failures: string[]
}

export type WaterMode = 'strict' | 'display' | 'simple'

interface WaterQuality {
  water_mode?: Exclude<WaterMode, 'strict'>
  strict_verified?: false
}

export function waterQualityKey(mode: WaterQuality['water_mode']) {
  return mode === 'simple' ? 'joint.simple' : mode === 'display' ? 'desk.display' : 'desk.verified'
}

export interface TerrainWaterRecord extends WaterQuality {
  pair?: string
  view: { lat: number; lon: number; span_km: number; span_km_y: number }
  tier: string
  requested_tier: string
  fallback: string | null
  rejection?: TerrainWaterRejection
}

export const WINDOW_INDEX_SCHEMA = 'terrain-window-index-v1'

export interface TerrainWaterIndex {
  schema?: typeof WINDOW_INDEX_SCHEMA
  grid_id?: string | null
  planet: string
  parent: string
  windows: Record<string, TerrainWaterRecord & { bytes?: number; tiles?: string[] }>
}

export interface TerrainWaterQuery {
  parent: string
  revision: string
  lat: number
  lon: number
  radius_km: number
  max_spacing_m: number
  allow_fallback?: boolean
  kinds: ('perennial_river' | 'seasonal_river' | 'lake' | 'ocean')[]
}

export interface TerrainWaterSite extends WaterQuality {
  revision: string
  pair?: string
  parent?: string
  status: 'found' | 'no_match' | 'missing' | 'stale' | 'corrupt' | 'insufficient_precision' | 'unresolved_basin' | 'preview' | 'simulated'
  distance_km: number | null
  kind?: TerrainWaterQuery['kinds'][number] | null
  nearest?: { lat: number; lon: number } | null
  ref?: string | null
  tier?: string
  requested_tier?: string
  fallback?: string | null
  rejection?: TerrainWaterRejection
  geometry?: 'native_pixel_footprint'
  spacing_m?: number
  pixel?: number
  receiver_pixel?: number
  pixel_q_m3s?: number
  ocean_pixel_inflow_m3s?: number
  body?: TerrainWaterSnapshot['bodies'][string]
}

interface RegisteredWater extends TerrainWaterRecord {
  parent: string
  planet: string
  state: 'accepted' | 'display'
  tiles: Record<string, string>
  river_sections: {
    from_pixel: number; to_pixel: number; direction: 'in' | 'out'; ref: string; q_m3s: number
  }[]
  bodies: Record<string, {
    kind: 'ocean' | 'lake' | 'unresolved_basin' | 'perennial_river' | 'seasonal_river'
    level_m?: number | null
    q_m3s?: number
    active_months?: number
    regime_basis?: 'model_monthly_runoff'
    upstream?: string[]
    downstream?: string | null
  }>
}

export type TerrainWaterSnapshot = RegisteredWater & ({
  schema: 'terrain-water-snapshot-v1'
  grid: { north_deg: number; west_deg: number; step_deg: number; radius_km: number }
  global_width: number
  elevation_m: number[][]
  discharge_m3s: number[][]
  receiver_pixel: number[][]
  water: (string | null)[][]
} | {
  schema: 'terrain-water-cube-v1'
  grid: { projection: 'eac-v1'; grid_id: string; face_pixels: number; radius_km: number }
  pixels: number[]
  elevation_m: number[]
  discharge_m3s: number[]
  receiver_pixel: number[]
  water: (string | null)[]
})

// Some static hosts serve the SPA entry page for an absent optional asset.
export function missingTerrainWater(response: Response) {
  return response.status === 404 || response.status === 204 ||
    (response.ok && response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'text/html')
}

export async function readTerrainWaterIndex(url: string, planet: string): Promise<TerrainWaterIndex | null> {
  const response = await fetch(url, { cache: 'no-cache' })
  if (missingTerrainWater(response)) return null
  if (!response.ok) throw new Error(`terrain_water_index_${response.status}`)
  const index: TerrainWaterIndex = await response.json()
  if ((index.schema !== undefined && index.schema !== WINDOW_INDEX_SCHEMA) ||
      index.planet !== planet || !/^[a-f0-9]{64}$/.test(index.parent) || !index.windows) {
    throw new Error('terrain_water_invalid_index')
  }
  return index
}

// Both regional sheets and published snapshots use the same candidate metadata.
export async function readRegionCandidates(url: string, planet: string) {
  const index = await readTerrainWaterIndex(url, planet)
  if (index?.schema === WINDOW_INDEX_SCHEMA && Object.values(index.windows).some(record =>
    !Number.isSafeInteger(record.bytes) || !Array.isArray(record.tiles))) {
    throw new Error('terrain_water_invalid_index')
  }
  return index
}

export async function readTerrainWaterWindow(
  url: string, planet: string, parent: string, digest: string, pair?: string, allowFallback = false, requireStrict = false,
): Promise<TerrainWaterSnapshot | null> {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('terrain_water_invalid_digest')
  const response = await fetch(url, { cache: 'no-cache' })
  if (missingTerrainWater(response)) return null
  if (!response.ok) throw new Error(`terrain_water_window_${response.status}`)
  return decodeTerrainWaterWindow(await response.blob(), planet, parent, digest, pair, allowFallback, requireStrict)
}

export async function decodeTerrainWaterWindow(
  payload: Blob, planet: string, parent: string, digest: string, pair?: string, allowFallback = false, requireStrict = false,
): Promise<TerrainWaterSnapshot> {
  const { sha256 } = await import('../projects/creationSnapshot')
  if (await sha256(payload) !== digest) throw new Error('terrain_water_corrupt')
  const data: TerrainWaterSnapshot = JSON.parse(await payload.text())
  if (!['terrain-water-snapshot-v1', 'terrain-water-cube-v1'].includes(data.schema) || data.planet !== planet
      || data.parent !== parent || !['accepted', 'display'].includes(data.state)
      || (pair !== undefined && data.pair !== pair)) throw new Error('terrain_water_stale')
  if (data.state === 'display' || data.water_mode !== undefined || data.strict_verified !== undefined) {
    if (data.schema !== 'terrain-water-cube-v1' || data.tier === 'truth' || data.state !== 'display'
        || (data.water_mode !== 'display' && data.water_mode !== 'simple') || data.strict_verified !== false) throw new Error('terrain_water_corrupt')
    if (requireStrict) throw new Error('terrain_water_strict_required')
  }
  if (data.schema === 'terrain-water-cube-v1') {
    const depth = ['truth', '720m', '90m', '30m'].indexOf(data.tier) + 1
    const tiles = Object.entries(data.tiles ?? {})
    if (!depth || !tiles.length || data.grid?.projection !== 'eac-v1' || !data.pixels?.length
        || (depth === 1 ? data.pair !== undefined : !data.pair)
        || tiles.some(([key, hash]) => !/^\d+\/\d+\/\d+$/.test(key) || !key.startsWith(`${depth}/`)
          || !/^[a-f0-9]{64}$/.test(hash) || (depth > 1 && hash !== data.pair))
        || [data.elevation_m, data.discharge_m3s, data.receiver_pixel, data.water]
          .some(values => values?.length !== data.pixels.length)) throw new Error('terrain_water_corrupt')
  } else if (data.tier !== 'truth') {
    const count = Object.keys(data.tiles ?? {}).length
    const paired = count === 2 && data.tiles[`${data.tier}/west`] === data.pair && data.tiles[`${data.tier}/east`] === data.pair
    const inland = count === 1 && data.tiles[`${data.tier}/inland`] === data.pair
    const coast = count === 1 && data.tiles[`${data.tier}/coast`] === data.pair
    const lake = count === 1 && data.tiles[`${data.tier}/lake`] === data.pair
    const core = count === 1 && (data.tier === '90m' || data.tier === '30m') && data.tiles[`${data.tier}/core`] === data.pair
    if (!data.pair || !/^[a-f0-9]{64}$/.test(data.pair) || !(paired || inland || coast || lake || core)) throw new Error('terrain_water_corrupt')
  }
  if (data.fallback && !allowFallback) throw new Error('terrain_water_fallback_not_allowed')
  return data
}
