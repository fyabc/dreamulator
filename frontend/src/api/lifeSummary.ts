import type { PlaceName } from './placeNames'
import type { SettlementTier } from './settlements'

type Planet = { id: string; name?: string | null }
export type EcologySummary = {
  planet: Planet
  land_cells: number
  provinces: number | null
  npp: number | null
  biomes: Record<string, number>
  basis: 'area' | 'cells'
}
export type CivilizationSummary = {
  discover?: import('../viewers/map/comparison').Discovery | null
  planet: Planet
  population: number
  supported_population?: number | null
  capacity?: number | null
  tiers: Partial<Record<SettlementTier, number>>
  districts: number | null
  regions: number | null
  largest: (PlaceName & { id: string; name: string | null; population: number; tier: SettlementTier })[]
}
export type LifeSummary = {
  ecology: EcologySummary | { error: true } | null
  civilization: CivilizationSummary | { error: true } | null
}

// Backups can carry a stale or partial derived file. Isolate failures to the affected tab.
export function checkedSummary<T extends EcologySummary | CivilizationSummary>(
  value: T | { error: true } | null | undefined, layer: 'ecology' | 'civilization',
) {
  if (value == null) return value
  const invalid = { error: true } as const
  if (typeof value !== 'object' || 'error' in value || typeof value.planet?.id !== 'string') return invalid
  if (value.planet.name != null && typeof value.planet.name !== 'string') return invalid
  const validCounts = (counts: Record<string, number>) => counts && typeof counts === 'object' &&
    !Array.isArray(counts) && Object.values(counts).every(n => Number.isFinite(n) && n >= 0)
  const optional = (n: number | null) => n == null || Number.isFinite(n)
  if ('biomes' in value) {
    return layer === 'ecology' && validCounts(value.biomes) && ['area', 'cells'].includes(value.basis)
      && Number.isFinite(value.land_cells) && optional(value.npp) && optional(value.provinces) ? value : invalid
  }
  return layer === 'civilization' && validCounts(value.tiers) && Number.isFinite(value.population) &&
    (value.supported_population == null || (Number.isSafeInteger(value.supported_population) &&
      value.supported_population >= value.population)) &&
    (value.capacity == null || (Number.isSafeInteger(value.capacity) &&
      value.capacity >= (value.supported_population ?? value.population))) &&
    optional(value.regions) && optional(value.districts) && Array.isArray(value.largest) && value.largest.every(site =>
      typeof site?.id === 'string' && typeof site.tier === 'string' &&
      (site.name == null || typeof site.name === 'string') && Number.isFinite(site.population)) ? value : invalid
}
