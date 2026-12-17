import { createT21StellarForcing, type StellarOrbit } from '../eps/stellarForcing.ts'
import { LATENT_HEAT_J_PER_KG } from '../eps/moistColumn.ts'
import { createRotationMarineEvaporation, limitMarineThawStep } from './rotationMarineEvaporation.ts'
import { createRotationStableBoundary } from './rotationStableBoundary.ts'
import { createRotationWaterColumn } from './rotationWaterColumn.ts'
import { solveSphericalHeat } from './sphericalHeat.ts'
import { referenceMixedLayerHeatCapacityJm2K } from './seaIcePhysics.ts'
import type { RotationLinearHeat } from './rotationPeriodicHeat.ts'

const turn = 2 * Math.PI
const daySeconds = 86400
const stefanBoltzmann = 5.670374419e-8
const freezingK = 273.15
const landStorage = 8.93e6
const oceanStorage = referenceMixedLayerHeatCapacityJm2K

// Earth global budget (Trenberth et al., 2009). This uses separate effective upward
// and downward emission temperatures tied to one column state. The column is
// not a 2 m air temperature. No coefficients come from the locked test case.
const surfaceEmissionReference = 396
const surfaceReferenceK = (surfaceEmissionReference / stefanBoltzmann) ** 0.25
const airReferenceK = 270
const surfaceWindowFraction = 40 / surfaceEmissionReference
const upwardAirReference = 199
const downwardAirReference = 333

/** Estimate the adjustment time of the reference atmospheric column. */
export function rotationAtmosphereRadiativeTimeS(pressurePa: number, gravityMs2: number) {
  return 1004 * pressurePa / gravityMs2 * airReferenceK / (4 * upwardAirReference)
}
const surfaceSolarReference = 161.2
const airSolarReference = 78.2
const airSolarFraction = airSolarReference / (surfaceSolarReference + airSolarReference)
const exchangeWm2K = (surfaceSolarReference + downwardAirReference - surfaceEmissionReference)
  / (surfaceReferenceK - airReferenceK)

/** Change only the temperature used by the existing land sensible exchange coefficient. */
export function rotationLandSensibleAdjustmentWm2(landFraction: number, bulkAirK: number, surfaceAirPotentialK: number) {
  return landFraction * exchangeWm2K * (bulkAirK - surfaceAirPotentialK)
}

export interface RotationTemperatureInput {
  columns: number
  landFraction: Float64Array
  meanLandHeightKm: Float64Array
  orbit: StellarOrbit
  gravityMs2: number
  surfacePressurePa: number
  experiment?: 'persistent-ocean-cloud' | 'thick-ocean-cloud'
  marineEvaporation?: boolean
  separateLandSensibleHeat?: boolean
  transportedMoisture?: boolean
  symmetricNightLongwave?: boolean
  stableNightBoundary?: boolean
  landHeatCapacityJm2K?: number
}

export interface RotationColumnTemperature {
  surfaceK: Float64Array
  airK: Float64Array
  columnWaterKgM2?: Float64Array
  condensationWm2?: Float64Array
  moistureCorrectionWm2?: Float64Array
  oceanFluxWm2?: Float64Array
}

interface RotationRadiation {
  surfaceHeatingWm2: number
  atmosphericHeatingWm2: number
  outgoingAtTopWm2: number
  downwardAtSurfaceWm2: number
}

interface RotationTransport {
  solve(surfaceK: Float64Array, rhs: Float64Array, damping: Float64Array): void
  summarize(surfaceK: Float64Array, airK: Float64Array): { convergence: Float64Array }
}

export interface RotationThermalForcing {
  surfaceSolarWm2?: Float64Array
  marineRelativeHumidity?: Float64Array
  landEvaporation?(point: number, surfaceK: number): { fluxWm2: number; slopeWm2K: number }
  radiation?(point: number, surfaceK: number, airK: number): RotationRadiation
  transport?: RotationTransport
  oceanResponse?(point: number, netDownwardWm2: number): { skinK: number; slopeKPerWm2: number }
}

export function createRotationTemperatureModel(input: RotationTemperatureInput) {
  const { columns, orbit, landFraction, meanLandHeightKm, gravityMs2, surfacePressurePa } = input
  const landCapacity = input.landHeatCapacityJm2K ?? landStorage
  const points = landFraction.length
  const rows = points / columns
  if (!Number.isInteger(rows) || rows < 4 || columns !== 2 * rows
    || landFraction.some(value => !(value >= 0 && value <= 1))
    || meanLandHeightKm.length !== points || meanLandHeightKm.some(value => !Number.isFinite(value))
    || !Number.isFinite(gravityMs2) || gravityMs2 <= 0 || !Number.isFinite(surfacePressurePa)
    || surfacePressurePa <= 0 || !(landCapacity > 0 && Number.isFinite(landCapacity))) {
    throw new RangeError('Invalid rotation-temperature input')
  }

  const latitudeSines = Array.from({ length: rows }, (_, i) => Math.cos(Math.PI * (i + 0.5) / rows))
  const longitudesRad = Array.from({ length: columns }, (_, i) => turn * (i + 0.5) / columns - Math.PI)
  const area = Float64Array.from({ length: points }, (_, point) => {
    const row = Math.floor(point / columns)
    return (Math.cos(Math.PI * row / rows) - Math.cos(Math.PI * (row + 1) / rows)) / (2 * columns)
  })
  const solar = createT21StellarForcing({ points, latitudeSines, longitudesRad }, orbit)
  const airCapacity = 1004 * surfacePressurePa / gravityMs2
  const marineExchange = input.marineEvaporation
    ? createRotationMarineEvaporation(surfacePressurePa, surfaceReferenceK, exchangeWm2K) : undefined
  const explicitLandExchange = marineExchange && input.separateLandSensibleHeat
    ? createRotationMarineEvaporation(surfacePressurePa, surfaceReferenceK, exchangeWm2K, true) : marineExchange
  if (input.transportedMoisture && !marineExchange) throw new RangeError('Moisture transport needs marine evaporation')
  if (input.stableNightBoundary && (!marineExchange || !input.symmetricNightLongwave)) {
    throw new RangeError('Stable boundary needs the marine and nighttime radiation experiments')
  }
  const stableBoundary = input.stableNightBoundary
    ? createRotationStableBoundary(surfacePressurePa, gravityMs2, surfaceWindowFraction) : undefined
  const surfaceCapacity = landFraction.map(land => land * landCapacity + (1 - land) * oceanStorage)
  // A time-independent heat source can sustain convection over a moist surface.
  // Use the dry reference atmospheric radiative response time as a first estimate
  // of how much of that forcing survives a moving day–night cycle.
  const radiativeTimeS = rotationAtmosphereRadiativeTimeS(surfacePressurePa, gravityMs2)
  const spinProjection = orbit.obliquityRad > Math.PI / 2 ? -orbit.rotationRadPerS : orbit.rotationRadPerS
  const solarFrequency = Math.abs(spinProjection - turn / orbit.orbitalPeriodS)
  const radiativePersistence = 1 / Math.hypot(1, solarFrequency * radiativeTimeS)
  const persistence = input.experiment ? radiativePersistence : 0
  // Two-stream conservative scattering with a transport optical depth (1-g) τ.
  // Use the nonpolar MODIS liquid-cloud mean (Minnis et al., 2023), with the
  // ISCCP optically thick threshold as a sensitivity case.
  const opticalDepth = input.experiment === 'thick-ocean-cloud' ? 23 : 10
  const transportDepth = (1 - 0.85) * opticalDepth
  const cloudAlbedo = transportDepth / (2 + transportDepth)
  const noCapacity = new Float64Array(points)
  const zero = new Float64Array(points)
  // Use the published HEXTOR locked calibration as an order-of-magnitude
  // prior for transport. The atmosphere carries the net horizontal heat flux.
  const diffusivity = 3.1
  const waterColumn = input.transportedMoisture
    ? createRotationWaterColumn(rows, columns, surfacePressurePa, diffusivity / airCapacity, area) : undefined

  const initial = (): RotationColumnTemperature => ({
    surfaceK: new Float64Array(points).fill(surfaceReferenceK),
    airK: new Float64Array(points).fill(airReferenceK),
  })

  function boundaryWeight(downwardBase: number) {
    return Math.min(1, Math.max(0,
      (downwardAirReference - downwardBase) / (downwardAirReference - upwardAirReference)))
  }

  function resolveBoundary(surfaceK: number, columnK: number, downwardBase: number, sensibleWm2K: number) {
    const weight = boundaryWeight(downwardBase)
    return weight > 0 ? stableBoundary?.(surfaceK, columnK,
      downwardBase * (columnK / airReferenceK) ** 4, sensibleWm2K, weight) : undefined
  }

  function solveThermal(absorbed: Float64Array, old: RotationColumnTemperature, seconds?: number,
    initialGuess = old, moistureCorrection?: Float64Array, downwardReference?: Float64Array,
    external?: RotationThermalForcing) {
    const surfaceK = initialGuess.surfaceK.slice()
    const airK = initialGuess.airK.slice()
    const airStorage = seconds === undefined ? 0 : airCapacity / seconds
    const damping = new Float64Array(points)
    const rhs = new Float64Array(points)
    const intercept = new Float64Array(points)
    const response = new Float64Array(points)
    const oceanFluxWm2 = external?.oceanResponse && (initialGuess.oceanFluxWm2?.slice() ?? new Float64Array(points))
    const oceanGroundDiagonal = oceanFluxWm2 && new Float64Array(points)
    const oceanGroundConstant = oceanFluxWm2 && new Float64Array(points)
    const oceanGroundAir = oceanFluxWm2 && new Float64Array(points)
    const nextOceanFlux = oceanFluxWm2 && new Float64Array(points)
    const surfaceSolar = external?.surfaceSolarWm2
    const oceanAt = (point: number, fluxWm2: number) =>
      seconds !== undefined && landFraction[point] < 1 ? external?.oceanResponse?.(point, fluxWm2) : undefined
    if (oceanFluxWm2) {
      for (let i = 0; i < points; i++) {
        if ((oceanAt(i, oceanFluxWm2[i])?.skinK ?? 1) <= 0) oceanFluxWm2[i] = 0
      }
    }
    function radiationCorrection(point: number, ts: number, ta: number, downwardBase: number) {
      const flux = external?.radiation?.(point, ts, ta)
      if (!flux) return undefined
      const es = stefanBoltzmann * ts ** 4
      const down = downwardBase * (ta / airReferenceK) ** 4
      const up = upwardAirReference * (ta / airReferenceK) ** 4
      return {
        surfaceHeatChangeWm2: flux.surfaceHeatingWm2 - (down - es),
        airHeatChangeWm2: flux.atmosphericHeatingWm2 - ((1 - surfaceWindowFraction) * es - down - up),
        outgoingChangeWm2: flux.outgoingAtTopWm2 - (surfaceWindowFraction * es + up),
      }
    }

    const surfaceFlux = external?.landEvaporation ? explicitLandExchange : marineExchange
    const iterationLimit = external?.transport ? 96 : marineExchange ? 72 : 16
    for (let iteration = 0; iteration < iterationLimit; iteration++) {
      for (let point = 0; point < points; point++) {
        const oceanFlux = oceanFluxWm2?.[point] ?? 0
        const ocean = oceanAt(point, oceanFlux)
        const ts = surfaceK[point] = ocean?.skinK ?? surfaceK[point]
        const ta = airK[point]
        const es = stefanBoltzmann * ts ** 4
        const up = upwardAirReference * (ta / airReferenceK) ** 4
        const down = (downwardReference?.[point] ?? downwardAirReference) * (ta / airReferenceK) ** 4
        const esSlope = 4 * es / ts
        const upSlope = 4 * up / ta
        const downSlope = 4 * down / ta
        const surfaceStorage = seconds === undefined ? 0
          : (ocean ? landFraction[point] * landCapacity : surfaceCapacity[point]) / seconds
        const heat = surfaceFlux?.(ts, ta, 1 - landFraction[point], external?.marineRelativeHumidity?.[point])
        const land = external?.landEvaporation?.(point, ts)
        const surfaceExchangeSlope = (heat?.surfaceSlope ?? exchangeWm2K) + (land?.slopeWm2K ?? 0)
        const airExchangeSlope = heat?.airSlope ?? -exchangeWm2K
        const linearExchangeIntercept = heat
          ? heat.upwardWm2 + (land?.fluxWm2 ?? 0) - surfaceExchangeSlope * ts - airExchangeSlope * ta : 0
        const surfaceDiagonal = surfaceStorage + esSlope + surfaceExchangeSlope
        const intoSurface = downSlope - airExchangeSlope
        const intoAir = (1 - surfaceWindowFraction) * esSlope + surfaceExchangeSlope
        const downwardBase = downwardReference?.[point] ?? downwardAirReference
        const sensible = heat?.sensibleWm2K ?? exchangeWm2K
        const boundary = radiationCorrection(point, ts, ta, downwardBase) ?? resolveBoundary(ts, ta, downwardBase, sensible)
        let groundDerivative = 0
        let groundAirDerivative = 0
        let airGroundDerivative = 0
        let airDerivative = 0
        let groundConstant = 0
        let airConstant = 0
        if (boundary) {
          // Re-linearize only this scalar layer around the current two temperatures.
          const incrementK = 0.001
          const warmGround = radiationCorrection(point, ts + incrementK, ta, downwardBase)
            ?? resolveBoundary(ts + incrementK, ta, downwardBase, sensible)!
          const warmColumn = radiationCorrection(point, ts, ta + incrementK, downwardBase)
            ?? resolveBoundary(ts, ta + incrementK, downwardBase, sensible)!
          groundDerivative = (warmGround.surfaceHeatChangeWm2 - boundary.surfaceHeatChangeWm2) / incrementK
          groundAirDerivative = (warmColumn.surfaceHeatChangeWm2 - boundary.surfaceHeatChangeWm2) / incrementK
          airGroundDerivative = (warmGround.airHeatChangeWm2 - boundary.airHeatChangeWm2) / incrementK
          airDerivative = (warmColumn.airHeatChangeWm2 - boundary.airHeatChangeWm2) / incrementK
          groundConstant = boundary.surfaceHeatChangeWm2 - groundDerivative * ts - groundAirDerivative * ta
          airConstant = boundary.airHeatChangeWm2 - airGroundDerivative * ts - airDerivative * ta
        }
        // Eliminate the local surface unknown before solving atmospheric heat convergence.
        intercept[point] = ((surfaceSolar?.[point] ?? (1 - airSolarFraction) * absorbed[point]) + 3 * (es - down)
          + surfaceStorage * old.surfaceK[point] - linearExchangeIntercept + groundConstant)
          / (surfaceDiagonal - groundDerivative)
        response[point] = (intoSurface + groundAirDerivative) / (surfaceDiagonal - groundDerivative)
        const airCoupling = intoAir + airGroundDerivative
        let airSurfaceIntercept = intercept[point]
        let airSurfaceResponse = response[point]
        if (ocean) {
          const slope = ocean.slopeKPerWm2
          const offset = ts - slope * oceanFlux
          const heatDerivative = surfaceDiagonal - groundDerivative
          const liquidFraction = 1 - landFraction[point]
          oceanGroundDiagonal![point] = heatDerivative
          oceanGroundConstant![point] = heatDerivative * intercept[point]
          oceanGroundAir![point] = intoSurface + groundAirDerivative
          const diagonal = heatDerivative * slope + liquidFraction
          intercept[point] = (heatDerivative * (intercept[point] - offset)) / diagonal
          response[point] = (intoSurface + groundAirDerivative) / diagonal
          airSurfaceIntercept = offset + slope * intercept[point]
          airSurfaceResponse = slope * response[point]
        }
        damping[point] = airStorage + upSlope + downSlope - airExchangeSlope - airDerivative
          - airCoupling * airSurfaceResponse
        rhs[point] = (surfaceSolar ? absorbed[point] - surfaceSolar[point] : airSolarFraction * absorbed[point])
          + 3 * (up + down - (1 - surfaceWindowFraction) * es)
          + airStorage * old.airK[point] + airCoupling * airSurfaceIntercept + linearExchangeIntercept
          + (moistureCorrection?.[point] ?? 0) + airConstant
      }
      if (external?.transport) external.transport.solve(surfaceK, rhs, damping)
      else solveSphericalHeat({ real: rhs, imag: zero }, rows, columns, noCapacity, damping,
        diffusivity, diffusivity, 0, { initial: { real: airK, imag: zero } })
      let largest = 0
      for (let point = 0; point < points; point++) {
        let nextSurface = intercept[point] + response[point] * rhs[point]
        if (nextOceanFlux && landFraction[point] < 1) {
          const oceanFraction = 1 - landFraction[point]
          const diagonal = oceanGroundDiagonal![point]
          const target = oceanGroundConstant![point] + oceanGroundAir![point] * rhs[point]
          let lower = -Infinity
          let upper = Infinity
          // The ice response is monotone with a plateau during melting.
          // Solve the linearized surface balance through that plateau with a
          // safeguarded scalar Newton step.
          for (let local = 0; local < 20; local++) {
            const response = oceanAt(point, nextSurface)!
            const residual = diagonal * response.skinK + oceanFraction * nextSurface - target
            if (Math.abs(residual) < 1e-8) break
            if (residual > 0) upper = nextSurface
            else lower = nextSurface
            const proposal = nextSurface - residual / (diagonal * response.slopeKPerWm2 + oceanFraction)
            nextSurface = proposal > lower && proposal < upper ? proposal : (lower + upper) / 2
          }
          if (!Number.isFinite(nextSurface)) throw new Error('Invalid ocean heat-flux update')
          nextOceanFlux[point] = nextSurface
        }
        const ocean = oceanAt(point, nextSurface)
        const fluxErrorK = ocean && oceanFluxWm2 ? .01 * Math.abs(nextSurface - oceanFluxWm2[point]) : 0
        largest = Math.max(largest, Math.abs((ocean?.skinK ?? nextSurface) - surfaceK[point]),
          Math.abs(rhs[point] - airK[point]), fluxErrorK)
      }
      // Keep the humidity linearization local when starting far from equilibrium.
      const step = external?.landEvaporation && largest > .25 ? Math.min(.5, 2 / largest)
        : marineExchange && largest > 15 ? 15 / largest : 1
      for (let point = 0; point < points; point++) {
        const nextSurface = nextOceanFlux && landFraction[point] < 1 ? nextOceanFlux[point]
          : intercept[point] + response[point] * rhs[point]
        if (oceanFluxWm2 && oceanAt(point, nextSurface)) {
          const flux = oceanFluxWm2[point]
          let change = step * (nextSurface - flux)
          let skin = oceanAt(point, flux + change)!.skinK
          while (Math.abs(skin - surfaceK[point]) > 15) {
            change *= .5
            skin = oceanAt(point, flux + change)!.skinK
          }
          oceanFluxWm2[point] = flux + change
          surfaceK[point] = skin
          airK[point] = step === 1 ? rhs[point] : airK[point] + step * (rhs[point] - airK[point])
          continue
        }
        const groundStep = marineExchange && landFraction[point] < 1
          ? Math.min(step, limitMarineThawStep(surfaceK[point], nextSurface)) : step
        surfaceK[point] = groundStep === 1 ? nextSurface
          : surfaceK[point] + groundStep * (nextSurface - surfaceK[point])
        airK[point] = step === 1 ? rhs[point] : airK[point] + step * (rhs[point] - airK[point])
      }
      if (largest < 1e-5) break
      if (iteration === iterationLimit - 1) throw new Error(`Column radiation did not converge (update ${largest})`)
    }

    let residualWm2 = 0
    let surfaceResidualWm2 = 0
    const convergence = external?.transport?.summarize(surfaceK, airK).convergence
    let maxCellResidualWm2 = 0
    const outgoingWm2 = external?.radiation && new Float64Array(points)
    for (let point = 0; point < points; point++) {
      const ts = surfaceK[point]
      const ta = airK[point]
      const exchange = surfaceFlux?.(ts, ta, 1 - landFraction[point], external?.marineRelativeHumidity?.[point])
      const downwardBase = downwardReference?.[point] ?? downwardAirReference
      const boundary = radiationCorrection(point, ts, ta, downwardBase)
        ?? resolveBoundary(ts, ta, downwardBase, exchange?.sensibleWm2K ?? exchangeWm2K)
      const outgoing = surfaceWindowFraction * stefanBoltzmann * surfaceK[point] ** 4
        + upwardAirReference * (airK[point] / airReferenceK) ** 4 + (boundary?.outgoingChangeWm2 ?? 0)
      const ocean = oceanAt(point, oceanFluxWm2?.[point] ?? 0)
      const groundStorage = seconds === undefined ? 0 : ocean
        ? (1 - landFraction[point]) * oceanFluxWm2![point] +
          landFraction[point] * landCapacity * (ts - old.surfaceK[point]) / seconds
        : surfaceCapacity[point] * (ts - old.surfaceK[point]) / seconds
      const storage = groundStorage + (seconds === undefined ? 0 : airCapacity * (ta - old.airK[point]) / seconds)
      residualWm2 += area[point] * (absorbed[point] - outgoing - storage + (moistureCorrection?.[point] ?? 0))
      if (outgoingWm2) outgoingWm2[point] = outgoing
      if (convergence) maxCellResidualWm2 = Math.max(maxCellResidualWm2,
        Math.abs(absorbed[point] - outgoing - storage + (moistureCorrection?.[point] ?? 0) + convergence[point]))
      if (exchange) {
        const groundHeat = (surfaceSolar?.[point] ?? (1 - airSolarFraction) * absorbed[point])
          + downwardBase * (ta / airReferenceK) ** 4
          - stefanBoltzmann * ts ** 4 - exchange.upwardWm2 + (boundary?.surfaceHeatChangeWm2 ?? 0)
          - (external?.landEvaporation?.(point, ts).fluxWm2 ?? 0)
        surfaceResidualWm2 = Math.max(surfaceResidualWm2, Math.abs(groundHeat - groundStorage))
      }
    }
    if (!(Math.abs(residualWm2) < 1e-4)) throw new Error(`Unbalanced radiation: ${residualWm2} W/m²`)
    if (!(surfaceResidualWm2 < 1e-3)) throw new Error(`Unbalanced surface exchange: ${surfaceResidualWm2} W/m²`)
    if (!(maxCellResidualWm2 < 1e-3)) throw new Error(`Unbalanced column heat: ${maxCellResidualWm2} W/m²`)
    return { surfaceK, airK, residualWm2, waterResidualWm2: 0, convergence, outgoingWm2, maxCellResidualWm2,
      oceanFluxWm2 }
  }

  function advance(absorbed: Float64Array, old: RotationColumnTemperature, seconds?: number,
    downwardReference?: Float64Array) {
    if (!waterColumn || !marineExchange) return solveThermal(absorbed, old, seconds, old, undefined, downwardReference)
    const correction = old.moistureCorrectionWm2?.slice() ?? new Float64Array(points)
    const evaporation = new Float64Array(points)
    const nearSurface = new Float64Array(points)
    let temperature: RotationColumnTemperature = old
    let guess = old.columnWaterKgM2
    for (let iteration = 0; iteration < 32; iteration++) {
      const thermal = solveThermal(absorbed, old, seconds, temperature, correction, downwardReference)
      temperature = thermal
      for (let i = 0; i < points; i++) {
        const exchange = marineExchange(thermal.surfaceK[i], thermal.airK[i], 1 - landFraction[i])
        evaporation[i] = exchange.latentWm2
        const downwardBase = downwardReference?.[i] ?? downwardAirReference
        const boundary = resolveBoundary(thermal.surfaceK[i], thermal.airK[i], downwardBase, exchange.sensibleWm2K)
        nearSurface[i] = boundary ? exchange.nearSurfaceK
          + boundaryWeight(downwardBase) * (boundary.boundaryAirK - exchange.nearSurfaceK) : exchange.nearSurfaceK
      }
      const water = waterColumn(evaporation, nearSurface, old.columnWaterKgM2, seconds, guess)
      guess = water.columnWaterKgM2
      const target = water.condensationWm2.map((value, i) => value - evaporation[i])
      let maxDeparture = 0
      let residualWm2 = thermal.residualWm2
      for (let i = 0; i < points; i++) {
        maxDeparture = Math.max(maxDeparture, Math.abs(target[i] - correction[i]))
        const latentStorage = seconds === undefined ? 0 : LATENT_HEAT_J_PER_KG
          * (water.columnWaterKgM2[i] - (old.columnWaterKgM2?.[i] ?? 0)) / seconds
        residualWm2 -= area[i] * (correction[i] + latentStorage)
      }
      if (maxDeparture < 0.05 && Math.abs(residualWm2) < 1e-3) {
        return { ...thermal, ...water, residualWm2, waterResidualWm2: water.residualWm2,
          moistureCorrectionWm2: target }
      }
      for (let i = 0; i < points; i++) correction[i] += 0.55 * (target[i] - correction[i])
    }
    throw new Error('Condensation and column temperature did not converge')
  }

  function sample(orbitalSeconds: number, spinSeconds = orbitalSeconds) {
    const light = solar(orbitalSeconds, spinSeconds)
    const absorbed = light.incomingShortwaveWPerM2.map((value, point) => {
      // The 0.30 reference already includes typical cloud. This represents
      // additional reflective coverage in the persistently lit marine column.
      const extraCloud = persistence * (1 - landFraction[point]) * Math.max(0, light.zenithCosine[point])
      return value * (0.70 - extraCloud * (cloudAlbedo - 0.30))
    })
    const downwardReference = input.symmetricNightLongwave ? light.zenithCosine.map(cosine => {
      // An isothermal grey layer emits equally in both directions. Test that
      // limit in deep, persistent darkness, fading towards the temperate prior
      // at the terminator or when the solar day is short.
      const weight = Math.max(0, -cosine) * radiativePersistence
      return downwardAirReference + weight * (upwardAirReference - downwardAirReference)
    }) : undefined
    return { ...light, absorbed, downwardReference }
  }

  // The column dynamics are solved at reference elevation. Apply the land
  // lapse-rate correction when rendering the coarse geographical field.
  function surfaceC(state: RotationColumnTemperature) {
    return state.surfaceK.map((value, i) => value - freezingK
      - Math.max(0, meanLandHeightKm[i]) * landFraction[i] * 4.84)
  }

  function steady(absorbed: Float64Array) {
    if (absorbed.length !== points || absorbed.some(value => !Number.isFinite(value) || value < 0)) {
      throw new RangeError('Absorbed shortwave must be finite and nonnegative on the temperature grid')
    }
    const downwardReference = input.symmetricNightLongwave ? sample(0).downwardReference : undefined
    const result: ReturnType<typeof advance> & RotationColumnTemperature = advance(absorbed, initial(), undefined, downwardReference)
    const latentHeatWm2 = marineExchange && result.surfaceK.map((temp, i) =>
      marineExchange(temp, result.airK[i], 1 - landFraction[i]).latentWm2)
    return { surfaceC: surfaceC(result), residualWm2: result.residualWm2,
      ...(latentHeatWm2 && { latentHeatWm2 }),
      ...(result.columnWaterKgM2 && { columnWaterKgM2: result.columnWaterKgM2,
        condensationWm2: result.condensationWm2, waterResidualWm2: result.waterResidualWm2 }) }
  }

  function solveForced(absorbed: Float64Array, forcing: RotationThermalForcing, guess?: RotationColumnTemperature,
    latentCorrection?: Float64Array, transient?: { previous: RotationColumnTemperature; seconds: number }) {
    const previous = transient?.previous ?? guess ?? initial()
    const result = solveThermal(absorbed, previous, transient?.seconds, guess ?? previous, latentCorrection, undefined, forcing)
    if (!marineExchange) throw new Error('Forced climate solve requires marine exchange')
    return { ...result, surfaceC: surfaceC(result), latentHeatWm2: result.surfaceK.map((temp, i) =>
      marineExchange(temp, result.airK[i], 1 - landFraction[i], forcing.marineRelativeHumidity?.[i]).latentWm2
        + (forcing.landEvaporation?.(i, temp).fluxWm2 ?? 0)) }
  }

  function surfaceExchange(state: RotationColumnTemperature, humidity?: Float64Array, explicitLandWater = false) {
    const exchange = explicitLandWater ? explicitLandExchange : marineExchange
    if (!exchange) throw new Error('Surface exchange requires marine evaporation')
    return Array.from(state.surfaceK, (skinK, i) => exchange(skinK, state.airK[i], 1 - landFraction[i], humidity?.[i]))
  }

  /** Derive the local two-reservoir response at a reference climate. */
  function linearize(reference: RotationColumnTemperature, radiation: NonNullable<RotationThermalForcing['radiation']>,
    airRedistributionWm2K: Float64Array): RotationLinearHeat {
    const surfaceLossWm2K = new Float64Array(points)
    const airLossWm2K = new Float64Array(points)
    const airToSurfaceWm2K = new Float64Array(points)
    const surfaceToAirWm2K = new Float64Array(points)
    const incrementK = .001
    for (let i = 0; i < points; i++) {
      const ts = reference.surfaceK[i]
      const ta = reference.airK[i]
      const flux = radiation(i, ts, ta)
      const warmerSurface = radiation(i, ts + incrementK, ta)
      const warmerAir = radiation(i, ts, ta + incrementK)
      const exchange = marineExchange?.(ts, ta, 1 - landFraction[i])
      const surfaceSlope = exchange?.surfaceSlope ?? exchangeWm2K
      const airSlope = exchange?.airSlope ?? -exchangeWm2K
      surfaceLossWm2K[i] = (flux.surfaceHeatingWm2 - warmerSurface.surfaceHeatingWm2) / incrementK + surfaceSlope
      airLossWm2K[i] = (flux.atmosphericHeatingWm2 - warmerAir.atmosphericHeatingWm2) / incrementK - airSlope
      airToSurfaceWm2K[i] = (warmerAir.surfaceHeatingWm2 - flux.surfaceHeatingWm2) / incrementK - airSlope
      surfaceToAirWm2K[i] = (warmerSurface.atmosphericHeatingWm2 - flux.atmosphericHeatingWm2) / incrementK + surfaceSlope
    }
    return { area, surfaceCapacityJm2K: surfaceCapacity, airCapacityJm2K: new Float64Array(points).fill(airCapacity),
      surfaceLossWm2K, airLossWm2K, airToSurfaceWm2K, surfaceToAirWm2K, airRedistributionWm2K }
  }

  function periodic(periodDays: number, samples: number, timeAt: (phase: number) => [number, number]) {
    if (!Number.isInteger(samples) || samples < 8 || !Number.isFinite(periodDays) || periodDays <= 0) {
      throw new RangeError('Invalid solar cycle')
    }
    const seconds = periodDays * daySeconds / samples
    const sunlight = Array.from({ length: samples }, (_, phase) => sample(...timeAt((phase + 0.5) / samples)))
    const mean = new Float64Array(points)
    const meanDownwardReference = input.symmetricNightLongwave ? new Float64Array(points) : undefined
    for (const s of sunlight) {
      for (let point = 0; point < points; point++) {
        mean[point] += s.absorbed[point] / samples
        if (meanDownwardReference && s.downwardReference) {
          meanDownwardReference[point] += s.downwardReference[point] / samples
        }
      }
    }
    let state: RotationColumnTemperature = advance(mean, initial(), undefined, meanDownwardReference)
    let maxResidualWm2 = 0
    let maxWaterResidualWm2 = 0
    for (let cycle = 1; cycle <= 40; cycle++) {
      const previous = state
      const fields = []
      for (const s of sunlight) {
        const next = advance(s.absorbed, state, seconds, s.downwardReference)
        state = next
        maxResidualWm2 = Math.max(maxResidualWm2, Math.abs(next.residualWm2))
        maxWaterResidualWm2 = Math.max(maxWaterResidualWm2, Math.abs(next.waterResidualWm2))
        fields.push(surfaceC(state))
      }
      const changeK = state.surfaceK.reduce((max, temp, i) =>
        Math.max(max, Math.abs(temp - previous.surfaceK[i]), Math.abs(state.airK[i] - previous.airK[i])), 0)
      const current: RotationColumnTemperature = state
      const prior: RotationColumnTemperature = previous
      const waterChangeKgM2 = current.columnWaterKgM2?.reduce((max, water, i) =>
        Math.max(max, Math.abs(water - (prior.columnWaterKgM2?.[i] ?? 0))), 0) ?? 0
      if (changeK < 0.02 && waterChangeKgM2 < 0.02) {
        return { surfaceC: fields, cycles: cycle, changeK, maxResidualWm2,
          ...(waterColumn && { maxWaterResidualWm2, waterChangeKgM2 }),
          zenith: sunlight.map(s => s.zenithCosine), insolation: sunlight.map(s => s.incomingShortwaveWPerM2) }
      }
    }
    throw new Error('Solar cycle did not converge')
  }

  return { area, latitudeSines, longitudesRad, sample, steady, periodic, solveForced, linearize, surfaceC, surfaceExchange }
}
