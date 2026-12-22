/** Derived settlement document (G4 phase 1A, settlements-v2). */

import { entityUrlKey } from './entityId'

export type SettlementTier = 'hamlet' | 'village' | 'town' | 'city' | 'metropolis'

export type SettlementFunction = 'farm' | 'port' | 'admin' | 'mine'

export type SettlementWaterKind = 'ocean' | 'lake' | 'perennial_river' | 'seasonal_river' | 'humid_rainfed'

export type SettlementWaterBasis = 'unified_hydrology' | 'mesh_shore' | 'mesh_water_balance_proxy'

export interface SettlementSite {
  lon: number
  lat: number
  precision: 'cell_centroid' | 'unified_hydrology_window'
  elevation_m?: number | null
}

export interface SettlementWaterSource {
  kind: SettlementWaterKind
  basis: SettlementWaterBasis
  cell_id?: number | null
  distance_km?: number | null
  evidence: Record<string, number | string | null>
}

export interface SettlementHinterland {
  cell_count: number
  area_km2: number
  cell_ids: number[]
  capacity_persons: number
}

export interface SettlementScores {
  agriculture_score?: number | null
  habitability_score?: number | null
  npp_gc_m2_yr?: number | null
  soil_fertility?: string | null
  temperature_c?: number | null
  precipitation_mm?: number | null
}

export interface SettlementRecord {
  id: string
  cell_id: number
  lon: number
  lat: number
  cell_lon: number
  cell_lat: number
  site: SettlementSite
  name?: string | null
  note?: string | null
  locked?: boolean
  tier: SettlementTier
  population: number
  supported_population: number
  rural_population: number
  functions: SettlementFunction[]
  primary_function: SettlementFunction
  water_source: SettlementWaterSource
  hinterland: SettlementHinterland
  scores: SettlementScores
  parent?: { cradle_id?: string | null; cradle_rank?: number | null } | null
  source: 'generated' | 'author'
}

export interface SettlementSummary {
  n_settlements: number
  total_population: number
  total_supported_population: number
  by_tier: Record<string, number>
  by_function: Record<string, number>
  excluded_candidates: Record<string, number>
  rank_size_slope?: number | null
  violations: number
}

export interface SettlementDocument {
  schema: 'settlements-v2'
  planet: { id: string; name: string }
  algorithm: { name: string; version: number }
  config: Record<string, unknown>
  inputs: Record<string, unknown>
  summary: SettlementSummary
  settlements: SettlementRecord[]
}

/** URL key for a settlement ID (its final slash-delimited segment). */
export function settlementUrlKey(id: string): string {
  return entityUrlKey(id)
}

/** Display label: author name when set, otherwise tier label + URL key. */
export function settlementDisplayName(
  record: Pick<SettlementRecord, 'id' | 'name' | 'tier'>,
  tierLabel: (tier: SettlementTier) => string,
): string {
  const name = record.name?.trim()
  if (name) return name
  return `${tierLabel(record.tier)}${entityUrlKey(record.id)}`
}
