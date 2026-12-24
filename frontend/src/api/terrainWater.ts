export interface TerrainWaterRecord {
  view: { lat: number; lon: number; span_km: number; span_km_y: number }
  tier: string
  requested_tier: string
  fallback: string | null
}

export interface TerrainWaterIndex {
  planet: string
  parent: string
  windows: Record<string, TerrainWaterRecord>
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
  url: string, planet: string, parent: string, digest: string,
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
      || data.parent !== parent || data.state !== 'accepted') throw new Error('terrain_water_stale')
  return data
}
