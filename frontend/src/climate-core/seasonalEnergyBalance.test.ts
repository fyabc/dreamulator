import { describe, expect, it } from 'vitest'
import { seasonalTemperatureAt, solveSeasonalEnergyBalance } from './seasonalEnergyBalance'

const orbitalPeriodS = 31_556_952
const longwaveSlopeWm2K = 2

describe('zonal seasonal energy balance', () => {
  it('reproduces the analytic amplitude and lag at both seasonal frequencies', () => {
    const heatCapacityJm2K = Float64Array.of(8e6)
    const netForcingWm2 = Float64Array.from({ length: 12 }, (_, month) => {
      const phase = 2 * Math.PI * month / 12
      return 30 + 20 * Math.cos(phase) + 11 * Math.sin(2 * phase)
    })
    const cycle = solveSeasonalEnergyBalance({
      netForcingWm2, heatCapacityJm2K, orbitalPeriodS, longwaveSlopeWm2K, diffusivityWm2K: 0,
    })
    const storage = 2 * Math.PI * heatCapacityJm2K[0] / orbitalPeriodS
    expect(cycle.meanC[0]).toBeCloseTo(15, 10)
    for (const fraction of [0, 0.21, 0.5, 0.99, 1]) {
      const phase = 2 * Math.PI * fraction
      const expected = 15
        + 20 / Math.hypot(2, storage) * Math.cos(phase - Math.atan2(storage, 2))
        + 11 / Math.hypot(2, 2 * storage) * Math.sin(2 * phase - Math.atan2(2 * storage, 2))
      expect(seasonalTemperatureAt(cycle, fraction)[0]).toBeCloseTo(expected, 10)
    }
  })

  it('closes the area-weighted heat budget with transport and varying heat capacity', () => {
    const rows = 180
    const fractions = Float64Array.from({ length: rows }, (_, row) => {
      return (Math.cos(Math.PI * row / rows) - Math.cos(Math.PI * (row + 1) / rows)) / 2
    })
    const heatCapacityJm2K = Float64Array.from({ length: rows }, (_, row) => 1e7 + row * 8e5)
    const netForcingWm2 = Float64Array.from({ length: 12 * rows }, (_, index) => {
      const phase = Math.floor(index / rows) * 2 * Math.PI / 12
      const latitude = Math.PI / 2 - (index % rows + 0.5) * Math.PI / rows
      return 30 + 25 * Math.cos(phase) * Math.sin(latitude) + 7 * Math.cos(2 * phase)
    })
    const cycle = solveSeasonalEnergyBalance({
      netForcingWm2, heatCapacityJm2K, orbitalPeriodS, longwaveSlopeWm2K, diffusivityWm2K: 0.65,
    })
    for (let month = 0; month < 12; month++) {
      const phase = 2 * Math.PI * month / 12
      const field = seasonalTemperatureAt(cycle, month / 12)
      const residual = fractions.reduce((total, area, row) => {
        const storage = heatCapacityJm2K[row] * 2 * Math.PI / orbitalPeriodS
        const annual = -cycle.annual.cosineC[row] * Math.sin(phase) + cycle.annual.sineC[row] * Math.cos(phase)
        const semiannual = -cycle.semiannual.cosineC[row] * Math.sin(2 * phase)
          + cycle.semiannual.sineC[row] * Math.cos(2 * phase)
        return total + area * (storage * (annual + 2 * semiannual)
          + longwaveSlopeWm2K * field[row] - netForcingWm2[month * rows + row])
      }, 0)
      expect(Math.abs(residual)).toBeLessThan(1e-9)
    }
  })
})

describe('two-dimensional seasonal energy balance', () => {
  it('measures the retained heat residual separately from unresolved seasonal forcing', () => {
    const columns = 8
    const points = 4 * columns
    const netForcingWm2 = Float64Array.from({ length: 12 * points }, (_, index) => {
      const phase = Math.floor(index / points) * 2 * Math.PI / 12
      return 25 + 3 * Math.sin(phase) + 11 * Math.cos(3 * phase)
    })
    const { heatLedger } = solveSeasonalEnergyBalance({
      netForcingWm2, heatCapacityJm2K: new Float64Array(points).fill(1e7), orbitalPeriodS,
      longwaveSlopeWm2K, diffusivityWm2K: .65, longitude: { columns, diffusivityWm2K: .3 },
      measureHeatLedger: true,
    })
    expect(heatLedger!.maxGlobalResidualWm2).toBeLessThan(1e-5)
    expect(heatLedger!.maxLocalResidualWm2).toBeLessThan(1e-5)
    expect(heatLedger!.maxGlobalOmittedForcingWm2).toBeCloseTo(11, 9)
    expect(heatLedger!.omittedForcingRmsWm2).toBeCloseTo(11 / Math.sqrt(2), 9)
    expect(heatLedger!.globalMeanHorizontalHeatSinkWm2).toBeCloseTo(0, 9)
  })

  it('keeps the global advection sink separate from a converged linear residual', () => {
    const columns = 12
    const points = 6 * columns
    const longitude = (i: number) => 2 * Math.PI * (i % columns) / columns
    const forcing = Float64Array.from({ length: 12 * points }, (_, i) => 20 + 15 * Math.cos(longitude(i)))
    const { heatLedger } = solveSeasonalEnergyBalance({
      netForcingWm2: forcing, heatCapacityJm2K: new Float64Array(points).fill(1e7),
      orbitalPeriodS, longwaveSlopeWm2K, diffusivityWm2K: .65,
      longitude: { columns, diffusivityWm2K: .3 }, measureHeatLedger: true,
      advection: { eastMs: Float64Array.from({ length: points }, (_, i) => 2 * Math.sin(longitude(i))),
        northMs: new Float64Array(points), velocityScale: 1e6 },
    })
    expect(heatLedger!.maxGlobalResidualWm2).toBeLessThan(1e-5)
    expect(Math.abs(heatLedger!.globalMeanHorizontalHeatSinkWm2)).toBeGreaterThan(.1)
  })

  it('balances annual energy across irregular heat stores on the full sphere', () => {
    const rows = 12
    const columns = 24
    const points = rows * columns
    const annual = Float64Array.from({ length: points }, (_, point) =>
      30 + 10 * Math.sin(point) + Math.floor(point / columns))
    const forcing = Float64Array.from({ length: 12 * points }, (_, index) =>
      annual[index % points] + (index % points % columns) * Math.cos(Math.PI * Math.floor(index / points) / 6))
    const cycle = solveSeasonalEnergyBalance({
      netForcingWm2: forcing, heatCapacityJm2K: annual.map(value => value * 3e6),
      orbitalPeriodS, longwaveSlopeWm2K, diffusivityWm2K: 0.65,
      longitude: { columns, diffusivityWm2K: 0.3 },
    })
    let meanResidualWm2 = 0
    for (let row = 0; row < rows; row++) {
      const area = (Math.cos(row * Math.PI / rows) - Math.cos((row + 1) * Math.PI / rows)) / (2 * columns)
      for (let point = row * columns; point < (row + 1) * columns; point++) {
        meanResidualWm2 += area * (longwaveSlopeWm2K * cycle.meanC[point] - annual[point])
      }
    }
    expect(Math.abs(meanResidualWm2)).toBeLessThan(2e-6)
  })

  it('matches a discrete longitude wave across the periodic seam', () => {
    const columns = 24
    const spacing = 2 * Math.PI / columns
    const diffusivityWm2K = 0.3
    const netForcingWm2 = Float64Array.from({ length: 12 * columns }, (_, index) =>
      30 + 12 * Math.cos(index % columns * spacing))
    const heatCapacityJm2K = new Float64Array(columns).fill(8e6)
    const cycle = solveSeasonalEnergyBalance({
      netForcingWm2, heatCapacityJm2K, orbitalPeriodS, longwaveSlopeWm2K,
      diffusivityWm2K: 0.65, longitude: { columns, diffusivityWm2K },
    })
    const spatialDamping = 2 * diffusivityWm2K * (1 - Math.cos(spacing)) / spacing ** 2
    for (let column = 0; column < columns; column++) {
      const expected = 15 + 12 * Math.cos(column * spacing) / (longwaveSlopeWm2K + spatialDamping)
      expect(cycle.meanC[column]).toBeCloseTo(expected, 6)
    }
  })

  it('reduces to the latitude solution when each row is longitudinally uniform', () => {
    const rows = 12
    const columns = 24
    const zonalStorage = Float64Array.from({ length: rows }, (_, row) => row % 2 ? 2e8 : 8e6)
    const zonalForcing = Float64Array.from({ length: 12 * rows }, (_, index) => {
      const phase = Math.floor(index / rows) * 2 * Math.PI / 12
      return 30 + 3 * (index % rows) + 10 * Math.cos(phase) + 7 * Math.sin(2 * phase)
    })
    const common = { orbitalPeriodS, longwaveSlopeWm2K, diffusivityWm2K: 0.65 }
    const zonal = solveSeasonalEnergyBalance({
      ...common, netForcingWm2: zonalForcing, heatCapacityJm2K: zonalStorage,
    })
    const spherical = solveSeasonalEnergyBalance({
      ...common, longitude: { columns, diffusivityWm2K: 0.3 },
      netForcingWm2: Float64Array.from({ length: 12 * rows * columns }, (_, index) =>
        zonalForcing[Math.floor(index / columns)]),
      heatCapacityJm2K: Float64Array.from({ length: rows * columns }, (_, index) =>
        zonalStorage[Math.floor(index / columns)]),
    })
    const expected = seasonalTemperatureAt(zonal, 0.31)
    const actual = seasonalTemperatureAt(spherical, 0.31)
    for (let point = 0; point < actual.length; point++) {
      expect(actual[point]).toBeCloseTo(expected[Math.floor(point / columns)], 6)
    }
  })

  it('recovers a travelling temperature wave with varying upwind exchange and seasonal damping', () => {
    const columns = 24
    const longitudeStep = 2 * Math.PI / columns
    const velocityScale = 680_000
    const capacity = 8e6
    const damping = Float64Array.from({ length: columns }, (_, i) => 4 + Math.sin(i * longitudeStep))
    const eastMs = Float64Array.from({ length: columns }, (_, i) => 9 * Math.cos(i * longitudeStep))
    const source = Float64Array.from({ length: 12 * columns }, (_, index) => {
      const column = index % columns
      const phase = 2 * Math.PI * Math.floor(index / columns) / 12
      const angle = phase + column * longitudeStep
      const upstream = angle - Math.sign(eastMs[column]) * longitudeStep
      const storage = -capacity * 2 * Math.PI / orbitalPeriodS * 3 * Math.sin(angle)
      const transport = Math.abs(eastMs[column]) * velocityScale / (6_371_000 * longitudeStep)
      return 10 * longwaveSlopeWm2K + damping[column] * 3 * Math.cos(angle)
        + transport * 3 * (Math.cos(angle) - Math.cos(upstream)) + storage
    })
    const cycle = solveSeasonalEnergyBalance({
      netForcingWm2: source, heatCapacityJm2K: new Float64Array(columns).fill(capacity),
      orbitalPeriodS, longwaveSlopeWm2K, seasonalSlopeWm2K: damping, diffusivityWm2K: 0,
      longitude: { columns, diffusivityWm2K: 0 },
      advection: { eastMs, northMs: new Float64Array(columns), velocityScale },
    })
    const temperature = seasonalTemperatureAt(cycle, 0.3)
    for (let column = 0; column < columns; column++) {
      expect(temperature[column]).toBeCloseTo(10 + 3 * Math.cos(0.6 * Math.PI + column * longitudeStep), 6)
    }
  })
})
