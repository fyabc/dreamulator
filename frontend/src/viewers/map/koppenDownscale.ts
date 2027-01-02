import type { MonthlyClimateData } from '../../api/monthlyClimate'
import { isOceanCell, temperatureLapseCPerM } from './climateDownscale'
import { CLIMATE_CLASS_MONTHS as MONTHS, climateClassRasterPixels, type ClimateClassRasterInput } from './climateClassRaster'
import type { VoronoiCell } from './types'
import { KOPPEN_COLORS } from './utils/colorScales'

export const marineKoppenBands = {
  SeaTrop: '#168582',
  SeaTemp: '#6898bd',
  SeaSeasonalIce: '#b9e301',
  SeaPermIce: '#e2f801',
} as const

export function isMarineKoppenBand(code: string): code is keyof typeof marineKoppenBands {
  return Object.prototype.hasOwnProperty.call(marineKoppenBands, code)
}

/** Colour used by the map for a displayed land or marine class. */
export function koppenClassColor(code: string): string | undefined {
  return isMarineKoppenBand(code) ? marineKoppenBands[code] : KOPPEN_COLORS[code]
}

export function classifyKoppenOcean(coldestMonthC: number | null | undefined) {
  if (coldestMonthC == null || !Number.isFinite(coldestMonthC)) return 'Ocean'
  return coldestMonthC > 18 ? 'SeaTrop' : 'SeaTemp'
}

export function displayKoppenClass(cell: Pick<VoronoiCell, 'elevation' | 'water_class' | 'koppen_class' | 'temperature_coldest_month_C'>, seaLevelM: number) {
  if (!isOceanCell(cell, seaLevelM)) return cell.koppen_class
  const marine = classifyKoppenOcean(cell.temperature_coldest_month_C)
  return marine === 'Ocean' && !cell.koppen_class ? null : marine
}

export function hasKoppenMonths(data: MonthlyClimateData | null, cellCount: number) {
  return data != null && cellCount > 0 && data.numCells === cellCount && data.months === MONTHS &&
    data.tMonthly.length === cellCount * MONTHS && data.pMonthly.length === cellCount * MONTHS
}

export function classifyKoppenLand(temperature: Float64Array, rain: Float64Array, order: Uint8Array, rainScale = 1) {
  let coldest = Infinity, hottest = -Infinity, temperatureSum = 0, warmMonths = 0, annualRain = 0, driest = Infinity
  for (let month = 0; month < MONTHS; month++) {
    const temp = temperature[month], precip = rain[month] * rainScale
    coldest = Math.min(coldest, temp)
    hottest = Math.max(hottest, temp)
    temperatureSum += temp
    warmMonths += Number(temp >= 10)
    annualRain += precip
    driest = Math.min(driest, precip)

    let position = month
    while (position > 0 && temperature[order[position - 1]] > temp) {
      order[position] = order[position - 1]
      position--
    }
    order[position] = month
  }
  if (hottest < 10) return hottest > 0 ? 'ET' : 'EF'

  let summerRain = 0, winterRain = 0, drySummer = Infinity, wetSummer = 0, dryWinter = Infinity, wetWinter = 0
  for (let rank = 0; rank < MONTHS / 2; rank++) {
    const summer = rain[order[rank + MONTHS / 2]] * rainScale, winter = rain[order[rank]] * rainScale
    summerRain += summer
    winterRain += winter
    drySummer = Math.min(drySummer, summer)
    wetSummer = Math.max(wetSummer, summer)
    dryWinter = Math.min(dryWinter, winter)
    wetWinter = Math.max(wetWinter, winter)
  }
  const mean = temperatureSum / MONTHS
  const offset = summerRain > 0.7 * annualRain ? 280 : winterRain > 0.7 * annualRain ? 0 : 140
  const aridity = Math.max(20 * mean + offset, 1)
  if (annualRain <= aridity) return `B${annualRain <= aridity / 2 ? 'W' : 'S'}${mean > 18 ? 'h' : 'k'}`
  if (coldest > 18) return driest > 60 ? 'Af' : driest >= 100 - annualRain / 25 ? 'Am' : 'Aw'

  const temperate = coldest > -3
  const season = drySummer < wetWinter / 3 && (!temperate || drySummer < 40) ? 's' : dryWinter < wetSummer / 10 ? 'w' : 'f'
  const summer = !temperate && coldest < -38 ? 'd' : hottest > 22 ? 'a' : warmMonths >= 4 ? 'b' : 'c'
  return `${temperate ? 'C' : 'D'}${season}${summer}`
}

export interface KoppenRasterInput extends ClimateClassRasterInput {
  /** Only scale classification totals. Lapse correction must use the original climate. */
  rainScale?: number
  cells: (ClimateClassRasterInput['cells'][number] & Pick<VoronoiCell, 'koppen_class'>)[]
}

export function koppenRasterPixels(input: KoppenRasterInput) {
  const colors = new Map(Object.entries({ ...KOPPEN_COLORS, ...marineKoppenBands })
    .map(([code, hex]) => [code, parseInt(hex.slice(1), 16)]))
  const order = new Uint8Array(MONTHS)
  return climateClassRasterPixels(input, {
    landLapseCPerM: temperatureLapseCPerM,
    classify: (temperature, rain, land) => colors.get(land
      ? classifyKoppenLand(temperature, rain, order, input.rainScale) : classifyKoppenOcean(Math.min(...temperature))),
    fallback: (index, land) => colors.get(land ? input.cells[index]?.koppen_class ?? '' : 'Ocean'),
  })
}
