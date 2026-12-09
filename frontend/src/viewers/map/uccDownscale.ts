import type { MonthlyClimateData } from '../../api/monthlyClimate'
import type { YearlyClimateData } from '../../api/yearlyClimate'
import { CLIMATE_CLASS_MONTHS as MONTHS, climateClassRasterPixels, type ClimateClassRasterInput } from './climateClassRaster'
import { isOceanCell } from './scalarLayers'
import { UCC_COLORS, uccClassColor } from './utils/colorScales'

interface UccRules {
  profile: 'ucc-v0' | 'ucc-v1' | 'ucc-v2'
  hamonBinFactor: number
  freezeThresholdC: number
}

export interface UccRasterInput extends ClimateClassRasterInput {
  rules: UccRules
  lapseRateCPerM: number
  gridClasses: Required<Pick<YearlyClimateData, 'thermalBands' | 'supplyBands' | 'uccThermal' | 'uccSupply'>>
}

function halfQuantizationStep(range?: readonly [number, number]) {
  return range && Number.isFinite(range[1] - range[0]) ? Math.max(0, range[1] - range[0]) / (2 * 65535) : 0
}

/** Old overlays can inherit monthly and yearly files independently. Compare their
 * per-cell summaries before using the yearly declarations with the monthly data. */
function matchesYearlySeries(monthly: MonthlyClimateData, yearly: YearlyClimateData) {
  const tempTolerance = halfQuantizationStep(monthly.temperatureRangeC)
  const rainTolerance = MONTHS * halfQuantizationStep(monthly.precipitationRangeMm)
  const close = (a: number, b: number, tolerance: number) =>
    Math.abs(a - b) <= tolerance + 1e-6 * Math.max(1, Math.abs(b))
  let matched = false
  for (let i = 0; i < monthly.numCells; i++) {
    let min = Infinity, max = -Infinity, rain = 0
    for (let j = i * MONTHS; j < (i + 1) * MONTHS; j++) {
      const t = monthly.tMonthly[j]
      min = Math.min(min, t)
      max = Math.max(max, t)
      rain += monthly.pMonthly[j]
    }
    if (!Number.isFinite(min) || !Number.isFinite(max) || !Number.isFinite(rain)) continue
    if (!close(min, yearly.tMinC[i], tempTolerance) || !close(max, yearly.tMaxC[i], tempTolerance) ||
      !close(rain, yearly.pTotalMm[i], rainTolerance)) return false
    matched = true
  }
  return matched
}

export function uccDownscaleSettings(monthly: MonthlyClimateData, yearly: YearlyClimateData | null):
  Pick<UccRasterInput, 'rules' | 'lapseRateCPerM' | 'gridClasses'> | null {
  if (!yearly || yearly.numCells !== monthly.numCells || yearly.months !== MONTHS || monthly.months !== MONTHS) return null
  const { profile, demandModel, freezeThresholdC, thermalBands, supplyBands, uccThermal, uccSupply } = yearly
  if (profile !== 'ucc-v0' && profile !== 'ucc-v1' && profile !== 'ucc-v2') return null
  if (!thermalBands?.length || !supplyBands?.length || uccThermal?.length !== monthly.numCells ||
    uccSupply?.length !== monthly.numCells || !Number.isFinite(freezeThresholdC)) return null
  if (demandModel !== 'hamon-1961' && (demandModel || yearly.ai.some(Number.isFinite))) return null

  const binDays = yearly.binDays ?? monthly.binDays ?? (yearly.windowDays != null ? yearly.windowDays / MONTHS
    : yearly.pTotalBasis === 'reference_year' ? yearly.referenceMonthDays : undefined)
  if (binDays == null || !Number.isFinite(binDays) || binDays <= 0) return null
  if ([yearly.binDays, monthly.binDays, yearly.windowDays != null ? yearly.windowDays / MONTHS : undefined,
    monthly.windowDays != null ? monthly.windowDays / MONTHS : undefined]
    .some(days => days != null && Math.abs(days - binDays) > 1e-7 * binDays)) return null
  const daylength = yearly.demandDaylengthH ?? 12
  if (demandModel && (!Number.isFinite(daylength) || daylength <= 0 || daylength > 24)) return null
  const lapseRate = yearly.lapseRateCPerKm ?? 0
  if (!Number.isFinite(lapseRate)) return null
  if (!matchesYearlySeries(monthly, yearly)) return null

  return {
    rules: { profile, hamonBinFactor: demandModel ? 29.8 * daylength * 0.6108 * binDays : 0, freezeThresholdC },
    // An undeclared lapse rate leaves the interpolated air temperature unchanged.
    lapseRateCPerM: -lapseRate / 1000,
    gridClasses: { thermalBands, supplyBands, uccThermal, uccSupply },
  }
}

/** Palette key for the published UCC main class. Use the nodes, AI edges,
 * and Hamon validity gates defined in map/ucc.py and engine/climate_physics.py. */
export function classifyUccMain(temperature: Float64Array, rain: Float64Array, land: boolean, rules: UccRules) {
  let coldest = Infinity, hottest = -Infinity
  for (const t of temperature) {
    coldest = Math.min(coldest, t)
    hottest = Math.max(hottest, t)
  }
  const thermal = hottest < 10 ? 'polar' : coldest < -3 ? 'cold' : coldest < 18 ? 'temperate' : 'tropical'
  if (!land) return thermal
  if (rules.hamonBinFactor === 0 || hottest < rules.freezeThresholdC || coldest > 35) return `${thermal}/na`

  let demand = 0, precipitation = 0
  for (let i = 0; i < temperature.length; i++) {
    const t = temperature[i]
    demand += Math.exp(17.27 * t / (t + 237.3)) / (t + 273.15)
    precipitation += rain[i]
  }
  demand *= rules.hamonBinFactor
  if (!Number.isFinite(demand) || demand <= 0) return `${thermal}/na`
  const ai = precipitation / demand
  const supply = ai >= 1 ? 'humid' : ai >= 0.5 ? 'transitional' :
    ai >= 0.2 && rules.profile !== 'ucc-v0' ? 'semi_arid' : 'arid'
  return `${thermal}/${supply}`
}

export function uccRasterPixels(input: UccRasterInput) {
  const colors = new Map(Object.entries(UCC_COLORS).map(([key, hex]) => [key, parseInt(hex.slice(1), 16)]))
  const { thermalBands, supplyBands, uccThermal, uccSupply } = input.gridClasses
  const gridColors = input.cells.map((cell, i) => {
    const thermal = thermalBands[uccThermal[i]]
    const supplyCode = uccSupply[i]
    const supply = supplyCode === 255 ? null : supplyBands[supplyCode]
    if (!thermal || (supplyCode !== 255 && !supply)) return undefined
    const color = uccClassColor(thermal, supply, isOceanCell(cell, input.seaLevelM))
    return color ? parseInt(color.slice(1), 16) : undefined
  })
  return climateClassRasterPixels(input, {
    landLapseCPerM: () => input.lapseRateCPerM,
    classify: (temperature, rain, land) => colors.get(classifyUccMain(temperature, rain, land, input.rules)),
    fallback: index => gridColors[index],
  })
}
