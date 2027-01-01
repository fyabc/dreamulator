// Climate reference: World Orogen by raguilar011095 et al. (47edc28, GPL v3).
// Dreamulator TypeScript implementation, Dec 2026. Adaptations: src/dreamulator/notices/SOURCES.txt.
import {
  seasonalTemperatureAt, solveSeasonalEnergyBalance, type SeasonalTemperature,
} from './seasonalEnergyBalance.ts'
import {
  advectNearSurfaceTemperature, prepareTemperatureWind, seasonalWindHeating, type TemperatureWind,
} from './orogenWind.ts'
import {
  dampSeasonalWm2K, prepareTemperatureMoisture, wetLandCoolingC, type TemperatureBelts,
} from './orogenMoisture.ts'
import { applyCoastalTemperature, applyLocalSeasonalTemperature, monthlyOceanIce } from './orogenLocalTemperature.ts'
import { iceAlbedosUnderStellarSpectrum, temperatureAlbedoAnomaly } from './orogenAlbedo.ts'
import { openOceanSpectralAlbedo } from './orogenOceanAlbedo.ts'
import { dailySolarWm2, resolveOrogenPlanet, seasonSolarPosition, type OrogenPlanet } from './orogenPlanet.ts'
import { co2RadiativeForcingWm2 } from './orogenGreenhouse.ts'
import { snowConductanceWm2K, snowInversionC } from './orogenSnowInversion.ts'

/** The temperature stage receives sea-level fractions and the mean height of land in each cell. */
export interface OrogenTemperatureInput {
  columns: number
  landFraction: Float64Array
  meanLandHeightKm: Float64Array
  obliquityDeg: number
  /** CO₂ partial pressure in bar. The planet's reference pressure must include that CO₂. */
  pco2Bar?: number
  /** Direct longwave forcing for diagnostics. When provided, it overrides the CO₂ conversion. */
  greenhouseWm2?: number
  seed?: number
  /** The intercomparison can prescribe a reflectivity anomaly and switch phase-change feedback off. */
  albedoAnomaly?: Float64Array
  /** Optional monthly absorbed shortwave perturbation in W/m² on the same grid. */
  absorbedShortwaveAdjustmentWm2?: Float64Array
  snowIce?: boolean
  initial?: OrogenTemperatureState
  /** Surface heat convergence from the ocean stage, with monthly samples at mid-month. */
  oceanHeat?: { annualWm2?: Float64Array; monthlyWm2?: Float64Array; carriedC?: Float64Array }
  wind?: TemperatureWind
  rainMmPerMonth?: Float64Array
  windBelts?: readonly TemperatureBelts[]
  evaporativeDamping?: boolean
  localLandSeasons?: boolean
  /** Diagnose the shallow perennial-snow inversion for the reported 2 m air temperature. */
  diagnoseSnowInversion?: boolean
  measureSeasonalHeatLedger?: boolean
  planet?: Partial<OrogenPlanet>
}

/** Previous seasonal solution and snow cover used to start another coupling round. */
export interface OrogenTemperatureState {
  cycle: SeasonalTemperature
  snowFraction: Float64Array
  perennialFraction: Float64Array
}

/** Global annual terms from the final frozen-forcing solve, in W/m² unless marked C. */
export interface OrogenAnnualHeatLedger {
  absorbedShortwaveWm2: number
  oceanHeatConvergenceWm2: number
  seasonalWindHeatingWm2: number
  horizontalHeatSinkWm2: number
  outgoingLongwaveBeforeRelaxationWm2: number
  outgoingLongwaveAfterRelaxationWm2: number
  linearResidualWm2: number
  /** Temperature correction relative to the relaxed radiative state, before export interpolates months. */
  monthlyNearSurfaceMinusRadiativeC: number
}

const months = 12
const outgoingInterceptWm2 = 203.3
const outgoingSlopeWm2K = 2.09
const landStorageJm2K = 8.93e6
const oceanStorageJm2K = 1025 * 3990 * 50

/** A bounded transition gives fractional coverage between two thresholds. */
function smoothFraction(value: number): number {
  const fraction = Math.max(0, Math.min(1, value))
  return fraction * fraction * (3 - 2 * fraction)
}

/** Relax a nonlinear update in the mean, cosine and sine components. */
function relaxTemperature(next: SeasonalTemperature, previous: SeasonalTemperature, fraction: number) {
  const fields = (state: SeasonalTemperature) => [state.meanC,
    state.annual.cosineC, state.annual.sineC, state.semiannual.cosineC, state.semiannual.sineC]
  const nextFields = fields(next)
  const previousFields = fields(previous)
  for (let index = 0; index < nextFields.length; index++) {
    const current = nextFields[index]
    const old = previousFields[index]
    for (let point = 0; point < current.length; point++) {
      current[point] = old[point] + fraction * (current[point] - old[point])
    }
  }
}

/** Reconstruct sea-level and near-surface temperatures with prescribed ocean heat and snow feedback. */
export function solveOrogenTemperature(input: OrogenTemperatureInput) {
  const { columns, landFraction, meanLandHeightKm, initial, oceanHeat, wind,
    rainMmPerMonth, windBelts, absorbedShortwaveAdjustmentWm2 } = input
  const points = landFraction.length
  const rows = points / columns
  const iceEnabled = input.snowIce ?? true
  if (!Number.isInteger(columns) || columns < 3 || !Number.isInteger(rows) || rows < 1
      || meanLandHeightKm.length !== points || (input.albedoAnomaly && input.albedoAnomaly.length !== points)
      || (absorbedShortwaveAdjustmentWm2 && (absorbedShortwaveAdjustmentWm2.length !== months * points
        || absorbedShortwaveAdjustmentWm2.some(value => !Number.isFinite(value))))
      || (oceanHeat?.annualWm2 && oceanHeat.annualWm2.length !== points)
      || (oceanHeat?.monthlyWm2 && oceanHeat.monthlyWm2.length !== months * points)
      || (oceanHeat?.carriedC && oceanHeat.carriedC.length !== points)
      || (wind && [wind.eastMs, wind.northMs].some(field =>
        field.length !== months * points || field.some(value => !Number.isFinite(value))))
      || (rainMmPerMonth && (rainMmPerMonth.length !== months * points
        || rainMmPerMonth.some(value => !Number.isFinite(value) || value < 0)))
      || (windBelts && (windBelts.length !== months || windBelts.some(belt =>
        ![belt.itczDeg, belt.northHighDeg, belt.southHighDeg].every(Number.isFinite))))
      || !Number.isFinite(input.obliquityDeg) || !Number.isFinite(input.greenhouseWm2 ?? 0)
      || !Number.isSafeInteger(input.seed ?? 1)
      || landFraction.some(value => !(value >= 0 && value <= 1))) {
    throw new RangeError('Invalid Orogen temperature-stage input')
  }
  if (initial && (initial.snowFraction.length !== points || initial.perennialFraction.length !== points)) {
    throw new RangeError('The prior temperature state must use the same grid')
  }

  const obliquity = input.obliquityDeg * Math.PI / 180
  const planet = resolveOrogenPlanet(input.planet)
  const { seasonalSnow: seasonalSnowAlbedo, denseIce: denseIceAlbedo } = iceAlbedosUnderStellarSpectrum(planet.stellarTemperatureK)
  const greenhouseForcingWm2 = input.greenhouseWm2 ?? (input.pco2Bar === undefined
    ? 0 : co2RadiativeForcingWm2(input.pco2Bar, planet.meanSeaLevelPressureHpa))
  const albedoAnomaly = input.albedoAnomaly ?? temperatureAlbedoAnomaly(rows, columns, input.seed ?? 1, planet.radiusM)
  const outgoing = outgoingInterceptWm2 - greenhouseForcingWm2
  const latitude = Float64Array.from({ length: rows }, (_, row) => Math.PI / 2 - (row + 0.5) * Math.PI / rows)
  const moisture = prepareTemperatureMoisture(latitude, columns, landFraction, rainMmPerMonth, windBelts)
  const baseAlbedo = latitude.map(phi => 0.30 + 0.15 * (1.5 * Math.sin(phi) ** 2 - 0.5))
  const sunByLatitude = (month: number) => {
    const solar = seasonSolarPosition(planet, obliquity, month)
    return latitude.map(phi => dailySolarWm2(phi, solar))
  }
  const sunlight = Array.from({ length: months }, (_, month) => sunByLatitude(month))
  const midmonthSun = Array.from({ length: months }, (_, month) => sunByLatitude(month + 0.5))
  const oceanSpectralAlbedo = openOceanSpectralAlbedo(planet)
  const oceanAlbedoOffsets = Array.from({ length: months }, (_, month) => {
    const { declination } = seasonSolarPosition(planet, obliquity, month)
    return latitude.map(phi => oceanSpectralAlbedo(phi, declination))
  })
  const elevation = meanLandHeightKm.map(value => Number.isFinite(value) ? Math.max(0, value) : 0)
  const initialMean = latitude.map((_, row) => {
    const absorbed = sunlight.reduce((sum, month) => sum + month[row] * (1 - baseAlbedo[row]) / months, 0)
    return Math.max(-40, Math.min(35, (absorbed - outgoing) / outgoingSlopeWm2K))
  })
  let cycle: SeasonalTemperature = initial?.cycle ?? {
    meanC: Float64Array.from({ length: points }, (_, point) => initialMean[Math.floor(point / columns)]),
    annual: { cosineC: new Float64Array(points), sineC: new Float64Array(points) },
    semiannual: { cosineC: new Float64Array(points), sineC: new Float64Array(points) },
  }
  const snowFraction = initial?.snowFraction.slice() ?? new Float64Array(points)
  const perennial = initial?.perennialFraction.slice() ?? new Float64Array(points)
  if (!initial && iceEnabled) {
    for (let point = 0; point < points; point++) {
      if (landFraction[point] > 0 && cycle.meanC[point] < -30) {
        snowFraction[point] = 1
        perennial[point] = 1
      }
    }
  }
  const lapse = new Float64Array(points)
  const heightWithIce = new Float64Array(points)
  const seaIce = new Float64Array(points)
  const iceCover = new Float64Array(points)
  const forcing = new Float64Array(months * points)
  const capacity = new Float64Array(points)
  const seasonalSlope = input.evaporativeDamping === false ? undefined : new Float64Array(points)
  const rounds = initial ? 2 : 4
  const absorbedShortwaveWm2 = input.measureSeasonalHeatLedger ? new Float64Array(points) : undefined
  const areaWeights = (input.measureSeasonalHeatLedger || absorbedShortwaveAdjustmentWm2) && latitude.map(phi => Math.cos(phi))
  const shortwaveAreaWeights = absorbedShortwaveAdjustmentWm2 && areaWeights
  const latitudeWeightSum = areaWeights ? areaWeights.reduce((sum, weight) => sum + weight, 0) : 0
  const weightedMean = areaWeights && ((field: Float64Array) => field.reduce((sum, value, i) =>
    sum + value * areaWeights[Math.floor((i % points) / columns)], 0) / (field.length / rows * latitudeWeightSum))
  let appliedShortwaveAdjustmentSumWm2 = 0
  let finalOceanHeatWeightedSum = 0
  let finalSeasonalWindWeightedSum = 0
  let finalOutgoingBeforeRelaxationWm2 = 0
  const preparedWind = wind ? prepareTemperatureWind(wind, rows, columns, planet.radiusM) : undefined
  const heatWind = wind?.seasonalTransport === false ? undefined : preparedWind
  const frozenFraction = (temperatureC: number) => iceEnabled ? smoothFraction(-temperatureC / 10) : 0
  const updatePerennial = (point: number) => {
    if (iceEnabled && landFraction[point] > 0) {
      const newIce = smoothFraction((snowFraction[point] - 0.8) / 0.2)
      const remaining = perennial[point] * smoothFraction((snowFraction[point] - 0.76) / 0.14)
      perennial[point] = Math.max(newIce, remaining)
    } else {
      perennial[point] = 0
    }
    lapse[point] = 4.84 + (8 - 4.84) * perennial[point]
  }
  for (let round = 0; round < rounds; round++) {
    const meanAbsorbed = round === rounds - 1 ? absorbedShortwaveWm2 : undefined
    seaIce.fill(0)
    iceCover.fill(0)
    for (let point = 0; point < points; point++) {
      updatePerennial(point)
      heightWithIce[point] = Math.max(elevation[point], 1.5 * perennial[point])
    }
    snowFraction.fill(0)
    for (let month = 0; month < months; month++) {
      const temperatures = seasonalTemperatureAt(cycle, month / months)
      const priorMonth = (month + months - 1) % months
      for (let point = 0; point < points; point++) {
        const row = Math.floor(point / columns)
        const land = landFraction[point]
        const temperature = temperatures[point]
        const frozenOcean = frozenFraction(temperature)
        const snow = iceEnabled && land > 0
          ? smoothFraction((lapse[point] * heightWithIce[point] - temperature) / 10) : 0
        const clearAlbedo = baseAlbedo[row] + albedoAnomaly[point]
        const snowAlbedo = seasonalSnowAlbedo + (denseIceAlbedo - seasonalSnowAlbedo) * perennial[point]
        const snowCovered = Math.max(snow, perennial[point])
        const index = month * points + point
        const reflected = clearAlbedo
          + (1 - land) * (1 - frozenOcean) * oceanAlbedoOffsets[month][row]
          + land * snowCovered * (snowAlbedo - clearAlbedo)
          + (1 - land) * frozenOcean * (denseIceAlbedo - clearAlbedo)
          + land * (1 - snowCovered) * (moisture.cloudAlbedo?.[index] ?? 0)
        const marine = oceanHeat?.monthlyWm2
          ? (oceanHeat.monthlyWm2[priorMonth * points + point] + oceanHeat.monthlyWm2[month * points + point]) / 2
          : oceanHeat?.annualWm2?.[point] ?? 0
        const windHeat = heatWind ? seasonalWindHeating(point, index, temperatures, columns, heatWind) : 0
        const incident = sunlight[month][row]
        let absorbedShortwave = incident * (1 - reflected)
        if (absorbedShortwaveAdjustmentWm2 && shortwaveAreaWeights) {
          const baseline = absorbedShortwave
          absorbedShortwave = Math.max(0, Math.min(incident, absorbedShortwave + absorbedShortwaveAdjustmentWm2[index]))
          if (round === rounds - 1) appliedShortwaveAdjustmentSumWm2 += shortwaveAreaWeights[row] * (absorbedShortwave - baseline)
        }
        if (meanAbsorbed && areaWeights) {
          meanAbsorbed[point] += absorbedShortwave / months
          finalOceanHeatWeightedSum += areaWeights[row] * (1 - land) * marine
          finalSeasonalWindWeightedSum += areaWeights[row] * windHeat
        }
        forcing[index] = absorbedShortwave - outgoing + (1 - land) * marine + windHeat
        snowFraction[point] += snow / months
        seaIce[point] += frozenOcean / months
        iceCover[point] += (land * snow + (1 - land) * frozenOcean) / months
      }
    }
    for (let point = 0; point < points; point++) {
      const marineShare = (1 - landFraction[point]) * (1 - seaIce[point])
      capacity[point] = landStorageJm2K * (1 - marineShare) + oceanStorageJm2K * marineShare
      if (seasonalSlope) {
        const wet = marineShare + landFraction[point] * moisture.landWetness[point]
        seasonalSlope[point] = outgoingSlopeWm2K
          + dampSeasonalWm2K(cycle.meanC[point], wet, moisture.tropicalYear[Math.floor(point / columns)])
      }
    }
    const next = solveSeasonalEnergyBalance({
      longitude: { columns, diffusivityWm2K: 0.3 }, orbitalPeriodS: planet.orbitalPeriodS,
      heatCapacityJm2K: capacity, netForcingWm2: forcing, longwaveSlopeWm2K: outgoingSlopeWm2K,
      seasonalSlopeWm2K: seasonalSlope, diffusivityWm2K: 0.65, advection: heatWind?.annual,
      iteration: { initial: cycle, relativeTolerance: round === rounds - 1 ? 1e-4 : 1e-3 },
      measureHeatLedger: input.measureSeasonalHeatLedger && round === rounds - 1,
    })
    if (meanAbsorbed && weightedMean) {
      finalOutgoingBeforeRelaxationWm2 = outgoing + outgoingSlopeWm2K * weightedMean(next.meanC)
    }
    if (initial || round > 0) relaxTemperature(next, cycle, 0.8)
    cycle = next
  }

  // Use the temperature passed through the radiative feedback rounds, before
  // the geographical and near-surface temperature diagnostics are applied.
  const annualEnergy = absorbedShortwaveWm2 && {
    absorbedShortwaveWm2,
    outgoingLongwaveWm2: cycle.meanC.map(value => outgoing + outgoingSlopeWm2K * value),
    seaIceFraction: seaIce.map((value, point) => value * (1 - landFraction[point])),
  }
  if (input.localLandSeasons !== false || oceanHeat?.carriedC) {
    const inland = applyCoastalTemperature(cycle.meanC, landFraction, seaIce, columns,
      preparedWind?.annual, oceanHeat?.carriedC, planet.radiusM)
    if (input.localLandSeasons !== false) {
      applyLocalSeasonalTemperature(cycle, forcing, capacity, seasonalSlope, outgoingSlopeWm2K,
        inland, landFraction, perennial, columns, planet.orbitalPeriodS, planet.radiusM)
    }
  }
  const monthlySeaLevelC = new Float64Array(months * points)
  const monthlyNearSurfaceC = new Float64Array(months * points)
  const monthlyInversionC = new Float64Array(months * points)
  for (let point = 0; point < points; point++) updatePerennial(point)
  const iceDomeHeightKm = perennial.map(fraction => 1.5 * fraction)
  const diagnoseSnowInversion = input.diagnoseSnowInversion === true && wind !== undefined
  const snowConductance = snowConductanceWm2K(planet.rotationRadPerS)
  for (let month = 0; month < months; month++) {
    const seaLevel = seasonalTemperatureAt(cycle, (month + 0.5) / months)
    if (wind && wind.nearSurfaceAdvection !== false) {
      advectNearSurfaceTemperature(seaLevel, landFraction, elevation, lapse,
        midmonthSun[month], frozenFraction, wind, month, columns, planet)
    }
    monthlySeaLevelC.set(seaLevel, month * points)
    for (let point = 0; point < points; point++) {
      const row = Math.floor(point / columns)
      const temperature = seaLevel[point]
      const land = landFraction[point]
      const frozenLand = iceEnabled && land > 0
        ? smoothFraction((lapse[point] * heightWithIce[point] - temperature) / 10) : 0
      const frozen = iceEnabled
        ? land * frozenLand + (1 - land) * smoothFraction(-temperature / 10)
        : 0
      const dark = smoothFraction(1 - midmonthSun[month][row] / Math.max(Number.EPSILON, planet.fluxAtSemimajorAxisWm2 / 8))
      const heightKm = Math.max(elevation[point], iceDomeHeightKm[point])
      const correction = lapse[point] * heightKm
      const index = month * points + point
      const windSquared = wind ? wind.eastMs[index] ** 2 + wind.northMs[index] ** 2 : 0
      const calm = 1 / (1 + windSquared / 4.69 ** 2)
      let inversion = -10 * frozen * dark * calm
      const stableIceShare = land * frozenLand * perennial[point] * dark
      if (diagnoseSnowInversion && stableIceShare > 0) {
        const iceInversion = snowInversionC(temperature - correction, heightKm, correction,
          midmonthSun[month][row] * (1 - denseIceAlbedo), Math.sqrt(windSquared), planet.meanSeaLevelPressureHpa,
          planet.gravityMs2, snowConductance)
        inversion += stableIceShare * (iceInversion + 10 * dark * calm)
      }
      const groundAirC = temperature + inversion - correction
      const wetCooling = rainMmPerMonth ? wetLandCoolingC(groundAirC, rainMmPerMonth[index], land,
        midmonthSun[month][row] * moisture.tropicalMonths[month][row]) : 0
      monthlyNearSurfaceC[index] = groundAirC - wetCooling
      monthlyInversionC[index] = inversion
    }
  }
  const state: OrogenTemperatureState = { cycle, snowFraction, perennialFraction: perennial }
  const linear = cycle.heatLedger
  let annualHeatLedger: OrogenAnnualHeatLedger | undefined
  if (annualEnergy && linear && weightedMean) {
    const outgoingAfterRelaxationWm2 = weightedMean(annualEnergy.outgoingLongwaveWm2)
    annualHeatLedger = {
      absorbedShortwaveWm2: weightedMean(annualEnergy.absorbedShortwaveWm2),
      oceanHeatConvergenceWm2: finalOceanHeatWeightedSum / (months * columns * latitudeWeightSum),
      seasonalWindHeatingWm2: finalSeasonalWindWeightedSum / (months * columns * latitudeWeightSum),
      horizontalHeatSinkWm2: linear.globalMeanHorizontalHeatSinkWm2,
      outgoingLongwaveBeforeRelaxationWm2: finalOutgoingBeforeRelaxationWm2,
      outgoingLongwaveAfterRelaxationWm2: outgoingAfterRelaxationWm2,
      linearResidualWm2: linear.globalMeanResidualWm2,
      monthlyNearSurfaceMinusRadiativeC: weightedMean(monthlyNearSurfaceC)
        - (outgoingAfterRelaxationWm2 - outgoing) / outgoingSlopeWm2K,
    }
  }
  let monthlySeaIceFraction: Float64Array | undefined
  return {
    monthlySeaLevelC, monthlyNearSurfaceC, monthlyInversionC, iceDomeHeightKm, iceCover, state, greenhouseForcingWm2,
    annualEnergy, annualHeatLedger,
    appliedShortwaveAdjustmentMeanWm2: shortwaveAreaWeights
      ? appliedShortwaveAdjustmentSumWm2 / (months * columns * latitudeWeightSum)
      : undefined,
    get monthlySeaIceFraction() {
      return monthlySeaIceFraction ??= iceEnabled
        ? monthlyOceanIce(cycle, landFraction, columns, planet)
        : new Float64Array(months * points)
    },
  }
}
