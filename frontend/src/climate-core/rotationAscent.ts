import { saturationMixingRatioKgPerKg } from '../eps/moistColumn.ts'
import type { RotationWaterAscent } from './rotationWaterColumn.ts'
import { interfaces, layerMassFraction, referenceSurfaceRh, sigma } from './rotationThermodynamics.ts'
import { meridionalTransport, solveSphericalHeat, type SphericalFaceTransport } from './sphericalHeat.ts'

const specificHeat = 1004
const dryGas = 287.05
// The elevated branch is at the centre of the upper tropospheric slab;
// the rising air is drawn from the bottom layer.
const upperLayer = 1
const lowerLayer = sigma.length - 1

/** Signed bottom-fifth air mass through each shared face, divided by planet area. */
export interface RotationLowLevelCirculation {
  east: Float64Array
  north: Float64Array
}

export type RotationCirculationTrial = RotationLowLevelCirculation | 'surface-drag'

interface RotationCirculation {
  columns: number
  zenith?: Float64Array
  separateHemispheres?: boolean
  lowLevel?: RotationLowLevelCirculation
  mobility?: Float64Array
  synchronousDaylightTransport?: boolean
}

/** Relate exported dry energy to overturning mass and the vapor left aloft. */
export function diagnoseRotationAscent(temperature: Float64Array[], humidity: Float64Array[],
  pressure: number[], capacity: Float64Array, convergence: Float64Array, area: Float64Array,
  circulation?: RotationCirculation) {
  let stabilityJPerKg = 0
  for (let i = 0; i < temperature.length; i++) {
    const t = temperature[i]
    let stability = specificHeat * (t[upperLayer] - t[lowerLayer])
    for (let z = upperLayer; z < lowerLayer; z++) {
      stability += dryGas * (t[z] + t[z + 1]) / 2 * Math.log(sigma[z + 1] / sigma[z])
    }
    stabilityJPerKg += stability * area[i]
  }
  if (!(stabilityJPerKg > 0)) throw new RangeError('Bulk overturning requires stable dry stratification')
  const frequencyPerS = new Float64Array(area.length)
  const remainingVaporKgM2 = new Float64Array(area.length)
  for (let i = 0; i < area.length; i++) {
    const baseHumidityPerWater = humidity[i][lowerLayer] / (referenceSurfaceRh * capacity[i])
    const upperMixingRatio = saturationMixingRatioKgPerKg(temperature[i][upperLayer], pressure[i] * sigma[upperLayer])
    const upperSpecificHumidity = upperMixingRatio / (1 + upperMixingRatio)
    frequencyPerS[i] = Math.max(0, -convergence[i]) / stabilityJPerKg * baseHumidityPerWater
    remainingVaporKgM2[i] = upperSpecificHumidity / baseHumidityPerWater
  }
  const counterflow = circulation && diagnoseCounterflow(temperature, humidity, capacity, convergence, stabilityJPerKg, area, circulation)
  const ascent: RotationWaterAscent = { frequencyPerS, remainingVaporKgM2, counterflow }
  return { ascent, stabilityJPerKg }
}

// Split the equal-mass branches at half of the atmospheric column mass.
const upperWeights = layerMassFraction.map((_, k) => 2 * Math.max(0, Math.min(.5, interfaces[k + 1]) - interfaces[k]))
const lowerWeights = layerMassFraction.map((fraction, k) => 2 * fraction - upperWeights[k])
const bottomWeights = layerMassFraction.map((_, k) => 5 * Math.max(0, interfaces[k + 1] - Math.max(.8, interfaces[k])))

/** Mass-weighted mean in the lowest fifth of the column. */
export function rotationBottomFifthMean(profile: Float64Array) {
  return profile.reduce((sum, value, k) => sum + value * bottomWeights[k], 0)
}

/** Feed the diagnosed ascent with a divergent lower flow and a reciprocal upper flow. */
function diagnoseCounterflow(temperature: Float64Array[], humidity: Float64Array[], capacity: Float64Array, heatConvergence: Float64Array,
  stabilityJPerKg: number, area: Float64Array,
  { columns, zenith, separateHemispheres, lowLevel, mobility, synchronousDaylightTransport }: RotationCirculation) {
  const rows = area.length / columns
  const zero = new Float64Array(area.length)
  const massScale = 1_000
  const regional = zenith ? regionalHeatConvergence(heatConvergence, zenith, area, separateHemispheres ? 2 : rows)
    : heatConvergence
  let regionalTolerance = .002
  if (synchronousDaylightTransport && zenith && separateHemispheres) {
    // Only the night solution is used. Retain the absolute residual
    // tolerance of the full source when masking the disconnected day side.
    const fullNormSquared = regional.reduce((sum, value) => sum + value ** 2, 0)
    for (let i = 0; i < area.length; i++) if (zenith[i] > 0) regional[i] = 0
    const nightNormSquared = regional.reduce((sum, value) => sum + value ** 2, 0)
    if (nightNormSquared > 0) regionalTolerance *= Math.sqrt(fullNormSquared / nightNormSquared)
  }
  const openFaces = separateHemispheres && zenith ? {
    east: zenith.map((mu, i) => Number((mu > 0) === (zenith[i % columns === columns - 1 ? i + 1 - columns : i + 1] > 0))),
    north: zenith.map((mu, i) => Number(i >= columns && (mu > 0) === (zenith[i - columns] > 0))),
  } : undefined
  const potential = regional.map(value => -value * massScale / stabilityJPerKg)
  // A small reaction fixes the potential's arbitrary constant. Use the
  // same discrete geometry to recover both shared face fluxes.
  solveSphericalHeat({ real: potential, imag: zero }, rows, columns, zero, 1e-6, 1, 1, 0,
    { conservative: true, openFaces, relativeTolerance: openFaces ? regionalTolerance : undefined })
  const faceMobility = mobility && {
    east: mobility.map((value, i) => {
      const right = i % columns === columns - 1 ? i + 1 - columns : i + 1
      return (openFaces?.east[i] ?? 1) * 2 / (1 / value + 1 / mobility[right])
    }),
    north: mobility.map((value, i) => i >= columns
      ? (openFaces?.north[i] ?? 1) * 2 / (1 / value + 1 / mobility[i - columns]) : 0),
  }
  const dragPotential = mobility && regional.map(value => -value * massScale / stabilityJPerKg)
  if (dragPotential) {
    // Retain the original sources and sinks of lower-layer air. The drag
    // changes the paths between them and leaves the upper return arm intact.
    solveSphericalHeat({ real: dragPotential, imag: zero }, rows, columns, zero, 1e-6, 1, 1, 0,
      { conservative: true, openFaces: faceMobility, relativeTolerance: regionalTolerance })
  }
  const upper = area.map((_, i) =>
    humidity[i].reduce((sum, q, k) => sum + q * upperWeights[k], 0) / (referenceSurfaceRh * capacity[i]))
  const lower = area.map((_, i) =>
    humidity[i].reduce((sum, q, k) => sum + q * lowerWeights[k], 0) / (referenceSurfaceRh * capacity[i]))
  const bottom = lowLevel && area.map((_, i) =>
    rotationBottomFifthMean(humidity[i]) / (referenceSurfaceRh * capacity[i]))
  const transport: SphericalFaceTransport = {
    eastForward: zero.slice(), eastBackward: zero.slice(), northForward: zero.slice(), northBackward: zero.slice(), scale: 1,
  }
  const meridional = meridionalTransport(rows, 1)
  for (let row = 0; row < rows; row++) {
    const dx = Math.sin(Math.PI * (row + .5) / rows) * 2 * Math.PI / columns
    for (let i = row * columns; i < (row + 1) * columns; i++) {
      const east = i % columns === columns - 1 ? i + 1 - columns : i + 1
      const eastward = (potential[east] - potential[i]) * area[i] * (openFaces?.east[i] ?? 1) / (dx ** 2 * massScale)
      if (dragPotential && faceMobility) {
        const lowerEast = (dragPotential[east] - dragPotential[i]) * area[i] * faceMobility.east[i] / (dx ** 2 * massScale)
        transport.eastForward[i] = Math.max(lowerEast, 0) * lower[i] + Math.max(-eastward, 0) * upper[i]
        transport.eastBackward[i] = Math.max(-lowerEast, 0) * lower[east] + Math.max(eastward, 0) * upper[east]
      } else {
        transport.eastForward[i] = Math.abs(eastward) * (eastward >= 0 ? lower[i] : upper[i])
        transport.eastBackward[i] = Math.abs(eastward) * (eastward >= 0 ? upper[east] : lower[east])
      }
      if (bottom && lowLevel) {
        transport.eastForward[i] += Math.max(lowLevel.east[i], 0) * bottom[i]
        transport.eastBackward[i] += Math.max(-lowLevel.east[i], 0) * bottom[east]
      }
      if (row === 0) continue
      const north = i - columns
      const northward = (potential[north] - potential[i]) * area[i] * meridional.north[row] * (openFaces?.north[i] ?? 1) / massScale
      if (dragPotential && faceMobility) {
        const lowerNorth = (dragPotential[north] - dragPotential[i]) * area[i] * meridional.north[row] * faceMobility.north[i] / massScale
        transport.northForward[i] = Math.max(lowerNorth, 0) * lower[i] + Math.max(-northward, 0) * upper[i]
        transport.northBackward[i] = Math.max(-lowerNorth, 0) * lower[north] + Math.max(northward, 0) * upper[north]
      } else {
        transport.northForward[i] = Math.abs(northward) * (northward >= 0 ? lower[i] : upper[i])
        transport.northBackward[i] = Math.abs(northward) * (northward >= 0 ? upper[north] : lower[north])
      }
      if (bottom && lowLevel) {
        transport.northForward[i] += Math.max(lowLevel.north[i], 0) * bottom[i]
        transport.northBackward[i] += Math.max(-lowLevel.north[i], 0) * bottom[north]
      }
    }
  }
  if (synchronousDaylightTransport && zenith && separateHemispheres) {
    applyDaylightCounterflow(transport, temperature, upper, lower, heatConvergence, area, columns, zenith, mobility)
  }
  return transport
}

/** Use reciprocal air masses from the dry heat flux on day-side faces. */
function applyDaylightCounterflow(transport: SphericalFaceTransport, temperature: Float64Array[],
  upperHumidityPerWater: Float64Array, lowerHumidityPerWater: Float64Array, heatConvergence: Float64Array,
  area: Float64Array, columns: number, zenith: Float64Array, mobility?: Float64Array) {
  const rows = area.length / columns
  const band = meridionalTransport(rows, 1)
  const zero = new Float64Array(area.length)
  const areaSum = area.reduce((sum, weight) => sum + weight, 0)
  const meanConvergence = heatConvergence.reduce((sum, value, i) => sum + value * area[i], 0) / areaSum
  const potential = heatConvergence.map(value => meanConvergence - value)
  const eastOf = (i: number) => i % columns === columns - 1 ? i + 1 - columns : i + 1
  const faceMobility = (i: number, j: number) => mobility ? 2 / (1 / mobility[i] + 1 / mobility[j]) : 1
  const openFaces = mobility && {
    east: mobility.map((_, i) => faceMobility(i, eastOf(i))),
    north: mobility.map((_, i) => i < columns ? 0 : faceMobility(i, i - columns)),
  }
  solveSphericalHeat({ real: potential, imag: zero }, rows, columns, zero, 1e-8, 1, 1, 0,
    { conservative: true, openFaces, relativeTolerance: 2e-5, cycleLimit: 320 })

  const dryEnergyContrast = temperature.map(profile => {
    let geopotential = 0
    let contrast = 0
    for (let k = sigma.length - 1; k >= 0; k--) {
      const layerK = profile[k]
      const centre = geopotential + dryGas * layerK * Math.log(interfaces[k + 1] / sigma[k])
      contrast += (upperWeights[k] - lowerWeights[k]) * (specificHeat * layerK + centre)
      if (k > 0) geopotential += dryGas * layerK * Math.log(interfaces[k + 1] / interfaces[k])
    }
    return contrast
  })

  function connect(i: number, j: number, conductance: number, forward: Float64Array, backward: Float64Array) {
    if ((zenith[i] > 0) !== (zenith[j] > 0)) {
      forward[i] = 0
      backward[i] = 0
    } else if (zenith[i] > 0) {
      const stability = (dryEnergyContrast[i] + dryEnergyContrast[j]) / 2
      if (!(stability > 0)) throw new RangeError('Daylight water transport requires stable face enthalpy')
      const lowerForward = -conductance * (potential[i] - potential[j]) / stability
      const mass = Math.abs(lowerForward)
      forward[i] = mass * (lowerForward >= 0 ? lowerHumidityPerWater[i] : upperHumidityPerWater[i])
      backward[i] = mass * (lowerForward >= 0 ? upperHumidityPerWater[j] : lowerHumidityPerWater[j])
    }
  }

  for (let row = 0; row < rows; row++) {
    const width = Math.sin(Math.PI * (row + .5) / rows) * 2 * Math.PI / columns
    for (let i = row * columns; i < (row + 1) * columns; i++) {
      connect(i, eastOf(i), area[i] * (openFaces?.east[i] ?? 1) / width ** 2,
        transport.eastForward, transport.eastBackward)
      if (row > 0) connect(i, i - columns, area[i] * band.north[row] * (openFaces?.north[i] ?? 1),
        transport.northForward, transport.northBackward)
    }
  }
}

/** Remove the solar-axis mean so heat exchange across the terminator does not drive net vapor exchange. */
function regionalHeatConvergence(heatConvergence: Float64Array, zenith: Float64Array, area: Float64Array, bands: number) {
  const totals = new Float64Array(bands)
  const weights = new Float64Array(bands)
  const ring = Uint16Array.from(zenith, mu => bands === 2 ? Number(mu > 0)
    : Math.min(bands - 1, Math.floor((1 + mu) * bands / 2)))
  for (let i = 0; i < area.length; i++) {
    totals[ring[i]] += area[i] * heatConvergence[i]
    weights[ring[i]] += area[i]
  }
  return heatConvergence.map((value, i) => value - totals[ring[i]] / weights[ring[i]])
}
