export interface TerrainWaterRejection {
  revision: string
  tier: '720m' | '90m' | '30m'
  failures: string[]
}

export interface TerrainWaterRecord {
  pair?: string
  view: { lat: number; lon: number; span_km: number; span_km_y: number }
  tier: string
  requested_tier: string
  fallback: string | null
  rejection?: TerrainWaterRejection
}

export interface TerrainWaterIndex {
  planet: string
  parent: string
  windows: Record<string, TerrainWaterRecord>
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

export interface TerrainWaterSite {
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

export interface TerrainWaterSnapshot extends TerrainWaterRecord {
  schema: 'terrain-water-snapshot-v1'
  parent: string
  planet: string
  state: 'accepted'
  tiles: Record<string, string>
  grid: { north_deg: number; west_deg: number; step_deg: number; radius_km: number }
  global_width: number
  elevation_m: number[][]
  discharge_m3s: number[][]
  receiver_pixel: number[][]
  river_sections: {
    from_pixel: number; to_pixel: number; direction: 'in' | 'out'; ref: string; q_m3s: number
  }[]
  water: (string | null)[][]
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

export async function readTerrainWaterIndex(url: string, planet: string): Promise<TerrainWaterIndex | null> {
  const response = await fetch(url, { cache: 'no-cache' })
  if (response.status === 404) return null
  if (!response.ok) throw new Error(`terrain_water_index_${response.status}`)
  const index: TerrainWaterIndex = await response.json()
  if (index.planet !== planet || !/^[a-f0-9]{64}$/.test(index.parent) || !index.windows) {
    throw new Error('terrain_water_invalid_index')
  }
  return index
}

export async function readTerrainWaterWindow(
  url: string, planet: string, parent: string, digest: string, pair?: string, allowFallback = false,
): Promise<TerrainWaterSnapshot | null> {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('terrain_water_invalid_digest')
  const response = await fetch(url, { cache: 'no-cache' })
  if (response.status === 404) return null
  if (!response.ok) throw new Error(`terrain_water_window_${response.status}`)
  const payload = await response.blob()
  const { sha256 } = await import('../projects/creationSnapshot')
  if (await sha256(payload) !== digest) throw new Error('terrain_water_corrupt')
  const data: TerrainWaterSnapshot = JSON.parse(await payload.text())
  if (data.schema !== 'terrain-water-snapshot-v1' || data.planet !== planet
      || data.parent !== parent || data.state !== 'accepted'
      || (pair !== undefined && data.pair !== pair)) throw new Error('terrain_water_stale')
  if (data.tier !== 'truth') {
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
