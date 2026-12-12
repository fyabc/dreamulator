import type { EpsDisplayTerrain, EpsKoppenYear, EpsLiveGrid } from '../../playground/epsLiveClimate'
import type { ClimateRasterTerrain } from './climateDownscale'
import { epsGridValue, epsLapseRates, epsSmoothHeight, epsSmoothWidth, prepareEpsFineTerrain, prepareEpsLapse } from './epsElevation'
import { classifyKoppenLand, classifyKoppenOcean, koppenClassColor } from './koppenDownscale'

export type EpsRasterRequest = { type: 'prepare'; grid: EpsLiveGrid; model: EpsDisplayTerrain; raster: ClimateRasterTerrain }
  | { type: 'classify'; climate: EpsKoppenYear }
export type EpsRasterReply = { type: 'terrain'; deltaM: Float32Array<ArrayBuffer> }
  | { type: 'koppen'; year: number; native: Uint8Array; smooth: Uint8Array }
  | { type: 'error'; phase: EpsRasterRequest['type'] }

type Geometry = ReturnType<typeof prepareEpsFineTerrain>
let terrain: { grid: EpsLiveGrid; model: EpsDisplayTerrain; fine: Geometry;
  regression: ReturnType<typeof prepareEpsLapse> } | null = null

const oceanIceColors: Record<string, string> = { SeaSeasonalIce: '#b9e301', SeaPermIce: '#e2f801' }
const packed = new Map<string, number>()

/** Use the same land classification and colour palette as the normal map. */
function classColor(code: string) {
  const cached = packed.get(code)
  if (cached !== undefined) return cached
  const hex = oceanIceColors[code] ?? koppenClassColor(code) ?? '#426082'
  const rgb = parseInt(hex.slice(1), 16)
  packed.set(code, rgb)
  return rgb
}

/** Reclassify a full year from the twelve monthly fields on either output grid. */
function classify({ months }: EpsKoppenYear, { grid, model, fine, regression }: NonNullable<typeof terrain>, smooth: boolean) {
  const columns = grid.longitudeCount
  const rows = grid.latitudeCentersDeg.length
  const width = smooth ? epsSmoothWidth : columns
  const height = smooth ? epsSmoothHeight : rows
  const paint = new Uint8Array(width * height * 4)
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
          rain[month] = sample(fields.precipitationMm)
        } else if (marineAvailable) {
          coldest = Math.min(coldest, sample(fields.surfaceTemperatureK!) - 273.15)
          const ice = sample(fields.seaIceFraction!)
          minimumIce = Math.min(minimumIce, ice)
          maximumIce = Math.max(maximumIce, ice)
        }
      }
      const code = isLand ? classifyKoppenLand(temperature, rain, order)
        : maximumIce > 0.2 ? minimumIce > 0.8 ? 'SeaPermIce' : 'SeaSeasonalIce' : classifyKoppenOcean(coldest)
      const color = classColor(code)
      const offset = pixel * 4
      paint[offset] = color >> 16
      paint[offset + 1] = color >> 8
      paint[offset + 2] = color
      paint[offset + 3] = 255
    }
  }
  return paint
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
      const native = classify(data.climate, terrain, false)
      const smooth = classify(data.climate, terrain, true)
      self.postMessage({ type: 'koppen', year: data.climate.year, native, smooth } satisfies EpsRasterReply,
        { transfer: [native.buffer, smooth.buffer] })
    }
  } catch {
    self.postMessage({ type: 'error', phase: data.type } satisfies EpsRasterReply)
  }
}
