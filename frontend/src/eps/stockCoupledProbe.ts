import type { AsyncDryTransform, DryCoreConfig } from './dryCore'
import { createStockAtmosphereEnergy } from './stockAtmosphereEnergy'
import { createT21RadiativeAquaplanet } from './radiativeAquaplanet'
import { readSeasonalComparisonInput } from './seasonalComparisonInput'
import { SIGMA_LAYER_COUNT } from './sigmaColumn'
import { createT21SpectralTransform } from './spectralTransform'
import { createT21StockAtmosphereStep } from './stockAtmosphereStep'
import { createStockRestAtmosphere } from './stockColdStart'
import { createStockSeaLevelPressure } from './stockSeaLevelPressure'
import { decodeStockCoupledCheckpoint, encodeStockCoupledCheckpoint } from './stockCoupledCheckpoint'
import { stockCoupledStepClock, type StockCoupledClock } from './stockCoupledClock'
import { createStockCoupledStep, type StockGpuSurfaceAdvance } from './stockCoupledStep'
import type { StockGpuColumnBatch } from './stockColumnWebGpu'
import type { StockGpuAtmosphere } from './stockAdiabaticWebGpu'
import type { StockRadiationBatch } from './stockRadiation'
import { createStockSurfaceStep } from './stockSurfaceStep'

interface StockProbeInput {
  readonly comparison: string
  readonly surface: string
}

export type StockCoupledProbeRequest = StockProbeInput & ({ readonly start: 'cold' }
  | { readonly start: 'warm'; readonly checkpoint: string; readonly warmStartSha256: string }
  | { readonly start: 'resume'; readonly checkpoint: string; readonly warmStartSha256?: string })

export type StockCoupledWorkerInput = StockCoupledProbeRequest & {
  readonly longwaveBackend?: 'webgpu' | 'compare'
  readonly radiationBackend?: 'webgpu' | 'compare'
  readonly columnBackend?: 'webgpu' | 'compare'
  readonly adiabaticBackend?: 'webgpu' | 'compare'
  readonly dailyEnergy?: 'window'
  readonly vaporRepairBackend?: 'compare' | 'webgpu'
  readonly oceanIceBackend?: 'compare'
  readonly surfaceBackend?: 'compare' | 'webgpu'
  readonly batchSteps?: number
  readonly run?: { readonly steps: number }
  | { readonly days: number; readonly savedDay: number; readonly savedCheckpoint?: string; readonly adapter?: unknown }
}

type SurfaceConfig = Parameters<typeof createStockSurfaceStep>[2]
type SurfaceFields = 'glacierFraction' | 'forestFraction' | 'routingGeopotentialM2PerS2' | 'mixedLayerDepthM'
  | 'soilWaterCapacityKgPerM2' | 'landRoughnessM'

interface StockProbeSurface extends Record<SurfaceFields, readonly number[]> {
  readonly landMask: readonly number[]
  readonly spectralGeopotentialM2PerS2: readonly number[]
  readonly runoffEastPerS?: readonly number[]
  readonly runoffSouthPerS?: readonly number[]
  readonly landOptics: SurfaceConfig['landOptics']
  readonly oceanOptics: SurfaceConfig['oceanOptics']
}

interface StockProbeComparison {
  readonly format: 'dreamulator-eps-stock-step-v2'
  readonly manifest: unknown
  readonly parameters: DryCoreConfig
  readonly clock: StockCoupledClock
  readonly seaLevelPressurePa?: number
  readonly coldStartGroundTemperatureK?: number
}

/** Hash the UTF-8 bytes of a serialized stock input for checkpoint validation. */
async function sha256(text: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
}

/** Validate paired inputs and configure the atmospheric, radiative and surface operators. */
export async function prepareStockComparisonRun({ comparison: comparisonText, surface: surfaceText, warmStartSha256 }:
  StockProbeInput & { readonly warmStartSha256?: string }) {
  const comparison = JSON.parse(comparisonText) as StockProbeComparison
  if (comparison?.format !== 'dreamulator-eps-stock-step-v2' || (warmStartSha256 !== undefined && !/^[a-f0-9]{64}$/.test(warmStartSha256))) {
    throw new TypeError('Expected a stock comparison and a valid digest if resuming a native restart')
  }
  const [comparisonSha256, surfaceSha256] = await Promise.all([sha256(comparisonText), sha256(surfaceText)])
  const { parameters, clock } = comparison
  stockCoupledStepClock(clock, 0)
  const seasonal = readSeasonalComparisonInput(comparison.manifest, surfaceSha256, parameters.gravityMPerS2)
  const { stepS, startStep } = seasonal.stockCalendar
  if (clock.iceStepS !== stepS || clock.oceanStepS !== stepS) {
    throw new RangeError('Stock comparison updates sea ice and the mixed layer on every formal step')
  }
  if (clock.startStep !== startStep || clock.nominalStepS !== stepS || clock.landStepS !== stepS
    || parameters.referencePressurePa !== seasonal.dryConfig.referencePressurePa || parameters.radiusM !== seasonal.dryConfig.radiusM
    || !(Math.abs(parameters.rotationRadPerS / seasonal.dryConfig.rotationRadPerS - 1) < 1e-12)
    || !(Math.abs(clock.spectralStepS / seasonal.stockSpectralStepS - 1) < 1e-12)) {
    throw new RangeError('Stock warm dynamics constants and calendar do not match the comparison')
  }

  const input = JSON.parse(surfaceText) as StockProbeSurface
  const transform = createT21SpectralTransform(parameters.radiusM)
  const { grid, areaMean } = transform
  /** Validate a prescribed Gaussian-grid boundary array and copy it to float64 storage. */
  const field = (values: readonly number[] | undefined, name: string, valid = (_value: number) => true) => {
    if (!Array.isArray(values) || values.length !== grid.points || values.some(value => !Number.isFinite(value) || !valid(value))) {
      throw new RangeError(`Invalid stock warm surface field: ${name}`)
    }
    return Float64Array.from(values)
  }
  const landMask = Uint8Array.from(field(input.landMask, 'land mask', value => value === 0 || value === 1))
  const glacierFraction = field(input.glacierFraction, 'glacier mask', value => value === 0 || value === 1)
  /** Check that both spectral albedo bands are within physical bounds. */
  const validateAlbedo = (bands: readonly number[]) => Array.isArray(bands) && bands.length === 2
    && bands.every(value => Number.isFinite(value) && value >= 0 && value <= 1)
  const { landOptics, oceanOptics } = input
  if (![landOptics.bare, landOptics.coldSnow, landOptics.meltingSnow,
    oceanOptics.openWater, oceanOptics.iceAt273K, oceanOptics.maximumIce].every(validateAlbedo)
    || (landOptics.meltingGlacier === undefined ? glacierFraction.some((value, point) => value > 0.5 && landMask[point] === 1)
      : !validateAlbedo(landOptics.meltingGlacier))) {
    throw new RangeError('Invalid stock warm surface albedo')
  }
  const surface = createStockSurfaceStep(grid, parameters, { ...clock, landMask, landOptics, oceanOptics, glacierFraction,
    forestFraction: field(input.forestFraction, 'forest fraction', value => value >= 0 && value <= 1),
    routingGeopotentialM2PerS2: field(input.routingGeopotentialM2PerS2, 'routing geopotential'),
    ...(warmStartSha256 === undefined ? {} : { routingFromRestart: { eastPerS: field(input.runoffEastPerS, 'east runoff'),
      southPerS: field(input.runoffSouthPerS, 'south runoff') } }),
    mixedLayerDepthM: field(input.mixedLayerDepthM, 'mixed layer depth', value => value > 0),
    soilWaterCapacityKgPerM2: field(input.soilWaterCapacityKgPerM2, 'soil water capacity', value => value >= 0),
    landRoughnessM: field(input.landRoughnessM, 'land roughness', value => value > 0) })
  const terrain = field(input.spectralGeopotentialM2PerS2, 'spectral geopotential')
  const orbit = { ...seasonal.orbit, rotationRadPerS: parameters.rotationRadPerS }
  const radiation = createT21RadiativeAquaplanet({ orbit, sunlightSampling: seasonal.sampleSunlight,
    surfaceEmissivity: 0.98, landSurfaceEmissivity: 1, shortwave: seasonal.shortwave,
    carbonDioxideMassFraction: seasonal.carbonDioxideMassFraction, waterContinuumPerGPerCm2: seasonal.waterContinuumPerGPerCm2,
    ozoneMassFractionByLayer: new Float64Array(SIGMA_LAYER_COUNT), stockRadiationOrder: true,
    stratiformCloud: { criticalRelativeHumidity: seasonal.criticalRelativeHumidityByLayer,
      convectiveRainfallDayS: seasonal.convectiveCloudRainfallDayS } }, parameters)
  const inputs = { comparisonSha256, surfaceSha256, warmStartSha256, clock }
  /** Assemble one stock coupled stepper with the optional accelerated transforms. */
  function couple(spectral?: AsyncDryTransform, radiationBatch?: StockRadiationBatch, columnBatch?: StockGpuColumnBatch,
    gpu?: StockGpuAtmosphere, surfaceAdvance?: StockGpuSurfaceAdvance) {
    return createStockCoupledStep(createT21StockAtmosphereStep(parameters, terrain, spectral, gpu),
      surface, radiation, clock, radiationBatch, columnBatch, surfaceAdvance)
  }
  /** Restore a checkpoint against this run's input digests and land mask. */
  const decode = (checkpoint: string) => decodeStockCoupledCheckpoint(checkpoint, inputs, landMask)
  /** Decode a checkpoint and advance it through one complete stock step. */
  const advance = (checkpoint: string, spectral?: AsyncDryTransform) => couple(spectral).advance(decode(checkpoint))
  /** Seed the reference atmosphere, surface stores and clear initial radiation history. */
  function coldInitialState() {
    if (warmStartSha256 !== undefined || comparison.seaLevelPressurePa === undefined) {
      throw new Error('Stock cold start requires sea-level pressure and no imported restart')
    }
    const rest = createStockRestAtmosphere({ ...parameters, referencePressurePa: comparison.seaLevelPressurePa }, terrain,
      comparison.coldStartGroundTemperatureK)
    if (rest.parameters.referencePressurePa !== parameters.referencePressurePa
      || rest.parameters.referenceTemperatureK !== parameters.referenceTemperatureK) throw new Error('Stock cold dynamics do not match the rest state')
    /** Allocate one zeroed grid buffer for each radiation layer. */
    const layers = () => Array.from({ length: SIGMA_LAYER_COUNT }, () => new Float64Array(grid.points))
    return { atmosphere: rest.atmosphere, elapsedS: 0,
      surface: surface.initialize(seasonal.initialLandTemperatureK, seasonal.initialSeaTemperatureK, rest.seaLevelPressurePa),
      radiationCloudHistory: { layerFraction: layers(), liquidMassFraction: layers() } }
  }
  /** Run the cold-start short steps and the first regular step using the selected transform backend. */
  const advanceCold = (spectral?: AsyncDryTransform) => couple(spectral).advanceColdStart(coldInitialState())
  return { inputs, parameters, grid, terrain, areaMean, landMask, radiationConstants: radiation.stockGpuRadiationConstants,
    cloudSettings: radiation.stockGpuCloudSettings, sunlight: radiation.sampleSunlight, oceanConfig: surface.oceanConfig, surfaceConfig: surface.gpuConfig, couple, coldInitialState, advanceCold, advance, decode,
    readEnergy: createStockAtmosphereEnergy(parameters, transform, terrain),
    readSeaLevelPressure: createStockSeaLevelPressure(parameters, transform, terrain),
    /** Save the model state with this run's input signatures. */
    encode: (state: Parameters<typeof encodeStockCoupledCheckpoint>[0]) =>
    encodeStockCoupledCheckpoint(state, inputs) }
}
