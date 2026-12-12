import { T21_MODE_COUNT } from './spectralTransform'
import type { createT21WebGpuTransform } from './spectralWebGpu'
import type { createStockColumnWebGpu } from './stockLongwaveWebGpu'
import type { createStockSeaLevelPressure } from './stockSeaLevelPressure'
import type { createStockSurfaceWebGpu } from './stockSurfaceWebGpu'
import { epsMapDiagnosticPlanes, validEpsMapDiagnostics } from './mapDiagnostics'
import { stockMapDiagnosticShader } from './stockMapDiagnosticShader'

type SpectralTransform = Awaited<ReturnType<typeof createT21WebGpuTransform>>
type Spectra = Parameters<SpectralTransform['encodeTemperatureAndWind']>[1]
type Columns = NonNullable<Awaited<ReturnType<typeof createStockColumnWebGpu>>['batched']>
type Surface = Awaited<ReturnType<typeof createStockSurfaceWebGpu>>['batched']
type Winds = { buffer: GPUBuffer; eastOffsetBytes: number; northOffsetBytes: number }
const floatBytes = Float32Array.BYTES_PER_ELEMENT
const temperatureOriginK = 273.15

/** Accumulate display spectra and the column's surface diagnostics on the device. */
export async function createStockMapMonthlyWebGpu(device: GPUDevice, spectra: Spectra & { logPressureOffsetBytes: number },
  columnBatch: Columns, winds: Winds, surface: Surface, points: number, reducePressure: ReturnType<typeof createStockSeaLevelPressure>,
  secondsPerDay: number, secondsPerStep: number, gravity: number, gas: number) {
  const columns = columnBatch.surfaceClimateView
  const { exchangeView: skin, iceFractionView: seaIce } = surface
  const valuesPerPlane = 2 * T21_MODE_COUNT
  const planeBytes = valuesPerPlane * floatBytes
  const spectralValues = 3 * valuesPerPlane
  const pressureOffsetBytes = spectralValues * floatBytes
  const surfaceOffsetBytes = pressureOffsetBytes + planeBytes
  const surfaceBytes = 2 * points * floatBytes
  const energyOffsetBytes = surfaceOffsetBytes + surfaceBytes
  const energyBytes = 2 * points * floatBytes
  const windOffsetBytes = energyOffsetBytes + energyBytes
  const windBytes = points * floatBytes
  const thermalOffsetBytes = windOffsetBytes + windBytes
  const thermalBytes = 2 * points * floatBytes
  const diagnosticOffsetBytes = thermalOffsetBytes + thermalBytes
  const diagnosticBytes = epsMapDiagnosticPlanes.length * points * floatBytes
  const size = diagnosticOffsetBytes + diagnosticBytes
  const wgsl = device.createShaderModule({ label: 'EPS monthly climate', code: `
@group(0) @binding(0) var<storage, read> current: array<f32>;
@group(0) @binding(1) var<storage, read_write> sums: array<f32>;
@group(0) @binding(2) var<storage, read> columns: array<f32>;
@group(0) @binding(3) var<storage, read> winds: array<f32>;
@group(0) @binding(4) var<storage, read> skin: array<f32>;
@group(0) @binding(5) var<storage, read> seaIce: array<f32>;
${stockMapDiagnosticShader(points, diagnosticOffsetBytes / floatBytes, columnBatch.diagnosticView, surface.oceanDiagnosticPlanes,
    seaIce.offsetBytes / (points * floatBytes), secondsPerDay, secondsPerStep, gravity, gas)}

@compute @workgroup_size(64)
fn sampleWind(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= ${points}u) { return; }
  let east = winds[${winds.eastOffsetBytes / floatBytes}u + i];
  let north = winds[${winds.northOffsetBytes / floatBytes}u + i];
  sums[${windOffsetBytes / floatBytes}u + i] += length(vec2f(east, north));
}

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
    sums[${thermalOffsetBytes / floatBytes}u + i] += skin[${skin.offsetBytes / floatBytes}u + i] - ${temperatureOriginK};
    sums[${thermalOffsetBytes / floatBytes + points}u + i] += seaIce[${seaIce.offsetBytes / floatBytes}u + i];
    accumulateDiagnostics(i);
  }
}
` })
  const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: wgsl, entryPoint: 'sample' } })
  const windPipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: wgsl, entryPoint: 'sampleWind' } })
  const snapshotPipeline = await device.createComputePipelineAsync({ layout: 'auto',
    compute: { module: wgsl, entryPoint: 'snapshotDiagnostics' } })
  const buffer = device.createBuffer({ label: 'EPS monthly climate sums', size,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST })
  const snapshot = device.createBuffer({ label: 'EPS map diagnostics', size: diagnosticBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
  const sources = [{ binding: 2, resource: { buffer: columns.buffer } },
    { binding: 4, resource: { buffer: skin.buffer } }, { binding: 5, resource: { buffer: seaIce.buffer } },
    { binding: 6, resource: { buffer: columnBatch.diagnosticView.geometry } }]
  const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
    { binding: 0, resource: { buffer: spectra.buffer } }, { binding: 1, resource: { buffer } }, ...sources,
  ] })
  const snapshotGroup = device.createBindGroup({ layout: snapshotPipeline.getBindGroupLayout(0),
    entries: [...sources, { binding: 7, resource: { buffer: snapshot } }] })
  const windGroup = device.createBindGroup({ layout: windPipeline.getBindGroupLayout(0), entries: [
    { binding: 1, resource: { buffer } }, { binding: 3, resource: { buffer: winds.buffer } },
  ] })
  const totals: Spectra = { buffer, temperatureOffsetBytes: 0, vorticityOffsetBytes: planeBytes,
    divergenceOffsetBytes: 2 * planeBytes }
  const pressureReadOffset = 5 * points * floatBytes
  const energyReadOffset = pressureReadOffset + 2 * planeBytes
  const windReadOffset = energyReadOffset + energyBytes
  const thermalReadOffset = windReadOffset + windBytes
  const diagnosticReadOffset = thermalReadOffset + thermalBytes

  /** Decode a mean spectrum from the two interleaved coefficient channels. */
  function meanSpectrum(values: Float32Array, offset: number, steps: number) {
    return { real: Float64Array.from({ length: T21_MODE_COUNT }, (_, i) => values[offset + 2 * i] / steps),
      imaginary: Float64Array.from({ length: T21_MODE_COUNT }, (_, i) => values[offset + 2 * i + 1] / steps) }
  }

  return {
    outputBytes: diagnosticReadOffset + diagnosticBytes,
    diagnosticBytes,
    /** Seed both accumulators with the first formal step from the cold-start solver. */
    seed(encoder: GPUCommandEncoder, temperature: Float64Array, convective: Float64Array, stratiform: Float64Array,
      toa: Float64Array, surfaceHeat: Float64Array, skinK: Float32Array, iceFraction: Float64Array, fields: Float32Array) {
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
      const thermal = new Float32Array(2 * points)
      thermal.set(skinK.map(value => value - temperatureOriginK))
      thermal.set(iceFraction, points)
      device.queue.writeBuffer(buffer, thermalOffsetBytes, thermal)
      device.queue.writeBuffer(buffer, diagnosticOffsetBytes, fields.slice())
    },
    /** Restore the partial month without converting the original float32 sums. */
    restore(spectralSums: Float32Array, surfaceSums?: Float32Array | null, pressureSums?: Float32Array | null,
      energySums?: Float32Array | null, windSums?: Float32Array | null, thermalSums?: Float32Array | null,
      diagnosticSums?: Float32Array | null) {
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
      if (windSums != null) {
        if (!(windSums instanceof Float32Array) || windSums.length !== points
          || !windSums.every(value => Number.isFinite(value) && value >= 0)) throw new TypeError('Invalid EPS monthly wind sums')
        device.queue.writeBuffer(buffer, windOffsetBytes, windSums.slice())
      }
      if (thermalSums != null) {
        if (!(thermalSums instanceof Float32Array) || thermalSums.length !== 2 * points
          || !thermalSums.every(Number.isFinite) || thermalSums.subarray(points).some(value => value < 0)) {
          throw new TypeError('Invalid EPS monthly surface temperature checkpoint sums')
        }
        device.queue.writeBuffer(buffer, thermalOffsetBytes, thermalSums.slice())
      }
      if (diagnosticSums != null) {
        if (!validEpsMapDiagnostics(diagnosticSums, points)) throw new TypeError('Invalid EPS monthly diagnostic sums')
        device.queue.writeBuffer(buffer, diagnosticOffsetBytes, diagnosticSums.slice())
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
          energySums: values.slice(energyOffsetBytes / floatBytes, windOffsetBytes / floatBytes),
          windSums: values.slice(windOffsetBytes / floatBytes, thermalOffsetBytes / floatBytes),
          thermalSums: values.slice(thermalOffsetBytes / floatBytes, diagnosticOffsetBytes / floatBytes),
          diagnosticSums: values.slice(diagnosticOffsetBytes / floatBytes) }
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
    /** Accumulate the speed of the committed state before its wind planes are reused by the forecast. */
    encodeWindSample(encoder: GPUCommandEncoder) {
      const pass = encoder.beginComputePass()
      pass.setPipeline(windPipeline)
      pass.setBindGroup(0, windGroup)
      pass.dispatchWorkgroups(Math.ceil(points / 64))
      pass.end()
    },
    /** Reconstruct the accumulated fields once and start the next month at zero. */
    encodeOutput(encoder: GPUCommandEncoder, spectral: SpectralTransform, output: GPUBuffer) {
      spectral.encodeTemperatureAndWind(encoder, totals, output)
      encoder.copyBufferToBuffer(buffer, surfaceOffsetBytes, output, 3 * points * floatBytes, surfaceBytes)
      encoder.copyBufferToBuffer(buffer, pressureOffsetBytes, output, pressureReadOffset, planeBytes)
      encoder.copyBufferToBuffer(buffer, 0, output, pressureReadOffset + planeBytes, planeBytes)
      encoder.copyBufferToBuffer(buffer, energyOffsetBytes, output, energyReadOffset, energyBytes)
      encoder.copyBufferToBuffer(buffer, windOffsetBytes, output, windReadOffset, windBytes)
      encoder.copyBufferToBuffer(buffer, thermalOffsetBytes, output, thermalReadOffset, thermalBytes)
      encoder.copyBufferToBuffer(buffer, diagnosticOffsetBytes, output, diagnosticReadOffset, diagnosticBytes)
      encoder.clearBuffer(buffer)
    },
    /** Capture the same fields for the current map outside the integration loop. */
    encodeSnapshot(encoder: GPUCommandEncoder, output: GPUBuffer, offset: number) {
      const pass = encoder.beginComputePass()
      pass.setPipeline(snapshotPipeline)
      pass.setBindGroup(0, snapshotGroup)
      pass.dispatchWorkgroups(Math.ceil(points / 64))
      pass.end()
      encoder.copyBufferToBuffer(snapshot, 0, output, offset, diagnosticBytes)
    },
    readDiagnostics(values: Float32Array, steps: number) {
      return values.slice(diagnosticReadOffset / floatBytes).map(sum => sum / steps)
    },
    /** Read the sum excluding the closing step, whose winds are read from the live snapshot. */
    readWindSums(values: Float32Array) {
      const start = windReadOffset / floatBytes
      return values.slice(start, start + points)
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
    readSurfaceClimate(values: Float32Array, steps: number, secondsPerStep: number, pressureComplete: boolean, thermalComplete: boolean) {
      const thermalStart = thermalReadOffset / floatBytes
      return {
        airTemperature2mK: values.subarray(3 * points, 4 * points).map(sum => sum / steps + temperatureOriginK),
        precipitationMm: values.subarray(4 * points, 5 * points).map(sum => sum * secondsPerStep),
        ...(pressureComplete && { seaLevelPressureHpa: Float32Array.from(reducePressure(
          meanSpectrum(values, 5 * points, steps), meanSpectrum(values, 5 * points + valuesPerPlane, steps))) }),
        ...(thermalComplete && {
          surfaceTemperatureK: values.subarray(thermalStart, thermalStart + points).map(sum => sum / steps + temperatureOriginK),
          seaIceFraction: values.subarray(thermalStart + points, thermalStart + 2 * points).map(sum => Math.min(1, sum / steps)),
        }),
      }
    },
  }
}
