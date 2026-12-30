import { useCallback, useMemo } from 'react'
import type { LayerState } from '../../components/map/MapLayerPanel'
import { inspectionLayerId, withWindSpeedArrows } from '../../components/map/layerStateInit'
import type { MonthlyClimateData } from '../../api/monthlyClimate'
import type { ColorMode, CVTMesh, StaticLayerIndex, VoronoiCell } from './types'
import type { MapTemperatureTrialSession } from './useTemperatureTrialPreview'
import { monthlyWindVectors } from './scalarLayers'
import { formalSeasonalSource } from './seasonalClimate'
import { hasAnnualWind } from '../../components/map/mapTopics'

const annualFields = {
  plates: 'plate_id', boundaries: 'crust_type',
  temperature: 'temperature_C', temperatureError: 'temperature_C',
  precipitation: 'precipitation_mm', precipitationError: 'precipitation_mm',
  pressure: 'pressure_anomaly_annual_hpa', slp: 'slp_annual_hpa', koppen: 'koppen_class',
  winds: 'wind_east_m_s', windError: 'wind_east_m_s',
  currents: 'ocean_current_east_m_s', currentError: 'ocean_current_east_m_s',
  biomes: 'biome', npp: 'npp_gc_m2_yr',
  soil: 'soil_type', provinces: 'biogeographic_province',
  habitable: 'habitability_score', agriculture: 'agriculture_score',
} satisfies Partial<Record<ColorMode, keyof VoronoiCell>>

const epsStaticLayers: ColorMode[] = ['terrain', 'landsea', 'coastlines', 'plates', 'boundaries']

export function availableWorldLayers(mesh: CVTMesh | null, monthly: MonthlyClimateData | null, hasUcc: boolean, hasDisplay = false, hasSettlements = false, index?: StaticLayerIndex, hasRegions = false, hasNetwork = false, hasShipping = false) {
  const available = new Set<ColorMode>(hasDisplay ? ['satellite', 'terrain', 'landsea', 'coastlines'] : ['terrain', 'landsea', 'coastlines'])
  if (hasShipping || index?.shipping) available.add('shipping')
  if (hasNetwork || index?.network) {
    available.add('roads')
    available.add('districts')
  }
  if (hasSettlements || index?.settlements) available.add('settlements')
  if (hasRegions || index?.naming_regions) available.add('namingRegions')
  const fields = !monthly ? index?.monthly_fields : null
  for (const [id, field] of Object.entries(annualFields)) {
    if (mesh?.cells.some(cell => cell[field] != null)) available.add(id as ColorMode)
  }
  if (mesh?.cells.some(cell => cell.boundary_type != null)) available.add('boundaries')
  if (mesh?.cells.some(cell => cell.water_class === 'ocean' && Number.isFinite(cell.temperature_coldest_month_C))) available.add('koppen')
  if (mesh?.cells.some(cell => cell.domesticable_tags?.length)) available.add('domesticable')
  if (hasUcc) available.add('ucc')
  if (monthly?.tMonthly.length || fields?.includes('t_monthly')) available.add('temperature')
  if (monthly?.pMonthly.length || fields?.includes('p_monthly')) available.add('precipitation')
  if (monthly ? formalSeasonalSource('temperatureRange', monthly) : fields?.includes('t_monthly')) available.add('temperatureRange')
  if (monthly ? formalSeasonalSource('driestMonthPrecipitation', monthly) : fields?.includes('p_monthly')) available.add('driestMonthPrecipitation')
  if (monthly?.pressureMonthly?.length || fields?.includes('pressure_monthly')) available.add('pressure')
  if (monthly?.slpMonthly?.length || fields?.includes('slp_monthly')) available.add('slp')
  const monthlyWind = monthlyWindVectors(monthly)
  const indexedWind = fields?.includes('wind_east_monthly') && fields.includes('wind_north_monthly')
  if (monthlyWind || indexedWind || hasAnnualWind(mesh)) {
    available.add('winds')
    available.add('windSpeed')
  }
  if (monthly?.pressureMonthly?.length || (!monthly && (available.has('pressure') || available.has('slp')))) available.add('pressureError')
  return available
}

export function useMapDisplayLayers(trial: MapTemperatureTrialSession, official: LayerState,
  setOfficial: (state: LayerState) => void, mesh: CVTMesh | null, monthly: MonthlyClimateData | null,
  hasUcc: boolean, hasDisplay = false, hasSettlements = false, index?: StaticLayerIndex, hasRegions = false, hasNetwork = false, hasShipping = false, water = false) {
  const available = useMemo(() => {
    const layers = availableWorldLayers(mesh, monthly, hasUcc, hasDisplay, hasSettlements, index, hasRegions, hasNetwork, hasShipping)
    if (water) layers.add('rivers')
    return layers
  }, [mesh, monthly, hasUcc, hasDisplay, hasSettlements, index, hasRegions, hasNetwork, hasShipping, water])
  const windSpeedMonthlyOnly = useMemo(() => !hasAnnualWind(mesh), [mesh])
  const changeOfficial = useCallback((next: LayerState) => setOfficial(withWindSpeedArrows(official, next)), [official, setOfficial])
  const koppenAvailable = Boolean(trial.epsDemo?.koppenYear)
  const epsLayers = trial.epsDemo?.availableLayers
  const showLowestWind = trial.epsDemo?.showLowestWind
  const epsAvailable = useMemo(() => new Set<ColorMode>([
    ...epsStaticLayers.filter(layer => available.has(layer)), 'temperature',
    ...(showLowestWind ? ['winds' as const] : []),
    ...(koppenAvailable ? ['koppen' as const] : []),
    ...(epsLayers ?? []),
  ]), [available, epsLayers, koppenAvailable, showLowestWind])
  if (trial.epsDemo) return {
    state: trial.epsDemo.layers, onChange: trial.epsDemo.setLayers, available: epsAvailable,
    trialInspectionLayer: inspectionLayerId(trial.epsDemo.layers), windSpeedMonthlyOnly: false,
  }
  return { state: official, onChange: changeOfficial, available, trialInspectionLayer: inspectionLayerId(official), windSpeedMonthlyOnly }
}
