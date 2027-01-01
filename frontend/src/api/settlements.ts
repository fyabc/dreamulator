/** Derived settlement document (G4 phase 1A, settlements-v3). */

import type { PlaceName } from './placeNames'
import type { NamingStyle } from '../projects/worldCreation'
import { entityUrlKey } from './entityId'

export type SettlementTier = 'hamlet' | 'village' | 'town' | 'city' | 'metropolis'

// Preserve the original tier in settlement records, exports and build inputs.
export type DisplayTier = Exclude<SettlementTier, 'hamlet'>
export const SETTLEMENT_TIER_ORDER: readonly DisplayTier[] = ['metropolis', 'city', 'town', 'village']

export function settlementDisplayTier(tier: SettlementTier): DisplayTier
export function settlementDisplayTier(tier: string): string
export function settlementDisplayTier(tier: string) {
  return tier === 'hamlet' ? 'village' : tier
}

export function settlementDisplayCounts(tiers: Partial<Record<SettlementTier, number>>) {
  const counts: Record<DisplayTier, number> = { metropolis: 0, city: 0, town: 0, village: 0 }
  for (const tier of Object.keys(tiers) as SettlementTier[]) {
    const display = settlementDisplayTier(tier)
    if (SETTLEMENT_TIER_ORDER.includes(display)) counts[display] += tiers[tier] ?? 0
  }
  return counts
}

export type SettlementFunction = 'farm' | 'port' | 'admin' | 'mine'

export type SettlementWaterKind = 'ocean' | 'lake' | 'perennial_river' | 'seasonal_river' | 'humid_rainfed'

export type SettlementWaterBasis = 'unified_hydrology' | 'mesh_shore' | 'mesh_water_balance_proxy'

export interface SettlementSite {
  lon: number
  lat: number
  child_slot?: number | null
  precision: 'civilization_cell' | 'cell_centroid' | 'unified_hydrology_window'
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
  claims?: [number, number][]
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

export interface SettlementRecord extends PlaceName {
  id: string
  cell_id: number
  lon: number
  lat: number
  cell_lon: number
  cell_lat: number
  site: SettlementSite
  naming_center_id?: string | null
  naming_port_count?: number | null
  name_basis?: 'stem' | 'village' | 'ocean' | 'lake' | 'river' | 'port' | 'syllables' | null
  name_source?: NamingStyle | 'provided' | null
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

export type NamingTrait = 'land' | 'mountain' | 'dry' | 'maritime'

export interface NamingRegion {
  origin_trait?: NamingTrait | null
  local_trait?: NamingTrait | null
  origin_population?: number | null
  relative_influence?: number | null
  center_id: string
  origin_id: string
  coastal_contact_id?: string | null
  tradition: 'fjord' | 'valley' | 'reef' | 'steppe' | 'grove' | 'han'
  endings: string[]
  cell_ids: number[]
}

export interface SitingWater {
  schema: 'siting-water-v1'
  projection: 'eac-v1' | 'equirectangular'
  width: number
  height: number
  frames: number[][][] | null
  revision: string | null
  sha256: string
  stale: boolean
  zlib_base64: string
}

/** The wire document carries grid provenance, while sitingWater is decoded locally. */
export type SettlementPayload = Omit<SettlementDocument, 'sitingWater'>

/** Old projects may have no siting evidence. Never treat them as verified. */
export function settlementDocument(doc: SettlementPayload | null): SettlementDocument | null {
  if (!doc) return null
  const entries = doc.inputs?.hydrology
  const water = Array.isArray(entries) ? entries.find(item => item?.schema === 'siting-water-v1') : undefined
  return water ? { ...doc, sitingWater: water as SitingWater } : doc
}

export interface SettlementDocument {
  sitingWater?: SitingWater
  water_update_available?: boolean
  schema: 'settlements-v3'
  grid?: { level: 1 | 2; fingerprint: string; network_key?: string | null; shipping_routes?: number; cells: number; land: number;
    surface: string; capacity_persons: number; unplaced_persons: number; unserved_persons: number } | null
  naming?: { style: NamingStyle; version: number; seed: number; regions?: NamingRegion[] } | null
  planet: { id: string; name: string }
  algorithm: { name: string; version: number }
  config: Record<string, unknown>
  inputs: Record<string, unknown> & { grid_id?: string | null }
  summary: SettlementSummary
  settlements: SettlementRecord[]
}

/** URL key for a settlement ID (its final slash-delimited segment). */
export function settlementUrlKey(id: string): string {
  return entityUrlKey(id)
}

/** Search the whole document, including sites hidden at the current zoom. */
export function findSettlements<T extends Pick<SettlementRecord, 'id' | 'population'> & PlaceName>(records: T[], input: string, limit = 6) {
  const query = input.trim().toLowerCase()
  if (!query) return []
  const hits = []
  for (const record of records) {
    const key = settlementUrlKey(record.id)
    const names = [record.name, record.originalName, record.transcription, record.name_zh, key]
      .map(value => typeof value === 'string' ? value.toLowerCase() : '')
    const rank = record.id === query || names.includes(query) ? 0
      : names.some(n => n.startsWith(query)) ? 1
        : names.some(n => n.includes(query)) ? 2 : -1
    if (rank >= 0) hits.push({ record, rank })
  }
  return hits.sort((a, b) => a.rank - b.rank || b.record.population - a.record.population ||
    a.record.id.localeCompare(b.record.id)).slice(0, limit).map(hit => hit.record)
}

/** Display label: supplied or generated name when set, otherwise tier label + URL key. */
export function settlementDisplayName(
  record: Pick<SettlementRecord, 'id' | 'name' | 'tier'>,
  tierLabel: (tier: SettlementTier) => string,
): string {
  const name = record.name?.trim()
  if (name) return name
  return `${tierLabel(settlementDisplayTier(record.tier))}${entityUrlKey(record.id)}`
}

interface CivilizationGeometry {
  key: string
  planet: string
  grid: string
  level: number
  nodes: [number, number][]
}

export type RoadRank = 0 | 1 | 2

export interface Roads extends CivilizationGeometry {
  schema: 'roads-v1'
  segments: [number, number, RoadRank][]
  routes: { from: string; to: string; rank?: RoadRank; length_km: number; corridor: number[]; segments: number[] }[]
  isolated: string[]
}

export interface Districts extends CivilizationGeometry {
  schema: 'districts-v1'
  /** Endpoints and adjacent district indices. -1 marks an unassigned side. */
  edges: [number, number, number, number][]
  districts: { id: string; name: string; center: string; members: string[]; area_km2: number; lake_area_km2?: number }[]
  crossings?: { island: string; center: string; from: string; to: string }[]
  unclaimed: number
  unclaimed_reasons?: { isolated: number; unresolved: number; no_seat: number }
}

export interface Shipping extends CivilizationGeometry {
  schema: 'shipping-v1'
  routes: {
    from: string; to: string; rank: RoadRank; length_km: number; path: number[]
    /** Chart vertex and safe inbound/outbound trims in thousandths of a leg. */
    turns?: [number, number, number][]
  }[]
  ports: number
  berths: number
}

export type NetworkLayer = Roads | Districts | Shipping
