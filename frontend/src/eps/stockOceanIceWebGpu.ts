import { stockOceanIcePhysics, type StockOceanIceConfig, type StockOceanIceForcing, type StockOceanIceState } from './stockOceanIce'
import { oceanIceBudgetFields, stockOceanIceShader } from './stockOceanIceWgsl'
import { slabHeatCapacityJPerM2K } from './slabOcean'

const groupSize = 64
const mixedPartsPerK = 256
const stateFields = ['skinTemperatureK', 'mixedLayerTemperatureK', 'thicknessM', 'compactness', 'atmosphereIceFraction',
  'snowWaterKgPerM2', 'pendingHeatToIceWPerM2'] as const
const diagnosticFields = ['oceanHeatWPerM2', 'limitedIceHeatWPerM2', 'snowMeltKgPerM2', 'floodedSnowKgPerM2', 'skinHeatStorageWPerM2',
  'cutoffIceHeatJPerM2', 'thinIceAdditionalHeatJPerM2', 'snowfallKgPerM2'] as const
const { seawaterFreezingTemperatureK: freezingK } = stockOceanIcePhysics

/** Build the mixed-layer and sea-ice GPU operator and its paired CPU replay handoff. */
export async function createStockOceanIceWebGpu(device: GPUDevice, config: StockOceanIceConfig) {
  const { landMask, weights, mixedLayerDepthM, iceStepS, oceanStepS } = config
  const points = landMask.length
  const workgroups = Math.ceil(points / groupSize)
  if (points < 1 || workgroups > device.limits.maxComputeWorkgroupsPerDimension || weights.length !== points || mixedLayerDepthM.length !== points
    || !(iceStepS > 0 && oceanStepS > 0 && Number.isFinite(iceStepS + oceanStepS))) throw new RangeError('Invalid stock GPU ocean geometry')
  const capacity = mixedLayerDepthM.map(slabHeatCapacityJPerM2K)
  const mixedLowPlane = stateFields.length
  const statePlanes = mixedLowPlane + 1
  const stateValues = statePlanes * points
  const diagnosticValues = (statePlanes + diagnosticFields.length) * points
  const floatBytes = Float32Array.BYTES_PER_ELEMENT
  const deviceValues = (oceanIceBudgetFields.iceSnow + 1) * points + 1
  if (deviceValues * floatBytes > Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize)) {
    throw new RangeError('Stock ocean exceeds the WebGPU device limits')
  }
  const module = device.createShaderModule({ code: stockOceanIceShader(points, groupSize, iceStepS, oceanStepS, mixedPartsPerK) })
  const errors = (await module.getCompilationInfo()).messages.filter(message => message.type === 'error')
  if (errors.length) throw new Error(errors.map(message => message.message).join('\n'))
  const layout = device.createBindGroupLayout({
    entries: (['read-only-storage', 'read-only-storage', 'read-only-storage', 'storage'] as const)
      .map((type, binding) => ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type } })),
  })
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] })
  const pipelines = await Promise.all(['accumulateIce', 'sumExcessIce', 'advanceMixedLayer'].map(entryPoint =>
    device.createComputePipelineAsync({ label: entryPoint, layout: pipelineLayout, compute: { module, entryPoint } })))
  /** Allocate a field-major buffer used by the ocean kernels. */
  const buffer = (values: number, usage: GPUBufferUsageFlags) =>
    device.createBuffer({ size: values * floatBytes, usage: GPUBufferUsage.STORAGE | usage })
  const geometry = buffer(3 * points, GPUBufferUsage.COPY_DST)
  const prior = buffer(stateValues, GPUBufferUsage.COPY_DST)
  const forcing = buffer(2 * points, GPUBufferUsage.COPY_DST)
  const next = buffer(deviceValues, GPUBufferUsage.COPY_SRC)
  const readback = device.createBuffer({ size: diagnosticValues * floatBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
  const buffers = [geometry, prior, forcing, next]
  const bindings = device.createBindGroup({ layout,
    entries: buffers.map((field, binding) => ({ binding, resource: { buffer: field } })) })
  const packedGeometry = new Float32Array(3 * points)
  packedGeometry.set(landMask)
  packedGeometry.set(weights, points)
  packedGeometry.set(capacity, 2 * points)
  device.queue.writeBuffer(geometry, 0, packedGeometry)
  const packedBefore = new Float32Array(stateValues)
  const packedForcing = new Float32Array(2 * points)
  let active = false
  let destroyed = false

  /** Append the local ice calculation, global excess heat reduction and ocean update. */
  function encode(encoder: GPUCommandEncoder) {
    const pass = encoder.beginComputePass()
    pass.setBindGroup(0, bindings)
    for (const [index, pipeline] of pipelines.entries()) {
      pass.setPipeline(pipeline)
      pass.dispatchWorkgroups(index === 1 ? 1 : workgroups)
    }
    pass.end()
  }

  /** Seed the mixed layer and sea ice from a host checkpoint. */
  function uploadState(before: StockOceanIceState, mixedFractionK?: Float64Array) {
    if (stateFields.map(field => before[field])
      .some(field => field.length !== points || field.some(value => !Number.isFinite(value)))) {
      throw new RangeError('Stock GPU ocean requires complete finite grid fields')
    }
    for (const [index, field] of stateFields.entries()) {
      const values = before[field]
      if (index < 2) {
        for (let point = 0; point < points; point++) {
          const anomaly = values[point] - freezingK
          const fraction = index === 1 ? mixedFractionK?.[point] : undefined
          const coarse = index === 1 ? Math.round((anomaly - (fraction ?? 0)) * mixedPartsPerK) / mixedPartsPerK : anomaly
          packedBefore[index * points + point] = coarse
          if (index === 1) packedBefore[mixedLowPlane * points + point] = fraction ?? anomaly - coarse
        }
      } else packedBefore.set(values, index * points)
    }
    device.queue.writeBuffer(prior, 0, packedBefore)
  }

  /** Supply the same net heat and snowfall as the CPU replay. */
  function uploadForcing(flux: StockOceanIceForcing) {
    if ([flux.netSurfaceHeatWPerM2, flux.snowfallKgPerM2PerS].some(values => values.length !== points || values.some(value => !Number.isFinite(value)))) {
      throw new RangeError('Stock GPU ocean requires complete finite flux fields')
    }
    packedForcing.set(flux.netSurfaceHeatWPerM2)
    packedForcing.set(flux.snowfallKgPerM2PerS, points)
    device.queue.writeBuffer(forcing, 0, packedForcing)
  }

  /** Retain the completed stores for the next device step. */
  function encodeCommit(encoder: GPUCommandEncoder) {
    encoder.copyBufferToBuffer(next, 0, prior, 0, stateValues * floatBytes)
  }

  /** Read the net heat and snowfall planes from the column's surface forcing. */
  function encodeForcing(encoder: GPUCommandEncoder, source: GPUBuffer, offsetBytes: number) {
    const planeBytes = points * floatBytes
    encoder.copyBufferToBuffer(source, offsetBytes, forcing, 0, planeBytes)
    encoder.copyBufferToBuffer(source, offsetBytes + 3 * planeBytes, forcing, planeBytes, planeBytes)
  }

  /** Schedule the ocean snapshot in the command buffer that advances the surface. */
  function encodeReadback(encoder: GPUCommandEncoder, stateOnly = false) {
    encoder.copyBufferToBuffer(next, 0, readback, 0, (stateOnly ? stateValues : diagnosticValues) * floatBytes)
  }

  /** Decode one ocean field, restoring temperature anomalies and fractional heat storage. */
  function readField(values: Float32Array, index: number, before?: StockOceanIceState) {
    const raw = values.subarray(index * points, (index + 1) * points)
    if (raw.some(value => !Number.isFinite(value))) throw new RangeError('Nonfinite stock GPU ocean output')
    if (index >= stateFields.length) return Float64Array.from(raw)
    return Float64Array.from(raw, (value, point) => {
      if (before && landMask[point]) return before[stateFields[index]][point]
      const correction = index === 1 ? values[mixedLowPlane * points + point] : 0
      return value + correction + (index < 2 ? freezingK : 0)
    })
  }

  /** Reassemble an ocean checkpoint from the GPU store. */
  function decodeState(values: Float32Array, before?: StockOceanIceState) {
    const field = (index: number) => readField(values, index, before)
    return { skinTemperatureK: field(0), mixedLayerTemperatureK: field(1), thicknessM: field(2), compactness: field(3),
      atmosphereIceFraction: field(4), snowWaterKgPerM2: field(5), pendingHeatToIceWPerM2: field(6) }
  }

  /** Read only state fields at a batch boundary. */
  async function readState(before?: StockOceanIceState) {
    const bytes = stateValues * floatBytes
    await readback.mapAsync(GPUMapMode.READ, 0, bytes)
    try {
      const values = new Float32Array(readback.getMappedRange(0, bytes))
      return { state: decodeState(values, before), mixedFractionK: Float64Array.from(values.subarray(mixedLowPlane * points, stateValues)) }
    } finally {
      readback.unmap()
    }
  }

  /** Read a submitted ocean snapshot and recover the surface budget terms. */
  async function readSnapshot(before: StockOceanIceState, flux: StockOceanIceForcing) {
    await readback.mapAsync(GPUMapMode.READ)
    try {
      const values = new Float32Array(readback.getMappedRange())
      const state = decodeState(values, before)
      const diagnostics = Object.fromEntries(diagnosticFields.map((name, index) => [name, readField(values, statePlanes + index)])) as Record<typeof diagnosticFields[number], Float64Array<ArrayBuffer>>
      let maximumMixedLayerHeatResidualJPerM2 = 0
      let maximumIceHeatResidualJPerM2 = 0
      let maximumIceSnowResidualKgPerM2 = 0
      for (let point = 0; point < points; point++) {
        if (landMask[point]) continue
        const oceanHeat = diagnostics.oceanHeatWPerM2[point]
        const residual = capacity[point] * (state.mixedLayerTemperatureK[point] - before.mixedLayerTemperatureK[point])
          + oceanStepS * (state.pendingHeatToIceWPerM2[point] - oceanHeat)
        const snow = state.snowWaterKgPerM2[point] - before.snowWaterKgPerM2[point]
          + diagnostics.snowMeltKgPerM2[point] - diagnostics.snowfallKgPerM2[point]
        const iceHeat = (diagnostics.skinHeatStorageWPerM2[point] + oceanHeat - diagnostics.limitedIceHeatWPerM2[point]
          - flux.netSurfaceHeatWPerM2[point] - before.pendingHeatToIceWPerM2[point]) * iceStepS
          + diagnostics.snowMeltKgPerM2[point] * stockOceanIcePhysics.snowFusionHeatJPerKg
          - (state.thicknessM[point] - before.thicknessM[point]) * stockOceanIcePhysics.iceFusionHeatJPerM3
          - diagnostics.thinIceAdditionalHeatJPerM2[point] - diagnostics.cutoffIceHeatJPerM2[point]
        maximumIceHeatResidualJPerM2 = Math.max(maximumIceHeatResidualJPerM2, Math.abs(iceHeat))
        maximumMixedLayerHeatResidualJPerM2 = Math.max(maximumMixedLayerHeatResidualJPerM2, Math.abs(residual))
        maximumIceSnowResidualKgPerM2 = Math.max(maximumIceSnowResidualKgPerM2, Math.abs(snow))
      }
      return { state, ...diagnostics, maximumMixedLayerHeatResidualJPerM2, maximumIceHeatResidualJPerM2, maximumIceSnowResidualKgPerM2 }
    } finally {
      readback.unmap()
    }
  }

  /** Replay the ocean step from an explicit prior state and surface fluxes. */
  async function replay(before: StockOceanIceState, flux: StockOceanIceForcing) {
    if (active || destroyed) throw new Error('Stock GPU ocean is unavailable')
    active = true
    try {
      uploadState(before)
      uploadForcing(flux)
      const encoder = device.createCommandEncoder()
      encode(encoder)
      encodeReadback(encoder)
      device.queue.submit([encoder.finish()])
      return await readSnapshot(before, flux)
    } finally {
      active = false
    }
  }

  return { replay, uploadState, uploadForcing, encode, encodeForcing, encodeCommit, encodeReadback, readState, readSnapshot, stateOutput: next,
    stateValues,
    iceFractionView: { buffer: next, offsetBytes: stateFields.indexOf('atmosphereIceFraction') * points * floatBytes },
    diagnosticPlanes: { thickness: stateFields.indexOf('thicknessM'), snow: stateFields.indexOf('snowWaterKgPerM2'),
      melt: statePlanes + diagnosticFields.indexOf('snowMeltKgPerM2') },
    /** Release the ocean buffers after the hardware comparison. */
    destroy() {
      destroyed = true
      for (const field of [...buffers, readback]) field.destroy()
    } }
}
