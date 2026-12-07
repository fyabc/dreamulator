import type { AsyncDryTransform, createT21DryCore, DryCoreState } from './dryCore'
import { GRAVITY_FIELD_COUNT, gravityFields } from './gravityWaves'
import { T21_MODE_COUNT } from './spectralTransform'
import { createT21WebGpuTransform } from './spectralWebGpu'

const WORKGROUP_SIZE = 64
const COMPLEX_VALUES = T21_MODE_COUNT * GRAVITY_FIELD_COUNT
const STATE_BYTES = COMPLEX_VALUES * 2 * Float32Array.BYTES_PER_ELEMENT

const shader = `
@group(0) @binding(0) var<storage, read> coefficients: array<f32>;
@group(0) @binding(1) var<storage, read> input: array<vec2<f32>>;
@group(0) @binding(2) var<storage, read_write> output: array<vec2<f32>>;

@compute @workgroup_size(${WORKGROUP_SIZE})
fn advance(@builtin(global_invocation_id) globalId: vec3<u32>) {
  let width = ${GRAVITY_FIELD_COUNT}u;
  let mode = globalId.x / width;
  if (mode == 0u || mode >= ${T21_MODE_COUNT}u) { return; }
  let row = globalId.x % width;
  if (row == 0u) { return; }
  var degree = 1u;
  var next = 3u;
  while (mode >= next) {
    degree += 1u;
    next += degree + 1u;
  }
  let first = ((degree - 1u) * width + row) * width;
  var result = vec2<f32>(0.0);
  for (var column = 0u; column < width; column += 1u) {
    result += coefficients[first + column] * input[mode * width + column];
  }
  output[globalId.x] = result;
}
`

/** Pack the pressure, divergence and temperature modes for upload to the float32 gravity kernel. */
function pack(state: DryCoreState) {
  const packed = new Float32Array(COMPLEX_VALUES * 2)
  for (const [field, spectrum] of gravityFields(state).entries()) {
    for (let mode = 1; mode < T21_MODE_COUNT; mode++) {
      const index = 2 * (mode * GRAVITY_FIELD_COUNT + field)
      packed[index] = spectrum.real[mode]
      packed[index + 1] = spectrum.imaginary[mode]
    }
  }
  return packed
}

/** Reconstruct the updated gravity fields while carrying through the other spectra from the input. */
function unpack(packed: Float32Array, input: DryCoreState): DryCoreState {
  const fields = gravityFields(input).slice(1).map((spectrum, field) => {
    const real = new Float64Array(T21_MODE_COUNT)
    const imaginary = new Float64Array(T21_MODE_COUNT)
    real[0] = spectrum.real[0]
    imaginary[0] = spectrum.imaginary[0]
    for (let mode = 1; mode < T21_MODE_COUNT; mode++) {
      const index = 2 * (mode * GRAVITY_FIELD_COUNT + field + 1)
      real[mode] = packed[index]
      imaginary[mode] = packed[index + 1]
    }
    return { real, imaginary }
  })
  return {
    surfacePressureAnomalyPa: input.surfacePressureAnomalyPa,
    layers: input.layers.map((layer, index) => ({
      vorticity: layer.vorticity,
      divergence: fields[index],
      temperatureAnomalyK: fields[index + input.layers.length],
    })),
  }
}

/** Build diagnostic transform operators that run just the selected operation group on the GPU. */
function selectSpectralGroup(gpu: Awaited<ReturnType<typeof createT21WebGpuTransform>>,
  cpu: ReturnType<typeof createT21DryCore>['transform'], group: 'scalar' | 'vector'): AsyncDryTransform {
  const scalar = group === 'scalar'
  return {
    /** Project a scalar grid field using the selected scalar backend. */
    analyze: scalar ? gpu.analyze : async field => cpu.analyze(field),
    /** Reconstruct a scalar grid field using the selected scalar backend. */
    synthesize: scalar ? gpu.synthesize : async spectrum => cpu.synthesize(spectrum),
    /** Reconstruct a scalar gradient using the selected vector backend. */
    gradient: scalar ? async spectrum => cpu.gradient(spectrum) : gpu.gradient,
    /** Project a grid wind to spectra using the selected vector backend. */
    analyzeVector: scalar ? async field => cpu.analyzeVector(field) : gpu.analyzeVector,
    /** Reconstruct wind from vorticity and divergence using the selected vector backend. */
    windFromVorticityDivergence: scalar ? async (...args) => cpu.windFromVorticityDivergence(...args) : gpu.windFromVorticityDivergence,
    /** Dispatch the selected transform group to the GPU and compute the complementary group on the CPU. */
    async batch({ analyze, synthesize, gradient, analyzeVector, windFromVorticityDivergence }) {
      const results = await gpu.batch(scalar ? { analyze, synthesize } : { gradient, analyzeVector, windFromVorticityDivergence })
      return scalar ? {
        ...results,
        gradient: (gradient ?? []).map(args => cpu.gradient(...args)),
        analyzeVector: (analyzeVector ?? []).map(args => cpu.analyzeVector(...args)),
        windFromVorticityDivergence: (windFromVorticityDivergence ?? []).map(args => cpu.windFromVorticityDivergence(...args)),
      } : {
        ...results,
        analyze: (analyze ?? []).map(args => cpu.analyze(...args)),
        synthesize: (synthesize ?? []).map(args => cpu.synthesize(...args)),
      }
    },
  }
}

/** Initialize the WebGPU resources for the semi-implicit dry stepper. */
export async function createT21DryWebGpuStepper(
  core: ReturnType<typeof createT21DryCore>, device: GPUDevice, stepS: number,
  options: { spectralOnGpu?: boolean; serialSpectral?: boolean; gpuSpectralGroup?: 'scalar' | 'vector' } = {},
) {
  const matrices = Float32Array.from(core.gravityHalfStepMatrices(stepS))
  const pipeline = await device.createComputePipelineAsync({
    layout: 'auto', compute: { module: device.createShaderModule({ code: shader }), entryPoint: 'advance' },
  })
  const spectral = options.spectralOnGpu ? await createT21WebGpuTransform(device, core.radiusM) : undefined
  const selected = spectral && options.gpuSpectralGroup ? selectSpectralGroup(spectral, core.transform, options.gpuSpectralGroup) : spectral
  const operators = selected && options.serialSpectral ? { ...selected, batch: undefined } : selected
  const coefficients = device.createBuffer({ size: matrices.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
  const input = device.createBuffer({ size: STATE_BYTES, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
  const output = device.createBuffer({ size: STATE_BYTES, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
  const readback = device.createBuffer({ size: STATE_BYTES, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
  device.queue.writeBuffer(coefficients, 0, matrices)
  const bindings = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0), entries: [coefficients, input, output].map((buffer, binding) => ({
      binding, resource: { buffer },
    })),
  })
  let busy = false
  let destroyed = false
  let gravityReadbacks = 0

  /** Dispatch and read back one gravity-wave half step. */
  async function advanceHalf(state: DryCoreState) {
    device.queue.writeBuffer(input, 0, pack(state))
    const commands = device.createCommandEncoder()
    const pass = commands.beginComputePass()
    pass.setPipeline(pipeline)
    pass.setBindGroup(0, bindings)
    pass.dispatchWorkgroups(Math.ceil(COMPLEX_VALUES / WORKGROUP_SIZE))
    pass.end()
    commands.copyBufferToBuffer(output, 0, readback, 0, STATE_BYTES)
    device.queue.submit([commands.finish()])
    await readback.mapAsync(GPUMapMode.READ)
    gravityReadbacks++
    try {
      const next = unpack(new Float32Array(readback.getMappedRange()), state)
      return { ...next, surfacePressureAnomalyPa: core.gravityPressure(state, next, stepS / 2) }
    } finally {
      readback.unmap()
    }
  }

  /** Reject concurrent use of the shared GPU buffers and calls after the stepper is destroyed. */
  async function run<Result>(advance: () => Promise<Result>) {
    if (destroyed || busy) throw new Error('T21 WebGPU stepper is destroyed or busy')
    busy = true
    try {
      return await advance()
    } finally {
      busy = false
    }
  }

  return {
    stepS,
    /** Advance one dry time step with the configured gravity and spectral operators. */
    step: (state: DryCoreState, vaporMixingRatioKgPerKg?: Float64Array) =>
      run(() => core.stepSemiImplicitWithGravity(state, stepS, advanceHalf, operators, undefined, vaporMixingRatioKgPerKg)),
    /** Advance one dry time step and retain integrated layer mass transfers. */
    stepWithMassTransfers: (state: DryCoreState, vaporMixingRatioKgPerKg?: Float64Array) =>
      run(() => core.stepWithMassTransfersAndGravity(state, stepS, advanceHalf, operators, vaporMixingRatioKgPerKg)),
    spectralBatch: spectral && ((request: Parameters<NonNullable<AsyncDryTransform['batch']>>[0]) =>
      run(() => spectral.batch(request))),
    /** Report the combined gravity-wave and spectral GPU readbacks. */
    get readbackCount() { return gravityReadbacks + (spectral?.readbackCount ?? 0) },
    /** Release the shared buffers and spectral operators once the stepper is idle. */
    destroy() {
      if (busy) throw new Error('T21 WebGPU stepper is busy')
      if (destroyed) return
      destroyed = true
      spectral?.destroy()
      for (const buffer of [coefficients, input, output, readback]) buffer.destroy()
    },
  }
}
