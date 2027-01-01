// Climate reference: World Orogen by raguilar011095 et al. (47edc28, GPL v3).
// Dreamulator TypeScript implementation, Dec 2026. Adaptations: src/dreamulator/notices/SOURCES.txt.
import {
  oceanDensityKgM3, oceanHeatCapacityJm3K, oceanNeighbours,
  type OceanGeometry, type solveOceanGyres,
} from './orogenOceanDynamics.ts'
import { climateKmPerDegree } from './orogenPlanet.ts'

const deg = Math.PI / 180
const maximumMixedLayerFluxWm2 = 150

/** Close the mixed-layer heat budget through open water, retaining the sea-area weights. */
export function balanceMixedLayerHeat(fluxWm2: Float64Array, waterAreaWeight: Float64Array,
  iceFraction?: Float64Array) {
  let netHeat = 0
  let openArea = 0
  for (let point = 0; point < fluxWm2.length; point++) {
    const area = waterAreaWeight[point]
    netHeat += area * fluxWm2[point]
    openArea += area * (1 - (iceFraction?.[point] ?? 0))
  }
  if (netHeat === 0) return

  const perOpenArea = openArea > 0 ? netHeat / openArea : 0
  const correction = Math.max(-maximumMixedLayerFluxWm2, Math.min(maximumMixedLayerFluxWm2, perOpenArea))
  for (let point = 0; point < fluxWm2.length; point++) {
    if (waterAreaWeight[point] > 0) {
      fluxWm2[point] -= correction * (1 - (iceFraction?.[point] ?? 0))
    }
  }
  if (openArea > 0 && correction === perOpenArea) return

  // An almost frozen ocean cannot take an unbounded open-water correction.
  // Close the remainder by reducing the larger signed part of the diagnosed flux.
  let warming = 0
  let cooling = 0
  for (let point = 0; point < fluxWm2.length; point++) {
    const weighted = waterAreaWeight[point] * fluxWm2[point]
    warming += Math.max(0, weighted)
    cooling -= Math.min(0, weighted)
  }
  const balanced = Math.min(warming, cooling)
  const warmingScale = warming > 0 ? balanced / warming : 0
  const coolingScale = cooling > 0 ? balanced / cooling : 0
  for (let point = 0; point < fluxWm2.length; point++) {
    if (waterAreaWeight[point] > 0) {
      fluxWm2[point] *= fluxWm2[point] > 0 ? warmingScale : coolingScale
    }
  }
}

/** Average the ocean temperature over six degrees on either side of each latitude. */
function oceanLatitudeTemperature(grid: OceanGeometry, temperature: Float64Array) {
  const { rows, columns, water, stepDeg, dyM } = grid
  const raw = new Float64Array(rows)
  let previous = 0
  for (let row = 0; row < rows; row++) {
    let sea = 0
    let sum = 0
    for (let point = row * columns; point < (row + 1) * columns; point++) {
      if (!water[point]) continue
      sea++
      sum += temperature[point]
    }
    if (sea > 0) previous = sum / sea
    raw[row] = previous
  }
  const span = Math.max(1, Math.round(6 / stepDeg))
  const smoothed = raw.map((_, row) => {
    const first = Math.max(0, row - span)
    const last = Math.min(rows - 1, row + span)
    let sum = 0
    for (let nearby = first; nearby <= last; nearby++) sum += raw[nearby]
    return sum / (last - first + 1)
  })
  const gradient = smoothed.map((_, row) => {
    const north = Math.max(0, row - 1)
    const south = Math.min(rows - 1, row + 1)
    return (smoothed[north] - smoothed[south]) / ((south - north) * dyM)
  })
  return { smoothed, gradient }
}

/** Compute the Ekman transport and its horizontal divergence over the sea. */
function ekmanTransport(grid: OceanGeometry, stressEast: Float64Array, stressNorth: Float64Array) {
  const { points, columns, latitude, water, cosine, dxM, dyM, planet } = grid
  const east = new Float64Array(points)
  const north = new Float64Array(points)
  const divergence = new Float64Array(points)
  const minimumF = 2 * planet.rotationRadPerS * Math.sin(5 * deg)
  for (let point = 0; point < points; point++) {
    if (!water[point]) continue
    const lat = latitude[Math.floor(point / columns)]
    const f = 2 * planet.rotationRadPerS * Math.sin(lat * deg)
    const inverse = (f < 0 ? -1 : 1) / (oceanDensityKgM3 * Math.max(Math.abs(f), minimumF))
    east[point] = (1 - Math.exp(-((lat / 5) ** 2))) * stressNorth[point] * inverse
    north[point] = -stressEast[point] * inverse
  }
  for (let point = 0; point < points; point++) {
    if (!water[point]) continue
    const [e, w, n, s] = oceanNeighbours(grid, point)
    const row = Math.floor(point / columns)
    const northFlux = n >= 0 ? north[n] * cosine[row - 1] : 0
    const southFlux = s >= 0 ? north[s] * cosine[row + 1] : 0
    divergence[point] = (east[e] - east[w]) / (2 * dxM[row])
      + (northFlux - southFlux) / (2 * dyM * Math.max(0.05, cosine[row]))
  }
  return { east, north, divergence }
}

/** Find the coastal cell supplying each upwelling zone and weight its continental exposure. */
function coastalUpwellingGrid(grid: OceanGeometry) {
  const { points, rows, columns, water, dyM, dxM } = grid
  const width = Math.max(1, Math.round(300_000 / dyM))
  const coast = new Int32Array(points).fill(-1)
  const queue = new Int32Array(points)
  let tail = 0
  for (let point = 0; point < points; point++) {
    if (water[point] && oceanNeighbours(grid, point).some(next => next >= 0 && !water[next])) {
      coast[point] = point
      queue[tail++] = point
    }
  }
  const coastalCount = tail
  let head = 0
  for (let ring = 1; ring < width && head < tail; ring++) {
    const end = tail
    for (; head < end; head++) {
      const point = queue[head]
      for (const next of oceanNeighbours(grid, point)) {
        if (next >= 0 && water[next] && coast[next] === -1) {
          coast[next] = coast[point]
          queue[tail++] = next
        }
      }
    }
  }
  const horizontalLand = new Float64Array(points)
  for (let row = 0; row < rows; row++) {
    const span = Math.min(Math.floor(columns / 2), Math.max(1, Math.round(300_000 / dxM[row])))
    const offset = row * columns
    let land = 0
    for (let delta = -span; delta <= span; delta++) land += 1 - water[offset + (delta + columns) % columns]
    for (let column = 0; column < columns; column++) {
      horizontalLand[offset + column] = land / (2 * span + 1)
      land += water[offset + (column + columns - span) % columns] - water[offset + (column + span + 1) % columns]
    }
  }
  const exposure = new Float64Array(points)
  for (let index = 0; index < coastalCount; index++) {
    const point = queue[index]
    const row = Math.floor(point / columns)
    const start = Math.max(0, row - width)
    const end = Math.min(rows - 1, row + width)
    let total = 0
    for (let other = start; other <= end; other++) total += horizontalLand[other * columns + point % columns]
    const fraction = Math.min(1, total / ((end - start + 1) * 0.35))
    exposure[point] = fraction ** 2 * (3 - 2 * fraction)
  }
  return { coast, width, exposure, cells: queue.subarray(0, coastalCount) }
}

/** Integrate wind tilt and Ekman pumping from each basin's eastern shore into its thermocline. */
function thermoclineDepth(grid: OceanGeometry, stressEast: Float64Array, divergence: Float64Array) {
  const { points, rows, columns, latitude, cosine, water, dxM, planet } = grid
  const waveguideWeight = latitude.map(value => Math.exp(-((value / 6) ** 2)))
  const equatorialStress = new Float64Array(columns)
  for (let column = 0; column < columns; column++) {
    let sum = 0
    let count = 0
    for (let row = 0; row < rows; row++) {
      const point = row * columns + column
      if (!water[point] || waveguideWeight[row] < 0.05) continue
      sum += stressEast[point] * waveguideWeight[row]
      count += waveguideWeight[row]
    }
    equatorialStress[column] = count > 0 ? sum / count : 0
  }
  const depth = new Float64Array(points).fill(50)
  for (let row = 0; row < rows; row++) {
    const offset = row * columns
    const shore = new Uint8Array(columns)
    const minimumLand = Math.max(1, Math.round(600_000 / dxM[row]))
    for (let column = 0; column < columns; column++) {
      if (water[offset + column] || shore[column]) continue
      let run = 0
      while (run < columns && !water[offset + (column + run) % columns]) run++
      if (run >= minimumLand) {
        for (let i = 0; i < run; i++) shore[(column + i) % columns] = 1
      }
    }
    const shoreStart = shore.indexOf(1)
    const f = 2 * planet.rotationRadPerS * Math.sin(latitude[row] * deg)
    const beta = Math.max(1e-13, 2 * planet.rotationRadPerS * cosine[row] / planet.radiusM)
    const basin: { point: number; tilt: number; pumping: number }[] = []
    let tilt = 0
    let pumping = 0
    const finish = () => {
      if (basin.length === 0) return
      const mean = basin.reduce((sum, cell) => sum + cell.tilt, 0) / basin.length
      for (const cell of basin) {
        const equatorialDepth2 = 100 ** 2 + 2 * (cell.tilt - mean) / (oceanDensityKgM3 * 0.03)
        const basinDepth2 = 50 ** 2 + (shoreStart < 0 ? 0 : 2 * f * f * cell.pumping / (beta * 0.03))
        const mixed = waveguideWeight[row] * equatorialDepth2 + (1 - waveguideWeight[row]) * basinDepth2
        depth[cell.point] = Math.sqrt(Math.max(20 ** 2, Math.min(400 ** 2, mixed)))
      }
      basin.length = 0
      tilt = 0
      pumping = 0
    }
    for (let step = 1; step <= columns; step++) {
      const column = (Math.max(0, shoreStart) + columns - step) % columns
      if (shore[column]) { finish(); continue }
      const point = offset + column
      if (!water[point]) continue
      tilt -= equatorialStress[column] * dxM[row]
      pumping -= divergence[point] * dxM[row]
      basin.push({ point, tilt, pumping })
    }
    finish()
  }
  return depth
}

/** Deposit overturning heat in polar-connected seas with no intervening circumpolar channel. */
function overturningHeating(grid: OceanGeometry, channels: ReturnType<typeof solveOceanGyres>['channels']) {
  const { points, columns, latitude, cosine, water, dyM, stepDeg, planet } = grid
  const stepKm = climateKmPerDegree(planet.radiusM) * stepDeg
  const heat = new Float64Array(points)
  for (const hemisphere of [-1, 1]) {
    if (channels.some(channel => [channel.southRow, channel.northRow].some(row =>
      hemisphere * latitude[row] > 0 && hemisphere * latitude[row] < 75))) continue
    const distance = new Float64Array(points).fill(Infinity)
    const queue: number[] = []
    for (let point = 0; point < points; point++) {
      if (water[point] && hemisphere * latitude[Math.floor(point / columns)] >= 75) {
        distance[point] = 0
        queue.push(point)
      }
    }
    for (let head = 0; head < queue.length; head++) {
      const point = queue[head]
      const row = Math.floor(point / columns)
      const neighbours = oceanNeighbours(grid, point)
      for (let direction = 0; direction < neighbours.length; direction++) {
        const next = neighbours[direction]
        if (next < 0 || !water[next] || hemisphere * latitude[Math.floor(next / columns)] < 40) continue
        const nextDistance = distance[point] + (direction < 2 ? cosine[row] : 1) * stepKm
        if (nextDistance < distance[next]) {
          distance[next] = nextDistance
          queue.push(next)
        }
      }
    }
    const weights = distance.map((value, point) => {
      const factor = Math.max(0, Math.min(1, (hemisphere * latitude[Math.floor(point / columns)] - 40) / 15))
      return factor ** 2 * (3 - 2 * factor) * Math.exp(-value / 2500)
    })
    const area = weights.reduce((sum, value, point) => sum + value * dyM ** 2 * cosine[Math.floor(point / columns)], 0)
    if (area > 0) {
      for (let point = 0; point < points; point++) heat[point] += (0.925e15 / area) * weights[point]
    }
  }
  return heat
}

/** Trace the upstream latitude of the water carried by each mean current. */
export function carriedOceanTemperature(
  grid: OceanGeometry, meanTemperature: Float64Array, east: Float64Array, north: Float64Array,
) {
  const { rows, points, columns, water, cosine, stepDeg, planet } = grid
  const { smoothed } = oceanLatitudeTemperature(grid, meanTemperature)
  const steps = Math.max(1, Math.round(1500 / (climateKmPerDegree(planet.radiusM) * stepDeg)))
  const pointAt = (y: number, x: number) =>
    Math.floor(y) * columns + ((Math.floor(x) % columns + columns) % columns)
  const carried = new Float64Array(points)
  for (let point = 0; point < points; point++) {
    if (!water[point]) continue
    const speed = Math.hypot(east[point], north[point])
    if (speed === 0) continue
    const row = Math.floor(point / columns)
    let y = row + 0.5
    let x = point % columns + 0.5
    for (let step = 0; step < steps; step++) {
      const current = pointAt(y, x)
      const flow = Math.hypot(east[current], north[current])
      if (flow === 0) break
      const previousY = y + north[current] / flow
      const previousX = x - east[current] / (flow * Math.max(0.1, cosine[Math.floor(y)]))
      if (previousY < 0 || previousY >= rows || !water[pointAt(previousY, previousX)]) break
      y = previousY
      x = previousX
    }
    const centre = Math.max(0, Math.min(rows - 1, y - 0.5))
    const lower = Math.floor(centre)
    const source = smoothed[lower] + (centre - lower) * (smoothed[Math.min(rows - 1, lower + 1)] - smoothed[lower])
    carried[point] = (source - smoothed[row]) * Math.tanh(speed / (200 * 0.005))
  }
  return carried
}

/** Precompute the annual ocean geometry for the twelve mixed-layer heat calculations. */
export function prepareOceanHeating(
  grid: OceanGeometry, stressEast: Float64Array, stressNorth: Float64Array,
  channels: ReturnType<typeof solveOceanGyres>['channels'],
) {
  const annualEkman = ekmanTransport(grid, stressEast, stressNorth)
  const depthM = thermoclineDepth(grid, stressEast, annualEkman.divergence)
  const coldBelowC = depthM.map(depth => 6 * Math.exp(-Math.max(0, depth - 50) / 70))
  const overturningWm2 = overturningHeating(grid, channels)
  const coastal = coastalUpwellingGrid(grid)
  return { depthM, coldBelowC, overturningWm2, coastal }
}

/** Add gyre and upwelling heat, then balance the diagnosed heat through open water. */
export function monthlyOceanHeating(
  grid: OceanGeometry, annual: ReturnType<typeof prepareOceanHeating>,
  stressEast: Float64Array, stressNorth: Float64Array, east: Float64Array, north: Float64Array,
  temperature: Float64Array,
  iceFraction?: Float64Array,
) {
  const { points, water, waterAreaWeight, columns, dxM, dyM } = grid
  const flow = ekmanTransport(grid, stressEast, stressNorth)
  const { coastal, coldBelowC, overturningWm2 } = annual
  const coastalFlux = new Float64Array(points)
  for (const point of coastal.cells) {
    const [e, w, n, s] = oceanNeighbours(grid, point)
    let rise = 0
    if (!water[e]) rise += Math.max(0, -flow.east[point]) / dxM[Math.floor(point / columns)]
    if (!water[w]) rise += Math.max(0, flow.east[point]) / dxM[Math.floor(point / columns)]
    if (n >= 0 && !water[n]) rise += Math.max(0, -flow.north[point]) / dyM
    if (s >= 0 && !water[s]) rise += Math.max(0, flow.north[point]) / dyM
    coastalFlux[point] = rise * coastal.exposure[point] / coastal.width
  }
  const { gradient } = oceanLatitudeTemperature(grid, temperature)
  const advection = new Float64Array(points)
  const upwellingWm2 = new Float64Array(points)
  const upwellingMs = new Float64Array(points)
  const fluxWm2 = new Float64Array(points)
  for (let point = 0; point < points; point++) {
    if (!water[point]) continue
    const row = Math.floor(point / columns)
    const [e, w] = oceanNeighbours(grid, point)
    const incoming = east[point] > 0 ? w : e
    const carried = water[incoming] ? Math.abs(east[point]) * (temperature[point] - temperature[incoming]) / dxM[row] : 0
    advection[point] = -oceanHeatCapacityJm3K * (0.073 * carried + 0.03 * north[point] * gradient[row])
    const coast = coastal.coast[point]
    const rise = Math.max(0, flow.divergence[point], coast >= 0 ? coastalFlux[coast] : 0)
    upwellingMs[point] = rise
    const activation = Math.max(0, Math.min(1, (temperature[point] - 2) / 15))
    upwellingWm2[point] = -oceanHeatCapacityJm3K * rise * coldBelowC[point] * activation
    const heat = advection[point] + upwellingWm2[point] + overturningWm2[point]
    fluxWm2[point] = Math.max(-maximumMixedLayerFluxWm2, Math.min(maximumMixedLayerFluxWm2, heat))
  }
  balanceMixedLayerHeat(fluxWm2, waterAreaWeight, iceFraction)
  return { fluxWm2, advection, upwellingWm2, upwellingMs }
}
