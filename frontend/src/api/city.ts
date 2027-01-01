import type { PlaceName } from './placeNames'
import { settlementDisplayTier } from './settlements'
/** Generated city block plans (city-plan-v1) catalog and document types. */

import type { WaterMode } from './terrainWater'

export type CityPoint = [number, number]

export type CityUse =
  | 'residential'
  | 'public'
  | 'commercial'
  | 'industrial'
  | 'warehouse'
  | 'port'
  | 'municipal'
  | 'green'
  | 'ecological'
  | 'plaza'

export interface CityCatalogSettlement extends PlaceName {
  id: string
  tier: string
}

export interface CityCatalogAnchor {
  lat: number
  lon: number
  elevation_m?: number
  water_kind?: string
}

export interface CityCatalogTile {
  tier_id?: string
  chart_id?: string
  parent?: string
  pair?: string
  window?: string
  tile_row?: number
  tile_col?: number
  dx_m?: number
}

export interface CityCatalogCounts {
  blocks: number
  parcels: number
  buildings: number
  streets: number
  bridges: number
  villages?: number
  lake_polygons?: number
}

export interface CityCatalogEntry {
  settlement_id: string
  settlement_key: string
  planet?: string | null
  world?: string | null
  settlement: CityCatalogSettlement
  style?: string
  seed?: number
  anchor?: CityCatalogAnchor
  tile?: CityCatalogTile
  counts: CityCatalogCounts
  population?: number
  area_km2?: number
  city_radius_m?: number
  land_use_share?: Record<string, number>
  checks?: {
    passed?: boolean
    violations?: string[]
    invariants?: Record<string, number>
  }
  content_sha256?: string
  schema?: string
}

export interface CityCatalog {
  schema: 'city-catalog-v1'
  cities: CityCatalogEntry[]
}

export interface CityStreet {
  class: 'main' | 'collector' | 'street' | string
  width_m: number
  points: CityPoint[]
  regional_source?: string
  gate_bearing_deg?: number
  destination?: string
  destination_id?: string
  village?: boolean
  rural_connector?: boolean
}

export interface CityBlock {
  id: string
  area_m2: number
  polygon: CityPoint[]
  village_id?: string
}

export interface CityParcel {
  id: string
  block_id?: string
  area_m2: number
  frontage_m?: number
  polygon: CityPoint[]
  use: CityUse | string
  village_id?: string
}

export interface CityBuilding {
  id: string
  parcel_id?: string
  footprint: CityPoint[]
  height_m: number
  base_elevation_m?: number
  stories?: number
  use: CityUse | string
  village_id?: string
}

export interface CityRiver {
  points_m: CityPoint[]
  discharge_m3s: number[]
  width_m: number[]
  perennial: boolean
}

export interface CityLakePolygon {
  id: string
  area_m2: number
  area_km2?: number
  exterior: CityPoint[]
  holes: CityPoint[][]
}

export interface CityContextPolygon {
  exterior: CityPoint[]
  holes?: CityPoint[][]
  tone?: number
}

export interface CitySurroundings {
  cell_m: number
  extent_m: number
  green: CityContextPolygon[]
  farmland: CityContextPolygon[]
}

export interface CityPortFacility {
  id: string
  type: string
  polygon: CityPoint[]
  area_m2: number
}

export interface CityPort {
  style?: string
  port_area_m2?: number
  shoreline_length_m?: number
  facilities: CityPortFacility[]
}

export interface CityBridge {
  center: CityPoint
  angle_deg: number
  length_m: number
  width_m: number
}

export interface CityVillage {
  id: string
  center: CityPoint
  area_m2: number
  block_count: number
  parcel_count: number
  building_count: number
}

export interface CityChecks {
  passed?: boolean
  violations?: string[]
  invariants?: Record<string, number>
  block_count?: number
  parcel_count?: number
  building_count?: number
  river_count?: number
  lake_polygon_count?: number
  ocean_polygon_count?: number
  landmark_count?: number
  bridge_count?: number
  street_count?: number
  collector_road_count?: number
  regional_road_count?: number
  village_count?: number
  village_building_count?: number
  port_facility_count?: number
  growth_complete?: boolean
  surroundings_green_count?: number
  surroundings_farmland_count?: number
  green_parcel_count?: number
  ecological_parcel_count?: number
  [key: string]: unknown
}

export interface CityPlan {
  schema: 'city-plan-v1'
  version: number
  settlement_id: string
  settlement: CityCatalogSettlement
  planet: string
  world: string
  tile: CityCatalogTile & { sha256?: string; shape?: number[]; view?: { span_km: number; lat: number; lon: number; radius_km: number } }
  anchor: CityCatalogAnchor & {
    local_x_m?: number
    local_y_m?: number
    tile_x_m?: number
    tile_y_m?: number
    pixel?: CityPoint
    moved_m?: number
    distance_to_water_m?: number
    slope_deg?: number
    above_water_m?: number
  }
  hydrology: {
    source?: string
    water_mode?: WaterMode
    strict_verified?: boolean
    river_min_q_m3s?: number | null
    climate?: { temperature_c?: number | null; precipitation_mm?: number | null }
    channels_px?: number
    lakes?: {
      cells?: number
      area_km2?: number
      polygon_count?: number
      polygons?: CityLakePolygon[]
    }
    ocean?: {
      polygon_count?: number
      polygons?: CityLakePolygon[]
    }
    rivers: CityRiver[]
  }
  surroundings: CitySurroundings
  recipe: {
    style?: string
    seed?: number
    generator_version?: string
    population?: number
    density_ppha?: number
    area_km2?: number
    boundary_area_km2?: number
    city_radius_m?: number
    street_width_m?: number
    collector_street_width_m?: number
    main_street_width_m?: number
    rural_transition?: number
    water_influence?: number
    land_use?: {
      targets?: Record<string, number>
      buildable_pool_area_m2?: number
      area_m2?: Record<string, number>
      share?: Record<string, number>
    }
    growth?: Record<string, unknown>
    [key: string]: unknown
  }
  streets: {
    classes?: Record<string, { width_m: number }>
    lines: CityStreet[]
  }
  blocks: CityBlock[]
  parcels: CityParcel[]
  buildings: CityBuilding[]
  landmarks?: Array<Record<string, unknown>>
  bridges: CityBridge[]
  villages: CityVillage[]
  port: CityPort | null
  checks: CityChecks
  content_sha256?: string
}

export function cityDisplayName(
  settlement: Pick<CityCatalogSettlement, 'id' | 'name' | 'tier'>,
  tierLabel: (tier: string) => string,
): string {
  const name = settlement.name?.trim()
  if (name) return name
  const key = settlement.id.split('/').filter(Boolean).pop() ?? settlement.id
  return `${tierLabel(settlementDisplayTier(settlement.tier))}${key}`
}
