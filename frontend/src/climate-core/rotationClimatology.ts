import { latitudeCentersDeg, refineClimateGrid } from './climateGrid.ts'
import { secondsPerClimateDay } from './climateInput.ts'
import { fastGridForcing, packOrogenClimatology, type FastClimateGridRequest } from './orogenGridExchange.ts'
import { reducePreparedClimateLand } from './orogenDaylightPrototype.ts'
import { solveOrogenOcean } from './orogenOcean.ts'
import { rainMonthSeconds } from './orogenRainBudget.ts'
import { interfaces } from './rotationThermodynamics.ts'
import type { FastRotationResult } from './fastRotationPrototype.ts'

const months = 12
const climateNormalYears = 30
const dryGas = 287.05
const landDrag = .01
const oceanDrag = .0013

/** Integrate the periodic solution over orbital-month windows, starting at equinox. */
export function orbitalMonthWeights(phaseCount: number, periodS: number, yearS: number, equinoxS: number) {
  const monthS = yearS / months
  const phaseS = periodS / phaseCount
  const wholeCycles = Math.floor(monthS / periodS)
  const remainderS = monthS - wholeCycles * periodS
  return Array.from({ length: months }, (_, month) => {
    const weights = new Float64Array(phaseCount).fill(wholeCycles * phaseS / monthS)
    for (let year = 0; year < climateNormalYears; year++) {
      const startS = ((equinoxS + year * yearS + month * monthS) % periodS + periodS) % periodS
      const endS = startS + remainderS
      for (let phase = 0; phase < 2 * phaseCount; phase++) {
        const overlap = Math.min(endS, (phase + 1) * phaseS) - Math.max(startS, phase * phaseS)
        weights[phase % phaseCount] += Math.max(0, overlap) / (climateNormalYears * monthS)
      }
    }
    return weights
  })
}

/** Hydrostatic pressure below a shared reference height and a drag-balanced boundary-layer wind. */
export function diagnoseDaylightCirculation(airC: Float64Array, land: Float64Array, columns: number,
  radiusM: number, rotationRadPerS: number, pressurePa: number, gravityMs2: number) {
  const rows = land.length / columns
  const lat = latitudeCentersDeg(rows).map(value => value * Math.PI / 180)
  const area = lat.map(Math.cos)
  const weight = columns * area.reduce((sum, value) => sum + value, 0)
  const temperatureK = airC.map(value => value + 273.15)
  const mean = (field: Float64Array) => field.reduce((sum, value, i) => sum + value * area[Math.floor(i / columns)], 0) / weight
  const referenceK = mean(temperatureK)
  const layerHeightM = -dryGas * referenceK / gravityMs2 * Math.log(interfaces[interfaces.length - 2])
  const pressure = temperatureK.map(value => Math.exp(gravityMs2 * layerHeightM / dryGas * (1 / value - 1 / referenceK)))
  const normalizer = pressurePa / mean(pressure)
  const east = new Float64Array(pressure.length)
  const north = new Float64Array(pressure.length)
  const stepM = 2 * Math.PI * radiusM / columns
  for (let i = 0; i < pressure.length; i++) {
    const row = Math.floor(i / columns)
    const column = i % columns
    const west = row * columns + (column + columns - 1) % columns
    const next = row * columns + (column + 1) % columns
    const upper = row === 0 ? i : i - columns
    const lower = row === rows - 1 ? i : i + columns
    const density = pressure[i] * normalizer / (dryGas * temperatureK[i])
    const fx = (pressure[west] - pressure[next]) * normalizer / (density * 2 * stepM * area[row])
    const fy = (pressure[lower] - pressure[upper]) * normalizer / (density * stepM * ((lower - upper) / columns))
    const f = 2 * rotationRadPerS * Math.sin(lat[row])
    const dragPerM = (land[i] * landDrag + (1 - land[i]) * oceanDrag) / layerHeightM
    const force = Math.hypot(fx, fy)
    if (force === 0) continue
    // U²(f² + (C_D U / H)²) = |a|², with its finite zero-spin limit.
    const dragPerS = dragPerM * Math.sqrt(2 * force ** 2 / (f ** 2 + Math.hypot(f ** 2, 2 * dragPerM * force)))
    const norm = dragPerS ** 2 + f ** 2
    east[i] = (dragPerS * fx + f * fy) / norm
    north[i] = (dragPerS * fy - f * fx) / norm
  }
  return { pressureHpa: pressure.map(value => value * normalizer / 100), east, north }
}

export function packRotationClimatology(request: FastClimateGridRequest, surface: Float64Array, result: FastRotationResult) {
  const { columns, clock, nearSurfaceAirC: air, precipitationMmDay: rain, temperatureC: skin, seaIceFraction: ice } = result
  if (!air || !ice || (clock.kind !== 'steady' && clock.kind !== 'solar-day-phase') || !result.budget.periodicConverged) {
    throw new Error('climate_fast_not_converged')
  }
  const { landFraction, meanLandHeightKm, ratio, points } = reducePreparedClimateLand(surface, request.columns, columns)
  const input = request.climateInput
  const { planet } = fastGridForcing(request)
  const coarsePoints = landFraction.length
  if ([air, rain, skin, ice].some(field => field.length !== clock.samples * coarsePoints)) {
    throw new Error('Invalid explicit climate grid')
  }
  const phaseFields = (field: Float64Array | Float32Array) => Array.from({ length: clock.samples }, (_, phase) =>
    Float64Array.from(field.subarray(phase * coarsePoints, (phase + 1) * coarsePoints)))
  const phases = phaseFields(air)
  const flows = phases.map(field => diagnoseDaylightCirculation(field, landFraction, columns, input.radiusM,
    2 * Math.PI / input.rotationPeriodS, input.seaLevelPressurePa, input.gravityMPerS2))
  const weights = clock.kind === 'steady' ? Array.from({ length: months }, () => [1])
    : orbitalMonthWeights(clock.samples, clock.periodS, input.orbitalPeriodS,
      -((input.epochMeanAnomalyDeg ?? -input.periapsisSolarLongitudeDeg) + input.periapsisSolarLongitudeDeg) / 360 * input.orbitalPeriodS)
  const monthSeries = (values: Float64Array[]) => Float64Array.from({ length: months * coarsePoints }, (_, index) => {
    const point = index % coarsePoints
    return values.reduce((total, field, phase) => total + field[point] * weights[Math.floor(index / coarsePoints)][phase], 0)
  })
  const east = monthSeries(flows.map(flow => flow.east))
  const north = monthSeries(flows.map(flow => flow.north))
  const ocean = solveOrogenOcean({ columns, landFraction, planet, eastMs: east, northMs: north,
    monthlySeaLevelC: monthSeries(phaseFields(skin)),
    monthlySeaIceFraction: monthSeries(phaseFields(ice)).map((value, i) => {
      const water = 1 - landFraction[i % coarsePoints]
      return water > 0 ? Math.min(1, Math.max(0, value / water)) : 0
    }),
  })
  const refine = (coarse: Float64Array, count: number) => {
    const output = new Float64Array(count * points)
    for (let month = 0; month < count; month++) {
      refineClimateGrid(coarse.subarray(month * coarsePoints, (month + 1) * coarsePoints), columns, ratio, output, month * points)
    }
    return output
  }
  const fields = [monthSeries(phases), monthSeries(phaseFields(rain)).map(value => value * rainMonthSeconds / secondsPerClimateDay),
    monthSeries(flows.map(flow => flow.pressureHpa)), east, north, ocean.monthlyEastMs, ocean.monthlyNorthMs]
  const packed = packOrogenClimatology(fields.map(field => refine(field, months)), refine(ocean.carriedC, 1), points,
    refine(meanLandHeightKm, 1))
  return { packed, rainMonthSeconds, orogenEquinoxMonth: 0 }
}
