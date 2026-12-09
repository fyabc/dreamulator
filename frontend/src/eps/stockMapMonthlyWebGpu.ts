import { T21_MODE_COUNT } from './spectralTransform'
import type { createT21WebGpuTransform } from './spectralWebGpu'

type SpectralTransform = Awaited<ReturnType<typeof createT21WebGpuTransform>>
type Spectra = Parameters<SpectralTransform['encodeTemperatureAndWind']>[1]

/** Sum post-step spectra on the device. The temperature and wind transforms are linear. */
export async function createStockMapMonthlyWebGpu(device: GPUDevice, spectra: Spectra) {
  const valuesPerPlane = 2 * T21_MODE_COUNT
  const planeBytes = valuesPerPlane * Float32Array.BYTES_PER_ELEMENT
  const wgsl = device.createShaderModule({ label: 'EPS monthly spectra', code: `
@group(0) @binding(0) var<storage, read> current: array<f32>;
@group(0) @binding(1) var<storage, read_write> sums: array<f32>;

@compute @workgroup_size(64)
fn sample(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= ${valuesPerPlane}u) { return; }
  sums[i] += current[${spectra.temperatureOffsetBytes / 4}u + i];
  sums[${valuesPerPlane}u + i] += current[${spectra.vorticityOffsetBytes / 4}u + i];
  sums[${2 * valuesPerPlane}u + i] += current[${spectra.divergenceOffsetBytes / 4}u + i];
}
` })
  const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: wgsl, entryPoint: 'sample' } })
  const buffer = device.createBuffer({ label: 'EPS monthly spectrum sums', size: 3 * planeBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST })
  const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
    { binding: 0, resource: { buffer: spectra.buffer } }, { binding: 1, resource: { buffer } },
  ] })
  const totals: Spectra = { buffer, temperatureOffsetBytes: 0, vorticityOffsetBytes: planeBytes,
    divergenceOffsetBytes: 2 * planeBytes }

  return {
    /** Sample exactly one completed formal step without changing the solver state. */
    encodeSample(encoder: GPUCommandEncoder) {
      const pass = encoder.beginComputePass()
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, group)
      pass.dispatchWorkgroups(Math.ceil(valuesPerPlane / 64))
      pass.end()
    },
    /** Reconstruct the accumulated fields once and start the next month at zero. */
    encodeOutput(encoder: GPUCommandEncoder, spectral: SpectralTransform, output: GPUBuffer) {
      spectral.encodeTemperatureAndWind(encoder, totals, output)
      encoder.clearBuffer(buffer)
    },
  }
}
