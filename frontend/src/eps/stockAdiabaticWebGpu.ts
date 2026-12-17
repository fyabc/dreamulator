import type { StockGpuBatchCheck } from './stockCoupledValidation'
import type { DryCoreConfig, DryLayerState } from './dryCore'
import type { StockGpuColumnWriteback } from './stockColumnStep'
import { SIGMA_CENTERS, SIGMA_LAYER_COUNT as levels, SIGMA_LAYER_WIDTH } from './sigmaColumn'
import { createGravityWaves, GRAVITY_FIELD_COUNT } from './gravityWaves'
import { createT21SpectralTables, createT21SpectralTransform, requireSpectrum, t21ModeIndex, T21_MODE_COUNT as modes,
  T21_TRUNCATION, type HorizontalVector, type RealSpectrum } from './spectralTransform'
import { stockDryDecayDays, stockPlanetaryVorticityCoefficient, stockUndampedDegree, stockUpperDragDays,
  type StockDryHistory, type StockDryState } from './stockDryStep'
import { stockVaporDecayRotations, type SpectralVaporState } from './spectralVaporStep'
import { stockVaporHeatCapacityJPerKgK, stockWaterVaporGasConstantJPerKgK } from './stockThermodynamics'
import { stockAdiabaticTransformsWgsl } from './stockAdiabaticTransformsWgsl'
import { stockAdiabaticWgsl } from './stockAdiabaticWgsl'
import { stockAdiabaticForecastWgsl } from './stockAdiabaticForecastWgsl'
import { stockVaporRepairWgsl } from './stockVaporRepairWgsl'
import { stockDissipationWgsl } from './stockDissipationWgsl'
import { stockSpectralWritebackWgsl } from './stockSpectralWritebackWgsl'

const groupSize = 64
const floatBytes = Float32Array.BYTES_PER_ELEMENT
const spectralValues = 2 * modes
const orders = T21_TRUNCATION + 1
const spectralFields = 1 + 4 * levels
const gridFields = {
  PRESSURE: 0, VORTICITY: 1, DIVERGENCE: 1 + levels, TEMPERATURE: 1 + 2 * levels, VAPOR: 1 + 3 * levels,
  P_EAST: spectralFields, P_NORTH: spectralFields + 1, WIND_EAST: spectralFields + 2, WIND_NORTH: spectralFields + 2 + levels,
  D_PRESSURE: spectralFields + 2 + 2 * levels,
  MOMENTUM_EAST: spectralFields + 3 + 2 * levels, MOMENTUM_NORTH: spectralFields + 3 + 3 * levels,
  HEAT_EAST: spectralFields + 3 + 4 * levels, HEAT_NORTH: spectralFields + 3 + 5 * levels,
  HEAT_SOURCE: spectralFields + 3 + 6 * levels, POTENTIAL: spectralFields + 3 + 7 * levels,
  VAPOR_EAST: spectralFields + 3 + 8 * levels, VAPOR_NORTH: spectralFields + 3 + 9 * levels,
  VAPOR_VERTICAL: spectralFields + 3 + 10 * levels, SIGMA_VELOCITY: spectralFields + 3 + 11 * levels,
  MEAN_VAPOR_FLUX: spectralFields + 2 + 12 * levels,
  FORECAST_RATES: spectralFields + 3 + 12 * levels,
  DISSIPATION_PRESSURE: spectralFields + 3 + 13 * levels,
  DISSIPATION_HUMIDITY: spectralFields + 4 + 13 * levels,
  DIFFUSION_HEAT_MEAN: spectralFields + 4 + 14 * levels,
  REPAIRED_VAPOR: spectralFields + 5 + 14 * levels,
  VAPOR_REPAIR_DELTA: spectralFields + 5 + 15 * levels,
  TRANSPORT_SUPPLY: spectralFields + 5 + 16 * levels,
  VAPOR_CREDIT: spectralFields + 5 + 17 * levels,
  VAPOR_DEBT: spectralFields + 6 + 17 * levels,
  VAPOR_REPAIR_WORK: spectralFields + 7 + 17 * levels,
}
const reconstructedFields = gridFields.D_PRESSURE
const fluxFields = gridFields.SIGMA_VELOCITY - gridFields.D_PRESSURE
const endWorking = 2 * spectralFields
const endWinds = 3 * spectralFields

export interface StockAdiabaticFields {
  readonly tendency: StockDryState
  readonly windsMPerS: readonly HorizontalVector[]
  readonly downwardSigmaVelocityPerS: readonly Float64Array[]
  readonly signedScaledHumidity: readonly Float64Array[]
  readonly transportRates: readonly RealSpectrum[]
}

export type StockGpuAdiabaticStep = (dry: StockDryState, vapor: readonly RealSpectrum[]) => Promise<StockAdiabaticFields>

export interface StockColumnProjectionInputs {
  readonly dry: readonly { readonly temperatureKPerS: Float64Array; readonly windMPerS2: HorizontalVector }[]
  readonly vaporSource: readonly Float64Array[]
}

export type StockGpuColumnProjection = (input: StockColumnProjectionInputs) =>
  Promise<{ readonly dry: DryLayerState[]; readonly vapor: RealSpectrum[] }>

export interface StockGpuAtmosphere {
  readonly prepare: StockGpuAdiabaticStep
  readonly projectColumn: StockGpuColumnProjection
  readonly forecast?: StockGpuForecast
  readonly checkVaporRepair?: (gpu: StockVaporRepairFields, cpu: StockVaporRepairFields, massDifferenceKgPerM2: number) => void
  readonly dissipation?: StockGpuDissipation
  readonly finish?: StockGpuEndStep
}

export interface StockDissipationInputs {
  /** Base, drag increment and diffusion increment for each layer. */
  readonly winds: readonly (readonly [RealSpectrum, RealSpectrum])[]
  readonly pressure: Float64Array
  readonly humidity?: Float64Array
  readonly physicalSpanS: number
}

export type StockGpuDissipation = (input: StockDissipationInputs) =>
  Promise<{ readonly dragKPerS: RealSpectrum; readonly diffusionKPerS: RealSpectrum }[]>

export type StockGpuEndInputs = {
  readonly vaporSource: StockColumnProjectionInputs['vaporSource']
  readonly history: { readonly dry: StockDryHistory; readonly vapor: SpectralVaporState }
  readonly predicted: StockDryState
  readonly predictedVapor: readonly RealSpectrum[]
  readonly physicalSpanS: number
  readonly spectralSpanS: number
  readonly filter: boolean
} & ({
  readonly dry: StockColumnProjectionInputs['dry']
  readonly pressure: Float64Array
  readonly humidity: Float64Array
  readonly gpuColumnWriteback?: never
} | { readonly gpuColumnWriteback: StockGpuColumnWriteback; readonly dry?: never })

export type StockGpuEndStep = (input: StockGpuEndInputs) => Promise<{
  readonly history: StockGpuEndInputs['history']
  readonly dissipationHeating: Awaited<ReturnType<StockGpuDissipation>>
}>

/** A borrowed dry forecast view, valid until the next atmospheric GPU operation. */
export interface StockGpuForecastGrid {
  readonly buffer: GPUBuffer
  readonly windOffsetBytes: number
  readonly temperatureAnomalyOffsetBytes: number
  readonly vapor?: { readonly pressureOffsetBytes: number; readonly humidityOffsetBytes: number; readonly supplyOffsetBytes: number }
}

export interface StockVaporRepairFields {
  readonly pressure: Float64Array
  readonly humidity: readonly Float64Array[]
  readonly repair: readonly Float64Array[]
  readonly supply: readonly Float64Array[]
}

export interface StockForecastFields {
  readonly dry: StockDryState
  readonly vapor: readonly RealSpectrum[]
  readonly gpuDryGrid: StockGpuForecastGrid
  readonly grid: {
    readonly surfacePressurePa: Float64Array
    readonly layers: readonly { readonly sigma: number; readonly temperatureK: Float64Array; readonly windMPerS: HorizontalVector }[]
  }
  readonly vaporGrid: readonly Float64Array[]
  readonly vaporRepair?: StockVaporRepairFields
}

export type StockGpuForecast = (dry: StockDryHistory, vapor: SpectralVaporState, spanS: number, physicalSpanS: number) => Promise<StockForecastFields>
const forecastGridFields = 1 + 5 * levels

/** Pack the immutable grid and harmonic quadrature data used by all five dispatches. */
function prepareAdiabaticCoefficients(config: DryCoreConfig, transform: ReturnType<typeof createT21SpectralTables>, terrain?: RealSpectrum) {
  const { basis, sine, cosine, grid, longitudeStep } = transform
  const longitudes = grid.longitudesRad.length
  const degrees = new Float32Array(modes)
  const waveOrders = new Float32Array(modes)
  const forwardPhase = new Float32Array(2 * cosine.length)
  const inversePhase = new Float32Array(2 * cosine.length)
  for (let degree = 0; degree < orders; degree++) {
    for (let order = 0; order <= degree; order++) {
      const mode = t21ModeIndex(degree, order)
      degrees[mode] = degree
      waveOrders[mode] = order
    }
    for (let longitude = 0; longitude < longitudes; longitude++) {
      const nativeIndex = degree * longitudes + longitude
      const forward = 2 * (longitude * orders + degree)
      forwardPhase[forward] = inversePhase[2 * nativeIndex] = cosine[nativeIndex]
      forwardPhase[forward + 1] = inversePhase[2 * nativeIndex + 1] = sine[nativeIndex]
    }
  }
  /** Multiply the latitude basis by the Gaussian weight in double precision. */
  const weighted = (values: Float64Array) => Float32Array.from(values,
    (value, index) => value * grid.latitudeWeights[Math.floor(index / modes)])
  const laplacian = Float64Array.from({ length: orders }, (_, degree) => -degree * (degree + 1) / config.radiusM ** 2)
  const terrainValues = new Float32Array(spectralValues)
  if (terrain) for (let mode = 0; mode < modes; mode++) {
    terrainValues[2 * mode] = terrain.real[mode]
    terrainValues[2 * mode + 1] = terrain.imaginary[mode]
  }
  const perRotation = config.rotationRadPerS / (2 * Math.PI)
  const decay = [stockDryDecayDays.vorticity, stockDryDecayDays.divergence, stockDryDecayDays.temperatureAnomalyK,
    stockVaporDecayRotations]
  const finalDiffusion = Float32Array.from({ length: decay.length * orders }, (_, index) => {
    const degree = index % orders
    if (degree <= stockUndampedDegree) return 0
    const shape = ((degree - stockUndampedDegree) / (T21_TRUNCATION - stockUndampedDegree)) ** 2
    return perRotation / decay[Math.floor(index / orders)] * shape
  })
  const data = {
    FORWARD_PHASE: forwardPhase, INVERSE_PHASE: inversePhase,
    SCALAR: basis.scalar, EAST: basis.east, NORTH: basis.north,
    WEIGHTED_SCALAR: weighted(basis.scalar), WEIGHTED_EAST: weighted(basis.east), WEIGHTED_NORTH: weighted(basis.north),
    DEGREES: degrees, ORDERS: waveOrders, LAPLACIAN: laplacian,
    INVERSE_LAPLACIAN: laplacian.map((value, index) => index === 0 ? 0 : 1 / value),
    CORIOLIS: grid.latitudeSines.map(sineLatitude =>
      (stockPlanetaryVorticityCoefficient * Math.sqrt(1.5) * config.rotationRadPerS) * sineLatitude),
    GAUSSIAN: grid.latitudeWeights, TERRAIN: terrainValues,
    FINAL_DIFFUSION: finalDiffusion,
    FINAL_DRAG: Float32Array.from({ length: levels }, (_, level) => level < stockUpperDragDays.length ? perRotation / stockUpperDragDays[level] : 0),
  }
  const packed = new Float32Array(Object.values(data).reduce((size, value) => size + value.length, 0))
  let offset = 0
  const tableDeclarations = Object.entries(data).map(([name, values]) => {
    const declaration = `const TABLE_${name} = ${offset}u;`
    packed.set(values, offset)
    offset += values.length
    return declaration
  })
  const counts = { GROUP_SIZE: groupSize, LONGITUDES: longitudes, LATITUDES: grid.latitudesRad.length, LEVELS: levels,
    MODES: modes, ORDERS: orders, POINTS: grid.points, ROWS: grid.latitudesRad.length * orders, SPECTRAL_FIELDS: spectralFields,
    GRAVITY_FIELDS: GRAVITY_FIELD_COUNT, END_WORKING: endWorking, END_WINDS: endWinds }
  const scalars = { GAS: config.gasConstantJPerKgK, REFERENCE_T: config.referenceTemperatureK, WIDTH: SIGMA_LAYER_WIDTH,
    KAPPA: config.gasConstantJPerKgK / config.specificHeatJPerKgK, LONGITUDE_STEP: longitudeStep,
    GAS_CONTRAST: stockWaterVaporGasConstantJPerKgK / config.gasConstantJPerKgK - 1,
    CP_CONTRAST: (stockVaporHeatCapacityJPerKgK - config.specificHeatJPerKgK) / config.specificHeatJPerKgK,
    DRY_CP: config.specificHeatJPerKgK, VAPOR_CP: stockVaporHeatCapacityJPerKgK,
    MEAN_MODE: Math.sqrt(4 * Math.PI) }
  const vaporScalars = { REFERENCE_PRESSURE: config.referencePressurePa,
    REFERENCE_LAYER_MASS: config.referencePressurePa * SIGMA_LAYER_WIDTH / config.gravityMPerS2 }
  const hydroFace = Array.from({ length: levels }, (_, layer) => layer === 0 ? 0 : Math.log1p(1 / layer))
  const hydroCenter = hydroFace.map((logThickness, layer) => 1 - layer * logThickness)
  /** Serialize a fixed double-precision formula table as float32 WGSL constants. */
  const table = (name: string, values: number[]) =>
    `const ${name} = array<f32, LEVELS>(${values.map(value => `f32(${value})`).join(', ')});`
  const declarations = [
    ...Object.entries(counts).map(([name, value]) => `const ${name} = ${value}u;`),
    ...Object.entries(gridFields).map(([name, value]) => `const GRID_${name} = ${value}u;`),
    ...Object.entries(scalars).map(([name, value]) => `const ${name}: f32 = ${value};`),
    ...Object.entries(vaporScalars).map(([name, value]) => `const ${name}: f32 = ${value};`),
    ...tableDeclarations, table('HYDRO_FACE', hydroFace), table('HYDRO_CENTER', hydroCenter),
  ]
  return { packed, code: [...declarations, stockAdiabaticTransformsWgsl, stockAdiabaticWgsl,
    stockAdiabaticForecastWgsl, stockVaporRepairWgsl, stockDissipationWgsl, stockSpectralWritebackWgsl].join('\n') }
}

const readbackSpectralValues = spectralFields * spectralValues

/** Restore a complex spectrum and apply an optional fixed terrain term. */
function readSpectrum(values: Float32Array, field: number, correction?: RealSpectrum): RealSpectrum {
  const start = field * spectralValues
  const real = new Float64Array(modes)
  const imaginary = new Float64Array(modes)
  for (let mode = 0; mode < modes; mode++) {
    real[mode] = values[start + 2 * mode] - (correction?.real[mode] ?? 0)
    imaginary[mode] = values[start + 2 * mode + 1] - (correction?.imaginary[mode] ?? 0)
    if (!Number.isFinite(real[mode]) || !Number.isFinite(imaginary[mode])) throw new RangeError('Nonfinite GPU atmospheric spectrum')
  }
  return { real, imaginary }
}

/** Decode the host handoff, including the original CPU representation of fixed terrain. */
function createStockAdiabaticReadback(transform: ReturnType<typeof createT21SpectralTransform>, terrain?: RealSpectrum) {
  const { points } = transform.grid
  const meanMode = Math.sqrt(4 * Math.PI)
  const interfaceFlux = new Float64Array(points)
  return (values: Float32Array): StockAdiabaticFields => {
    /** Read one reconstructed Gaussian field after the spectral output. */
    function grid(field: number) {
      const start = readbackSpectralValues + field * points
      return Float64Array.from(values.subarray(start, start + points))
    }
    const signedScaledHumidity = Array.from({ length: levels }, (_, level) => grid(level))
    const downwardSigmaVelocityPerS = Array.from({ length: levels - 1 }, (_, face) => grid(3 * levels + face))
    const transportRates = Array.from({ length: levels }, (_, level) => readSpectrum(values, gridFields.VAPOR + level))
    // The vapor mean comes only from vertical interfaces. Each flux is shared by
    // both adjacent layers, so telescoping preserves the atmospheric inventory.
    let meanAbove = 0
    for (let level = 0; level < levels; level++) {
      let meanBelow = 0
      if (level < levels - 1) {
        const velocity = downwardSigmaVelocityPerS[level]
        const upper = signedScaledHumidity[level]
        const lower = signedScaledHumidity[level + 1]
        for (let point = 0; point < points; point++) interfaceFlux[point] = velocity[point] * (upper[point] + lower[point]) / 2
        meanBelow = transform.areaMean(interfaceFlux)
      }
      transportRates[level].real[0] = (meanAbove - meanBelow) * meanMode / SIGMA_LAYER_WIDTH
      meanAbove = meanBelow
    }
    return {
      tendency: {
        logSurfacePressureRatio: readSpectrum(values, 0),
        layers: Array.from({ length: levels }, (_, level) => ({
          vorticity: readSpectrum(values, gridFields.VORTICITY + level), divergence: readSpectrum(values, gridFields.DIVERGENCE + level, terrain),
          temperatureAnomalyK: readSpectrum(values, gridFields.TEMPERATURE + level),
        })),
      },
      windsMPerS: Array.from({ length: levels }, (_, level) => ({ east: grid(levels + level), north: grid(2 * levels + level) })),
      downwardSigmaVelocityPerS, signedScaledHumidity, transportRates,
    }
  }
}

/** Construct the adiabatic operator with GPU-resident intermediates and one host handoff. */
export async function createStockAdiabaticWebGpu(device: GPUDevice, config: DryCoreConfig, terrainGeopotential?: Float64Array,
  vaporRepairMode?: 'compare' | 'webgpu') {
  const tables = createT21SpectralTables(config.radiusM)
  const { grid } = tables
  const points = grid.points
  const rows = grid.latitudesRad.length * orders
  const transform = createT21SpectralTransform(config.radiusM)
  const terrain = terrainGeopotential && transform.laplacian(transform.analyze(terrainGeopotential))
  const table = prepareAdiabaticCoefficients(config, tables, terrain)
  const module = device.createShaderModule({ label: 'stock adiabatic dynamics', code: table.code })
  const errors = (await module.getCompilationInfo()).messages.filter(message => message.type === 'error')
  if (errors.length) throw new Error(errors.map(error => `WGSL ${error.lineNum}:${error.linePos} ${error.message}`).join('\n'))
  const types = ['read-only-storage', 'read-only-storage', 'storage', 'storage', 'storage',
    'read-only-storage', 'read-only-storage', 'read-only-storage'] as const
  const bindingsLayout = device.createBindGroupLayout({
    entries: types.map((type, binding) => ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type } })),
  })
  const layout = device.createPipelineLayout({ bindGroupLayouts: [bindingsLayout] })
  const stages = [
    ['reconstructLatitudes', rows, reconstructedFields], ['reconstructLongitudes', points, reconstructedFields],
    ['adiabaticColumns', points, 1], ['projectLongitudes', rows, fluxFields], ['projectLatitudes', modes, spectralFields],
  ] as const
  const pipelines = await Promise.all(stages.map(async ([entryPoint, x, y]) => ({
    pipeline: await device.createComputePipelineAsync({ label: entryPoint, layout, compute: { module, entryPoint } }),
    x: Math.ceil(x / groupSize), y,
  })))
  const columnProjection = await device.createComputePipelineAsync({ label: 'stock column spectral projection', layout,
    compute: { module, entryPoint: 'projectLatitudes', constants: { COLUMN_WRITEBACK: 1 } } })
  const forecastStages = [['meanVaporInterfaces', (levels - 1) * groupSize, 1], ['advanceForecastSpectra', modes, 1],
    ['reconstructLatitudes', rows, forecastGridFields], ['reconstructLongitudes', points, forecastGridFields]] as const
  const forecastPipelines = await Promise.all(forecastStages.map(async ([entryPoint, x, y], index) => ({
    pipeline: await device.createComputePipelineAsync({ label: `forecast ${entryPoint}`, layout,
      compute: { module, entryPoint, ...(index >= 2 && { constants: { FORECAST: 1 } }) } }),
    x: Math.ceil(x / groupSize), y,
  })))
  const vaporRepairStages = [['measureVaporOffsets', levels], ['repairVaporColumns', Math.ceil(points / groupSize)],
    ['measureVaporRings', grid.latitudesRad.length], ['measureGlobalVapor', 1], ['prepareVaporPhysics', Math.ceil(points / groupSize)]] as const
  const vaporRepairPipelines = vaporRepairMode ? await Promise.all(vaporRepairStages.map(async ([entryPoint, x]) => ({
    pipeline: await device.createComputePipelineAsync({ label: entryPoint, layout, compute: { module, entryPoint } }), x, y: 1,
  }))) : []
  const vaporWriteback = vaporRepairMode === 'webgpu' ? {
    pipeline: await device.createComputePipelineAsync({ label: 'stock vapor writeback source', layout,
      compute: { module, entryPoint: 'prepareVaporWriteback' } }),
    x: Math.ceil(points / groupSize), y: levels,
  } : undefined
  const batchVaporBudget = vaporWriteback ? {
    pipeline: await device.createComputePipelineAsync({ label: 'stock batch atmosphere water ledger', layout,
      compute: { module, entryPoint: 'accumulateBatchVapor' } }), x: 1, y: 1,
  } : undefined
  const dissipationStages: { entryPoint: string; x: number; y: number; constants?: Record<string, number> }[] = [
    { entryPoint: 'reconstructLatitudes', x: rows, y: 6 * levels, constants: { WIND_GROUPS: 1 } },
    { entryPoint: 'reconstructLongitudes', x: points, y: 6 * levels },
    { entryPoint: 'reduceDiffusionHeat', x: levels * groupSize, y: 1 },
    { entryPoint: 'dissipationHeat', x: points, y: levels },
    { entryPoint: 'projectLongitudes', x: rows, y: 2 * levels },
    { entryPoint: 'projectLatitudes', x: modes, y: 2 * levels, constants: { SCALAR_BATCH: 1 } },
  ]
  const dissipationPipelines = await Promise.all(dissipationStages.map(async ({ entryPoint, x, y, constants }) => ({
    pipeline: await device.createComputePipelineAsync({ label: `dissipation ${entryPoint}`, layout, compute: { module, entryPoint, constants } }),
    x: Math.ceil(x / groupSize), y,
  })))
  const endStages = [
    { entryPoint: 'prepareSpectralWriteback', x: modes, y: 1 },
    { entryPoint: 'reconstructLatitudes', x: rows, y: 6 * levels, constants: { WIND_GROUPS: 2 } },
    { entryPoint: 'completeSpectralWriteback', x: modes, y: 1 },
  ]
  const [prepareEnd, endWindsLatitude, completeEnd] = await Promise.all(endStages.map(async ({ entryPoint, x, y, constants }) => ({
    pipeline: await device.createComputePipelineAsync({ label: entryPoint, layout, compute: { module, entryPoint, constants } }),
    x: Math.ceil(x / groupSize), y,
  })))
  const columnStages = [{ ...pipelines[3], y: 4 * levels }, { pipeline: columnProjection,
    x: Math.ceil(modes / groupSize), y: spectralFields - 1 }]
  /** Allocate a float32 storage buffer for the named segment of the adiabatic batch. */
  const storage = (label: string, values: number, usage = 0) => device.createBuffer({
    label, size: values * floatBytes, usage: GPUBufferUsage.STORAGE | usage,
  })
  const coefficients = storage('stock adiabatic quadrature', table.packed.length, GPUBufferUsage.COPY_DST)
  const source = storage('stock adiabatic input', 6 * levels * spectralValues, GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC)
  const finalGridField = vaporRepairMode ? gridFields.VAPOR_REPAIR_WORK : gridFields.DIFFUSION_HEAT_MEAN
  const state = storage('stock adiabatic grid', (finalGridField + 1) * points,
    GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST)
  const rowBuffer = storage('stock adiabatic Fourier rows', 2 * rows * Math.max(reconstructedFields, fluxFields))
  const tendency = storage('stock atmosphere working spectra', (endWinds + 6 * levels) * spectralValues, GPUBufferUsage.COPY_SRC)
  const previous = storage('previous and current atmosphere spectra', 2 * readbackSpectralValues, GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC)
  const gravitySize = T21_TRUNCATION * GRAVITY_FIELD_COUNT * GRAVITY_FIELD_COUNT
  const gravity = storage('stock gravity increment matrices', gravitySize, GPUBufferUsage.COPY_DST)
  const parameters = storage('atmosphere step parameters', 4, GPUBufferUsage.COPY_DST)
  const spectrumBytes = readbackSpectralValues * floatBytes
  const heatingBytes = 2 * levels * spectralValues * floatBytes
  const writebackBytes = 2 * spectrumBytes + heatingBytes
  const singleForecastValues = readbackSpectralValues + forecastGridFields * points + levels - 1
  const forecastBytes = (singleForecastValues + (vaporRepairMode ? (1 + 3 * levels) * points + 1 : 0)) * floatBytes
  const vaporMeans = device.createBuffer({ label: 'stock vapor mean overrides', size: 3 * levels * floatBytes,
    usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST })
  const readback = device.createBuffer({ label: 'stock adiabatic readback',
    size: writebackBytes + forecastBytes,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
  const buffers = [coefficients, source, state, rowBuffer, tendency, previous, gravity, parameters]
  const bindings = device.createBindGroup({ layout: bindingsLayout,
    entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })) })
  device.queue.writeBuffer(coefficients, 0, table.packed)
  const packed = new Float32Array(readbackSpectralValues)
  const packedPrevious = new Float32Array(2 * readbackSpectralValues)
  const packedDissipation = new Float32Array(6 * levels * spectralValues)
  const dissipationGeometry = new Float32Array((levels + 1) * points)
  const packedColumn = new Float32Array((spectralFields - 1) * points)
  const read = createStockAdiabaticReadback(transform, terrain)
  const waves = createGravityWaves(config.radiusM, config.gasConstantJPerKgK, config.gasConstantJPerKgK / config.specificHeatJPerKgK,
    config.referenceTemperatureK, 1)
  let cachedForecast: { readonly dry: StockDryHistory; readonly vapor: SpectralVaporState;
    readonly spanS: number; readonly physicalSpanS: number; readonly fields: StockForecastFields } | undefined
  let residentForecast: StockDryState | undefined
  let uploadedSpan = 0
  let active = false
  let destroyed = false

  /** Write one dry or vapor spectrum into the field-major upload buffer. */
  function pack(target: Float32Array, field: number, spectrum: RealSpectrum) {
    requireSpectrum(spectrum)
    for (let mode = 0; mode < modes; mode++) {
      const index = field * spectralValues + 2 * mode
      target[index] = spectrum.real[mode]
      target[index + 1] = spectrum.imaginary[mode]
    }
  }

  /** Upload both atmosphere time levels in the same field order used by the shaders. */
  function packState(target: Float32Array, dry: StockDryState, vapor: readonly RealSpectrum[], bank = 0) {
    if (dry.layers.length !== levels || vapor.length !== levels) throw new RangeError('Expected stock adiabatic layers')
    const base = bank * spectralFields
    pack(target, base, dry.logSurfacePressureRatio)
    for (const [level, fields] of dry.layers.entries()) {
      pack(target, base + gridFields.VORTICITY + level, fields.vorticity)
      pack(target, base + gridFields.DIVERGENCE + level, fields.divergence)
      pack(target, base + gridFields.TEMPERATURE + level, fields.temperatureAnomalyK)
      pack(target, base + gridFields.VAPOR + level, vapor[level])
    }
  }

  /** Submit a sequence of dependent stages together on the same resident buffers. */
  function encode(encoder: GPUCommandEncoder, steps: typeof pipelines) {
    const pass = encoder.beginComputePass()
    pass.setBindGroup(0, bindings)
    for (const { pipeline, x, y } of steps) {
      pass.setPipeline(pipeline)
      pass.dispatchWorkgroups(x, y)
    }
    pass.end()
  }

  const solve: StockGpuAdiabaticStep = async (dry, vapor) => {
    if (active || destroyed) throw new Error('Stock adiabatic GPU operator is unavailable')
    residentForecast = undefined
    cachedForecast = undefined
    active = true
    try {
      packState(packed, dry, vapor)
      device.queue.writeBuffer(source, 0, packed)
      const encoder = device.createCommandEncoder()
      encode(encoder, pipelines)
      const spectralBytes = readbackSpectralValues * floatBytes
      const planeBytes = points * floatBytes
      encoder.copyBufferToBuffer(tendency, 0, readback, 0, spectralBytes)
      encoder.copyBufferToBuffer(state, gridFields.VAPOR * planeBytes, readback, spectralBytes, levels * planeBytes)
      encoder.copyBufferToBuffer(state, gridFields.WIND_EAST * planeBytes, readback,
        spectralBytes + levels * planeBytes, 2 * levels * planeBytes)
      encoder.copyBufferToBuffer(state, gridFields.SIGMA_VELOCITY * planeBytes, readback,
        spectralBytes + 3 * levels * planeBytes, (levels - 1) * planeBytes)
      device.queue.submit([encoder.finish()])
      await readback.mapAsync(GPUMapMode.READ)
      try {
        return read(new Float32Array(readback.getMappedRange()))
      } finally {
        readback.unmap()
      }
    } finally {
      active = false
    }
  }

  /** Upload the dry and moist rates in the field order expected by column projection. */
  function uploadColumnRates({ dry, vaporSource }: StockColumnProjectionInputs) {
    if (dry.length !== levels || vaporSource.length !== levels) throw new RangeError('Expected stock column projection layers')
    for (const [level, input] of dry.entries()) {
      const fields = [input.windMPerS2.east, input.windMPerS2.north, input.temperatureKPerS, vaporSource[level]]
      for (const [group, values] of fields.entries()) {
        if (values.length !== points) throw new RangeError('Expected one stock tendency per Gaussian grid point')
        packedColumn.set(values, (group * levels + level) * points)
      }
    }
    device.queue.writeBuffer(state, gridFields.D_PRESSURE * points * floatBytes, packedColumn)
  }

  const projectColumn: StockGpuColumnProjection = async input => {
    if (active || destroyed) throw new Error('Stock GPU column projection is unavailable')
    residentForecast = undefined
    cachedForecast = undefined
    active = true
    try {
      uploadColumnRates(input)
      const encoder = device.createCommandEncoder()
      encode(encoder, columnStages)
      const bytes = readbackSpectralValues * floatBytes
      encoder.copyBufferToBuffer(tendency, 0, readback, 0, bytes)
      device.queue.submit([encoder.finish()])
      await readback.mapAsync(GPUMapMode.READ, 0, bytes)
      try {
        const values = new Float32Array(readback.getMappedRange(0, bytes))
        return {
          dry: Array.from({ length: levels }, (_, level) => ({
            vorticity: readSpectrum(values, gridFields.VORTICITY + level), divergence: readSpectrum(values, gridFields.DIVERGENCE + level),
            temperatureAnomalyK: readSpectrum(values, gridFields.TEMPERATURE + level),
          })),
          vapor: Array.from({ length: levels }, (_, level) => readSpectrum(values, gridFields.VAPOR + level)),
        }
      } finally {
        readback.unmap()
      }
    } finally {
      active = false
    }
  }

  /** Read the three vapor handoffs for the same-input comparison probe. */
  function readVaporRepair(values: Float32Array): StockVaporRepairFields {
    const finalValue = values[singleForecastValues + (1 + 3 * levels) * points]
    if (!(finalValue >= 0)) throw new RangeError('Stock GPU has no vapor to repair negative inventory')
    /** Decode one family of vapor planes from the diagnostic readback. */
    function layersAt(group: number) {
      return Array.from({ length: levels }, (_, layer) => {
        const offset = singleForecastValues + (1 + group * levels + layer) * points
        const result = Float64Array.from(values.subarray(offset, offset + points))
        if (result.some(value => !Number.isFinite(value))) throw new RangeError('Nonfinite stock GPU vapor repair')
        return result
      })
    }
    const pressure = Float64Array.from(values.subarray(singleForecastValues, singleForecastValues + points))
    return { pressure, humidity: layersAt(0), repair: layersAt(1), supply: layersAt(2) }
  }

  /** Expose the forecast planes used directly by the resident column stage. */
  function forecastView(): StockGpuForecastGrid {
    const planeBytes = points * floatBytes
    return { buffer: state, windOffsetBytes: gridFields.WIND_EAST * planeBytes,
      temperatureAnomalyOffsetBytes: gridFields.TEMPERATURE * planeBytes,
      ...(vaporRepairMode === 'webgpu' && { vapor: { pressureOffsetBytes: gridFields.DISSIPATION_PRESSURE * planeBytes,
        humidityOffsetBytes: gridFields.DISSIPATION_HUMIDITY * planeBytes, supplyOffsetBytes: gridFields.TRANSPORT_SUPPLY * planeBytes } }) }
  }

  /** Decode a forecast with double-precision pressure, temperature and vapor means. */
  function readForecast(values: Float32Array, vapor: SpectralVaporState, spanS: number): StockForecastFields {
    /** Read one Gaussian forecast plane from the shared readback. */
    function readGrid(field: number) {
      const start = readbackSpectralValues + field * points
      return Float64Array.from(values.subarray(start, start + points))
    }
    const dry = {
      logSurfacePressureRatio: readSpectrum(values, 0),
      layers: Array.from({ length: levels }, (_, level) => ({
        vorticity: readSpectrum(values, gridFields.VORTICITY + level),
        divergence: readSpectrum(values, gridFields.DIVERGENCE + level),
        temperatureAnomalyK: readSpectrum(values, gridFields.TEMPERATURE + level),
      })),
    }
    const forecast = Array.from({ length: levels }, (_, level) => readSpectrum(values, gridFields.VAPOR + level))
    const humidity = vaporRepairMode === 'webgpu' ? []
      : Array.from({ length: levels }, (_, level) => readGrid(1 + levels + level))
    const rates = vaporRepairMode === 'webgpu' ? []
      : Array.from({ length: levels }, (_, level) => readGrid(1 + 2 * levels + level))
    const meanMode = Math.sqrt(4 * Math.PI)
    const fluxStart = readbackSpectralValues + forecastGridFields * points
    let above = 0
    for (let level = 0; level < levels; level++) {
      const below = level + 1 < levels ? values[fluxStart + level] : 0
      const rate = (above - below) / SIGMA_LAYER_WIDTH
      forecast[level].real[0] = vapor.previousFiltered[level].real[0] + spanS * rate * meanMode
      if (vaporRepairMode !== 'webgpu') {
        const humidityOffset = forecast[level].real[0] / meanMode - transform.areaMean(humidity[level])
        const rateOffset = rate - transform.areaMean(rates[level])
        for (let point = 0; point < points; point++) {
          humidity[level][point] += humidityOffset
          rates[level][point] += rateOffset
        }
      }
      above = below
    }
    const vaporRepair = vaporRepairMode ? readVaporRepair(values) : undefined
    return {
      dry, vapor: forecast, vaporGrid: [...humidity, ...rates],
      vaporRepair, gpuDryGrid: forecastView(),
      grid: {
        surfacePressurePa: (vaporRepairMode === 'webgpu' && vaporRepair?.pressure)
          || readGrid(0).map(value => config.referencePressurePa * Math.exp(value)),
        layers: Array.from({ length: levels }, (_, level) => ({
          sigma: SIGMA_CENTERS[level],
          temperatureK: readGrid(1 + level).map(value => config.referenceTemperatureK + value),
          windMPerS: { east: readGrid(1 + 3 * levels + level), north: readGrid(1 + 4 * levels + level) },
        })),
      },
    }
  }

  /** Encode a forecast and copy its ordered spectra and grid planes for host column preparation. */
  function encodeForecast(encoder: GPUCommandEncoder, readOffset: number) {
    encode(encoder, [...pipelines, ...forecastPipelines, ...vaporRepairPipelines])
    const planeBytes = points * floatBytes
    encoder.copyBufferToBuffer(tendency, 0, readback, readOffset, spectrumBytes)
    let offset = readOffset + spectrumBytes
    for (const [first, count] of [[gridFields.PRESSURE, 1], [gridFields.TEMPERATURE, 2 * levels],
      [gridFields.FORECAST_RATES, levels], [gridFields.WIND_EAST, 2 * levels]]) {
      const unneeded = vaporRepairMode === 'webgpu' && (first === gridFields.PRESSURE || first === gridFields.FORECAST_RATES)
      if (!unneeded) {
        const usedPlanes = vaporRepairMode === 'webgpu' && first === gridFields.TEMPERATURE ? levels : count
        encoder.copyBufferToBuffer(state, first * planeBytes, readback, offset, usedPlanes * planeBytes)
      }
      offset += count * planeBytes
    }
    encoder.copyBufferToBuffer(state, gridFields.MEAN_VAPOR_FLUX * planeBytes, readback, offset, (levels - 1) * floatBytes)
    if (vaporRepairMode) {
      offset += (levels - 1) * floatBytes
      encoder.copyBufferToBuffer(state, gridFields.DISSIPATION_PRESSURE * planeBytes, readback, offset, planeBytes)
      offset += planeBytes
      for (const first of [gridFields.DISSIPATION_HUMIDITY, gridFields.VAPOR_REPAIR_DELTA, gridFields.TRANSPORT_SUPPLY]) {
        encoder.copyBufferToBuffer(state, first * planeBytes, readback, offset, levels * planeBytes)
        offset += levels * planeBytes
      }
      const flagIndex = 2 * levels + 3 * grid.latitudesRad.length
      encoder.copyBufferToBuffer(state, gridFields.VAPOR_REPAIR_WORK * planeBytes + flagIndex * floatBytes, readback, offset, floatBytes)
    }
  }

  /** Seed both integration time levels and their fixed clocks. */
  function seedForecast(dryHistory: StockDryHistory, vaporHistory: SpectralVaporState, spanS: number, physicalSpanS: number) {
    packState(packed, dryHistory.current, vaporHistory.current)
    packState(packedPrevious, dryHistory.previousFiltered, vaporHistory.previousFiltered)
    device.queue.writeBuffer(source, 0, packed)
    device.queue.writeBuffer(previous, 0, packedPrevious)
    if (spanS !== uploadedSpan) {
      const delta = Float32Array.from(waves.propagationMatrices(spanS), (value, index) =>
        value - Number(index % (GRAVITY_FIELD_COUNT * GRAVITY_FIELD_COUNT) % (GRAVITY_FIELD_COUNT + 1) === 0))
      device.queue.writeBuffer(gravity, 0, delta)
      uploadedSpan = spanS
    }
    device.queue.writeBuffer(parameters, 0, Float32Array.of(spanS, physicalSpanS))
  }

  const forecast: StockGpuForecast = async (dryHistory, vaporHistory, spanS, physicalSpanS) => {
    if (active || destroyed) throw new Error('Stock GPU atmosphere forecast is unavailable')
    const ready = cachedForecast
    cachedForecast = undefined
    if (ready?.dry === dryHistory && ready.vapor === vaporHistory && ready.spanS === spanS && ready.physicalSpanS === physicalSpanS) {
      residentForecast = ready.fields.dry
      return ready.fields
    }
    residentForecast = undefined
    if (!(spanS > 0 && physicalSpanS > 0 && Number.isFinite(spanS + physicalSpanS))) {
      throw new RangeError('Invalid stock atmosphere forecast span')
    }
    active = true
    try {
      seedForecast(dryHistory, vaporHistory, spanS, physicalSpanS)
      const encoder = device.createCommandEncoder()
      encodeForecast(encoder, 0)
      device.queue.submit([encoder.finish()])
      await readback.mapAsync(GPUMapMode.READ)
      try {
        const result = readForecast(new Float32Array(readback.getMappedRange()), vaporHistory, spanS)
        residentForecast = result.dry
        return result
      } finally {
        readback.unmap()
      }
    } finally {
      active = false
    }
  }

  const dissipation: StockGpuDissipation = async ({ winds, pressure, humidity, physicalSpanS }) => {
    if (active || destroyed) throw new Error('Stock GPU dissipation is unavailable')
    if (winds.length !== 3 * levels || pressure.length !== points || (humidity && humidity.length !== points * levels)
      || !(Number.isFinite(physicalSpanS) && physicalSpanS > 0)) throw new RangeError('Invalid stock GPU dissipation fields')
    residentForecast = undefined
    cachedForecast = undefined
    active = true
    try {
      for (let level = 0; level < levels; level++) {
        for (let group = 0; group < 3; group++) {
          const [vorticity, divergence] = winds[3 * level + group]
          const offset = 2 * group * levels + level
          pack(packedDissipation, offset, vorticity)
          pack(packedDissipation, offset + levels, divergence)
        }
      }
      dissipationGeometry.set(pressure)
      if (humidity) dissipationGeometry.set(humidity, points)
      else dissipationGeometry.fill(0, points)
      device.queue.writeBuffer(source, 0, packedDissipation)
      device.queue.writeBuffer(parameters, floatBytes, Float32Array.of(physicalSpanS))
      device.queue.writeBuffer(state, gridFields.DISSIPATION_PRESSURE * points * floatBytes, dissipationGeometry)
      const encoder = device.createCommandEncoder()
      encode(encoder, dissipationPipelines)
      const bytes = 2 * levels * spectralValues * floatBytes
      encoder.copyBufferToBuffer(tendency, 0, readback, 0, bytes)
      device.queue.submit([encoder.finish()])
      await readback.mapAsync(GPUMapMode.READ, 0, bytes)
      try {
        const values = new Float32Array(readback.getMappedRange(0, bytes))
        return Array.from({ length: levels }, (_, level) => ({
          dragKPerS: readSpectrum(values, level), diffusionKPerS: readSpectrum(values, levels + level),
        }))
      } finally {
        readback.unmap()
      }
    } finally {
      active = false
    }
  }

  /** Restore the advanced and filtered spectra, keeping the exact column water inventory. */
  /** Recover the vapor mean modes in double precision from the area-weighted wet source. */
  function writebackVaporMeans(input: StockGpuEndInputs) {
    const means = new Float64Array(2 * levels)
    const normalization = Math.sqrt(4 * Math.PI)
    for (let level = 0; level < levels; level++) {
      const meanSource = transform.areaMean(input.vaporSource[level]) * normalization
      means[level] = input.predictedVapor[level].real[0] + input.spectralSpanS * meanSource
      const current = input.history.vapor.current[level].real[0]
      const previous = input.history.vapor.previousFiltered[level].real[0]
      means[levels + level] = input.filter ? (0.8 * current + 0.1 * previous) + 0.1 * means[level] : previous
    }
    return means
  }

  /** Decode the dry spectra at one time level. */
  function readDryState(values: Float32Array, first: number): StockDryState {
    return {
      logSurfacePressureRatio: readSpectrum(values, first),
      layers: Array.from({ length: levels }, (_, level) => ({
        vorticity: readSpectrum(values, first + gridFields.VORTICITY + level),
        divergence: readSpectrum(values, first + gridFields.DIVERGENCE + level),
        temperatureAnomalyK: readSpectrum(values, first + gridFields.TEMPERATURE + level),
      })),
    }
  }
  /** Decode both time levels for CPU diagnostics and checkpoints. */
  function readWriteback(values: Float32Array, input: StockGpuEndInputs, means: Float64Array): Awaited<ReturnType<StockGpuEndStep>> {
    const vaporCurrent = Array.from({ length: levels }, (_, level) => readSpectrum(values, gridFields.VAPOR + level))
    const vaporFiltered = Array.from({ length: levels }, (_, level) => readSpectrum(values, spectralFields + gridFields.VAPOR + level))
    for (let level = 0; level < levels; level++) {
      vaporCurrent[level].real[0] = means[level]
      vaporFiltered[level].real[0] = means[levels + level]
    }
    return {
      history: {
        dry: { current: readDryState(values, 0), previousFiltered: input.filter ? readDryState(values, spectralFields) : input.history.dry.previousFiltered },
        vapor: { current: vaporCurrent, previousFiltered: input.filter ? vaporFiltered : input.history.vapor.previousFiltered },
      },
      dissipationHeating: Array.from({ length: levels }, (_, level) => ({
        dragKPerS: readSpectrum(values, 2 * spectralFields + level),
        diffusionKPerS: readSpectrum(values, 2 * spectralFields + levels + level),
      })),
    }
  }

  /** Replace the GPU mean modes with the rounded values of the conserved host inventory. */
  function copyVaporMeans(encoder: GPUCommandEncoder, target: GPUBuffer, bank: number) {
    for (let level = 0; level < levels; level++) {
      const meanOffset = (gridFields.VAPOR + level) * spectralValues * floatBytes
      encoder.copyBufferToBuffer(vaporMeans, (bank * levels + level) * floatBytes, target, meanOffset, floatBytes)
    }
  }

  const finish: StockGpuEndStep = async input => {
    if (active || destroyed) throw new Error('Stock GPU writeback is unavailable')
    const { history, predicted, predictedVapor, physicalSpanS, spectralSpanS, filter } = input
    if ((!input.gpuColumnWriteback && (input.pressure.length !== points || input.humidity.length !== points * levels))
      || !(physicalSpanS > 0 && spectralSpanS > 0 && Number.isFinite(physicalSpanS + spectralSpanS))) {
      throw new RangeError('Invalid stock GPU writeback fields')
    }
    active = true
    cachedForecast = undefined
    const useResidentForecast = residentForecast === predicted
    residentForecast = undefined
    try {
      const dryBytes = 3 * levels * points * floatBytes
      const dryOffset = gridFields.D_PRESSURE * points * floatBytes
      const keepVapor = vaporWriteback && useResidentForecast && input.gpuColumnWriteback
      if (input.gpuColumnWriteback) {
        if (input.vaporSource.length !== levels || input.vaporSource.some(field => field.length !== points)) {
          throw new RangeError('Expected one stock vapor source per layer and point')
        }
        if (!keepVapor) {
          for (const [level, field] of input.vaporSource.entries()) packedColumn.set(field, level * points)
          device.queue.writeBuffer(state, dryOffset + dryBytes, packedColumn.subarray(0, levels * points))
        }
      } else {
        uploadColumnRates(input)
      }
      if (!useResidentForecast) {
        packState(packed, predicted, predictedVapor)
        packState(packedPrevious, history.dry.previousFiltered, history.vapor.previousFiltered)
        packState(packedPrevious, history.dry.current, history.vapor.current, 1)
        device.queue.writeBuffer(source, 0, packed)
        device.queue.writeBuffer(previous, 0, packedPrevious)
      }
      const planeBytes = points * floatBytes
      const dissipationOffset = gridFields.DISSIPATION_PRESSURE * planeBytes
      if (!input.gpuColumnWriteback) {
        dissipationGeometry.set(input.pressure)
        dissipationGeometry.set(input.humidity, points)
        device.queue.writeBuffer(state, dissipationOffset, dissipationGeometry)
      }
      const means = writebackVaporMeans(input)
      const precompute = filter && uploadedSpan === spectralSpanS
      if (useResidentForecast || precompute) {
        const overrides = new Float32Array(3 * levels)
        overrides.set(means, levels)
        for (let level = 0; level < levels; level++) overrides[level] = predictedVapor[level].real[0]
        device.queue.writeBuffer(vaporMeans, 0, overrides)
      }
      device.queue.writeBuffer(parameters, floatBytes, Float32Array.of(physicalSpanS, spectralSpanS, Number(filter)))
      const encoder = device.createCommandEncoder()
      if (input.gpuColumnWriteback) {
        const { geometry, pressureOffsetBytes, humidityOffsetBytes, rates, dryRatesOffsetBytes } = input.gpuColumnWriteback
        encoder.copyBufferToBuffer(rates, dryRatesOffsetBytes, state, dryOffset, dryBytes)
        if (!keepVapor) {
          encoder.copyBufferToBuffer(geometry, pressureOffsetBytes, state, dissipationOffset, planeBytes)
          encoder.copyBufferToBuffer(geometry, humidityOffsetBytes, state, dissipationOffset + planeBytes, levels * planeBytes)
        }
      }
      if (useResidentForecast) {
        encoder.copyBufferToBuffer(source, 0, previous, spectrumBytes, spectrumBytes)
        encoder.copyBufferToBuffer(tendency, 0, source, 0, spectrumBytes)
        copyVaporMeans(encoder, source, 0)
      }
      if (keepVapor && vaporWriteback) {
        encoder.copyBufferToBuffer(keepVapor.rates, keepVapor.updatedHumidityOffsetBytes, state,
          gridFields.REPAIRED_VAPOR * planeBytes, levels * planeBytes)
        encode(encoder, [vaporWriteback])
      }
      encode(encoder, [...columnStages, prepareEnd, endWindsLatitude, ...dissipationPipelines.slice(1), completeEnd])
      encoder.copyBufferToBuffer(tendency, 0, readback, 0, 2 * spectrumBytes)
      encoder.copyBufferToBuffer(tendency, endWinds * spectralValues * floatBytes, readback, 2 * spectrumBytes, heatingBytes)
      // Preheating and runs with changing spans still use the explicit forecast entry point.
      if (precompute) {
        encoder.copyBufferToBuffer(tendency, 0, source, 0, spectrumBytes)
        encoder.copyBufferToBuffer(tendency, spectrumBytes, previous, 0, spectrumBytes)
        copyVaporMeans(encoder, source, 1)
        copyVaporMeans(encoder, previous, 2)
        encodeForecast(encoder, writebackBytes)
      }
      device.queue.submit([encoder.finish()])
      const bytes = writebackBytes + (precompute ? forecastBytes : 0)
      await readback.mapAsync(GPUMapMode.READ, 0, bytes)
      try {
        const values = new Float32Array(readback.getMappedRange(0, bytes))
        const result = readWriteback(values, input, means)
        if (precompute) {
          const { dry, vapor } = result.history
          cachedForecast = { dry, vapor, spanS: spectralSpanS, physicalSpanS,
            fields: readForecast(values.subarray(writebackBytes / floatBytes), vapor, spectralSpanS) }
        }
        return result
      } finally {
        readback.unmap()
      }
    } finally {
      active = false
    }
  }

  const planeBytes = points * floatBytes
  const repairFlagOffset = (gridFields.VAPOR_REPAIR_WORK * points + 2 * levels + 3 * grid.latitudesRad.length + 1) * floatBytes
  const batchLedgerBytes = 4 * floatBytes
  const batched = vaporWriteback && batchVaporBudget && {
    checks: [
      { buffer: state, first: repairFlagOffset / floatBytes, count: 1, rule: 'zero',
        message: 'Stock GPU batch exhausted the water available for vapor repair' },
      { buffer: state, first: repairFlagOffset / floatBytes + 1, count: 3, message: 'Nonfinite stock batch water ledger' },
      { buffer: source, count: readbackSpectralValues, message: 'Nonfinite GPU atmospheric spectrum' },
      { buffer: previous, count: readbackSpectralValues, message: 'Nonfinite GPU atmospheric spectrum' },
    ] satisfies StockGpuBatchCheck[],
    forecastView: forecastView(),
    currentLowestWind: {
      buffer: state, eastOffsetBytes: (gridFields.WIND_EAST + levels - 1) * planeBytes,
      northOffsetBytes: (gridFields.WIND_NORTH + levels - 1) * planeBytes,
    },
    // Writeback leaves the latest formal step in source. Each spectrum is a contiguous plane.
    lowestLayerSpectra: {
      buffer: source,
      logPressureOffsetBytes: gridFields.PRESSURE * spectralValues * floatBytes,
      temperatureOffsetBytes: (gridFields.TEMPERATURE + levels - 1) * spectralValues * floatBytes,
      vorticityOffsetBytes: (gridFields.VORTICITY + levels - 1) * spectralValues * floatBytes,
      divergenceOffsetBytes: (gridFields.DIVERGENCE + levels - 1) * spectralValues * floatBytes,
    },
    /** Initialize the resident leapfrog state and configure the formal step clocks. */
    seed(dry: StockDryHistory, vapor: SpectralVaporState, spectralSpanS: number, physicalSpanS: number) {
      seedForecast(dry, vapor, spectralSpanS, physicalSpanS)
      device.queue.writeBuffer(parameters, floatBytes, Float32Array.of(physicalSpanS, spectralSpanS, 1))
      cachedForecast = undefined
      residentForecast = undefined
    },
    /** Reset batch-local validation without changing the prognostic state. */
    begin(encoder: GPUCommandEncoder) { encoder.clearBuffer(state, repairFlagOffset, batchLedgerBytes) },
    /** Reconstruct and repair the next forecast on-device. */
    encodeForecast(encoder: GPUCommandEncoder, sampleCurrentWind?: (encoder: GPUCommandEncoder) => void) {
      if (sampleCurrentWind) {
        encode(encoder, pipelines)
        sampleCurrentWind(encoder)
        encode(encoder, [...forecastPipelines, ...vaporRepairPipelines])
      } else encode(encoder, [...pipelines, ...forecastPipelines, ...vaporRepairPipelines])
    },
    /** Project column forcing, finish damping and rotate the two atmospheric time levels. */
    encodeWriteback(encoder: GPUCommandEncoder, columns: StockGpuColumnWriteback) {
      encoder.copyBufferToBuffer(source, 0, previous, spectrumBytes, spectrumBytes)
      encoder.copyBufferToBuffer(tendency, 0, source, 0, spectrumBytes)
      encoder.copyBufferToBuffer(columns.rates, columns.dryRatesOffsetBytes, state, gridFields.D_PRESSURE * planeBytes, 3 * levels * planeBytes)
      encoder.copyBufferToBuffer(columns.rates, columns.updatedHumidityOffsetBytes, state, gridFields.REPAIRED_VAPOR * planeBytes, levels * planeBytes)
      encode(encoder, [vaporWriteback, ...columnStages, prepareEnd, endWindsLatitude, ...dissipationPipelines.slice(1), completeEnd, batchVaporBudget])
      encoder.copyBufferToBuffer(tendency, 0, source, 0, spectrumBytes)
      encoder.copyBufferToBuffer(tendency, spectrumBytes, previous, 0, spectrumBytes)
    },
    /** Append the current and filtered spectra, plus the water repair error flag. */
    encodeReadback(encoder: GPUCommandEncoder) {
      encoder.copyBufferToBuffer(source, 0, readback, 0, spectrumBytes)
      encoder.copyBufferToBuffer(previous, 0, readback, spectrumBytes, spectrumBytes)
      encoder.copyBufferToBuffer(state, repairFlagOffset, readback, 2 * spectrumBytes, batchLedgerBytes)
    },
    /** Read the two completed time levels once the submitted batch has finished. */
    async readHistory() {
      const length = 2 * spectrumBytes + batchLedgerBytes
      await readback.mapAsync(GPUMapMode.READ, 0, length)
      try {
        const values = new Float32Array(readback.getMappedRange(0, length))
        if (values[2 * readbackSpectralValues] !== 0) throw new RangeError('Stock GPU batch exhausted the water available for vapor repair')
        const [spectralSourceKgPerM2, repairKgPerM2, filterPairSourceKgPerM2] = values.subarray(2 * readbackSpectralValues + 1)
        if (![spectralSourceKgPerM2, repairKgPerM2, filterPairSourceKgPerM2].every(Number.isFinite)) throw new RangeError('Nonfinite stock batch water ledger')
        return { history: { dry: { current: readDryState(values, 0), previousFiltered: readDryState(values, spectralFields) },
          vapor: { current: Array.from({ length: levels }, (_, level) => readSpectrum(values, gridFields.VAPOR + level)),
            previousFiltered: Array.from({ length: levels }, (_, level) => readSpectrum(values, spectralFields + gridFields.VAPOR + level)) } },
        water: { spectralSourceKgPerM2, repairKgPerM2, filterPairSourceKgPerM2 } }
      } finally {
        readback.unmap()
      }
    },
  }

  return { solve, projectColumn, forecast, dissipation, finish, batched,
    /** Release the operator buffers after the last adiabatic batch. */
    destroy() {
      destroyed = true
      for (const buffer of [...buffers, readback, vaporMeans]) buffer.destroy()
    } }
}
