import type { DryTransformBatch, DryTransformResults, StockTendencyBatch, StockTendencyFields, StockTendencySpectra } from './dryCore'
import { stockLatitudeWebGpuStages, stockLongitudeWebGpuStages } from './stockSpectralWebGpuStages'
import {
  createT21SpectralTables, requireGridField, requireSpectrum, T21_MODE_COUNT, T21_TRUNCATION,
  type HorizontalVector, type RealSpectrum,
} from './spectralTransform'

const WORKGROUP_SIZE = 64
const FLOAT_BYTES = Float32Array.BYTES_PER_ELEMENT

type SpectralTables = ReturnType<typeof createT21SpectralTables>
type ComputeStage = readonly [GPUComputePipeline, number]
interface TransformCommand {
  input: Float32Array<ArrayBuffer>
  stages: readonly ComputeStage[]
  outputLength: number
}

interface TransformJob<Result> extends TransformCommand {
  decode: (values: Float64Array) => Result
}

interface GpuTemperatureWindSpectra {
  buffer: GPUBuffer
  temperatureOffsetBytes: number
  vorticityOffsetBytes: number
  divergenceOffsetBytes: number
}

/** Generate the WGSL source and layouts for the selected spectral transform profile. */
function shader({ grid, cosine, basis, longitudeStep }: SpectralTables, stock: boolean, radiusM: number) {
  return `
const LATITUDES = ${grid.latitudesRad.length}u;
const LONGITUDES = ${grid.longitudesRad.length}u;
const ORDERS = ${cosine.length / grid.longitudesRad.length}u;
const MODES = ${T21_MODE_COUNT}u;
const POINTS = LATITUDES * LONGITUDES;
const SERIES_LENGTH = LATITUDES * ORDERS;
override CHANNELS: u32 = 1u;
override RESTORE_WIND: u32 = 0u;

struct Tables {
  phase: array<vec2<f32>, ${cosine.length}>,
  basis: array<f32, ${basis.scalar.length}>,
  east: array<f32, ${basis.east.length}>,
  north: array<f32, ${basis.north.length}>,
  weights: array<f32, LATITUDES>,
  inverseLaplacian: array<f32, ORDERS>,
  ${stock ? `stockProjection: array<f32, ${2 * basis.scalar.length}>,
  stockWind: array<vec2<f32>, ${basis.scalar.length}>,
  stockMeridionalGradient: array<f32, ${basis.scalar.length}>,` : ''}
}

@group(0) @binding(0) var<storage, read> tables: Tables;
@group(0) @binding(1) var<storage, read> source: array<f32>;
@group(0) @binding(2) var<storage, read_write> series: array<vec2<f32>>;
@group(0) @binding(3) var<storage, read_write> output: array<f32>;

fn rotateComplex(value: vec2<f32>) -> vec2<f32> {
  return vec2<f32>(-value.y, value.x);
}

fn modeOrder(mode: u32) -> u32 {
  var first = 0u;
  var width = 1u;
  while (mode >= first + width) {
    first += width;
    width += 1u;
  }
  return mode - first;
}

fn loadMode(index: u32) -> vec2<f32> {
  return vec2<f32>(source[2u * index], source[2u * index + 1u]);
}

fn storeMode(index: u32, order: u32, value: vec2<f32>) {
  output[2u * index] = value.x;
  output[2u * index + 1u] = select(value.y, 0.0, order == 0u);
}

@compute @workgroup_size(${WORKGROUP_SIZE})
fn analyzeLongitude(@builtin(global_invocation_id) globalId: vec3<u32>) {
  if (globalId.x >= SERIES_LENGTH * CHANNELS) { return; }
  let index = globalId.x % SERIES_LENGTH;
  let latitude = index / ORDERS;
  let order = index % ORDERS;
  let start = (globalId.x / SERIES_LENGTH) * POINTS + latitude * LONGITUDES;
  var partial: array<vec2<f32>, 4>;
  for (var longitude = 0u; longitude < LONGITUDES; longitude += 1u) {
    let phase = tables.phase[order * LONGITUDES + longitude];
    partial[longitude % 4u] += source[start + longitude] * vec2<f32>(phase.x, -phase.y);
  }
  let sum = (partial[0] + partial[1]) + (partial[2] + partial[3]);
  series[globalId.x] = sum * ${longitudeStep};
}

@compute @workgroup_size(${WORKGROUP_SIZE})
fn analyzeLatitude(@builtin(global_invocation_id) globalId: vec3<u32>) {
  let mode = globalId.x;
  if (mode >= MODES) { return; }
  let order = modeOrder(mode);
  var partial: array<vec2<f32>, 4>;
  for (var latitude = 0u; latitude < LATITUDES; latitude += 1u) {
    let factor = tables.weights[latitude] * tables.basis[latitude * MODES + mode];
    partial[latitude % 4u] += factor * series[latitude * ORDERS + order];
  }
  let sum = (partial[0] + partial[1]) + (partial[2] + partial[3]);
  storeMode(mode, order, sum);
}

@compute @workgroup_size(${WORKGROUP_SIZE})
fn analyzeVectorLatitude(@builtin(global_invocation_id) globalId: vec3<u32>) {
  let mode = globalId.x;
  if (mode >= MODES) { return; }
  let order = modeOrder(mode);
  var vorticity = vec2<f32>(0.0);
  var divergence = vec2<f32>(0.0);
  if (mode != 0u) {
    for (var latitude = 0u; latitude < LATITUDES; latitude += 1u) {
      let basisIndex = latitude * MODES + mode;
      let eastWeight = tables.east[basisIndex] * tables.weights[latitude];
      let northWeight = tables.north[basisIndex] * tables.weights[latitude];
      let index = latitude * ORDERS + order;
      let east = series[index];
      let north = series[SERIES_LENGTH + index];
      vorticity += northWeight * east + eastWeight * rotateComplex(north);
      divergence += eastWeight * rotateComplex(east) - northWeight * north;
    }
  }
  storeMode(mode, order, vorticity);
  storeMode(MODES + mode, order, divergence);
}

@compute @workgroup_size(${WORKGROUP_SIZE})
fn synthesizeLatitude(@builtin(global_invocation_id) globalId: vec3<u32>) {
  let index = globalId.x;
  if (index >= SERIES_LENGTH) { return; }
  let latitude = index / ORDERS;
  let order = index % ORDERS;
  var partial: array<vec2<f32>, 4>;
  for (var degree = order; degree < ORDERS; degree += 1u) {
    let mode = degree * (degree + 1u) / 2u + order;
    partial[degree % 4u] += tables.basis[latitude * MODES + mode] * loadMode(mode);
  }
  series[index] = (partial[0] + partial[1]) + (partial[2] + partial[3]);
}

@compute @workgroup_size(${WORKGROUP_SIZE})
fn synthesizeVectorLatitude(@builtin(global_invocation_id) globalId: vec3<u32>) {
  let index = globalId.x;
  if (index >= SERIES_LENGTH) { return; }
  let latitude = index / ORDERS;
  let order = index % ORDERS;
  var east = vec2<f32>(0.0);
  var north = vec2<f32>(0.0);
  for (var degree = max(1u, order); degree < ORDERS; degree += 1u) {
    let mode = degree * (degree + 1u) / 2u + order;
    let basisIndex = latitude * MODES + mode;
    let eastFactor = tables.east[basisIndex];
    let northFactor = tables.north[basisIndex];
    if (RESTORE_WIND != 0u) {
      ${stock ? `let factors = tables.stockWind[basisIndex];
      let vorticity = loadMode(mode);
      let divergence = loadMode(MODES + mode);
      east += factors.y * vorticity;
      east += factors.x * rotateComplex(divergence);
      north += factors.x * rotateComplex(vorticity);
      north -= factors.y * divergence;` : `
      let stream = tables.inverseLaplacian[degree] * loadMode(mode);
      let potential = tables.inverseLaplacian[degree] * loadMode(MODES + mode);
      east += eastFactor * rotateComplex(potential) - northFactor * stream;
      north += northFactor * potential + eastFactor * rotateComplex(stream);`}
    } else {
      let coefficient = loadMode(mode);
      ${stock ? `east += tables.basis[basisIndex] * rotateComplex(coefficient);
      north += tables.stockMeridionalGradient[basisIndex] * coefficient;` : `
      east += eastFactor * rotateComplex(coefficient);
      north += northFactor * coefficient;`}
    }
  }
  ${stock ? `if (RESTORE_WIND == 0u) { east *= f32(order) * ${1 / radiusM}; }` : ''}
  series[index] = east;
  series[SERIES_LENGTH + index] = north;
}

@compute @workgroup_size(${WORKGROUP_SIZE})
fn synthesizeLongitude(@builtin(global_invocation_id) globalId: vec3<u32>) {
  if (globalId.x >= POINTS * CHANNELS) { return; }
  let index = globalId.x % POINTS;
  let row = (globalId.x / POINTS) * SERIES_LENGTH + (index / LONGITUDES) * ORDERS;
  let longitude = index % LONGITUDES;
  var partial: array<f32, 4>;
  partial[0] = series[row].x;
  for (var order = 1u; order < ORDERS; order += 1u) {
    let coefficient = series[row + order];
    let phase = tables.phase[order * LONGITUDES + longitude];
    partial[order % 4u] += 2.0 * (coefficient.x * phase.x - coefficient.y * phase.y);
  }
  output[globalId.x] = (partial[0] + partial[1]) + (partial[2] + partial[3]);
}
`
}

/** Pack the float32 coefficient tables for the stock vector transforms and tendency projection. */
function stockCoefficientTables({ basis, grid }: SpectralTables, inverseLaplacian: Float64Array, latitudeCosines: readonly number[]) {
  const projection = new Float32Array(2 * basis.scalar.length)
  const wind = new Float32Array(2 * basis.scalar.length)
  const meridionalGradient = new Float32Array(basis.scalar.length)
  for (const [latitude, weight] of grid.latitudeWeights.entries()) {
    const cosine = latitudeCosines[latitude]
    const row = latitude * T21_MODE_COUNT
    for (let degree = 0; degree <= T21_TRUNCATION; degree++) {
      for (let order = 0; order <= degree; order++) {
        const index = row + degree * (degree + 1) / 2 + order
        if (latitude < grid.latitudesRad.length / 2) {
          const scalarWeight = basis.scalar[index] * weight
          projection[4 * index] = scalarWeight
          projection[4 * index + 1] = basis.east[index] * (weight / cosine)
          projection[4 * index + 2] = basis.north[index] * (weight / cosine)
          projection[4 * index + 3] = degree > 0 ? (scalarWeight / (cosine * cosine)) / -inverseLaplacian[degree] : 0
        }
        wind[2 * index] = (basis.east[index] * cosine) * inverseLaplacian[degree]
        wind[2 * index + 1] = (-basis.north[index] * cosine) * inverseLaplacian[degree]
        meridionalGradient[index] = basis.north[index] / cosine
      }
    }
  }
  return [projection, wind, meridionalGradient]
}

/** Initialize a batched spectral transform backend on the supplied GPU device. */
export async function createT21WebGpuTransform(device: GPUDevice, radiusM: number, profile: 'standard' | 'stock' = 'standard') {
  const tables = createT21SpectralTables(radiusM)
  const { grid, cosine, sine, basis } = tables
  const stock = profile === 'stock'
  const stockFft = stock && grid.longitudesRad.length === 64
  const stockLatitude = stock ? stockLatitudeWebGpuStages() : ''
  const stockLongitude = stockFft ? stockLongitudeWebGpuStages(tables.longitudeStep) : ''
  const module = device.createShaderModule({ label: 'EPS spectral transform', code: shader(tables, stock, radiusM) + stockLongitude + stockLatitude })
  const { messages } = await module.getCompilationInfo()
  const errors = messages.filter(message => message.type === 'error')
  if (errors.length > 0) {
    throw new Error(errors.map(error => `EPS WGSL ${error.lineNum}:${error.linePos}: ${error.message}`).join('\n'))
  }
  const bufferTypes = ['read-only-storage', 'read-only-storage', 'storage', 'storage'] as const
  const bindGroupLayout = device.createBindGroupLayout({
    entries: bufferTypes.map((type, binding) => ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type } })),
  })
  const layout = device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] })
  /** Create one compute pipeline with the shared spectral layout. */
  const pipeline = (entryPoint: string, constants?: Record<string, number>) =>
    device.createComputePipelineAsync({ layout, compute: { module, entryPoint, constants } })
  /** Select the forward or inverse longitude transform for the configured profile. */
  const longitudePipeline = (operation: 'analyze' | 'synthesize', channels = 1) => stockFft
    ? pipeline(operation === 'analyze' ? 'stockAnalyzeLongitude' : 'stockSynthesizeLongitude')
    : pipeline(operation === 'analyze' ? 'analyzeLongitude' : 'synthesizeLongitude', { CHANNELS: channels })
  const [analyzeLongitude, analyzeLatitude, synthesizeLatitude, synthesizeLongitude,
    analyzeVectorLongitude, analyzeVectorLatitude, gradientLatitude, windLatitude, synthesizeVectorLongitude,
    transportLatitude, momentumLatitude] = await Promise.all([
    longitudePipeline('analyze'), pipeline(stock ? 'stockAnalyzeLatitude' : 'analyzeLatitude'),
    pipeline(stock ? 'stockSynthesizeLatitude' : 'synthesizeLatitude'), longitudePipeline('synthesize'),
    longitudePipeline('analyze', 2), pipeline(stock ? 'stockAnalyzeVectorLatitude' : 'analyzeVectorLatitude'),
    pipeline('synthesizeVectorLatitude'), pipeline('synthesizeVectorLatitude', { RESTORE_WIND: 1 }), longitudePipeline('synthesize', 2),
    stock ? pipeline('stockProjectTendency') : undefined,
    stock ? pipeline('stockProjectTendency', { STOCK_MOMENTUM: 1 }) : undefined,
  ])
  const analyzeTendencyLongitude = !stock || stockFft ? analyzeLongitude : await longitudePipeline('analyze', 3)
  const phaseLength = 2 * cosine.length
  const inverseLaplacian = Float64Array.from({ length: T21_TRUNCATION + 1 }, (_, degree) =>
    degree === 0 ? 0 : 1 / (-degree * (degree + 1) / radiusM ** 2),
  )
  const coefficientsParts: ArrayLike<number>[] = [basis.scalar, basis.east, basis.north, grid.latitudeWeights, inverseLaplacian]
  const latitudeCosines = grid.latitudeSines.map(latitudeSine => Math.sqrt(1 - latitudeSine ** 2))
  if (stock) {
    const [projection, wind, meridionalGradient] = stockCoefficientTables(tables, inverseLaplacian, latitudeCosines)
    coefficientsParts.push(projection)
    // The WGSL wind table starts on a vec2 boundary. T42 has 43 scalar inverse-Laplacian entries.
    const windOffset = coefficientsParts.reduce((size, part) => size + part.length, phaseLength)
    if (windOffset % 2) coefficientsParts.push([0])
    coefficientsParts.push(wind, meridionalGradient)
  }
  const coefficientCount = coefficientsParts.reduce((size, part) => size + part.length, phaseLength)
  // The storage struct itself also has the alignment of its vec2 members.
  const packed = new Float32Array(coefficientCount + coefficientCount % 2)
  for (let index = 0; index < cosine.length; index++) {
    packed[2 * index] = cosine[index]
    packed[2 * index + 1] = sine[index]
  }
  let offset = phaseLength
  for (const part of coefficientsParts) {
    packed.set(part, offset)
    offset += part.length
  }

  const spectralValues = 2 * T21_MODE_COUNT
  const maxBytes = 2 * Math.max(grid.points, spectralValues) * FLOAT_BYTES
  const seriesLength = grid.latitudesRad.length * (cosine.length / grid.longitudesRad.length)
  const longitudeAnalysisInvocations = stockFft ? grid.points : seriesLength
  const coefficients = device.createBuffer({ label: 'EPS spectral tables', size: packed.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
  const source = device.createBuffer({ size: stock ? 3 * grid.points * FLOAT_BYTES : maxBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
  const series = device.createBuffer({ size: (stock ? 6 : 4) * seriesLength * FLOAT_BYTES, usage: GPUBufferUsage.STORAGE })
  const target = device.createBuffer({ size: maxBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
  const readback = device.createBuffer({ size: maxBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
  const bindings = device.createBindGroup({
    layout: bindGroupLayout,
    entries: [coefficients, source, series, target].map((buffer, binding) => ({ binding, resource: { buffer } })),
  })
  device.queue.writeBuffer(coefficients, 0, packed)
  let busy = false
  let destroyed = false
  let readbacks = 0
  let upload: GPUBuffer | undefined
  let batchReadback: GPUBuffer | undefined

  /** Reuse a large enough GPU buffer or replace it and release the old one. */
  function ensureBuffer(buffer: GPUBuffer | undefined, size: number, usage: GPUBufferUsageFlags) {
    if (buffer && buffer.size >= size) return buffer
    const next = device.createBuffer({ size, usage })
    buffer?.destroy()
    return next
  }

  /** Encode the same latitude and longitude stages for hosted and resident inputs. */
  function encodeStages(encoder: GPUCommandEncoder, stages: readonly ComputeStage[]) {
    for (const [stage, count] of stages) {
      const pass = encoder.beginComputePass()
      pass.setPipeline(stage)
      pass.setBindGroup(0, bindings)
      pass.dispatchWorkgroups(Math.ceil(count / WORKGROUP_SIZE))
      pass.end()
    }
  }

  /** Submit the queued transform commands and decode their packed float32 readback. */
  async function dispatch(jobs: readonly TransformCommand[]) {
    if (destroyed) throw new Error('EPS WebGPU transform is destroyed')
    if (busy) throw new Error('EPS WebGPU transform is already running')
    if (jobs.length === 0) return []
    busy = true
    try {
      const size = jobs.reduce((sum, job) => sum + job.outputLength * FLOAT_BYTES, 0)
      const readTarget = jobs.length > 1
        ? (batchReadback = ensureBuffer(batchReadback, size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ))
        : readback
      const commands = device.createCommandEncoder()
      let inputOffset = 0
      let outputOffset = 0
      if (jobs.length > 1) {
        const inputs = new Float32Array(jobs.reduce((sum, job) => sum + job.input.length, 0))
        for (const { input } of jobs) {
          inputs.set(input, inputOffset)
          inputOffset += input.length
        }
        upload = ensureBuffer(upload, inputs.byteLength, GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC)
        device.queue.writeBuffer(upload, 0, inputs)
      } else {
        device.queue.writeBuffer(source, 0, jobs[0].input)
      }
      inputOffset = 0
      for (const { input, stages, outputLength } of jobs) {
        if (jobs.length > 1 && upload) commands.copyBufferToBuffer(upload, inputOffset, source, 0, input.byteLength)
        encodeStages(commands, stages)
        const outputBytes = outputLength * FLOAT_BYTES
        commands.copyBufferToBuffer(target, 0, readTarget, outputOffset, outputBytes)
        inputOffset += input.byteLength
        outputOffset += outputBytes
      }
      device.queue.submit([commands.finish()])
      await readTarget.mapAsync(GPUMapMode.READ, 0, size)
      readbacks++
      try {
        const range = readTarget.getMappedRange(0, size)
        outputOffset = 0
        return jobs.map(({ outputLength }) => {
          const values = Float64Array.from(new Float32Array(range, outputOffset, outputLength))
          outputOffset += outputLength * FLOAT_BYTES
          return values
        })
      } finally {
        readTarget.unmap()
      }
    } finally {
      busy = false
    }
  }

  /** Append the live map fields to an existing command buffer from on-device spectra. */
  function encodeTemperatureAndWind(encoder: GPUCommandEncoder, spectra: GpuTemperatureWindSpectra, output: GPUBuffer) {
    const spectrumBytes = spectralValues * FLOAT_BYTES
    const planeBytes = grid.points * FLOAT_BYTES
    encoder.copyBufferToBuffer(spectra.buffer, spectra.temperatureOffsetBytes, source, 0, spectrumBytes)
    encodeStages(encoder, [[synthesizeLatitude, seriesLength], [synthesizeLongitude, grid.points]])
    encoder.copyBufferToBuffer(target, 0, output, 0, planeBytes)
    encoder.copyBufferToBuffer(spectra.buffer, spectra.vorticityOffsetBytes, source, 0, spectrumBytes)
    encoder.copyBufferToBuffer(spectra.buffer, spectra.divergenceOffsetBytes, source, spectrumBytes, spectrumBytes)
    encodeStages(encoder, [[windLatitude, seriesLength], [synthesizeVectorLongitude, 2 * grid.points]])
    encoder.copyBufferToBuffer(target, 0, output, planeBytes, 2 * planeBytes)
  }

  /** Decode the three display planes with the same temperature and wind scaling as the stock transform. */
  function readTemperatureAndWind(values: Float32Array, referenceTemperatureK: number, samples = 1) {
    const temperatureK = values.subarray(0, grid.points).map(value => value / samples + referenceTemperatureK)
    const windEastMs = values.slice(grid.points, 2 * grid.points)
    const windNorthMs = values.slice(2 * grid.points)
    if (stock || samples !== 1) {
      for (let point = 0; point < grid.points; point++) {
        const cosine = stock ? latitudeCosines[Math.floor(point / grid.longitudesRad.length)] : 1
        windEastMs[point] /= cosine * samples
        windNorthMs[point] /= cosine * samples
      }
    }
    return { temperatureK, windEastMs, windNorthMs }
  }

  /** Pack complex spectral inputs into the GPU's channel-major float32 layout. */
  function packSpectra(...spectra: RealSpectrum[]) {
    const input = new Float32Array(spectralValues * spectra.length)
    for (const [channel, spectrum] of spectra.entries()) {
      requireSpectrum(spectrum)
      for (let mode = 0; mode < T21_MODE_COUNT; mode++) {
        const index = channel * spectralValues + 2 * mode
        input[index] = spectrum.real[mode]
        input[index + 1] = spectrum.imaginary[mode]
      }
    }
    return input
  }

  /** Decode one spectral channel into separate real and imaginary arrays. */
  function readSpectrum(values: Float64Array, offset = 0): RealSpectrum {
    const real = new Float64Array(T21_MODE_COUNT)
    const imaginary = new Float64Array(T21_MODE_COUNT)
    for (let mode = 0; mode < T21_MODE_COUNT; mode++) {
      real[mode] = values[offset + 2 * mode]
      imaginary[mode] = values[offset + 2 * mode + 1]
    }
    return { real, imaginary }
  }

  /** Build the GPU job for a two-component grid reconstruction. */
  function synthesizeVector(input: Float32Array<ArrayBuffer>, latitude: GPUComputePipeline,
    kind: 'wind' | 'gradient'): TransformJob<HorizontalVector> {
    return {
      input, stages: [[latitude, seriesLength], [synthesizeVectorLongitude, 2 * grid.points]], outputLength: 2 * grid.points,
      /** Restore the eastward and northward components and undo stock cosine weighting. */
      decode(values) {
        const east = values.subarray(0, grid.points)
        const north = values.subarray(grid.points)
        if (stock) {
          for (let point = 0; point < grid.points; point++) {
            const cosine = latitudeCosines[Math.floor(point / grid.longitudesRad.length)]
            east[point] /= cosine
            north[point] = kind === 'wind' ? north[point] / cosine : north[point] * cosine
          }
        }
        return { east, north }
      },
    }
  }

  /** Pack one grid field at its channel offset with the requested cosine weighting. */
  function packGridChannel(input: Float32Array, channel: number, field: Float64Array, cosinePower: 0 | 1 | 2) {
    requireGridField(field)
    const offset = channel * grid.points
    if (cosinePower === 0) {
      input.set(field, offset)
      return
    }
    const longitudes = grid.longitudesRad.length
    for (const [latitude, cosine] of latitudeCosines.entries()) {
      const weight = cosinePower === 1 ? cosine : cosine * cosine
      const start = latitude * longitudes
      for (let point = start; point < start + longitudes; point++) {
        input[offset + point] = field[point] * weight
      }
    }
  }

  const makeJob = {
    /** Build the scalar analysis job, with mean centering on the non-stock profile. */
    analyze(field: Float64Array): TransformJob<RealSpectrum> {
      requireGridField(field)
      let uniformOffset = 0
      if (!stock) {
        let minimum = Infinity
        let maximum = -Infinity
        for (const value of field) {
          minimum = Math.min(minimum, value)
          maximum = Math.max(maximum, value)
        }
        uniformOffset = minimum / 2 + maximum / 2
      }
      const uniformCoefficient = uniformOffset / basis.scalar[0]
      return {
        input: Float32Array.from(field, value => value - uniformOffset),
        stages: [[analyzeLongitude, longitudeAnalysisInvocations], [analyzeLatitude, T21_MODE_COUNT]],
        outputLength: spectralValues,
        /** Restore the scalar spectrum and add back the uniform offset in the mean mode. */
        decode(values) {
          const spectrum = readSpectrum(values)
          spectrum.real[0] += uniformCoefficient
          return spectrum
        },
      }
    },
    /** Build the scalar grid reconstruction job for one spectrum. */
    synthesize(spectrum: RealSpectrum): TransformJob<Float64Array> {
      return {
        input: packSpectra(spectrum), stages: [[synthesizeLatitude, seriesLength], [synthesizeLongitude, grid.points]],
        outputLength: grid.points,
        /** Return the reconstructed grid values as read back. */
        decode: values => values,
      }
    },
    /** Build the eastward and northward gradient reconstruction job. */
    gradient(spectrum: RealSpectrum) {
      return synthesizeVector(packSpectra(spectrum), gradientLatitude, 'gradient')
    },
    /** Build the job that projects a grid vector to spectral vorticity and divergence. */
    analyzeVector({ east, north }: HorizontalVector): TransformJob<{ vorticity: RealSpectrum; divergence: RealSpectrum }> {
      const input = new Float32Array(2 * grid.points)
      packGridChannel(input, 0, east, stock ? 1 : 0)
      packGridChannel(input, 1, north, stock ? 1 : 0)
      return {
        input, stages: [[analyzeVectorLongitude, 2 * longitudeAnalysisInvocations], [analyzeVectorLatitude, T21_MODE_COUNT]],
        outputLength: 2 * spectralValues,
        /** Unpack the two spectral outputs as vorticity and divergence. */
        decode: values => ({ vorticity: readSpectrum(values), divergence: readSpectrum(values, spectralValues) }),
      }
    },
    /** Build a horizontal wind reconstruction job from two input spectra. */
    windFromVorticityDivergence(vorticity: RealSpectrum, divergence: RealSpectrum) {
      return synthesizeVector(packSpectra(vorticity, divergence), windLatitude, 'wind')
    },
  }

  /** Wrap a command builder as an asynchronous, single-job transform. */
  function single<Args extends unknown[], Result>(create: (...args: Args) => TransformJob<Result>) {
    return async (...args: Args) => {
      const job = create(...args)
      const [values] = await dispatch([job])
      return job.decode(values)
    }
  }

  /** Pack a stock momentum or tracer-flux tendency and select its projection kernels. */
  function tendencyCommand({ scalar, vector: { east, north } }: StockTendencyFields,
    latitude: GPUComputePipeline, momentum: boolean): TransformCommand {
    const input = new Float32Array(3 * grid.points)
    packGridChannel(input, 0, scalar, momentum ? 2 : 0)
    packGridChannel(input, 1, east, 1)
    packGridChannel(input, 2, north, 1)
    return { input, stages: [[analyzeTendencyLongitude, 3 * longitudeAnalysisInvocations], [latitude, T21_MODE_COUNT]],
      outputLength: (momentum ? 2 : 1) * spectralValues }
  }

  /** Project the stock scalar, momentum and transport tendencies in a shared GPU submission. */
  async function projectStockTendencies(operations: StockTendencyBatch): Promise<StockTendencySpectra> {
    if (!transportLatitude || !momentumLatitude) throw new Error('Expected the stock spectral profile')
    const scalar = operations.scalar?.map(makeJob.analyze) ?? []
    const transport = operations.transport?.map(fields => tendencyCommand(fields, transportLatitude, false)) ?? []
    const momentum = operations.momentum?.map(fields => tendencyCommand(fields, momentumLatitude, true)) ?? []
    const values = await dispatch([...scalar, ...transport, ...momentum])
    return {
      scalar: scalar.map(({ decode }, index) => decode(values[index])),
      transport: transport.map((_, index) => readSpectrum(values[scalar.length + index])),
      momentum: momentum.map((_, index) => {
        const result = values[scalar.length + transport.length + index]
        return { divergence: readSpectrum(result), vorticity: readSpectrum(result, spectralValues) }
      }),
    }
  }

  /** Collect all requested transform jobs into a batch and return their results by operation. */
  async function batch(operations: DryTransformBatch): Promise<DryTransformResults> {
    const jobs: TransformCommand[] = []
    /** Append jobs of one operation and return a reader for that operation's result slice. */
    function collect<Args extends unknown[], Result>(create: (...args: Args) => TransformJob<Result>, inputs?: readonly Args[]) {
      const first = jobs.length
      const selected = (inputs ?? []).map(args => create(...args))
      for (const job of selected) jobs.push(job)
      return (values: readonly Float64Array[]) => selected.map((job, index) => job.decode(values[first + index]))
    }
    const analyze = collect(makeJob.analyze, operations.analyze)
    const synthesize = collect(makeJob.synthesize, operations.synthesize)
    const gradient = collect(makeJob.gradient, operations.gradient)
    const analyzeVector = collect(makeJob.analyzeVector, operations.analyzeVector)
    const wind = collect(makeJob.windFromVorticityDivergence, operations.windFromVorticityDivergence)
    const values = await dispatch(jobs)
    return {
      analyze: analyze(values), synthesize: synthesize(values), gradient: gradient(values),
      analyzeVector: analyzeVector(values), windFromVorticityDivergence: wind(values),
    }
  }

  return {
    analyze: single(makeJob.analyze), synthesize: single(makeJob.synthesize), gradient: single(makeJob.gradient),
    analyzeVector: single(makeJob.analyzeVector), windFromVorticityDivergence: single(makeJob.windFromVorticityDivergence),
    batch,
    encodeTemperatureAndWind, readTemperatureAndWind,
    projectStockTendencies: stock ? projectStockTendencies : undefined,
    /** Report the number of GPU result transfers completed by this transform. */
    get readbackCount() { return readbacks },
    /** Release the GPU buffers once the transform backend is idle. */
    destroy() {
      if (busy) throw new Error('EPS WebGPU transform is already running')
      if (destroyed) return
      destroyed = true
      for (const buffer of [coefficients, source, series, target, readback]) buffer.destroy()
      upload?.destroy()
      batchReadback?.destroy()
    },
  }
}
