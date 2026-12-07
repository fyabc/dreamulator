import { HELD_SUAREZ_CONFIG } from './heldSuarez'
import { SIGMA_LAYER_COUNT } from './sigmaColumn'
import type { StellarOrbit, StellarSampleClock } from './stellarForcing'

const dayS = 86_400
const fullTurn = 2 * Math.PI
const radiansPerDegree = Math.PI / 180

interface StockSeasonalClock {
  readonly stepS: number
  readonly startStep: number
  readonly stepsPerOrbit: number
  readonly stepsPerSolarDay: number
}

/** Map elapsed time onto the native orbit phase and whole-minute rotation sampling. */
function stockSampleClock({ stepS, startStep, stepsPerOrbit, stepsPerSolarDay }: StockSeasonalClock,
  orbitalPeriodS: number): StellarSampleClock {
  const orbitScale = orbitalPeriodS / (stepsPerOrbit * stepS)
  return (elapsedS, actualStepS) => {
    const elapsedSteps = elapsedS / stepS
    const absoluteStep = startStep + elapsedSteps
    if (actualStepS !== stepS || elapsedSteps < 0 || !Number.isSafeInteger(elapsedSteps) || !Number.isSafeInteger(absoluteStep * stepS)) {
      throw new RangeError('Seasonal sample must use the paired stock time step')
    }
    const localSolarElapsedS = (absoluteStep % stepsPerSolarDay) * stepS
    return {
      orbitalElapsedS: (absoluteStep % stepsPerOrbit) * stepS * orbitScale,
      rotationElapsedS: localSolarElapsedS - localSolarElapsedS % 60,
    }
  }
}

/** Require a plain manifest object before reading its fields. */
function viewRecord(input: unknown): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new TypeError('Expected a seasonal comparison object')
  return input as Record<string, unknown>
}

/** Validate the paired seasonal manifest and construct the model's physical inputs and clock. */
export function readSeasonalComparisonInput(input: unknown, expectedBoundarySha256: string, gravityMPerS2: number) {
  const fields = viewRecord(input)
  if (fields.format !== 'dreamulator-eps-seasonal-comparison-v6') {
    throw new RangeError('Seasonal comparison requires a v6 manifest with effective Rayleigh scattering and open-ocean albedo')
  }
  if (typeof fields.boundarySha256 !== 'string'
    || !/^[a-f0-9]{64}$/.test(fields.boundarySha256) || fields.boundarySha256 !== expectedBoundarySha256) {
    throw new RangeError('Seasonal comparison must identify the exact shared surface boundary')
  }
  /** Read a finite numeric manifest entry within the supplied inclusive bounds. */
  const number = (key: string, minimum: number, maximum = Infinity) => {
    const value = fields[key]
    if (!(typeof value === 'number' && Number.isFinite(value) && value >= minimum && value <= maximum)) {
      throw new RangeError(`Invalid seasonal comparison value: ${key}`)
    }
    return value
  }
  /** Read a strictly positive numeric manifest entry. */
  const positive = (key: string) => number(key, Number.MIN_VALUE)
  const criticalHumidity = fields.criticalRelativeHumidityByLayer
  if (!Array.isArray(criticalHumidity) || criticalHumidity.length !== SIGMA_LAYER_COUNT
    || !Array.from(criticalHumidity).every(value => typeof value === 'number' && value >= 0 && value < 1)) {
    throw new RangeError('Expected criticalRelativeHumidityByLayer for every T21 layer')
  }
  const spinPeriodS = positive('rotationPeriodDays') * dayS
  const orbitalPeriodS = positive('orbitalPeriodDays') * dayS
  if (![spinPeriodS, orbitalPeriodS, fullTurn / spinPeriodS].every(Number.isFinite)) throw new RangeError('Invalid seasonal clock in seconds')
  const clock = viewRecord(fields.stockCalendar)
  /** Read a model calendar value as a safe integer above its minimum. */
  const clockInteger = (key: keyof StockSeasonalClock, min: number) => {
    const value = clock[key]
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) throw new RangeError(`Invalid stock calendar: ${key}`)
    return value
  }
  const stepS = clockInteger('stepS', 1)
  const startStep = clockInteger('startStep', 0)
  const stepsPerSolarDay = clockInteger('stepsPerSolarDay', 1)
  const stepsPerOrbit = clockInteger('stepsPerOrbit', 1)
  if ([startStep, stepsPerSolarDay, stepsPerOrbit].some(value => !Number.isSafeInteger(value * stepS))
    || Math.round(orbitalPeriodS / stepS) !== stepsPerOrbit) {
    throw new RangeError('Invalid stock calendar periods')
  }
  const orbit: StellarOrbit = {
    fluxAtSemimajorAxisWPerM2: positive('stellarFluxWPerM2'), orbitalPeriodS, rotationRadPerS: fullTurn / spinPeriodS,
    eccentricity: number('eccentricity', 0, 1 - Number.EPSILON / 2), obliquityRad: number('obliquityDeg', 0, 180) * radiansPerDegree,
    periapsisSolarLongitudeRad: number('periapsisSolarLongitudeDeg', 0, 360) * radiansPerDegree,
    epochMeanAnomalyRad: number('epochMeanAnomalyDeg', 0, 360) * radiansPerDegree,
    epochPrimeMeridianRightAscensionRad: number('epochPrimeMeridianRightAscensionDeg', 0, 360) * radiansPerDegree,
  }
  const dryConfig = { ...HELD_SUAREZ_CONFIG, gravityMPerS2, rotationRadPerS: orbit.rotationRadPerS,
    referencePressurePa: positive('referencePressurePa'), radiusM: positive('radiusM') }
  const stockCalendar = { stepS, startStep, stepsPerOrbit, stepsPerSolarDay }
  const warmSnowAlbedo = number('warmLandSnowAlbedo', 0, 1)
  const coldSnowAlbedo = number('coldLandSnowAlbedo', warmSnowAlbedo, 1)
  const seaIceAlbedoAt273K = number('seaIceAlbedoAt273K', 0, 1)
  const maximumSeaIceAlbedo = number('maximumSeaIceAlbedo', seaIceAlbedoAt273K, 1)
  const openOceanAlbedo = number('openOceanAlbedo', 0, 1)
  return { dryConfig, orbit, stockCalendar, stockSpectralStepS: spinPeriodS / stepsPerSolarDay,
    sampleSunlight: stockSampleClock(stockCalendar, orbitalPeriodS),
    carbonDioxideMassFraction: number('carbonDioxideMassFraction', 0, 1),
    waterContinuumPerGPerCm2: number('waterContinuumPerGPerCm2', 0),
    convectiveCloudRainfallDayS: positive('convectiveCloudRainfallDayS'),
    criticalRelativeHumidityByLayer: Float64Array.from(criticalHumidity),
    shortwave: { visibleIrradianceFraction: number('shortwaveVisibleFraction', 0, 1),
      visibleSurfaceAlbedo: openOceanAlbedo, nearInfraredSurfaceAlbedo: openOceanAlbedo,
      rayleighSpectralScale: number('shortwaveRayleighSpectralScale', 0) },
    landSnowAlbedo: { warm: warmSnowAlbedo, cold: coldSnowAlbedo },
    seaIceAlbedo: { at273K: seaIceAlbedoAt273K, maximum: maximumSeaIceAlbedo },
    initialSeaTemperatureK: positive('initialSeaTemperatureK'), initialLandTemperatureK: positive('initialLandTemperatureK') }
}
