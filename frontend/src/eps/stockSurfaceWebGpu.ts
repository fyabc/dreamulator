import { TRIPLE_POINT_K } from './moistColumn'
import type { StockGpuBatchCheck } from './stockCoupledValidation'
import { stockSoilLayerCount } from './stockLandColumn'
import { landDiagnostics, landState, landStatePlanes, landSurfaceFields, landSurfaceOutput, soilPartsPerK, stockLandSurfaceShader, surfaceBudgetSize } from './stockLandSurfaceWgsl'
import { createStockOceanIceWebGpu } from './stockOceanIceWebGpu'
import type { StockGpuColumnWriteback } from './stockColumnStep'
import type { StockSurfaceSnapshot } from './stockSurfaceExchange'
import type { createStockSurfaceStep, StockSurfaceGrid, StockSurfaceHandoff, StockSurfaceState } from './stockSurfaceStep'
import type { DryCoreConfig } from './dryCore'

const groupSize = 64
const floatBytes = Float32Array.BYTES_PER_ELEMENT
type SurfaceConfig = ReturnType<typeof createStockSurfaceStep>['gpuConfig']

function stockSkinTemperatureK(roundedSkinK: number, flags: number) {
  return (flags & 2) !== 0 ? Math.min(roundedSkinK, TRIPLE_POINT_K) : roundedSkinK
}

/** Build a regular forecast's complete GPU surface update from the same inputs as the CPU step. */
export async function createStockSurfaceWebGpu(device: GPUDevice, grid: StockSurfaceGrid,
  air: Pick<DryCoreConfig, 'gasConstantJPerKgK' | 'gravityMPerS2'>, config: SurfaceConfig) {
  const { points } = grid
  const workgroups = Math.ceil(points / groupSize)
  const outputBytes = (landSurfaceOutput + landSurfaceFields) * points * floatBytes
  if (workgroups > device.limits.maxComputeWorkgroupsPerDimension || outputBytes > Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize)) {
    throw new RangeError('Stock land exceeds the WebGPU device limits')
  }
  const module = device.createShaderModule({ code: stockLandSurfaceShader(points, grid.longitudesRad.length, groupSize, config, air) })
  const errors = (await module.getCompilationInfo()).messages.filter(message => message.type === 'error')
  if (errors.length) throw new Error(errors.map(message => message.message).join('\n'))
  const layout = device.createBindGroupLayout({
    entries: (['read-only-storage', 'read-only-storage', 'read-only-storage', 'storage', 'read-only-storage', 'read-only-storage', 'storage'] as const)
      .map((type, binding) => ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type } })),
  })
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] })
  const pipelines = await Promise.all(['stepLandReservoir', 'routeRiverWater', 'updateSurfaceExchange'].map(entryPoint =>
    device.createComputePipelineAsync({ label: entryPoint, layout: pipelineLayout, compute: { module, entryPoint } })))
  const budgetPipeline = await device.createComputePipelineAsync({ label: 'stock surface flux and reservoir budgets', layout: pipelineLayout,
    compute: { module, entryPoint: 'accumulateSurfaceBudget' } })
  const ocean = await createStockOceanIceWebGpu(device, config)
  /** Allocate the surface state, forcing and geometry capacity for a set of grid planes. */
  const storage = (planes: number, usage: GPUBufferUsageFlags) => device.createBuffer({
    size: planes * points * floatBytes, usage: GPUBufferUsage.STORAGE | usage,
  })
  const geography = storage(8, GPUBufferUsage.COPY_DST)
  const prior = storage(landStatePlanes, GPUBufferUsage.COPY_DST)
  const forcing = storage(8, GPUBufferUsage.COPY_DST)
  const next = storage(landSurfaceOutput + landSurfaceFields, GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST)
  const clock = device.createBuffer({ size: floatBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
  const readback = device.createBuffer({ size: outputBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
  const budgetBytes = surfaceBudgetSize * floatBytes
  const budget = device.createBuffer({ size: budgetBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST })
  const budgetReadback = device.createBuffer({ size: budgetBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
  const buffers = [geography, prior, forcing, next, clock, readback, budget, budgetReadback]
  const bindings = device.createBindGroup({ layout, entries:
    [geography, prior, forcing, next, ocean.stateOutput, clock, budget].map((buffer, binding) => ({ binding, resource: { buffer } })) })
  const staticFields = new Float32Array(8 * points)
  const geo = [config.landMask, config.glacierFraction, config.forestFraction, config.soilWaterCapacityKgPerM2, config.landRoughnessM,
    config.weights, config.runoff?.eastPerS, config.runoff?.southPerS]
  for (const [plane, values] of geo.entries()) if (values) staticFields.set(values, plane * points)
  device.queue.writeBuffer(geography, 0, staticFields)
  device.queue.writeBuffer(clock, 0, Float32Array.of(config.landStepS))
  const packedPrior = new Float32Array(landStatePlanes * points)
  const packedForcing = new Float32Array(6 * points)
  let busy = false
  let destroyed = false
  let lastState: StockSurfaceState | undefined

  /** Seed the device with the checkpoint state before the first resident step. */
  function uploadState(before: StockSurfaceState) {
    for (const [point, column] of before.land.entries()) {
      packedPrior[landState.wetness * points + point] = before.exchange[point].wetness
      if (!column) continue
      for (let plane = 0; plane <= stockSoilLayerCount; plane++) {
        const anomaly = (plane === 0 ? column.skinTemperatureK : column.soilTemperatureK[plane - 1]) - TRIPLE_POINT_K
        const fraction = before.gpuThermalState?.landFractionK[plane * points + point]
        const coarse = Math.round((anomaly - (fraction ?? 0)) * soilPartsPerK) / soilPartsPerK
        packedPrior[plane * points + point] = coarse
        packedPrior[(landState.low + plane) * points + point] = fraction ?? anomaly - coarse
      }
      packedPrior[landState.snow * points + point] = column.snowWaterKgPerM2
      packedPrior[landState.water * points + point] = column.soilWaterKgPerM2
    }
    packedPrior.set(before.riverWaterKgPerM2, landState.river * points)
    device.queue.writeBuffer(prior, 0, packedPrior)
    ocean.uploadState(before.ocean, before.gpuThermalState?.oceanMixedFractionK)
  }

  /** Supply host fluxes for a fixed-input surface replay. */
  function uploadForcing(flux: StockSurfaceHandoff) {
    packedForcing.set(flux.netSurfaceHeatWPerM2)
    packedForcing.set(flux.evaporationKgPerM2PerS, points)
    for (let point = 0; point < points; point++) {
      packedForcing[2 * points + point] = flux.convectiveKgPerM2PerS[point] + flux.stratiformKgPerM2PerS[point]
    }
    packedForcing.set(flux.snowfallKgPerM2PerS, 3 * points)
    packedForcing.set(flux.pressurePa, 4 * points)
    packedForcing.set(flux.stressPa, 5 * points)
    device.queue.writeBuffer(forcing, 0, packedForcing)
    ocean.uploadForcing(flux)
  }

  /** Append ocean, land, river and atmosphere boundary updates in dependency order. */
  function encode(encoder: GPUCommandEncoder, trackBudget: boolean) {
    ocean.encode(encoder)
    const pass = encoder.beginComputePass()
    pass.setBindGroup(0, bindings)
    for (const pipeline of pipelines) {
      pass.setPipeline(pipeline)
      pass.dispatchWorkgroups(workgroups)
    }
    if (trackBudget) {
      pass.setPipeline(budgetPipeline)
      pass.dispatchWorkgroups(1)
    }
    pass.end()
  }

  /** Fill the surface forcing without a host intermediate. */
  function encodeForcing(encoder: GPUCommandEncoder, columns: StockGpuColumnWriteback) {
    encoder.copyBufferToBuffer(columns.rates, columns.surfaceForcingOffsetBytes, forcing, 0, 8 * points * floatBytes)
    ocean.encodeForcing(encoder, columns.rates, columns.surfaceForcingOffsetBytes)
  }

  /** Advance and retain the two surface state buffers for the next step. */
  function encodeAdvance(encoder: GPUCommandEncoder, trackBudget = false) {
    encode(encoder, trackBudget)
    encoder.copyBufferToBuffer(next, 0, prior, 0, landStatePlanes * points * floatBytes)
    ocean.encodeCommit(encoder)
  }

  const exchangeView = { buffer: next, offsetBytes: landSurfaceOutput * points * floatBytes }
  const packedExchange = new Float32Array(landSurfaceFields * points)
  const batched = {
    exchangeView,
    checks: [
      { buffer: next, count: outputBytes / floatBytes, message: 'Nonfinite stock GPU land state' },
      { buffer: next, first: (landSurfaceOutput + 1) * points, count: points, rule: 'humidity',
        message: 'Invalid stock GPU boundary humidity' },
      { buffer: ocean.stateOutput, count: ocean.stateValues, message: 'Nonfinite stock GPU ocean output' },
      { buffer: budget, count: surfaceBudgetSize, message: 'Nonfinite stock GPU surface budget' },
    ] satisfies StockGpuBatchCheck[],
    iceFractionView: ocean.iceFractionView,
    oceanDiagnosticPlanes: ocean.diagnosticPlanes,
    /** Capture just the committed skin temperatures and phase flags for the current map. */
    encodeSkinSnapshot(encoder: GPUCommandEncoder, output: GPUBuffer, offsetBytes: number) {
      const planeBytes = points * floatBytes
      encoder.copyBufferToBuffer(next, exchangeView.offsetBytes, output, offsetBytes, planeBytes)
      encoder.copyBufferToBuffer(next, exchangeView.offsetBytes + 5 * planeBytes, output, offsetBytes + planeBytes, planeBytes)
    },
    readSkinSnapshot(skinK: Float32Array, flags: Float32Array) {
      return skinK.map((value, point) => stockSkinTemperatureK(value, flags[point]))
    },
    /** Initialize the land, ocean and boundary fields together from the current checkpoint. */
    seed(before: StockSurfaceState) {
      uploadState(before)
      for (const [point, boundary] of before.exchange.entries()) {
        const fields = [boundary.skinTemperatureK, boundary.saturationSpecificHumidityKgPerKg, boundary.roughnessM,
          boundary.wetness, boundary.availableWaterKgPerM2 ?? -1, Number(boundary.land) + 2 * Number(boundary.skinTemperatureK <= TRIPLE_POINT_K),
          ...boundary.albedo]
        for (const [plane, value] of fields.entries()) packedExchange[plane * points + point] = value
      }
      device.queue.writeBuffer(next, exchangeView.offsetBytes, packedExchange)
      lastState = undefined
    },
    /** Reset the accumulators while retaining the surface state. */
    begin(encoder: GPUCommandEncoder) { encoder.clearBuffer(budget) },
    /** Run a complete surface step directly from the GPU column fields. */
    encode(encoder: GPUCommandEncoder, columns: StockGpuColumnWriteback) {
      encodeForcing(encoder, columns)
      encodeAdvance(encoder, true)
    },
    /** Copy only once per batch, after the last surface calculation. */
    encodeReadback(encoder: GPUCommandEncoder) {
      encoder.copyBufferToBuffer(next, 0, readback, 0, outputBytes)
      ocean.encodeReadback(encoder, true)
      encoder.copyBufferToBuffer(budget, 0, budgetReadback, 0, budgetBytes)
    },
    /** Decode the independent boundary fluxes and maximum closure residuals for the batch. */
    async readBudget() {
      await budgetReadback.mapAsync(GPUMapMode.READ)
      try {
        const values = new Float32Array(budgetReadback.getMappedRange())
        if (values.some(value => !Number.isFinite(value))) throw new RangeError('Nonfinite stock GPU surface budget')
        const [netSurfaceHeatJPerM2, netTopHeatJPerM2, evaporationKgPerM2, precipitationKgPerM2, maxRiverResidualKgPerM2,
          maxLandHeatResidualJPerM2, maxMixedHeatResidualJPerM2, maxIceHeatResidualJPerM2, maxIceSnowResidualKgPerM2,
          snowfallKgPerM2, surfaceLatentHeatJPerM2] = values
        return { netSurfaceHeatJPerM2, netTopHeatJPerM2, evaporationKgPerM2, precipitationKgPerM2, maxRiverResidualKgPerM2,
          maxLandHeatResidualJPerM2, maxMixedHeatResidualJPerM2, maxIceHeatResidualJPerM2, maxIceSnowResidualKgPerM2, snowfallKgPerM2, surfaceLatentHeatJPerM2 }
      } finally {
        budgetReadback.unmap()
      }
    },
    /** Assemble the surface state after the command buffer completes. */
    async readState(landOceanPlaceholders: StockSurfaceState['ocean']): Promise<StockSurfaceState> {
      const [land, ice] = await Promise.all([readLand(true), ocean.readState(landOceanPlaceholders)])
      if (!land.fractionK) throw new Error('Stock GPU batch checkpoint is missing the land temperature fractions')
      return { land: land.land, exchange: land.exchange, riverWaterKgPerM2: land.riverWaterKgPerM2, ocean: ice.state,
        gpuThermalState: { landFractionK: land.fractionK, oceanMixedFractionK: ice.mixedFractionK } }
    },
  }

  /** Decode land, runoff and surface exchange from the submitted snapshot. */
  async function readLand(includeFraction = false) {
    await readback.mapAsync(GPUMapMode.READ)
    try {
      const values = new Float32Array(readback.getMappedRange())
      if (values.some(value => !Number.isFinite(value))) throw new RangeError('Nonfinite stock GPU land state')
      const plane = (index: number) => Float64Array.from(values.subarray(index * points, (index + 1) * points))
      const read = (field: number, point: number) => values[field * points + point]
      const temperature = (index: number, point: number) => TRIPLE_POINT_K + read(index, point) + read(landState.low + index, point)
      const land = Array.from(config.landMask, (land, point) => land ? ({
        skinTemperatureK: temperature(0, point),
        soilTemperatureK: Float64Array.from({ length: stockSoilLayerCount }, (_, level) => temperature(level + 1, point)),
        snowWaterKgPerM2: read(landState.snow, point), soilWaterKgPerM2: read(landState.water, point),
      }) : undefined)
      const exchange: StockSurfaceSnapshot[] = Array.from(config.landMask, (land, point) => {
        const q = read(landSurfaceOutput + 1, point)
        if (!(q >= 0 && q < 1)) throw new RangeError('Invalid stock GPU boundary humidity')
        const skinTemperatureK = stockSkinTemperatureK(read(landSurfaceOutput, point), read(landSurfaceOutput + 5, point))
        return { land: Boolean(land), skinTemperatureK, saturationSpecificHumidityKgPerKg: q,
          roughnessM: read(landSurfaceOutput + 2, point), wetness: read(landSurfaceOutput + 3, point),
          albedo: [read(landSurfaceOutput + 6, point), read(landSurfaceOutput + 7, point)],
          ...(land && { availableWaterKgPerM2: read(landSurfaceOutput + 4, point) }) }
      })
      const fractionK = includeFraction ? Float64Array.from(values.subarray(landState.low * points, landState.snow * points)) : undefined
      return { land, exchange, fractionK, riverWaterKgPerM2: plane(landState.river),
        landSnowMeltKgPerM2: plane(landDiagnostics.melt), runoffFromSoilKgPerM2: plane(landDiagnostics.runoff),
        oceanRunoffKgPerM2: plane(landDiagnostics.oceanRunoff), glacierHeatRemovedJPerM2: plane(landDiagnostics.glacierHeat),
        maximumLandHeatResidualJPerM2: plane(landDiagnostics.heatResidual).reduce((maximum, value) => Math.max(maximum, Math.abs(value)), 0) }
    } finally {
      readback.unmap()
    }
  }

  /** Run one formal surface update with one GPU submission and gather the state and diagnostics. */
  async function advance(before: StockSurfaceState, flux: StockSurfaceHandoff, columns?: StockGpuColumnWriteback) {
    if (busy || destroyed) throw new Error('Stock GPU surface is unavailable')
    busy = true
    const keepState = before === lastState
    lastState = undefined
    try {
      if (!keepState) uploadState(before)
      const encoder = device.createCommandEncoder()
      if (columns) {
        encodeForcing(encoder, columns)
      } else uploadForcing(flux)
      encodeAdvance(encoder)
      encoder.copyBufferToBuffer(next, 0, readback, 0, outputBytes)
      ocean.encodeReadback(encoder)
      device.queue.submit([encoder.finish()])
      const [land, ice] = await Promise.all([readLand(), ocean.readSnapshot(before.ocean, flux)])
      const { land: soil, exchange, riverWaterKgPerM2, fractionK: _fractionK, ...diagnostics } = land
      const state = { land: soil, ocean: ice.state, exchange, riverWaterKgPerM2 }
      lastState = state
      return { state, ocean: ice, ...diagnostics }
    } finally {
      busy = false
    }
  }

  return { advance, batched,
    /** Expose the boundary buffer when the caller holds its current host snapshot. */
    view(exchange: StockSurfaceState['exchange']) {
      return !busy && !destroyed && exchange === lastState?.exchange
        ? exchangeView : undefined
    },
    /** Release all atmospheric boundary and reservoir buffers. */
    destroy() {
      destroyed = true
      ocean.destroy()
      for (const buffer of buffers) buffer.destroy()
    } }
}
