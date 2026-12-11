import { T21_MODE_COUNT } from './spectralTransform'
import type { createT21WebGpuTransform } from './spectralWebGpu'
import type { createStockColumnWebGpu } from './stockLongwaveWebGpu'
import type { createStockSeaLevelPressure } from './stockSeaLevelPressure'

type SpectralTransform = Awaited<ReturnType<typeof createT21WebGpuTransform>>
type Spectra = Parameters<SpectralTransform['encodeTemperatureAndWind']>[1]
type Columns = NonNullable<Awaited<ReturnType<typeof createStockColumnWebGpu>>['batched']>['surfaceClimateView']
const floatBytes = Float32Array.BYTES_PER_ELEMENT
const temperatureOriginK = 273.15

/** Accumulate display spectra and the column's surface diagnostics on the device. */
export async function createStockMapMonthlyWebGpu(device: GPUDevice, spectra: Spectra & { logPressureOffsetBytes: number },
  columns: Columns, points: number, reducePressure: ReturnType<typeof createStockSeaLevelPressure>) {
  const valuesPerPlane = 2 * T21_MODE_COUNT
  const planeBytes = valuesPerPlane * floatBytes
  const spectralValues = 3 * valuesPerPlane
  const pressureOffsetBytes = spectralValues * floatBytes
  const surfaceOffsetBytes = pressureOffsetBytes + planeBytes
  const surfaceBytes = 2 * points * floatBytes
  const energyOffsetBytes = surfaceOffsetBytes + surfaceBytes
  const energyBytes = 2 * points * floatBytes
  const size = energyOffsetBytes + energyBytes
  const wgsl = device.createShaderModule({ label: 'EPS monthly climate', code: `
@group(0) @binding(0) var<storage, read> current: array<f32>;
@group(0) @binding(1) var<storage, read_write> sums: array<f32>;
@group(0) @binding(2) var<storage, read> columns: array<f32>;

@compute @workgroup_size(64)
fn sample(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i < ${valuesPerPlane}u) {
    sums[i] += current[${spectra.temperatureOffsetBytes / floatBytes}u + i];
    sums[${valuesPerPlane}u + i] += current[${spectra.vorticityOffsetBytes / floatBytes}u + i];
    sums[${2 * valuesPerPlane}u + i] += current[${spectra.divergenceOffsetBytes / floatBytes}u + i];
    sums[${spectralValues}u + i] += current[${spectra.logPressureOffsetBytes / floatBytes}u + i];
  }
  if (i < ${points}u) {
    sums[${spectralValues + valuesPerPlane}u + i] += columns[${columns.airTemperature2MOffsetBytes / floatBytes}u + i] - ${temperatureOriginK};
    sums[${spectralValues + valuesPerPlane + points}u + i] += columns[${columns.precipitationOffsetBytes / floatBytes}u + i];
    sums[${energyOffsetBytes / floatBytes}u + i] += columns[${columns.toaOffsetBytes / floatBytes}u + i];
    sums[${energyOffsetBytes / floatBytes + points}u + i] += columns[${columns.surfaceHeatOffsetBytes / floatBytes}u + i];
  }
}
` })
  const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: wgsl, entryPoint: 'sample' } })
  const buffer = device.createBuffer({ label: 'EPS monthly climate sums', size,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST })
  const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
    { binding: 0, resource: { buffer: spectra.buffer } }, { binding: 1, resource: { buffer } },
    { binding: 2, resource: { buffer: columns.buffer } },
  ] })
  const totals: Spectra = { buffer, temperatureOffsetBytes: 0, vorticityOffsetBytes: planeBytes,
    divergenceOffsetBytes: 2 * planeBytes }
  const pressureReadOffset = 5 * points * floatBytes
  const energyReadOffset = pressureReadOffset + 2 * planeBytes

  /** Decode a mean spectrum from the two interleaved coefficient channels. */
  function meanSpectrum(values: Float32Array, offset: number, steps: number) {
    return { real: Float64Array.from({ length: T21_MODE_COUNT }, (_, i) => values[offset + 2 * i] / steps),
      imaginary: Float64Array.from({ length: T21_MODE_COUNT }, (_, i) => values[offset + 2 * i + 1] / steps) }
  }

  return {
    outputBytes: energyReadOffset + energyBytes,
    /** Seed both accumulators with the first formal step from the cold-start solver. */
    seed(encoder: GPUCommandEncoder, temperature: Float64Array, convective: Float64Array, stratiform: Float64Array,
      toa: Float64Array, surfaceHeat: Float64Array) {
      encoder.copyBufferToBuffer(spectra.buffer, spectra.temperatureOffsetBytes, buffer, 0, planeBytes)
      encoder.copyBufferToBuffer(spectra.buffer, spectra.vorticityOffsetBytes, buffer, planeBytes, planeBytes)
      encoder.copyBufferToBuffer(spectra.buffer, spectra.divergenceOffsetBytes, buffer, 2 * planeBytes, planeBytes)
      encoder.copyBufferToBuffer(spectra.buffer, spectra.logPressureOffsetBytes, buffer, pressureOffsetBytes, planeBytes)
      const surface = new Float32Array(2 * points)
      for (let point = 0; point < points; point++) {
        surface[point] = temperature[point] - temperatureOriginK
        surface[points + point] = convective[point] + stratiform[point]
      }
      device.queue.writeBuffer(buffer, surfaceOffsetBytes, surface)
      const energy = new Float32Array(2 * points)
      energy.set(toa)
      energy.set(surfaceHeat, points)
      device.queue.writeBuffer(buffer, energyOffsetBytes, energy)
    },
    /** Restore the partial month without converting the original float32 sums. */
    restore(spectralSums: Float32Array, surfaceSums?: Float32Array | null, pressureSums?: Float32Array | null,
      energySums?: Float32Array | null) {
      if (!(spectralSums instanceof Float32Array) || spectralSums.length !== spectralValues
        || !spectralSums.every(Number.isFinite)) throw new TypeError('Invalid EPS monthly checkpoint sums')
      if (surfaceSums != null && (!(surfaceSums instanceof Float32Array) || surfaceSums.length !== 2 * points
        || !surfaceSums.every(Number.isFinite) || surfaceSums.subarray(points).some(value => value < 0))) {
        throw new TypeError('Invalid EPS monthly surface checkpoint sums')
      }
      device.queue.writeBuffer(buffer, 0, spectralSums.slice())
      if (surfaceSums) device.queue.writeBuffer(buffer, surfaceOffsetBytes, surfaceSums.slice())
      if (pressureSums != null) {
        if (!(pressureSums instanceof Float32Array) || pressureSums.length !== valuesPerPlane
          || !pressureSums.every(Number.isFinite)) throw new TypeError('Invalid EPS monthly pressure checkpoint sums')
        device.queue.writeBuffer(buffer, pressureOffsetBytes, pressureSums.slice())
      }
      if (energySums != null) {
        if (!(energySums instanceof Float32Array) || energySums.length !== 2 * points || !energySums.every(Number.isFinite)) {
          throw new TypeError('Invalid EPS monthly energy checkpoint sums')
        }
        device.queue.writeBuffer(buffer, energyOffsetBytes, energySums.slice())
      }
    },
    /** Read the incomplete month at a paused batch boundary. */
    async checkpoint() {
      const readback = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      try {
        const encoder = device.createCommandEncoder({ label: 'EPS monthly checkpoint' })
        encoder.copyBufferToBuffer(buffer, 0, readback, 0, size)
        device.queue.submit([encoder.finish()])
        await readback.mapAsync(GPUMapMode.READ)
        const values = new Float32Array(readback.getMappedRange())
        return { spectralSums: values.slice(0, spectralValues),
          pressureSums: values.slice(spectralValues, spectralValues + valuesPerPlane),
          surfaceSums: values.slice(spectralValues + valuesPerPlane, energyOffsetBytes / floatBytes),
          energySums: values.slice(energyOffsetBytes / floatBytes) }
      } finally {
        readback.destroy()
      }
    },
    /** Sample exactly one completed formal step without changing the solver state. */
    encodeSample(encoder: GPUCommandEncoder) {
      const pass = encoder.beginComputePass()
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, group)
      pass.dispatchWorkgroups(Math.ceil(Math.max(valuesPerPlane, points) / 64))
      pass.end()
    },
    /** Reconstruct the accumulated fields once and start the next month at zero. */
    encodeOutput(encoder: GPUCommandEncoder, spectral: SpectralTransform, output: GPUBuffer) {
      spectral.encodeTemperatureAndWind(encoder, totals, output)
      encoder.copyBufferToBuffer(buffer, surfaceOffsetBytes, output, 3 * points * floatBytes, surfaceBytes)
      encoder.copyBufferToBuffer(buffer, pressureOffsetBytes, output, pressureReadOffset, planeBytes)
      encoder.copyBufferToBuffer(buffer, 0, output, pressureReadOffset + planeBytes, planeBytes)
      encoder.copyBufferToBuffer(buffer, energyOffsetBytes, output, energyReadOffset, energyBytes)
      encoder.clearBuffer(buffer)
    },
    /** Get both monthly energy fluxes using the solver's Gaussian area weights. */
    readEnergy(values: Float32Array, steps: number, areaMean: (field: Float32Array) => number) {
      const start = energyReadOffset / floatBytes
      return {
        toaWPerM2: areaMean(values.subarray(start, start + points)) / steps,
        surfaceWPerM2: areaMean(values.subarray(start + points, start + 2 * points)) / steps,
      }
    },
    /** Convert the surface sums appended after the three display planes to monthly products. */
    readSurfaceClimate(values: Float32Array, steps: number, secondsPerStep: number, pressureComplete: boolean) {
      return {
        airTemperature2mK: values.subarray(3 * points, 4 * points).map(sum => sum / steps + temperatureOriginK),
        precipitationMm: values.subarray(4 * points, 5 * points).map(sum => sum * secondsPerStep),
        ...(pressureComplete && { seaLevelPressureHpa: Float32Array.from(reducePressure(
          meanSpectrum(values, 5 * points, steps), meanSpectrum(values, 5 * points + valuesPerPlane, steps))) }),
      }
    },
  }
}
