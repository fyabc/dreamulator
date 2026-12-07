import { describe, expect, it } from 'vitest'
import { createT21MoistTransport, type MoistTransportState } from './moistTransport'
import { SIGMA_LAYER_COUNT } from './sigmaColumn'
import { createT21SpectralTransform } from './spectralTransform'

const RADIUS_M = 6_371_220
const AIR_KG_PER_M2 = 1000
const WATER_MIXING_RATIO = 0.004
const BALANCE_TOLERANCE = 1e-12
const transform = createT21SpectralTransform(RADIUS_M)
const { grid } = transform
const { advance } = createT21MoistTransport(grid, RADIUS_M)
const LONGITUDES = grid.longitudesRad.length
const CELLS = grid.points * SIGMA_LAYER_COUNT

/** Convert the row weight to the physical area of one Gaussian-grid cell. */
function cellAreaM2(point: number) {
  return 2 * Math.PI * RADIUS_M ** 2 / LONGITUDES * grid.latitudeWeights[Math.floor(point / LONGITUDES)]
}

/** Construct zero-valued mass-transfer arrays in the three face directions. */
function emptyTransfers() {
  return { eastKg: new Float64Array(CELLS), southKg: new Float64Array(CELLS), downKg: new Float64Array(CELLS) }
}

/** Seed uniform dry-air mass and water mixing ratio over the full grid. */
function uniformState(mixingRatio = WATER_MIXING_RATIO): MoistTransportState {
  return { dryAirMassKgPerM2: new Float64Array(CELLS).fill(AIR_KG_PER_M2), mixingRatioKgPerKg: new Float64Array(CELLS).fill(mixingRatio) }
}

/** Integrate the dry-air and vapor column masses over the grid. */
function globalInventories(state: MoistTransportState) {
  const airColumn = new Float64Array(grid.points)
  const vaporColumn = new Float64Array(grid.points)
  for (let index = 0; index < CELLS; index++) {
    const point = index % grid.points
    const airKgPerM2 = state.dryAirMassKgPerM2[index]
    airColumn[point] += airKgPerM2
    vaporColumn[point] += airKgPerM2 * state.mixingRatioKgPerKg[index]
  }
  return { airKgPerM2: transform.areaMean(airColumn), waterKgPerM2: transform.areaMean(vaporColumn) }
}

/** Verify the global dry and vapor inventories after a transport step. */
function expectConservation(initial: MoistTransportState, next: MoistTransportState) {
  const before = globalInventories(initial)
  const after = globalInventories(next)
  expect(Math.abs(after.airKgPerM2 / before.airKgPerM2 - 1)).toBeLessThan(BALANCE_TOLERANCE)
  expect(Math.abs(after.waterKgPerM2 / before.waterKgPerM2 - 1)).toBeLessThan(BALANCE_TOLERANCE)
}

describe('EPS wet aquaplanet: closed T21 water-vapor transport', () => {
  it.each([-1, 1])('integrates a smooth vertical gradient over the swept donor mass in direction %s', direction => {
    const initial = uniformState()
    const transfers = emptyTransfers()
    const upper = 3 * grid.points
    const lower = upper + grid.points
    const donor = direction > 0 ? upper : lower
    const receiver = direction > 0 ? lower : upper
    const gradient = 0.001
    initial.mixingRatioKgPerKg.set(initial.mixingRatioKgPerKg.map((_, index) => gradient * Math.floor(index / grid.points)))
    const fraction = 0.25
    const movedAirKgPerM2 = fraction * AIR_KG_PER_M2
    transfers.downKg[upper] = direction * movedAirKgPerM2 * cellAreaM2(0)
    const next = createT21MoistTransport(grid, RADIUS_M, 'vertical').advance(initial, transfers)
    const donorRatio = initial.mixingRatioKgPerKg[donor]
    const receiverRatio = initial.mixingRatioKgPerKg[receiver]
    const sweptRatio = donorRatio + direction * gradient * (1 - fraction) / 2
    expect(next.mixingRatioKgPerKg[receiver]).toBeCloseTo((receiverRatio + fraction * sweptRatio) / (1 + fraction), 15)
    expect(next.dryAirMassKgPerM2).toEqual(advance(initial, transfers).dryAirMassKgPerM2)
    expectConservation(initial, next)
  })

  it('keeps local bounds with dry air and competing horizontal and vertical drains', () => {
    const initial = uniformState(0)
    const transfers = emptyTransfers()
    const top = 3 * grid.points
    const center = top + grid.points
    const bottom = center + grid.points
    initial.mixingRatioKgPerKg[center] = WATER_MIXING_RATIO / 2
    initial.mixingRatioKgPerKg[bottom] = WATER_MIXING_RATIO
    const airKg = AIR_KG_PER_M2 * cellAreaM2(0)
    transfers.downKg[top] = -0.4 * airKg
    transfers.downKg[center] = 0.55 * airKg
    transfers.eastKg[center] = 0.049 * airKg
    const next = createT21MoistTransport(grid, RADIUS_M, 'vertical').advanceWithConvergence(initial, transfers)
    const control = createT21MoistTransport(grid, RADIUS_M).advanceWithConvergence(initial, transfers)
    expect(next.state.mixingRatioKgPerKg.every(ratio => ratio >= 0 && ratio <= WATER_MIXING_RATIO)).toBe(true)
    expect(next.state.mixingRatioKgPerKg[bottom]).toBeGreaterThan(control.state.mixingRatioKgPerKg[bottom])
    expect(next.state.dryAirMassKgPerM2).toEqual(control.state.dryAirMassKgPerM2)
    expect(next.horizontalVaporConvergenceKgPerM2).toEqual(control.horizontalVaporConvergenceKgPerM2)
    expectConservation(initial, next.state)
  })

  it('reduces the transport error of a smooth translated profile in the column interior', () => {
    const initial = uniformState()
    const transfers = emptyTransfers()
    const fraction = 0.3
    /** Evaluate the analytic vertical humidity profile at a layer position. */
    const analytic = (layer: number) => 0.001 * Math.exp(0.35 * layer)
    for (let layer = 0; layer < SIGMA_LAYER_COUNT; layer++) {
      const index = layer * grid.points
      initial.mixingRatioKgPerKg[index] = analytic(layer)
      if (layer + 1 < SIGMA_LAYER_COUNT) transfers.downKg[index] = fraction * AIR_KG_PER_M2 * cellAreaM2(0)
    }
    const control = advance(initial, transfers)
    const next = createT21MoistTransport(grid, RADIUS_M, 'vertical').advance(initial, transfers)
    for (let layer = 2; layer < SIGMA_LAYER_COUNT - 2; layer++) {
      const index = layer * grid.points
      const expected = analytic(layer - fraction)
      expect(Math.abs(next.mixingRatioKgPerKg[index] - expected))
        .toBeLessThan(0.1 * Math.abs(control.mixingRatioKgPerKg[index] - expected))
    }
    expectConservation(initial, next)
  })

  it('reports signed horizontal supply per local area without counting vertical redistribution', () => {
    const initial = uniformState()
    const transfers = emptyTransfers()
    const movedAirKg = 0.1 * AIR_KG_PER_M2 * cellAreaM2(0)
    transfers.southKg[0] = movedAirKg
    transfers.downKg[LONGITUDES] = movedAirKg
    const { state, horizontalVaporConvergenceKgPerM2: convergence } = createT21MoistTransport(grid, RADIUS_M)
      .advanceWithConvergence(initial, transfers)
    expect(state).toEqual(advance(initial, transfers))
    const movedWaterKg = movedAirKg * WATER_MIXING_RATIO
    expect(convergence?.[0]).toBeCloseTo(-movedWaterKg / cellAreaM2(0), 13)
    expect(convergence?.[LONGITUDES]).toBeCloseTo(movedWaterKg / cellAreaM2(LONGITUDES), 13)
    expect(convergence?.[grid.points + LONGITUDES]).toBe(0)
    expectConservation(initial, state)
  })

  it('leaves variable layer masses and humidity unchanged when there is no flow', () => {
    const initial = uniformState()
    initial.dryAirMassKgPerM2[0] = 1234.56
    initial.mixingRatioKgPerKg[0] = 0
    expect(advance(initial, emptyTransfers())).toEqual(initial)
  })

  it('preserves uniformly mixed air when different-area columns change mass through horizontal and vertical flow', () => {
    const initial = uniformState()
    const transfers = emptyTransfers()
    const receiverPoint = LONGITUDES
    const movedKg = 0.25 * AIR_KG_PER_M2 * cellAreaM2(0)
    const bottomIndex = (SIGMA_LAYER_COUNT - 1) * grid.points
    transfers.southKg[bottomIndex] = movedKg
    for (let layer = 0; layer < SIGMA_LAYER_COUNT - 1; layer++) {
      const movedDownKg = movedKg * (layer + 1) / SIGMA_LAYER_COUNT
      transfers.downKg[layer * grid.points] = movedDownKg
      transfers.downKg[layer * grid.points + receiverPoint] = -movedDownKg
    }

    const next = advance(initial, transfers)
    for (let layer = 0; layer < SIGMA_LAYER_COUNT; layer++) {
      const donor = layer * grid.points
      expect(next.dryAirMassKgPerM2[donor]).toBeCloseTo(AIR_KG_PER_M2 - movedKg / (SIGMA_LAYER_COUNT * cellAreaM2(0)), 10)
      expect(next.dryAirMassKgPerM2[donor + receiverPoint])
        .toBeCloseTo(AIR_KG_PER_M2 + movedKg / (SIGMA_LAYER_COUNT * cellAreaM2(receiverPoint)), 10)
    }
    expect(next.mixingRatioKgPerKg.every(ratio => Math.abs(ratio / WATER_MIXING_RATIO - 1) < BALANCE_TOLERANCE)).toBe(true)
    expectConservation(initial, next)
    expect(initial.dryAirMassKgPerM2[0]).toBe(AIR_KG_PER_M2)
  })

  it('translates a smooth tracer at the analytic solid-body rotation phase with the expected upwind damping', () => {
    const initial = uniformState()
    const transfers = emptyTransfers()
    /** Evaluate the shifted horizontal tracer anomaly at a Gaussian-grid point. */
    const anomalyAt = (point: number, shift: number) => 0.002 * Math.cos(grid.latitudesRad[Math.floor(point / LONGITUDES)])
      * Math.cos(grid.longitudesRad[point % LONGITUDES] - shift)
    for (let index = 0; index < CELLS; index++) {
      const point = index % grid.points
      initial.mixingRatioKgPerKg[index] += anomalyAt(point, 0)
      transfers.eastKg[index] = 0.5 * AIR_KG_PER_M2 * cellAreaM2(point)
    }
    let next = initial
    const steps = 16
    for (let step = 0; step < steps; step++) next = advance(next, transfers)
    const longitudeStepRad = 2 * Math.PI / LONGITUDES
    const rotationRad = steps * longitudeStepRad / 2
    const amplitude = Math.cos(longitudeStepRad / 2) ** steps
    const squaredError = new Float64Array(grid.points)
    const squaredAnomaly = new Float64Array(grid.points)
    for (let point = 0; point < grid.points; point++) {
      const exactAnomaly = anomalyAt(point, rotationRad)
      const observedAnomaly = next.mixingRatioKgPerKg[point] - WATER_MIXING_RATIO
      expect(observedAnomaly).toBeCloseTo(amplitude * exactAnomaly, 14)
      squaredError[point] = (observedAnomaly - exactAnomaly) ** 2
      squaredAnomaly[point] = exactAnomaly ** 2
    }
    expect(Math.sqrt(transform.areaMean(squaredError) / transform.areaMean(squaredAnomaly))).toBeLessThan(0.02)
    expectConservation(initial, next)
  })

  it('uses the upstream vapor content on signed faces and wraps the longitude seam without making dry cells negative', () => {
    const initial = uniformState(0)
    const transfers = emptyTransfers()
    initial.mixingRatioKgPerKg[0] = WATER_MIXING_RATIO
    transfers.eastKg[LONGITUDES - 1] = -0.5 * AIR_KG_PER_M2 * cellAreaM2(0)
    const next = advance(initial, transfers)
    expect(next.dryAirMassKgPerM2[0]).toBeCloseTo(0.5 * AIR_KG_PER_M2, 10)
    expect(next.mixingRatioKgPerKg[0]).toBeCloseTo(WATER_MIXING_RATIO, 14)
    expect(next.dryAirMassKgPerM2[LONGITUDES - 1]).toBeCloseTo(1.5 * AIR_KG_PER_M2, 10)
    expect(next.mixingRatioKgPerKg[LONGITUDES - 1]).toBeCloseTo(WATER_MIXING_RATIO / 3, 14)
    expect(next.mixingRatioKgPerKg.every(ratio => ratio >= 0)).toBe(true)
    expectConservation(initial, next)
  })

  it.each(['upwind', 'vertical', 'all-faces'] as const)('subcycles a replenished donor without changing the dry fluxes (%s)', reconstruction => {
    const initial = uniformState(0)
    initial.mixingRatioKgPerKg[LONGITUDES - 1] = WATER_MIXING_RATIO
    const airKg = AIR_KG_PER_M2 * cellAreaM2(0)
    const transfers = emptyTransfers()
    transfers.eastKg[LONGITUDES - 1] = 0.9 * airKg
    transfers.eastKg[0] = 0.6 * airKg
    transfers.downKg[0] = 0.6 * airKg
    const half = { eastKg: transfers.eastKg.map(value => value / 2), southKg: transfers.southKg, downKg: transfers.downKg.map(value => value / 2) }
    const { advanceWithConvergence } = createT21MoistTransport(grid, RADIUS_M, reconstruction)
    const actual = advanceWithConvergence(initial, transfers)
    const first = advanceWithConvergence(initial, half)
    const second = advanceWithConvergence(first.state, half)
    expect(actual.state).toEqual(second.state)
    expect(actual.horizontalVaporConvergenceKgPerM2).toEqual(first.horizontalVaporConvergenceKgPerM2?.map((value, cell) =>
      value + (second.horizontalVaporConvergenceKgPerM2?.[cell] ?? NaN)))
    expect(actual.state.dryAirMassKgPerM2[0]).toBeCloseTo(0.7 * AIR_KG_PER_M2, 10)
    expect(actual.state.mixingRatioKgPerKg.every(ratio => ratio >= 0 && ratio <= WATER_MIXING_RATIO)).toBe(true)
    expectConservation(initial, actual.state)
  })

  it.each([-1, 1])('reduces diffusion in uniform zonal translation across the seam (%s)', direction => {
    const initial = uniformState()
    const transfers = emptyTransfers()
    const waveNumber = 3 * 2 * Math.PI / LONGITUDES
    const courant = direction * 0.4
    for (let longitude = 0; longitude < LONGITUDES; longitude++) {
      initial.mixingRatioKgPerKg[longitude] = WATER_MIXING_RATIO * (1 + Math.sin(waveNumber * longitude))
      transfers.eastKg[longitude] = courant * AIR_KG_PER_M2 * cellAreaM2(longitude)
    }
    /** Evaluate the analytically advected sinusoid at a longitude. */
    const expected = (longitude: number) => WATER_MIXING_RATIO * (1 + Math.sin(waveNumber * (longitude - courant)))
    /** Accumulate the squared tracer error over the tested longitude ring. */
    const error = (state: MoistTransportState) => state.mixingRatioKgPerKg.subarray(0, LONGITUDES)
      .reduce((sum, ratio, longitude) => sum + (ratio - expected(longitude)) ** 2, 0)
    const transport = createT21MoistTransport(grid, RADIUS_M, 'all-faces')
    const { state, horizontalVaporConvergenceKgPerM2 } = transport.advanceWithConvergence(initial, transfers)
    expect(error(state)).toBeLessThan(0.25 * error(advance(initial, transfers)))
    expect(state).toEqual(transport.advance(initial, transfers))
    expectConservation(initial, state)
    for (let longitude = 0; longitude < LONGITUDES; longitude++) {
      const change = AIR_KG_PER_M2 * (state.mixingRatioKgPerKg[longitude] - initial.mixingRatioKgPerKg[longitude])
      expect(horizontalVaporConvergenceKgPerM2?.[longitude]).toBeCloseTo(change, 12)
    }
  })

  it('shares one limiter across horizontal and vertical faces without changing dry-air mass', () => {
    const initial = uniformState(0)
    const transfers = emptyTransfers()
    for (let cell = 0; cell < CELLS; cell++) {
      const point = cell % grid.points
      const area = cellAreaM2(point)
      initial.mixingRatioKgPerKg[cell] = WATER_MIXING_RATIO * ((cell * 17) % 13) / 12
      transfers.eastKg[cell] = (cell % 2 ? 0.12 : -0.12) * AIR_KG_PER_M2 * area
      if (point + LONGITUDES < grid.points) {
        transfers.southKg[cell] = (cell % 3 ? -0.09 : 0.09) * AIR_KG_PER_M2 * Math.min(area, cellAreaM2(point + LONGITUDES))
      }
      if (cell + grid.points < CELLS) transfers.downKg[cell] = (cell % 5 ? 0.17 : -0.17) * AIR_KG_PER_M2 * area
    }
    const next = createT21MoistTransport(grid, RADIUS_M, 'all-faces').advance(initial, transfers)
    expect(next.dryAirMassKgPerM2).toEqual(advance(initial, transfers).dryAirMassKgPerM2)
    expectConservation(initial, next)
    let largestOvershoot = 0
    for (const [cell, state] of next.mixingRatioKgPerKg.entries()) {
      const point = cell % grid.points
      const neighbors = [cell, point % LONGITUDES ? cell - 1 : cell + LONGITUDES - 1,
        point % LONGITUDES === LONGITUDES - 1 ? cell - LONGITUDES + 1 : cell + 1]
      if (point >= LONGITUDES) neighbors.push(cell - LONGITUDES)
      if (point + LONGITUDES < grid.points) neighbors.push(cell + LONGITUDES)
      if (cell >= grid.points) neighbors.push(cell - grid.points)
      if (cell + grid.points < CELLS) neighbors.push(cell + grid.points)
      const ratios = neighbors.map(neighbor => initial.mixingRatioKgPerKg[neighbor])
      largestOvershoot = Math.max(largestOvershoot, Math.min(...ratios) - state, state - Math.max(...ratios))
    }
    expect(next.mixingRatioKgPerKg.every(ratio => ratio >= 0)).toBe(true)
    expect(largestOvershoot).toBeLessThan(2e-17)
  })

  it('rejects open boundaries and transfers that imply a nonpositive final air inventory', () => {
    const initial = uniformState()
    const southBoundary = emptyTransfers()
    southBoundary.southKg[grid.points - 1] = 1
    expect(() => advance(initial, southBoundary)).toThrow(/closed boundary/)
    const bottomBoundary = emptyTransfers()
    bottomBoundary.downKg[CELLS - 1] = -1
    expect(() => advance(initial, bottomBoundary)).toThrow(/closed boundary/)
    const excessive = emptyTransfers()
    excessive.eastKg[0] = 0.6 * AIR_KG_PER_M2 * cellAreaM2(0)
    excessive.downKg[0] = excessive.eastKg[0]
    expect(() => advance(initial, excessive)).toThrow(/nonpositive or nonfinite final mass/)
  })
})
