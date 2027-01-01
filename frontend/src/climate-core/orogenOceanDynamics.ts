// Climate reference: World Orogen by raguilar011095 et al. (47edc28, GPL v3).
// Dreamulator TypeScript implementation, Dec 2026. Adaptations: src/dreamulator/notices/SOURCES.txt.
import { latitudeCentersDeg } from './climateGrid.ts'
import { meridionalTransport, solveSphericalHeat } from './sphericalHeat.ts'
import { earthOrogenPlanet, type OrogenPlanet } from './orogenPlanet.ts'

export const oceanDensityKgM3 = 1025
export const oceanHeatCapacityJm3K = oceanDensityKgM3 * 3990

interface VectorField {
  east: Float64Array
  north: Float64Array
}

export interface OceanSurfaceInput {
  columns: number
  landFraction: Float64Array
  eastMs: Float64Array
  northMs: Float64Array
  monthlySeaLevelC: Float64Array
  /** Mid-month sea-ice concentration used for direct ocean heat exchange. */
  monthlySeaIceFraction?: Float64Array
  planet?: Partial<OrogenPlanet>
}

/** Precompute spherical geometry and a closed land boundary for an ocean solve. */
export function oceanGeometry(columns: number, land: Float64Array, planet = earthOrogenPlanet) {
  const points = land.length
  const rows = points / columns
  const stepDeg = 180 / rows
  const stepRad = Math.PI / rows
  const latitude = latitudeCentersDeg(rows)
  const cosine = latitude.map(value => Math.cos(value * Math.PI / 180))
  const water = Uint8Array.from(land, value => Number(value < 0.5))
  const waterAreaWeight = land.map((fraction, point) =>
    water[point] * (1 - fraction) * cosine[Math.floor(point / columns)])
  const openRow = Uint8Array.from(latitude, (_, row) =>
    Number(water.subarray(row * columns, (row + 1) * columns).every(Boolean)))
  const dxM = cosine.map(value => planet.radiusM * stepRad * Math.max(0.05, value))
  const dyM = planet.radiusM * stepRad
  return { points, rows, columns, stepDeg, stepRad, latitude, cosine, dxM, dyM,
    water, waterAreaWeight, openRow, planet }
}

export type OceanGeometry = ReturnType<typeof oceanGeometry>

/** Immediate neighbours with periodic west and east boundaries and closed poles. */
export function oceanNeighbours(grid: OceanGeometry, point: number): readonly [number, number, number, number] {
  const { columns, points } = grid
  const column = point % columns
  return [column === columns - 1 ? point - column : point + 1,
    column === 0 ? point + columns - 1 : point - 1,
    point >= columns ? point - columns : -1,
    point < points - columns ? point + columns : -1]
}

/** Spherical curl of wind stress, with a one-sided latitude derivative at each pole. */
export function oceanStressCurl(grid: OceanGeometry, stress: VectorField) {
  const { points, columns, cosine, dxM, dyM } = grid
  const curl = new Float64Array(points)
  for (let point = 0; point < points; point++) {
    const [e, w, n, s] = oceanNeighbours(grid, point)
    const row = Math.floor(point / columns)
    const txNorth = n >= 0 ? stress.east[n] * cosine[row - 1] : stress.east[point] * cosine[row]
    const txSouth = s >= 0 ? stress.east[s] * cosine[row + 1] : stress.east[point] * cosine[row]
    const eastSlope = (stress.north[e] - stress.north[w]) / (2 * dxM[row])
    const northSlope = (txNorth - txSouth) / (dyM * (n >= 0 && s >= 0 ? 2 : 1) * Math.max(0.05, cosine[row]))
    curl[point] = eastSlope - northSlope
  }
  return curl
}

/** Convert wind to surface stress and project its year onto mean, cosine and sine components. */
export function oceanForcing(input: OceanSurfaceInput) {
  const points = input.landFraction.length
  const monthlyStress = { east: new Float64Array(12 * points), north: new Float64Array(12 * points) }
  const modes = Array.from({ length: 3 }, () => ({ east: new Float64Array(points), north: new Float64Array(points) }))
  const seaTemperature = input.monthlySeaLevelC.map(value => Math.max(-1.8, value))
  const meanTemperatureC = new Float64Array(points)
  for (let month = 0; month < 12; month++) {
    const phase = Math.PI * (month + 0.5) / 6
    const weights = [1 / 12, Math.cos(phase) / 6, Math.sin(phase) / 6]
    for (let point = 0; point < points; point++) {
      const index = month * points + point
      const speed = Math.hypot(input.eastMs[index], input.northMs[index], 4.26)
      const multiplier = 1.2 * 0.0013 * speed
      const east = input.eastMs[index] * multiplier
      const north = input.northMs[index] * multiplier
      monthlyStress.east[index] = east
      monthlyStress.north[index] = north
      for (let mode = 0; mode < weights.length; mode++) {
        modes[mode].east[point] += east * weights[mode]
        modes[mode].north[point] += north * weights[mode]
      }
      meanTemperatureC[point] += seaTemperature[index] / 12
    }
  }
  return { modes, monthlyStress, seaTemperature, meanTemperatureC }
}

/** Integrate the drag-balanced transport of complete open latitude circles into coast boundary values. */
function channelBoundary(grid: OceanGeometry, stress: Float64Array) {
  const { columns, rows, openRow, dyM } = grid
  const boundary = new Float64Array(rows)
  const channels: { southRow: number; northRow: number; transportM3S: number }[] = []
  let integral = 0
  for (let row = rows - 1; row >= 0; row--) {
    if (openRow[row]) {
      let sum = 0
      for (let i = row * columns; i < (row + 1) * columns; i++) sum += stress[i]
      const transport = sum * dyM / (columns * oceanDensityKgM3 * 7.3e-7)
      integral -= transport
      const previous = channels[channels.length - 1]
      if (previous && previous.northRow === row + 1) {
        previous.northRow = row
        previous.transportM3S += transport
      } else {
        channels.push({ southRow: row, northRow: row, transportM3S: transport })
      }
    }
    boundary[row] = integral
  }
  return { boundary, channels }
}

/** Solve Stommel's wind-driven streamfunction relative to its prescribed coastal boundary values. */
export function solveOceanGyres(grid: OceanGeometry, stress: VectorField) {
  const { rows, columns, points, water, openRow, cosine, stepRad, dxM, dyM, planet } = grid
  const curl = oceanStressCurl(grid, stress)
  const { boundary, channels } = channelBoundary(grid, stress.east)
  const northDiffusivity = 3e-7
  const eastDiffusivity = 6e-6
  const { north, south } = meridionalTransport(rows, northDiffusivity)
  const reaction = new Float64Array(points)
  const forcing = new Float64Array(points)
  const zero = new Float64Array(points)
  const betaVelocity = new Float64Array(points)
  const pinning = 1000 * eastDiffusivity / stepRad ** 2
  for (let row = 0; row < rows; row++) {
    const base = boundary[row]
    const correction = north[row] * (base - boundary[Math.max(0, row - 1)])
      + south[row] * (base - boundary[Math.min(rows - 1, row + 1)])
    for (let point = row * columns; point < (row + 1) * columns; point++) {
      betaVelocity[point] = -2 * planet.rotationRadPerS * planet.radiusM * cosine[row]
      if (water[point] && !openRow[row]) {
        forcing[point] = -(planet.radiusM ** 2) * curl[point] / oceanDensityKgM3 - correction
      } else {
        reaction[point] = pinning
      }
    }
  }
  solveSphericalHeat({ real: forcing, imag: zero }, rows, columns, zero, reaction,
    northDiffusivity, eastDiffusivity, 0, {
      relativeTolerance: 1e-6, advection: { eastMs: betaVelocity, northMs: zero,
        velocityScale: 1, radiusM: planet.radiusM },
    })
  const psiM3S = forcing.map((value, point) => value + boundary[Math.floor(point / columns)])
  const east = new Float64Array(points)
  const meridional = new Float64Array(points)
  for (let point = 0; point < points; point++) {
    if (!water[point]) continue
    const [e, w, n, s] = oceanNeighbours(grid, point)
    east[point] = (psiM3S[s >= 0 ? s : point] - psiM3S[n >= 0 ? n : point])
      / (dyM * (n >= 0 && s >= 0 ? 2 : 1))
    meridional[point] = (psiM3S[e] - psiM3S[w]) / (2 * dxM[Math.floor(point / columns)])
  }
  return { psiM3S, east, north: meridional, curl, channels }
}
