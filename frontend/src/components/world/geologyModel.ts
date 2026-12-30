import type { MapResultMetadata } from '../../api/resultContract'
import { worldMapPath } from '../../projects/worldRoutes'

export type GeologicalBody = {
  id: string
  name?: string
  planet_type?: string
  mass?: number
  radius?: number
  albedo?: number
  rotation_period_days?: number
  axial_tilt_deg?: number
  magnetic_field_strength?: number
  satellite_ids?: string[]
  atmosphere?: { surface_pressure_atm?: number; composition?: Record<string, number> }
  hydrosphere?: { water_coverage?: number; salinity_ppt?: number; ocean_depth_km?: number }
  lithosphere?: { has_plate_tectonics?: boolean; num_plates?: number }
}

/** The map index includes inherited and imported bodies without a planets.yaml entry. */
export function geologyBodies(planets: GeologicalBody[], maps: string[]) {
  const byId = new Map<string, GeologicalBody>(planets.map(planet => [planet.id, planet]))
  const mapped = new Set(maps)
  return [...new Set([...mapped, ...byId.keys()])].map(id => ({
    planet: byId.get(id) ?? { id }, mapped: mapped.has(id),
  }))
}

export function geologyMapLink(world: string, id: string, branch: string | null, layer: 'terrain' | 'plates' | 'landsea') {
  const params = new URLSearchParams(layer === 'plates' ? { layer: 'terrain', overlays: 'plates' } : { layer })
  if (branch) params.set('branch', branch)
  return worldMapPath(world, id) + '?' + params
}

/** The PNG decoding bounds can be deliberately wider than the mapped relief. */
export function geologyResult(meta?: MapResultMetadata) {
  const range = meta?.elevation_range_m
  const plates = meta?.num_plates
  return {
    elevation: Array.isArray(range) && range.length === 2 && range.every(Number.isFinite) && range[0] <= range[1]
      ? { low: Number(range[0]), high: Number(range[1]) } : undefined,
    plates: typeof plates === 'number' && Number.isInteger(plates) && plates > 0 ? plates : undefined,
    source: typeof meta?.source === 'string' ? meta.source.trim() : undefined,
  }
}

export function waterShare(planet: GeologicalBody) {
  const value = planet.hydrosphere?.water_coverage
  return typeof value === 'number' && value >= 0 && value <= 1 ? value : undefined
}
