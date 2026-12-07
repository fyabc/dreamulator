import { describe, expect, it } from 'vitest'
import { createT21DryCore, type DryCoreState } from './dryCore'
import { createT21DryMassTransfers } from './dryMassTransfers'
import { createT21MoistTransport, type MoistTransportState } from './moistTransport'
import { closeColumnMass, hydrostaticColumn, SIGMA_CENTERS, SIGMA_LAYER_COUNT, SIGMA_LAYER_WIDTH } from './sigmaColumn'

const config = {
  radiusM: 6_371_220, gravityMPerS2: 9.80665, rotationRadPerS: 7.292115e-5,
  gasConstantJPerKgK: 287, specificHeatJPerKgK: 1004, referencePressurePa: 100_000, referenceTemperatureK: 288,
}
const core = createT21DryCore(config)
const { grid, analyze, areaMean, laplacian } = core.transform
const coordinates = grid.latitudesRad.flatMap(latitude => grid.longitudesRad.map(longitude => ({ latitude, longitude })))
const eastWestPattern = Float64Array.from(coordinates, ({ latitude, longitude }) => Math.cos(latitude) * Math.cos(longitude))

/** Build a smooth spectral perturbation for dry dynamics and convergence tests. */
function smoothState(): DryCoreState {
  const stream = laplacian(analyze(Float64Array.from(coordinates, ({ latitude }) => -config.radiusM * Math.sin(latitude))))
  const potential = laplacian(analyze(Float64Array.from(coordinates, ({ latitude, longitude }) =>
    config.radiusM * Math.cos(latitude) * Math.sin(longitude),
  )))
  return {
    surfacePressureAnomalyPa: analyze(eastWestPattern.map(value => 100 * value)),
    layers: SIGMA_CENTERS.map(sigma => ({
      vorticity: stream,
      divergence: { real: potential.real.map(value => sigma * value), imaginary: potential.imaginary.map(value => sigma * value) },
      temperatureAnomalyK: analyze(eastWestPattern.map(value => sigma * value)),
    })),
  }
}

type Snapshot = ReturnType<typeof core.readGrid>

/** Measure the Gaussian-area root mean square difference of two grid fields. */
function rmsDifference(first: Float64Array, second: Float64Array) {
  return Math.sqrt(areaMean(first.map((value, point) => (value - second[point]) ** 2)))
}

/** Measure pressure, temperature and wind differences between integrations. */
function differences(first: Snapshot, second: Snapshot) {
  /** Aggregate a selected layer field's error over the sigma column. */
  const aggregate = (select: (layer: Snapshot['layers'][number]) => Float64Array) => Math.sqrt(
    first.layers.reduce((sum, layer, index) => sum + SIGMA_LAYER_WIDTH *
      rmsDifference(select(layer), select(second.layers[index])) ** 2, 0),
  )
  return [rmsDifference(first.surfacePressurePa, second.surfacePressurePa), aggregate(layer => layer.temperatureK),
    aggregate(layer => layer.windMPerS.east), aggregate(layer => layer.windMPerS.north)]
}

describe('T21 dry-core mass transfers for water-vapor transport', () => {
  const { advance } = createT21MoistTransport(grid, config.radiusM)
  const longitudeCount = grid.longitudesRad.length

  /** Integrate vapor storage globally for the coupled mass-conservation checks. */
  function globalVapor(state: MoistTransportState) {
    const column = new Float64Array(grid.points)
    for (let index = 0; index < state.dryAirMassKgPerM2.length; index++) {
      column[index % grid.points] += state.dryAirMassKgPerM2[index] * state.mixingRatioKgPerKg[index]
    }
    return areaMean(column)
  }

  it.each(['explicit', 'semi-implicit'] as const)('matches the %s air-mass budget cell by cell over successive steps', integrator => {
    let dry = smoothState()
    const dryStep = integrator === 'explicit' ? core.stepExplicit : core.stepSemiImplicit
    const dryAirMassKgPerM2 = core.readLayerMassKgPerM2(dry)
    const uniformRatio = 0.01
    let uniform: MoistTransportState = { dryAirMassKgPerM2, mixingRatioKgPerKg: dryAirMassKgPerM2.map(() => uniformRatio) }
    let plume: MoistTransportState = {
      dryAirMassKgPerM2, mixingRatioKgPerKg: dryAirMassKgPerM2.map((_, index) =>
        0.01 + 0.005 * eastWestPattern[index % grid.points] * SIGMA_CENTERS[Math.floor(index / grid.points)],
      ),
    }
    const initialVapor = globalVapor(plume)
    const initialPlume = plume.mixingRatioKgPerKg
    for (let step = 0; step < 3; step++) {
      const previousAir = uniform.dryAirMassKgPerM2
      const { state, transfers } = core.stepWithMassTransfers(dry, 900, integrator)
      expect(state).toEqual(dryStep(dry, 900))
      const expectedAir = core.readLayerMassKgPerM2(state)
      expect(expectedAir.some((mass, index) => Math.abs(mass - previousAir[index]) > 0.01)).toBe(true)
      expect(transfers.downKg.some(mass => mass !== 0)).toBe(true)
      expect(transfers.downKg.subarray((SIGMA_LAYER_COUNT - 1) * grid.points).every(mass => mass === 0)).toBe(true)
      for (let index = grid.points - longitudeCount; index < transfers.southKg.length; index += grid.points) {
        expect(transfers.southKg.subarray(index, index + longitudeCount).every(mass => mass === 0)).toBe(true)
      }
      uniform = advance(uniform, transfers)
      plume = advance(plume, transfers)
      expect(uniform.dryAirMassKgPerM2.every((mass, index) => Math.abs(mass - expectedAir[index]) < 2e-12)).toBe(true)
      expect(uniform.mixingRatioKgPerKg.every(ratio => Math.abs(ratio / uniformRatio - 1) < 3e-15)).toBe(true)
      expect(plume.mixingRatioKgPerKg.every(ratio => ratio >= 0)).toBe(true)
      expect(Math.abs(globalVapor(plume) / initialVapor - 1)).toBeLessThan(3e-14)
      dry = state
    }
    expect(plume.mixingRatioKgPerKg.some((ratio, index) => Math.abs(ratio - initialPlume[index]) > 1e-6)).toBe(true)
  })

  it('does not create air transfers from rest', () => {
    const { transfers } = core.stepWithMassTransfers(core.restState(), 900, 'semi-implicit')
    for (const face of [transfers.eastKg, transfers.southKg, transfers.downKg]) {
      expect(face.every(mass => mass === 0)).toBe(true)
    }
  })

  it('retains zonal circulation across the seam even when layer mass does not change', () => {
    const pressurePa = config.referencePressurePa
    const spinRad = 0.04
    const stream = laplacian(analyze(Float64Array.from(coordinates, ({ latitude }) =>
      -pressurePa * spinRad * config.radiusM ** 2 * Math.sin(latitude),
    )))
    const divergence = core.restState().layers[0].divergence
    const builder = createT21DryMassTransfers(core.transform, config.radiusM, config.gravityMPerS2)
    const transfers = builder.fromIntegratedFlux(SIGMA_CENTERS.map(() => ({ vorticity: stream, divergence })))
    const column = Float64Array.from({ length: grid.points }, () => pressurePa)
    const dryAirMassKgPerM2 = builder.layerMassKgPerM2(column)
    const initial = { dryAirMassKgPerM2, mixingRatioKgPerKg: dryAirMassKgPerM2.map(() => 0) }
    const seam = longitudeCount - 1
    initial.mixingRatioKgPerKg[seam] = 0.01
    const next = advance(initial, transfers)
    expect(transfers.eastKg[seam]).toBeGreaterThan(0)
    expect(next.mixingRatioKgPerKg[0]).toBeCloseTo(0.01 * spinRad * longitudeCount / (2 * Math.PI), 13)
    expect(next.dryAirMassKgPerM2.every((mass, index) => Math.abs(mass - dryAirMassKgPerM2[index]) < 2e-12)).toBe(true)
  })
})

describe('T21 dry atmosphere', () => {
  it('uses virtual temperature in hydrostatic and horizontal pressure forces without warming the state', () => {
    const initial = { ...core.restState(), surfacePressureAnomalyPa: analyze(eastWestPattern.map(value => 1000 * value)) }
    const vapor = Float64Array.from({ length: grid.points * SIGMA_LAYER_COUNT }, (_, index) =>
      0.01 + 0.005 * eastWestPattern[index % grid.points])
    const wet = core.tendency(initial, vapor)
    const dry = core.tendency(initial)
    const { synthesize, gradient, analyzeVector } = core.transform
    const pressure = synthesize(initial.surfacePressureAnomalyPa).map(value => value + config.referencePressurePa)
    const gradPressure = gradient(initial.surfacePressureAnomalyPa)
    const bottom = SIGMA_LAYER_COUNT - 1
    const verticalWeight = 1 - bottom * Math.log1p(1 / bottom)
    const correction = vapor.subarray(bottom * grid.points).map(ratio =>
      config.referenceTemperatureK * (461.5 / config.gasConstantJPerKgK - 1) * ratio / (1 + ratio))
    const force = Object.fromEntries((['east', 'north'] as const).map(component => [component,
      correction.map((delta, point) => -config.gasConstantJPerKgK * delta * gradPressure[component][point] / pressure[point]),
    ])) as { east: Float64Array; north: Float64Array }
    const local = synthesize(analyzeVector(force).divergence)
    const hydrostatic = synthesize(laplacian(analyze(correction.map(delta => -config.gasConstantJPerKgK * verticalWeight * delta))))
    const expected = local.map((rate, point) => rate + hydrostatic[point])
    const dryDivergenceRate = synthesize(dry.layers[bottom].divergence)
    const actual = synthesize(wet.layers[bottom].divergence).map((rate, point) => rate - dryDivergenceRate[point])
    expect(rmsDifference(actual, expected)).toBeLessThan(1e-20)
    expect(rmsDifference(actual, new Float64Array(grid.points))).toBeGreaterThan(1e-13)
    expect(wet.surfacePressureAnomalyPa).toEqual(dry.surfacePressureAnomalyPa)
    expect(wet.layers[bottom].temperatureAnomalyK).toEqual(dry.layers[bottom].temperatureAnomalyK)
  })

  it('uses the moist heat capacity for compression and recovers the original dry trajectory at zero humidity', () => {
    const rest = core.restState()
    const divergence = laplacian(analyze(eastWestPattern.map(value => -0.5e-5 * config.radiusM ** 2 * value)))
    const initial = { ...rest, layers: rest.layers.map(layer => ({ ...layer, divergence })) }
    const zeroVapor = new Float64Array(grid.points * SIGMA_LAYER_COUNT)
    const ratio = 0.025
    const vapor = zeroVapor.map(() => ratio)
    expect(core.stepWithMassTransfers(initial, 900, 'semi-implicit', zeroVapor))
      .toEqual(core.stepWithMassTransfers(initial, 900, 'semi-implicit'))
    expect(() => core.tendency(initial, new Float64Array(1))).toThrow(RangeError)
    expect(() => core.tendency(initial, vapor.map(() => -1))).toThrow(RangeError)
    const dryRate = core.tendency(initial)
    const wetRate = core.tendency(initial, vapor)
    const pressureWorkRatio = (1 + ratio * 461.5 / config.gasConstantJPerKgK) / (1 + ratio * 1870 / config.specificHeatJPerKgK)
    const { synthesize } = core.transform
    const bottom = SIGMA_LAYER_COUNT - 1
    const dryHeating = synthesize(dryRate.layers[bottom].temperatureAnomalyK)
    const wetHeating = synthesize(wetRate.layers[bottom].temperatureAnomalyK)
    expect(rmsDifference(dryHeating, wetHeating)).toBeGreaterThan(1e-7)
    expect(rmsDifference(dryHeating.map(rate => rate * pressureWorkRatio), wetHeating)).toBeLessThan(1e-17)
  })

  it('adds the gradient of a fixed mountain only to horizontal momentum at rest', () => {
    const potentialAmplitudeM2PerS2 = config.gravityMPerS2 * 400
    const terrain = eastWestPattern.map(value => 8000 + potentialAmplitudeM2PerS2 * value)
    const mountain = createT21DryCore(config, { surfaceGeopotentialM2PerS2: terrain })
    const initial = mountain.restState()
    const rate = mountain.tendency(initial)
    expect(rate.surfacePressureAnomalyPa).toEqual(initial.surfacePressureAnomalyPa)
    for (const [layer, before] of rate.layers.map((layer, index) => [layer, initial.layers[index]] as const)) {
      expect(layer.temperatureAnomalyK).toEqual(before.temperatureAnomalyK)
      expect(layer.vorticity).toEqual(before.vorticity)
      const actual = mountain.transform.synthesize(layer.divergence)
      const expected = eastWestPattern.map(value => 2 * potentialAmplitudeM2PerS2 * value / config.radiusM ** 2)
      expect(rmsDifference(actual, expected)).toBeLessThan(1e-21)
    }
    terrain.fill(0)
    expect(mountain.tendency(initial)).toEqual(rate)
  })

  it('balances topographic pressure work against the tendency of surface potential energy', () => {
    const state = smoothState()
    const surfaceGeopotentialM2PerS2 = Float64Array.from(coordinates, ({ latitude, longitude }) =>
      15_000 * Math.cos(latitude) * (Math.cos(longitude) + Math.sin(longitude)))
    const mountain = createT21DryCore(config, { surfaceGeopotentialM2PerS2 })
    const { surfacePressurePa } = mountain.readGrid(state)
    const pressureRate = mountain.transform.synthesize(mountain.tendency(state).surfacePressureAnomalyPa)
    const expectedWork = areaMean(pressureRate.map((pressure, point) => pressure * surfaceGeopotentialM2PerS2[point] / config.gravityMPerS2))
    expect(Math.abs(expectedWork)).toBeGreaterThan(0.1)
    expect(Math.abs(mountain.energyRates(state).remainderWPerM2)).toBeLessThan(1e-8)
    const expectedEnergy = areaMean(surfacePressurePa.map((pressure, point) => pressure * surfaceGeopotentialM2PerS2[point] / config.gravityMPerS2))
    expect(mountain.budgets(state).surfaceGeopotentialEnergyJPerM2).toBeCloseTo(expectedEnergy, 6)
    const next = mountain.stepWithMassTransfers(state, 450, 'semi-implicit').state
    expect(next).toEqual(mountain.stepSemiImplicit(state, 450))
    expect(mountain.budgets(next).massKg / mountain.budgets(state).massKg).toBeCloseTo(1, 13)
  })

  it('does not accelerate the flow on uniform ground at a nonzero geopotential datum', () => {
    const datum = 12_000
    const flat = createT21DryCore(config, { surfaceGeopotentialM2PerS2: new Float64Array(grid.points).fill(datum) })
    const state = smoothState()
    expect(flat.tendency(state)).toEqual(core.tendency(state))
    expect(flat.energyRates(state)).toEqual(core.energyRates(state))
    const energy = flat.budgets(state)
    expect(energy.surfaceGeopotentialEnergyJPerM2 / datum).toBeCloseTo(config.referencePressurePa / config.gravityMPerS2, 10)
    expect(() => createT21DryCore(config, { surfaceGeopotentialM2PerS2: new Float64Array([0]) })).toThrow(/Gaussian grid/)
  })

  it('integrates the exact isothermal layer mean, including the finite top-layer mean', () => {
    const temperature = new Float64Array(SIGMA_LAYER_COUNT).fill(config.referenceTemperatureK)
    const potential = new Float64Array(SIGMA_LAYER_COUNT)
    hydrostaticColumn(temperature, config.gasConstantJPerKgK, potential)
    /** Evaluate the analytic pressure-coordinate integral used in the hydrostatic check. */
    const primitive = (sigma: number) => sigma === 0 ? 0 : sigma * (1 - Math.log(sigma))
    for (let layer = 0; layer < SIGMA_LAYER_COUNT; layer++) {
      const exact = config.gasConstantJPerKgK * config.referenceTemperatureK *
        (primitive((layer + 1) * SIGMA_LAYER_WIDTH) - primitive(layer * SIGMA_LAYER_WIDTH)) / SIGMA_LAYER_WIDTH
      expect(Math.abs(potential[layer] - exact)).toBeLessThan(1e-9)
    }
  })

  it('closes each layer and the entire column with exchange inside but not through its boundaries', () => {
    const divergence = Float64Array.from(SIGMA_CENTERS, sigma => 2 * sigma - 0.6)
    const flux = new Float64Array(SIGMA_LAYER_COUNT + 1)
    const pressureRate = closeColumnMass(divergence, flux)
    expect(pressureRate).toBeCloseTo(-0.4, 14)
    expect(flux[0]).toBe(0)
    expect(flux[SIGMA_LAYER_COUNT]).toBe(0)
    expect(flux[5]).toBeCloseTo(0.25, 14)
    for (let layer = 0; layer < SIGMA_LAYER_COUNT; layer++) {
      expect(Math.abs(SIGMA_LAYER_WIDTH * (pressureRate + divergence[layer]) + flux[layer + 1] - flux[layer]))
        .toBeLessThan(1e-14)
    }
  })

  it('balances hydrostatic work against compression when air crosses each interior face', () => {
    const convergence = laplacian(analyze(eastWestPattern.map(value => 1e-5 * config.radiusM ** 2 * value / 2)))
    const divergence = { real: convergence.real.map(value => -value), imaginary: convergence.imaginary.map(value => -value) }
    const temperatureAnomalyK = analyze(eastWestPattern.map(value => 10 * value))
    const initial = core.restState()
    for (let face = 1; face < SIGMA_LAYER_COUNT; face++) {
      const state: DryCoreState = {
        ...initial,
        layers: initial.layers.map((layer, index) => ({
          ...layer,
          divergence: index === face - 1 ? convergence : index === face ? divergence : layer.divergence,
          temperatureAnomalyK: index === face ? temperatureAnomalyK : layer.temperatureAnomalyK,
        })),
      }
      expect(Math.abs(core.energyRates(state).totalWPerM2), `interface ${face}`).toBeLessThan(1e-9)
    }
  })

  it('leaves an isothermal resting atmosphere unchanged through both integrators', () => {
    const initial = core.restState()
    const resting = core.readGrid(initial)
    expect(resting.layers.map(layer => layer.sigma)).toEqual(SIGMA_CENTERS)
    expect(resting.layers[0].temperatureK[0]).toBe(288)
    expect(resting.surfacePressurePa[0]).toBe(100_000)
    expect(differences(core.readGrid(core.stepExplicit(initial, 900)), resting)).toEqual([0, 0, 0, 0])
    expect(differences(core.readGrid(core.stepSemiImplicit(initial, 900)), resting)).toEqual([0, 0, 0, 0])
  })

  it('accelerates a motionless atmosphere down a pressure gradient with no spurious curl', () => {
    const pressureRatio = 0.001
    const dryState = {
      ...core.restState(), surfacePressureAnomalyPa: analyze(eastWestPattern.map(value =>
        config.referencePressurePa * pressureRatio * value,
      )),
    }
    const rate = core.tendency(dryState)
    const exact = laplacian(analyze(eastWestPattern.map(value =>
      -config.gasConstantJPerKgK * config.referenceTemperatureK * Math.log1p(pressureRatio * value),
    )))
    expect(rate.surfacePressureAnomalyPa.real.every(value => value === 0)).toBe(true)
    for (const layer of rate.layers) {
      for (const component of ['real', 'imaginary'] as const) {
        expect(layer.vorticity[component].every(value => Math.abs(value) < 1e-20)).toBe(true)
        expect(layer.divergence[component].every((value, mode) => Math.abs(value - exact[component][mode]) < 1e-20))
          .toBe(true)
        expect(layer.temperatureAnomalyK[component].every(value => value === 0)).toBe(true)
      }
    }
  })

  it('preserves mass and keeps all layers finite for a day at a 900 s semi-implicit step', () => {
    let state = smoothState()
    const initial = core.budgets(state)
    for (let elapsedS = 900; elapsedS <= 86_400; elapsedS += 900) {
      state = core.stepSemiImplicit(state, 900)
      const budget = core.budgets(state)
      expect(budget.kineticJPerM2).toBeGreaterThan(0)
      expect(Number.isFinite(budget.dryEnergyJPerM2)).toBe(true)
      expect(Math.abs(budget.massKg / initial.massKg - 1)).toBeLessThan(1e-10)
    }
  }, 120_000)

  it('converges at second order toward the explicit small-step trajectory', () => {
    const initial = smoothState()
    const initialEnergy = core.budgets(initial).dryEnergyJPerM2
    const durationS = 3600
    /** Advance a dry initial state for a fixed duration using the supplied operator. */
    function integrate(stepS: number, advance: typeof core.stepExplicit, checkEnergy = false) {
      let state = initial
      for (let elapsedS = stepS; elapsedS <= durationS; elapsedS += stepS) {
        state = advance(state, stepS)
        if (checkEnergy && elapsedS % 225 === 0) {
          expect(Math.abs(core.energyRates(state).totalWPerM2)).toBeLessThan(1e-8)
        }
      }
      return {
        grid: core.readGrid(state), energyDrift: core.budgets(state).dryEnergyJPerM2 - initialEnergy,
      }
    }
    const explicit = integrate(56.25, core.stepExplicit, true)
    expect(Math.abs(explicit.energyDrift)).toBeLessThan(1e-3)
    const semiImplicit = [900, 450, 225].map(stepS => integrate(stepS, core.stepSemiImplicit))
    const errors = semiImplicit.map(current => differences(current.grid, explicit.grid))
    const energyErrors = semiImplicit.map(current => Math.abs(current.energyDrift - explicit.energyDrift))
    expect(energyErrors[0]).toBeGreaterThan(energyErrors[1])
    expect(energyErrors[1]).toBeGreaterThan(energyErrors[2])
    for (let field = 0; field < errors[0].length; field++) {
      expect(errors[0][field] / errors[1][field]).toBeGreaterThan(3.5)
      expect(errors[1][field] / errors[2][field]).toBeGreaterThan(3.5)
      expect(errors[0][field] / errors[1][field]).toBeLessThan(4.5)
      expect(errors[1][field] / errors[2][field]).toBeLessThan(4.5)
    }
  }, 120_000)

  it('repeats the same step after changing step size without modifying input fields', () => {
    const initial = smoothState()
    initial.surfacePressureAnomalyPa.real[0] = 400
    const snapshot = structuredClone(initial)
    const first = core.stepSemiImplicit(initial, 900)
    core.stepSemiImplicit(initial, 450)
    expect(core.stepSemiImplicit(initial, 900)).toEqual(first)
    expect(initial).toEqual(snapshot)
    expect(first.surfacePressureAnomalyPa.real[0]).toBe(400)
  })

  it('rejects invalid time steps and non-positive pressure rather than clipping it', () => {
    expect(() => core.stepExplicit(core.restState(), 0)).toThrow(RangeError)
    expect(() => core.stepSemiImplicit(core.restState(), Infinity)).toThrow(RangeError)
    const invalid = { ...core.restState(), surfacePressureAnomalyPa: analyze(new Float64Array(grid.points).fill(-110_000)) }
    expect(() => core.stepExplicit(invalid, 900)).toThrow('surface pressure')
    expect(() => core.stepSemiImplicit(invalid, 900)).toThrow('surface pressure')
  })
})
