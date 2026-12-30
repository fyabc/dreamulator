/** Formal statistics only. Authored climate.yaml and saved trials have separate lifetimes. */
export type ClimateStats = { mean?: number | null; min?: number | null; max?: number | null }
export type ClimateRegion = 'global' | 'land' | 'ocean'
export interface ClimateSummary {
  planet?: { id?: string; name?: string }
  temperature_C?: Partial<Record<ClimateRegion, ClimateStats>>
  precipitation_mm?: Partial<Record<ClimateRegion, ClimateStats>>
  seasonal_range_C?: { land?: { median?: number | null } }
  koppen_classes?: Record<string, number> | string[]
  climate_solver?: string
  climate_source?: string
  source?: string
}
