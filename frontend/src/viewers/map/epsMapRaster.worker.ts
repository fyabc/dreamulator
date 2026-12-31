import type { KoppenBasis } from '../../stores/mapDisplaySettings'
import type { EpsDisplayTerrain, EpsKoppenYear, EpsLiveGrid } from '../../playground/epsLiveClimate'
import type { ClimateRasterTerrain } from './climateDownscale'
import { epsGridValue, epsLapseRates, epsSmoothHeight, epsSmoothWidth, prepareEpsFineTerrain, prepareEpsLapse } from './epsElevation'
import { classifyKoppenLand, classifyKoppenOcean } from './koppenDownscale'
import { climateMonths, referenceMonthDays } from './seasonalClimate'

export type EpsRasterRequest = { type: 'prepare'; grid: EpsLiveGrid; model: EpsDisplayTerrain; raster: ClimateRasterTerrain }
  | { type: 'classify'; climate: EpsKoppenYear; basis?: KoppenBasis }
export type EpsRasterReply = { type: 'terrain'; deltaM: Float32Array<ArrayBuffer> }
  | { type: 'koppen'; year: number; basis: KoppenBasis; codes: string[]; native: Uint8Array; smooth: Uint8Array }
  | { type: 'error'; phase: EpsRasterRequest['type'] }

type Geometry = ReturnType<typeof prepareEpsFineTerrain>
let terrain: { grid: EpsLiveGrid; model: EpsDisplayTerrain; fine: Geometry;
  regression: ReturnType<typeof prepareEpsLapse> } | null = null

/** EPS accumulates rain over actual step windows. Only the reference view rescales each month. */
function koppenMonths({ months }: EpsKoppenYear, basis: KoppenBasis) {
  if (months.length !== climateMonths) throw new RangeError('Incomplete EPS year')
  return months.map(month => {
    if (!Number.isFinite(month.durationDays) || month.durationDays <= 0) throw new RangeError('Invalid EPS month duration')
    return { ...month, rainScale: basis === 'local' ? 1 : referenceMonthDays / month.durationDays }
  })
}

/** Reclassify a full year from the twelve monthly fields on either output grid. */
function classify(months: ReturnType<typeof koppenMonths>, { grid, model, fine, regression }: NonNullable<typeof terrain>, smooth: boolean,
  classIndex: (code: string) => number) {
  const columns = grid.longitudeCount
  const rows = grid.latitudeCentersDeg.length
  const width = smooth ? epsSmoothWidth : columns
  const height = smooth ? epsSmoothHeight : rows
  const classes = new Uint8Array(width * height)
  const temperature = new Float64Array(12), rain = new Float64Array(12), order = new Uint8Array(12)
  const air = smooth ? months.map(month => epsLapseRates(month.airTemperature2mK, regression)) : null
  const marineAvailable = months.every(month => month.surfaceTemperatureK && month.seaIceFraction)

  for (let y = 0; y < height; y++) {
    const row = smooth ? fine.rows[y] : y
    for (let x = 0; x < width; x++) {
      const pixel = y * width + x
      const column = smooth ? fine.columns[x] : x
      const isLand = smooth ? fine.land[pixel] : model.land[pixel]
      const sample = (field: Float32Array) => smooth ? epsGridValue(field, columns, rows, column, row) : field[pixel]
      let coldest = Infinity, minimumIce = 1, maximumIce = 0
      for (const [month, fields] of months.entries()) {
        if (isLand) {
          const correction = air ? sample(air[month]) * fine.deltaM[pixel] : 0
          temperature[month] = sample(fields.airTemperature2mK) - 273.15 - correction
          rain[month] = sample(fields.precipitationMm) * fields.rainScale
        } else if (marineAvailable) {
          coldest = Math.min(coldest, sample(fields.surfaceTemperatureK!) - 273.15)
          const ice = sample(fields.seaIceFraction!)
          minimumIce = Math.min(minimumIce, ice)
          maximumIce = Math.max(maximumIce, ice)
        }
      }
      const code = isLand ? classifyKoppenLand(temperature, rain, order)
        : maximumIce > 0.2 ? minimumIce > 0.8 ? 'SeaPermIce' : 'SeaSeasonalIce' : classifyKoppenOcean(coldest)
      classes[pixel] = classIndex(code)
    }
  }
  return classes
}

self.onmessage = ({ data }: MessageEvent<EpsRasterRequest>) => {
  try {
    if (data.type === 'prepare') {
      const { grid, model, raster } = data
      const fine = prepareEpsFineTerrain(grid, model, raster)
      terrain = { grid, model, fine, regression: prepareEpsLapse(grid, model) }
      const deltaM = fine.deltaM.slice()
      self.postMessage({ type: 'terrain', deltaM } satisfies EpsRasterReply, { transfer: [deltaM.buffer] })
    } else if (terrain) {
      const codes: string[] = []
      const indices = new Map<string, number>()
      const classIndex = (code: string) => {
        const existing = indices.get(code)
        if (existing !== undefined) return existing
        const index = codes.length
        codes.push(code)
        indices.set(code, index)
        return index
      }
      const basis = data.basis ?? 'reference'
      const months = koppenMonths(data.climate, basis)
      const native = classify(months, terrain, false, classIndex)
      const smooth = classify(months, terrain, true, classIndex)
      self.postMessage({ type: 'koppen', year: data.climate.year, basis, codes, native, smooth } satisfies EpsRasterReply,
        { transfer: [native.buffer, smooth.buffer] })
    }
  } catch {
    self.postMessage({ type: 'error', phase: data.type } satisfies EpsRasterReply)
  }
}
