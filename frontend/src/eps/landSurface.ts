import { defaultSoilWaterCapacityKgPerM2, landThermalLayerCount } from './landColumn'
import type { LandMoistBoundary } from './moistAquaplanet'

type GaussianLandField = number | Float64Array

export interface LandSurfaceConfig {
  readonly mask: Uint8Array
  readonly initialTemperatureK: GaussianLandField
  readonly initialSoilWaterKgPerM2: GaussianLandField
  readonly initialSnowWaterKgPerM2?: GaussianLandField
  readonly capacityKgPerM2?: GaussianLandField
  readonly roughnessM?: GaussianLandField
  readonly bareAlbedo?: GaussianLandField
  readonly snowAlbedo?: { readonly warm: GaussianLandField; readonly cold: GaussianLandField }
}

export interface LandSurfaceState {
  readonly temperatureK: readonly Float64Array[]
  readonly soilWaterKgPerM2: Float64Array
  readonly snowWaterKgPerM2: Float64Array
}

/** Prepare the grid-aligned land boundary configuration and its state helpers. */
export function createLandSurface(config: LandSurfaceConfig, pointCount: number) {
  const mask = config.mask.slice()
  if (mask.length !== pointCount || mask.some(value => value !== 0 && value !== 1)) {
    throw new RangeError('Binary land mask must cover the Gaussian grid')
  }
  if (!mask.includes(1)) return undefined

  /** Expand a scalar or copy a supplied surface array and validate the resulting grid values. */
  const gridField = (value: GaussianLandField, minimum: number, maximum: number) => {
    const field = typeof value === 'number' ? new Float64Array(pointCount).fill(value) : value.slice()
    if (field.length !== pointCount || field.some(entry => !(Number.isFinite(entry) && entry >= minimum && entry <= maximum))) {
      throw new RangeError('Invalid land boundary values on the Gaussian grid')
    }
    return field
  }
  const initialTemperatureK = gridField(config.initialTemperatureK, Number.MIN_VALUE, Infinity)
  const initialSoilWaterKgPerM2 = gridField(config.initialSoilWaterKgPerM2, 0, Infinity)
  const initialSnowWaterKgPerM2 = gridField(config.initialSnowWaterKgPerM2 ?? 0, 0, Infinity)
  const capacityKgPerM2 = gridField(config.capacityKgPerM2 ?? defaultSoilWaterCapacityKgPerM2, Number.MIN_VALUE, Infinity)
  const roughnessM = gridField(config.roughnessM ?? 2, Number.MIN_VALUE, Infinity)
  const bareAlbedo = gridField(config.bareAlbedo ?? 0.2, 0, 1)
  const warmSnowAlbedo = gridField(config.snowAlbedo?.warm ?? 0.4, 0, 1)
  const coldSnowAlbedo = gridField(config.snowAlbedo?.cold ?? 0.8, 0, 1)
  if (warmSnowAlbedo.some((value, point) => value > coldSnowAlbedo[point])) {
    throw new RangeError('Warm snow albedo cannot exceed cold snow albedo')
  }

  /** Expose land skin conditions and available water for the atmospheric surface exchange. */
  function boundary(state: LandSurfaceState): LandMoistBoundary {
    if (state.temperatureK.length !== landThermalLayerCount || state.temperatureK.some(field => field.length !== pointCount)
      || state.soilWaterKgPerM2.length !== pointCount || state.snowWaterKgPerM2.length !== pointCount) {
      throw new RangeError('Land state does not cover the Gaussian grid')
    }
    for (let point = 0; point < pointCount; point++) {
      if (mask[point] === 0) continue
      const soil = state.soilWaterKgPerM2[point]
      const snow = state.snowWaterKgPerM2[point]
      if (!(soil >= 0 && soil <= capacityKgPerM2[point] && snow >= 0 && Number.isFinite(snow))
        || state.temperatureK.some(field => !(field[point] > 0 && Number.isFinite(field[point])))) {
        throw new RangeError('Land reservoir exceeds capacity or land state is nonphysical')
      }
    }
    return { mask, roughnessM, capacityKgPerM2, soilWaterKgPerM2: state.soilWaterKgPerM2, snowWaterKgPerM2: state.snowWaterKgPerM2 }
  }

  return { mask, capacityKgPerM2, bareAlbedo, warmSnowAlbedo, coldSnowAlbedo, boundary,
    /** Initialize the land thermal layers and water stores from the configured grid fields. */
    initialState(): LandSurfaceState {
      const state = { temperatureK: Array.from({ length: landThermalLayerCount }, () => initialTemperatureK.slice()),
        soilWaterKgPerM2: initialSoilWaterKgPerM2.slice(), snowWaterKgPerM2: initialSnowWaterKgPerM2.slice() }
      boundary(state)
      return state
    },
  }
}
