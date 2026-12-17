import type { StockGpuBatchCheck } from './stockCoupledValidation'
import { SIGMA_LAYER_COUNT } from './sigmaColumn'
import { requireLiquidCloudProfile } from './cloudShortwave'
import { createStockLongwaveEmissionScratch, prepareStockLongwaveEmission, stockLongwaveFluxes, type StockLongwaveBatch, type StockLongwaveColumn } from './stockLongwave'

import type { StockRadiationBatch, StockRadiationColumn } from './stockRadiation'
import { requireStockShortwaveForcing, stockShortwaveFluxes, stockShortwaveMinimumIncidentWPerM2 } from './stockShortwave'
import { stockShortwaveShader } from './stockShortwaveWebGpu'
import type { StockCloudSettings } from './stratiformCloud'
import type { StockGpuSurfaceView } from './stockSurfaceExchange'
import type { StockGpuForecastGrid } from './stockAdiabaticWebGpu'
import type { DryCoreConfig } from './dryCore'
import { columnParameterCount, stockColumnLayout } from './stockColumnWebGpuLayout'
import { stockColumnShader } from './stockColumnWebGpuKernels'
import { packGpuColumn, readGpuColumnFields, stockGpuColumnParameters, stockGpuMaxBatchSteps, type StockGpuColumnBatch,
  type StockGpuColumnInput, type StockSurfaceRadiation, type StockGpuCloudHistory, type StockGpuLighting, type StockGpuRadiationConstants } from './stockColumnWebGpu'

const workgroupSize = 64
const layers = SIGMA_LAYER_COUNT
const interfaces = layers + 1
const offset = {
  pressure: 0,
  vapor: interfaces,
  ozone: interfaces + layers,
  transmission: interfaces + 2 * layers,
  center: interfaces + 3 * layers,
  face: interfaces + 4 * layers,
  surface: 2 * interfaces + 4 * layers,
}
const shortwaveOffset = offset.surface + 6
const shortwaveOutput = 2 * interfaces
const shortwaveFields = 3 * layers + 7

/** Generate the stock gas-path and flux kernel with one invocation per column. */
function longwaveShader(points: number) {
  return /* wgsl */`
const POINTS = ${points}u;
const LAYERS = ${layers}u;
const FACES = ${interfaces}u;
const PRESSURE = ${offset.pressure}u;
const VAPOR = ${offset.vapor}u;
const OZONE = ${offset.ozone}u;
const CLOUD = ${offset.transmission}u;
const CENTER = ${offset.center}u;
const FACE = ${offset.face}u;
const SURFACE = ${offset.surface}u;
const FLOOR = 1e-6;
@group(0) @binding(0) var<storage, read_write> columns: array<f32>;
@group(0) @binding(1) var<storage, read_write> fluxes: array<f32>;

fn input(field: u32, point: u32) -> f32 {
  return columns[field * POINTS + point];
}

fn expMinusOne(x: f32) -> f32 {
  if (abs(x) < 0.125) {
    return x * (1.0 + x * (0.5 + x * (1.0 / 6.0 + x * (1.0 / 24.0 + x / 120.0))));
  }
  return exp(x) - 1.0;
}

// For a short optical path, evaluate the difference of powers without subtracting nearly equal terms.
fn shiftedPower(path: f32, shift: f32, exponent: f32, base: f32) -> f32 {
  let relative = path / shift;
  if (abs(relative) < 0.125) {
    let z = relative / (2.0 + relative);
    let z2 = z * z;
    let logShift = 2.0 * z * (1.0 + z2 * (1.0 / 3.0 + z2 / 5.0));
    return base * expMinusOne(exponent * logShift);
  }
  return pow(path + shift, exponent) - base;
}

fn clearPath(water: f32, carbon: f32, ozone: f32, continuum: f32) -> f32 {
  var waterLines: f32;
  if (water <= 0.01) {
    waterLines = 0.846 * shiftedPower(water, 3.59e-5, 0.243, ${(3.59e-5) ** 0.243});
  } else {
    waterLines = ${0.846 * ((0.01 + 3.59e-5) ** 0.243 - (3.59e-5) ** 0.243)} + 0.24 * log2((water + 0.01) / 0.02) * ${Math.LOG10E * Math.LN2};
  }
  var carbonLines: f32;
  if (carbon <= 1.0) {
    carbonLines = 0.0676 * shiftedPower(carbon, 0.01022, 0.421, ${0.01022 ** 0.421});
  } else {
    carbonLines = ${0.0676 * ((1 + 0.01022) ** 0.421 - 0.01022 ** 0.421)} + 0.0546 * log2(carbon) * ${Math.LOG10E * Math.LN2};
  }
  var ozoneLines: f32;
  if (ozone <= 0.01) {
    ozoneLines = 0.209 * shiftedPower(ozone, 7e-5, 0.436, ${(7e-5) ** 0.436});
  } else {
    ozoneLines = ${0.209 * ((0.01 + 7e-5) ** 0.436 - (7e-5) ** 0.436)} + 0.0212 * log2(ozone / 0.01) * ${Math.LOG10E * Math.LN2};
  }
  var carbonOverlap: f32;
  if (water <= 2.0) {
    carbonOverlap = 1.0 - 0.832 * shiftedPower(water, 0.0286, 0.26, ${0.0286 ** 0.26});
  } else {
    carbonOverlap = max(0.0, ${1 - 0.832 * ((2 + 0.0286) ** 0.26 - 0.0286 ** 0.26)} - 0.1196 * log((water - 0.6931) / (2.0 - 0.6931)));
  }
  let waterAbsorption = min(1.0, waterLines - expMinusOne(-continuum * water));
  return clamp(1.0 - waterAbsorption - ozoneLines - carbonLines * carbonOverlap, FLOOR, 1.0 - FLOOR);
}

// Near unit transmission, the two reciprocals cancel. Use the series of their difference.
fn emissionWeight(effective: f32) -> f32 {
  let depth = -log(effective);
  if (depth < 0.5) {
    let depth2 = depth * depth;
    return 0.5 - depth * (1.0 / 12.0 - depth2 * (1.0 / 720.0 - depth2 / 30240.0));
  }
  return 1.0 / depth - effective / (1.0 - effective);
}

@compute @workgroup_size(${workgroupSize})
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let point = id.x;
  if (point >= POINTS) { return; }
  let gravity = input(SURFACE + 2u, point);
  let carbonPerMass = input(SURFACE + 3u, point);
  let continuum = input(SURFACE + 4u, point);
  let extrema = u32(input(SURFACE + 5u, point));
  var water: array<f32, FACES>;
  var carbon: array<f32, FACES>;
  var ozone: array<f32, FACES>;
  var cloudLayer: array<f32, LAYERS>;
  for (var layer = 0u; layer < LAYERS; layer++) {
    let upper = input(PRESSURE + layer, point);
    let lower = input(PRESSURE + layer + 1u, point);
    let weightedMass = (lower - upper) / gravity * ((upper + lower) * 0.5) / 100000.0;
    water[layer + 1u] = water[layer] + (0.1 * input(VAPOR + layer, point)) * weightedMass;
    carbon[layer + 1u] = carbon[layer] + carbonPerMass * weightedMass;
    ozone[layer + 1u] = ozone[layer] + ((100.0 / 2.14) * input(OZONE + layer, point)) * weightedMass;
    cloudLayer[layer] = input(CLOUD + layer, point);
  }
  var transmission: array<f32, FACES * FACES>;
  var clearFromTop: array<f32, FACES>;
  for (var upper = 0u; upper < FACES; upper++) {
    transmission[upper * FACES + upper] = 1.0;
    var cloudPath = 1.0;
    for (var lower = upper + 1u; lower < FACES; lower++) {
      cloudPath *= cloudLayer[lower - 1u];
      let clear = clearPath(water[lower] - water[upper], carbon[lower] - carbon[upper], ozone[lower] - ozone[upper], continuum);
      if (upper == 0u) { clearFromTop[lower] = clear; }
      transmission[upper * FACES + lower] = clear * cloudPath;
    }
  }
  var priorClear = 1.0 - FLOOR;
  var upwardSource: array<f32, LAYERS>;
  var downwardSource: array<f32, LAYERS>;
  for (var layer = 0u; layer < LAYERS; layer++) {
    let prefixClear = clearFromTop[layer + 1u];
    let effective = clamp(prefixClear / priorClear * cloudLayer[layer], FLOOR, 1.0 - FLOOR);
    priorClear = prefixClear;
    let above = input(FACE + layer, point);
    let below = input(FACE + layer + 1u, point);
    if ((extrema & (1u << layer)) != 0u) {
      let source = (2.0 * input(CENTER + layer, point) + above + below) * 0.25;
      upwardSource[layer] = source;
      downwardSource[layer] = source;
    } else {
      let weight = emissionWeight(effective);
      upwardSource[layer] = above + weight * (below - above);
      downwardSource[layer] = below + weight * (above - below);
    }
  }
  var downward: array<f32, FACES>;
  for (var face = 0u; face < FACES; face++) {
    var flux = 0.0;
    for (var layer = 0u; layer < face; layer++) {
      flux += downwardSource[layer] * (transmission[(layer + 1u) * FACES + face] - transmission[layer * FACES + face]);
    }
    downward[face] = flux;
    fluxes[(FACES + face) * POINTS + point] = flux;
  }
  let emissivity = input(SURFACE + 1u, point);
  let emitted = emissivity * input(SURFACE, point);
  let boundary = emitted + (1.0 - emissivity) * downward[LAYERS];
  for (var face = 0u; face < LAYERS; face++) {
    var flux = boundary * transmission[face * FACES + LAYERS];
    for (var layer = face; layer < LAYERS; layer++) {
      flux += upwardSource[layer] * (transmission[face * FACES + layer] - transmission[face * FACES + layer + 1u]);
    }
    fluxes[face * POINTS + point] = flux;
  }
  fluxes[LAYERS * POINTS + point] = emitted;
}`
}

/** Prepare the stock uniform-sigma optical geometry and blackbody sources in the radiation buffer. */
function stockSigmaRadiationShader(referenceTemperatureK: number) {
  return /* wgsl */`
override TEMPERATURE_ANOMALIES: bool = false;

fn writeRadiation(field: u32, point: u32, value: f32) {
  columns[field * POINTS + point] = value;
}

// Complete the column boundary from the previous surface state and the new forecast.
@compute @workgroup_size(${workgroupSize})
fn prepareGpuSurfaceBoundary(@builtin(global_invocation_id) id: vec3u) {
  let point = id.x;
  if (point >= POINTS) { return; }
  let skin = surfaceInput(0u, point);
  let sat = surfaceInput(1u, point);
  let air = input(SW_TEMPERATURE + BOTTOM, point) + ${referenceTemperatureK};
  let q = input(VAPOR + BOTTOM, point);
  let sensible = (skin - air) - (BOTTOM_POTENTIAL - 1.0) * air;
  let virtualContrast = -sensible + VIRTUAL * (air * BOTTOM_POTENTIAL * q - skin * sat);
  var cold = 0u;
  for (var layer = 0u; layer < LAYERS; layer++) {
    if (input(SW_TEMPERATURE + layer, point) <= TRIPLE - ${referenceTemperatureK}) { cold |= 1u << layer; }
  }
  writeRadiation(col_surface + 6u, point, f32(cold));
  writeRadiation(col_surface + 7u, point, virtualContrast);
  writeRadiation(col_surface + 8u, point, sensible);
  writeRadiation(SURFACE, point, skin);
}

fn blackbody(temperature: f32) -> f32 {
  let squared = temperature * temperature;
  return 5.67e-8 * squared * squared;
}

@compute @workgroup_size(${workgroupSize})
fn prepareSigmaRadiation(@builtin(global_invocation_id) id: vec3<u32>) {
  let point = id.x;
  if (point >= POINTS) { return; }
  let pressure = input(PRESSURE + LAYERS, point);
  let gravity = input(SURFACE + 2u, point);
  let skin = blackbody(input(SURFACE, point));
  var center: array<f32, LAYERS>;
  var face: array<f32, FACES>;
  for (var level = 0u; level < LAYERS; level++) {
    let upper = pressure * f32(level) / f32(LAYERS);
    let lower = pressure * f32(level + 1u) / f32(LAYERS);
    let liquid = input(SW_LIQUID + level, point) * (lower - upper) / gravity;
    let cover = input(SW_COVER + level, point);
    var temperature = input(SW_TEMPERATURE + level, point);
    if (TEMPERATURE_ANOMALIES) {
      temperature += ${referenceTemperatureK};
      writeRadiation(SW_TEMPERATURE + level, point, temperature);
    }
    center[level] = blackbody(temperature);
    writeRadiation(PRESSURE + level, point, upper);
    writeRadiation(CENTER + level, point, center[level]);
    writeRadiation(SW_LIQUID + level, point, liquid);
    writeRadiation(CLOUD + level, point, 1.0 + cover * expMinusOne(-166.0 * liquid));
  }
  face[0u] = center[0u] - 0.5 * (center[1u] - center[0u]);
  for (var level = 1u; level < LAYERS; level++) {
    face[level] = center[level - 1u] + 0.5 * (center[level] - center[level - 1u]);
  }
  let lowest = center[LAYERS - 1u];
  face[LAYERS] = select(lowest + 0.5 * (lowest - center[LAYERS - 2u]), skin,
    (lowest - face[LAYERS - 1u]) * (lowest - skin) > 0.0);
  var extrema = 0u;
  for (var level = 0u; level < LAYERS; level++) {
    writeRadiation(FACE + level, point, face[level]);
    if ((center[level] - face[level]) * (center[level] - face[level + 1u]) > 0.0) { extrema |= 1u << level; }
  }
  writeRadiation(FACE + LAYERS, point, face[LAYERS]);
  writeRadiation(SURFACE, point, skin);
  writeRadiation(SURFACE + 5u, point, f32(extrema));
}
`
}

/** Allocate the column buffers and compile the selected radiation kernels. */
async function createRadiationBuffers(device: GPUDevice, points: number, withShortwave: boolean, columnConfig?: DryCoreConfig,
  keepDryRates = false) {
  const radiationInput = shortwaveOffset + (withShortwave ? shortwaveFields : 0)
  const radiationOutput = shortwaveOutput * (withShortwave ? 2 : 1)
  const columns = columnConfig && stockColumnLayout(radiationInput, radiationOutput)
  const bytesPerField = points * Float32Array.BYTES_PER_ELEMENT
  const inputBytes = (columns?.inputFields ?? radiationInput) * bytesPerField
  const outputBytes = (columns?.storageFields ?? radiationOutput) * bytesPerField
  const readbackBytes = (columns?.readbackFields ?? radiationOutput) * bytesPerField
  const workgroups = Math.ceil(points / workgroupSize)
  if (!Number.isSafeInteger(points) || points < 1 || workgroups > device.limits.maxComputeWorkgroupsPerDimension
    || Math.max(inputBytes, outputBytes) > Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize)) {
    throw new RangeError('Stock columns exceed the WebGPU device limits')
  }
  const layoutEntries: GPUBindGroupLayoutEntry[] = [
    { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
    { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
  ]
  if (columns) layoutEntries.push(
    { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
    { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
  )
  const layout = device.createBindGroupLayout({ entries: layoutEntries })
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] })
  const module = device.createShaderModule({ code: longwaveShader(points)
    + (withShortwave ? stockShortwaveShader(workgroupSize, shortwaveOffset, shortwaveOutput) : '')
    + (keepDryRates && columnConfig ? stockSigmaRadiationShader(columnConfig.referenceTemperatureK) : '')
    + (columns && columnConfig ? stockColumnShader(workgroupSize, columns, columnConfig) : '') })
  const shaderErrors = (await module.getCompilationInfo()).messages.filter(message => message.type === 'error')
  if (shaderErrors.length) throw new Error(shaderErrors.map(message => message.message).join('\n'))
  const longwave = await device.createComputePipelineAsync({ label: 'stock longwave columns', layout: pipelineLayout,
    compute: { module, entryPoint: 'main' } })
  const shortwave = withShortwave ? await device.createComputePipelineAsync({ label: 'stock shortwave columns', layout: pipelineLayout,
    compute: { module, entryPoint: 'shortwaveMain' } }) : undefined
  const prepareSigma = keepDryRates ? await device.createComputePipelineAsync({ label: 'stock sigma radiation preparation',
    layout: pipelineLayout, compute: { module, entryPoint: 'prepareSigmaRadiation' } }) : undefined
  const prepareResidentSigma = prepareSigma && columnConfig && Math.fround(columnConfig.referenceTemperatureK) === columnConfig.referenceTemperatureK
    ? await device.createComputePipelineAsync({ label: 'stock resident sigma radiation preparation', layout: pipelineLayout,
      compute: { module, entryPoint: 'prepareSigmaRadiation', constants: { TEMPERATURE_ANOMALIES: 1 } } }) : undefined
  const prepareGpuSurface = prepareResidentSigma && await device.createComputePipelineAsync({ label: 'stock resident surface boundary',
    layout: pipelineLayout, compute: { module, entryPoint: 'prepareGpuSurfaceBoundary' } })
  const columnPipelines = columns ? await Promise.all(['columnBoundary', 'columnConvection', 'columnFallout'].map(entryPoint =>
    device.createComputePipelineAsync({ label: entryPoint, layout: pipelineLayout, compute: { module, entryPoint } }))) : []
  const input = device.createBuffer({ size: inputBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC })
  const output = device.createBuffer({ size: outputBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST })
  const readback = device.createBuffer({ size: readbackBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
  const parameters = columns && device.createBuffer({ size: columnParameterCount * Float32Array.BYTES_PER_ELEMENT,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
  const failedDry = columns && device.createBuffer({ size: Uint32Array.BYTES_PER_ELEMENT, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
  const entries: GPUBindGroupEntry[] = [{ binding: 0, resource: { buffer: input } }, { binding: 1, resource: { buffer: output } }]
  if (parameters && failedDry) entries.push({ binding: 2, resource: { buffer: parameters } }, { binding: 3, resource: { buffer: failedDry } })
  const bindings = device.createBindGroup({ layout, entries })
  const packed = new Float32Array(inputBytes / Float32Array.BYTES_PER_ELEMENT)
  const emissionScratch = createStockLongwaveEmissionScratch(layers)
  let busy = false
  let destroyed = false
  let previousClouds: Pick<StockGpuColumnInput['radiationGrid'], 'layerCloudFraction' | 'liquidWaterMassFraction'> | undefined

  /** Pack double-precision longwave emission, and the pressure and gas fields shared with shortwave. */
  function packLongwave(point: number, column: StockLongwaveColumn) {
    if (column.layerTemperatureK.length !== layers) throw new RangeError('Expected the stock longwave sigma layers')
    const { center, face, skin, cloudLayer } = prepareStockLongwaveEmission(column, emissionScratch)
    let extrema = 0
    for (let layer = 0; layer < layers; layer++) {
      packed[(offset.pressure + layer) * points + point] = column.interfacePressurePa[layer]
      packed[(offset.vapor + layer) * points + point] = column.waterVaporMassFraction[layer]
      packed[(offset.ozone + layer) * points + point] = column.ozoneMassFraction[layer]
      packed[(offset.transmission + layer) * points + point] = cloudLayer[layer]
      packed[(offset.center + layer) * points + point] = center[layer]
      packed[(offset.face + layer) * points + point] = face[layer]
      if ((center[layer] - face[layer]) * (center[layer] - face[layer + 1]) > 0) extrema |= 1 << layer
    }
    packed[(offset.pressure + layers) * points + point] = column.interfacePressurePa[layers]
    packed[(offset.face + layers) * points + point] = face[layers]
    packed[offset.surface * points + point] = skin
    packed[(offset.surface + 1) * points + point] = column.surfaceEmissivity
    packed[(offset.surface + 2) * points + point] = column.gravityMPerS2
    packed[(offset.surface + 3) * points + point] = 100 * column.carbonDioxideMoleFraction * (0.0440098 / 0.0289644) / 1.9635
    packed[(offset.surface + 4) * points + point] = column.waterContinuumPerGPerCm2
    packed[(offset.surface + 5) * points + point] = extrema
  }

  /** Pack solar forcing, layer temperatures and the liquid-cloud fields for shortwave. */
  function packShortwave(point: number, { thermalColumn, forcing, shortwaveCloud, carbonDioxideMassFraction }: StockRadiationColumn) {
    requireStockShortwaveForcing(forcing)
    if (!(carbonDioxideMassFraction >= 0 && carbonDioxideMassFraction <= 1)) throw new RangeError('Invalid stock shortwave profile')
    if (shortwaveCloud) requireLiquidCloudProfile(shortwaveCloud, layers)
    for (let layer = 0; layer < layers; layer++) {
      const vapor = thermalColumn.waterVaporMassFraction[layer]
      const fraction = shortwaveCloud?.layerCloudFraction[layer] ?? 0
      const liquid = shortwaveCloud?.inCloudLiquidWaterPathKgPerM2[layer] ?? 0
      if (!(vapor >= 0 && vapor + thermalColumn.ozoneMassFraction[layer] + carbonDioxideMassFraction <= 1
        && fraction >= 0 && fraction <= 1 && liquid >= 0 && Number.isFinite(liquid))) {
        throw new RangeError('Invalid stock shortwave layer')
      }
      packed[(shortwaveOffset + layer) * points + point] = thermalColumn.layerTemperatureK[layer]
      packed[(shortwaveOffset + layers + layer) * points + point] = fraction
      packed[(shortwaveOffset + 2 * layers + layer) * points + point] = liquid
    }
    const base = shortwaveOffset + 3 * layers
    packed[base * points + point] = forcing.incomingShortwaveWPerM2 > stockShortwaveMinimumIncidentWPerM2
      ? forcing.incomingShortwaveWPerM2 : 0
    packed[(base + 1) * points + point] = forcing.zenithCosine
    packed[(base + 2) * points + point] = forcing.visibleIrradianceFraction
    packed[(base + 3) * points + point] = forcing.visibleSurfaceAlbedo
    packed[(base + 4) * points + point] = forcing.nearInfraredSurfaceAlbedo
    packed[(base + 5) * points + point] = forcing.rayleighSpectralScale
    packed[(base + 6) * points + point] = 1 - forcing.visibleIrradianceFraction
  }

  /** Decode the two flux directions of one band into double-precision interface arrays. */
  function readFluxes(values: Float32Array, point: number, firstField: number) {
    const upward = new Float64Array(interfaces)
    const downward = new Float64Array(interfaces)
    for (let face = 0; face < interfaces; face++) {
      const up = values[(firstField + face) * points + point]
      const down = values[(firstField + interfaces + face) * points + point]
      if (!Number.isFinite(up) || !Number.isFinite(down)) throw new RangeError('Nonfinite stock GPU radiative flux')
      upward[face] = up
      downward[face] = down
    }
    return { upward, downward }
  }

  /** Upload once, submit the configured stages in order and map their common readback. */
  async function dispatch<Flux>(count: number, pack: (point: number) => void,
    read: (values: Float32Array) => Flux, columnParameters?: Float32Array<ArrayBuffer>, captureHeating = false,
    sigma?: { pipeline: GPUComputePipeline; surface?: GPUComputePipeline; upload(encoder: GPUCommandEncoder): void }) {
    if (destroyed || busy) throw new Error('Stock radiation WebGPU solver is unavailable')
    if (count !== points) throw new RangeError('Expected one stock radiation column per GPU point')
    busy = true
    try {
      for (let point = 0; point < count; point++) pack(point)
      const encoder = device.createCommandEncoder()
      if (sigma) sigma.upload(encoder)
      else device.queue.writeBuffer(input, 0, packed)
      if (columnParameters && parameters && failedDry) {
        device.queue.writeBuffer(parameters, 0, columnParameters)
        encoder.clearBuffer(failedDry)
      }
      const pass = encoder.beginComputePass()
      pass.setBindGroup(0, bindings)
      if (sigma?.surface) {
        pass.setPipeline(sigma.surface)
        pass.dispatchWorkgroups(workgroups)
      }
      if (sigma) {
        pass.setPipeline(sigma.pipeline)
        pass.dispatchWorkgroups(workgroups)
      }
      pass.setPipeline(longwave)
      pass.dispatchWorkgroups(workgroups)
      if (shortwave) {
        pass.setPipeline(shortwave)
        pass.dispatchWorkgroups(workgroups)
      }
      pass.end()
      for (const pipeline of columnPipelines) {
        const next = encoder.beginComputePass()
        next.setPipeline(pipeline)
        next.setBindGroup(0, bindings)
        next.dispatchWorkgroups(workgroups)
        next.end()
      }
      if (columnParameters && !captureHeating) {
        // The moist kernels read every interface on device. The host needs
        // only the surface and top fluxes, in their original f32 slots.
        for (const field of [0, layers, interfaces + layers, shortwaveOutput, shortwaveOutput + interfaces,
          shortwaveOutput + layers, shortwaveOutput + interfaces + layers]) {
          const offset = field * bytesPerField
          encoder.copyBufferToBuffer(output, offset, readback, offset, bytesPerField)
        }
        if (keepDryRates && columns) {
          const humidityOffset = columns.output.humidity * bytesPerField
          const cloudOffset = columns.output.cloud * bytesPerField
          encoder.copyBufferToBuffer(output, humidityOffset, readback, humidityOffset, layers * bytesPerField)
          encoder.copyBufferToBuffer(output, cloudOffset, readback, cloudOffset, readbackBytes - cloudOffset)
        } else {
          const firstColumnField = radiationOutput * bytesPerField
          encoder.copyBufferToBuffer(output, firstColumnField, readback, firstColumnField, readbackBytes - firstColumnField)
        }
      } else {
        encoder.copyBufferToBuffer(output, 0, readback, 0, readbackBytes)
      }
      device.queue.submit([encoder.finish()])
      await readback.mapAsync(GPUMapMode.READ)
      try {
        const result = new Float32Array(readback.getMappedRange())
        return read(result)
      } finally {
        readback.unmap()
      }
    } finally {
      busy = false
    }
  }

  /** Read longwave heating using the shared interface convergence on the CPU. */
  function readLongwave(values: Float32Array, point: number) {
    const { upward, downward } = readFluxes(values, point, 0)
    return stockLongwaveFluxes(upward, downward)
  }

  /** Pack the shared fields for both radiation bands. */
  function packRadiation(point: number, column: StockRadiationColumn) {
    packLongwave(point, column.thermalColumn)
    packShortwave(point, column)
  }

  /** Read both bands from the single mapped buffer. */
  function readRadiation(values: Float32Array) {
    return Array.from({ length: points }, (_, point) => {
      const { upward, downward } = readFluxes(values, point, shortwaveOutput)
      return { longwave: readLongwave(values, point), shortwave: stockShortwaveFluxes(upward, downward) }
    })
  }

  const solveLongwave: StockLongwaveBatch = inputs => dispatch(inputs.length, point => packLongwave(point, inputs[point]),
    values => Array.from({ length: points }, (_, point) => readLongwave(values, point)))
  const solveRadiation: StockRadiationBatch = inputs => dispatch(inputs.length, point => packRadiation(point, inputs[point]), readRadiation)

  /** Decode only the fluxes used by the surface reservoirs and daily report. */
  function readSurfaceRadiation(values: Float32Array): StockSurfaceRadiation[] {
    return Array.from({ length: points }, (_, point) => {
      const longwaveTop = values[point]
      const longwaveSurface = values[(interfaces + layers) * points + point] - values[layers * points + point]
      const shortwaveTop = values[(shortwaveOutput + interfaces) * points + point] - values[shortwaveOutput * points + point]
      const shortwaveSurface = values[(shortwaveOutput + interfaces + layers) * points + point]
        - values[(shortwaveOutput + layers) * points + point]
      if (![longwaveTop, longwaveSurface, shortwaveTop, shortwaveSurface].every(Number.isFinite)) {
        throw new RangeError('Nonfinite stock GPU radiation boundary flux')
      }
      return { longwave: { outgoingAtTopWPerM2: longwaveTop, surfaceHeatingWPerM2: longwaveSurface },
        shortwave: { absorbedAtTopWPerM2: shortwaveTop, surfaceHeatingWPerM2: shortwaveSurface } }
    })
  }

  /** Reconstruct double-precision heating for paired CPU column replays. */
  function readHeating(values: Float32Array) {
    return Array.from({ length: layers }, (_, layer) => {
      const field = new Float64Array(points)
      for (let point = 0; point < points; point++) {
        const upper = layer * points + point
        const lower = upper + points
        const direction = interfaces * points
        const sw = shortwaveOutput * points
        const longwave = (values[upper + direction] - values[upper]) - (values[lower + direction] - values[lower])
        const shortwave = (values[sw + upper + direction] - values[sw + upper]) - (values[sw + lower + direction] - values[sw + lower])
        field[point] = shortwave + longwave
      }
      return field
    })
  }

  /** Upload stock sigma inputs without assembling and validating separate optical columns on the host. */
  function packStockRadiationGrid({ prediction, radiationGrid: forcing, surfaces }: StockGpuColumnInput, gravityMPerS2: number,
    residentTemperature: boolean, residentVapor: boolean, residentClouds: boolean, surfaceView?: StockGpuSurfaceView) {
    const { adiabaticGrid, specificHumidityKgPerKg } = prediction
    const { layerCloudFraction, liquidWaterMassFraction, ozoneMassFraction, incomingShortwaveWPerM2, zenithCosine } = forcing
    const base = shortwaveOffset + 3 * layers
    /** Copy a field or uniform coefficient into one plane of the upload buffer. */
    function plane(field: number, values: Float64Array | number) {
      const start = field * points
      if (typeof values === 'number') packed.fill(values, start, start + points)
      else {
        if (values.length !== points) throw new RangeError('Expected a stock radiation value per Gaussian point')
        packed.set(values, start)
      }
    }
    if (!residentVapor) plane(offset.pressure + layers, adiabaticGrid.surfacePressurePa)
    plane(offset.surface + 2, gravityMPerS2)
    plane(offset.surface + 3, 100 * forcing.carbonDioxideMoleFraction * (0.0440098 / 0.0289644) / 1.9635)
    plane(offset.surface + 4, forcing.waterContinuumPerGPerCm2)
    plane(base + 1, zenithCosine)
    plane(base + 2, forcing.visibleIrradianceFraction)
    plane(base + 5, forcing.rayleighSpectralScale)
    plane(base + 6, 1 - forcing.visibleIrradianceFraction)
    for (let level = 0; level < layers; level++) {
      if (!residentVapor) plane(offset.vapor + level, specificHumidityKgPerKg[level])
      plane(offset.ozone + level, ozoneMassFraction[level])
      if (!residentTemperature) plane(shortwaveOffset + level, adiabaticGrid.layers[level].temperatureK)
      if (!residentClouds) {
        plane(shortwaveOffset + layers + level, layerCloudFraction[level])
        plane(shortwaveOffset + 2 * layers + level, liquidWaterMassFraction[level])
      }
    }
    for (let point = 0; point < points; point++) {
      const surface = surfaces[point]
      const incident = incomingShortwaveWPerM2[point]
      packed[(offset.surface + 1) * points + point] = surface.land ? forcing.landSurfaceEmissivity : forcing.oceanSurfaceEmissivity
      packed[base * points + point] = incident > stockShortwaveMinimumIncidentWPerM2 ? incident : 0
      if (!surfaceView) {
        packed[offset.surface * points + point] = surface.skinTemperatureK
        packed[(base + 3) * points + point] = surface.albedo[0]
        packed[(base + 4) * points + point] = surface.albedo[1]
      }
    }
  }

  /** Upload the host fields around the dry planes supplied by the preceding forecast. */
  function uploadStockSigma(encoder: GPUCommandEncoder, layout: NonNullable<typeof columns>,
    resident: StockGpuForecastGrid | undefined, residentTemperature: boolean, residentClouds: boolean, surfaceView?: StockGpuSurfaceView) {
    /** Upload a contiguous range of host field planes. */
    function upload(first: number, until: number) {
      if (until > first) device.queue.writeBuffer(input, first * bytesPerField, packed, first * points, (until - first) * points)
    }
    if (!resident) {
      upload(0, layout.inputFields)
      return
    }
    let firstHostField = 0
    /** Upload the preceding host planes and replace a contiguous range with resident GPU fields. */
    function copy(from: GPUBuffer, sourceOffset: number, first: number, count: number) {
      upload(firstHostField, first)
      encoder.copyBufferToBuffer(from, sourceOffset, input, first * bytesPerField, count * bytesPerField)
      firstHostField = first + count
    }
    if (resident.vapor) {
      copy(resident.buffer, resident.vapor.pressureOffsetBytes, offset.pressure + layers, 1)
      copy(resident.buffer, resident.vapor.humidityOffsetBytes, offset.vapor, layers)
    }
    if (residentTemperature) copy(resident.buffer, resident.temperatureAnomalyOffsetBytes, shortwaveOffset, layers)
    if (residentClouds) copy(output, layout.output.cloud * bytesPerField, shortwaveOffset + layers, 2 * layers)
    if (surfaceView) copy(surfaceView.buffer, surfaceView.offsetBytes + 6 * bytesPerField, shortwaveOffset + 3 * layers + 3, 2)
    copy(resident.buffer, resident.windOffsetBytes, layout.input.east, 2 * layers)
    if (resident.vapor) copy(resident.buffer, resident.vapor.supplyOffsetBytes, layout.input.transport, layers)
    if (surfaceView) copy(surfaceView.buffer, surfaceView.offsetBytes, layout.input.surface, 6)
    upload(firstHostField, layout.inputFields)
  }

  /** Describe the column results reused by the surface and atmospheric stages. */
  function writebackView(layout: NonNullable<typeof columns>) {
    return { rates: output, dryRatesOffsetBytes: layout.scratch.dryEastRate * bytesPerField,
      updatedHumidityOffsetBytes: layout.output.humidity * bytesPerField, surfaceForcingOffsetBytes: layout.scratch.surfaceForcing * bytesPerField,
      geometry: input, pressureOffsetBytes: (offset.pressure + layers) * bytesPerField, humidityOffsetBytes: offset.vapor * bytesPerField }
  }

  const solveColumns: StockGpuColumnBatch = state => {
    if (!columns || !columnConfig || state.surfaces.length !== points || state.prediction.adiabaticGrid.surfacePressurePa.length !== points) {
      throw new RangeError('Expected a complete stock GPU column grid')
    }
    const resident = prepareSigma ? state.prediction.gpuDryGrid : undefined
    const residentTemperature = Boolean(resident && prepareResidentSigma)
    const sigmaPipeline = residentTemperature ? prepareResidentSigma : prepareSigma
    const surfaceView = residentTemperature && resident?.vapor && prepareGpuSurface ? state.surfaceView : undefined
    const residentClouds = Boolean(resident?.vapor && previousClouds?.layerCloudFraction === state.radiationGrid.layerCloudFraction
      && previousClouds?.liquidWaterMassFraction === state.radiationGrid.liquidWaterMassFraction)
    previousClouds = undefined
    return dispatch(state.surfaces.length, point => {
      if (!prepareSigma) packRadiation(point, state.radiationAt(point))
      if (!surfaceView) packGpuColumn(packed, columns, points, point, state, columnConfig, resident)
    }, values => {
      const fields = readGpuColumnFields(values, columns, state.prediction, keepDryRates
        ? writebackView(columns) : undefined)
      const radiation = readSurfaceRadiation(values)
      previousClouds = { layerCloudFraction: fields.radiationCloudHistory.layerFraction,
        liquidWaterMassFraction: fields.radiationCloudHistory.liquidMassFraction }
      return { ...fields, radiation, ...(state.captureHeating && { heatingWPerM2: readHeating(values) }) }
    }, stockGpuColumnParameters(state.prediction.clock.physicalSpanS, state.surfaceStepS, state.cloudSettings, keepDryRates), state.captureHeating,
      sigmaPipeline && { pipeline: sigmaPipeline, surface: surfaceView ? prepareGpuSurface : undefined, upload: encoder => {
        packStockRadiationGrid(state, columnConfig.gravityMPerS2, residentTemperature, Boolean(resident?.vapor), residentClouds, surfaceView)
        uploadStockSigma(encoder, columns, resident, residentTemperature, residentClouds, surfaceView)
      } })
  }

  const lightBuffer = prepareGpuSurface && device.createBuffer({ size: 2 * stockGpuMaxBatchSteps * bytesPerField,
    usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST })
  const packedLight = lightBuffer && new Float32Array(2 * stockGpuMaxBatchSteps * points)
  const batched = columns && columnConfig && prepareGpuSurface && prepareResidentSigma && shortwave && parameters && failedDry && lightBuffer && packedLight
    ? {
      writeback: writebackView(columns),
      surfaceClimateView: { buffer: output,
        airTemperature2MOffsetBytes: (columns.output.exchange + 4) * bytesPerField,
        precipitationOffsetBytes: (columns.scratch.surfaceForcing + 2) * bytesPerField,
        toaOffsetBytes: (columns.scratch.surfaceForcing + 6) * bytesPerField,
        surfaceHeatOffsetBytes: columns.scratch.surfaceForcing * bytesPerField },
      diagnosticView: { geometry: input, temperature: columns.output.temperature, humidity: columns.output.humidity,
        east: columns.output.eastOut, north: columns.output.northOut, cloud: columns.output.cloud,
        exchange: columns.output.exchange, rain: columns.output.rain, forcing: columns.scratch.surfaceForcing,
        zenith: shortwaveOffset + 3 * layers + 1, visibleShare: shortwaveOffset + 3 * layers + 2,
        shortwave: shortwaveOutput },
      /** Configure fixed column tables and load the previous cloud history once. */
      seed(forcing: StockGpuRadiationConstants, clouds: StockGpuCloudHistory, landMask: Uint8Array, cloudSettings: StockCloudSettings,
        physicalSpanS: number, landStepS: number) {
        /** Fill one input plane with a scalar optical coefficient. */
        const plane = (field: number, value: number) => packed.fill(value, field * points, (field + 1) * points)
        const base = shortwaveOffset + 3 * layers
        plane(offset.surface + 2, columnConfig.gravityMPerS2)
        plane(offset.surface + 3, 100 * forcing.carbonDioxideMoleFraction * (0.0440098 / 0.0289644) / 1.9635)
        plane(offset.surface + 4, forcing.waterContinuumPerGPerCm2)
        plane(base + 2, forcing.visibleIrradianceFraction)
        plane(base + 5, forcing.rayleighSpectralScale)
        plane(base + 6, 1 - forcing.visibleIrradianceFraction)
        for (let level = 0; level < layers; level++) plane(offset.ozone + level, forcing.ozoneMassFraction[level])
        for (let point = 0; point < points; point++) packed[(offset.surface + 1) * points + point] =
          landMask[point] ? forcing.landSurfaceEmissivity : forcing.oceanSurfaceEmissivity
        device.queue.writeBuffer(input, 0, packed)
        for (let level = 0; level < layers; level++) {
          device.queue.writeBuffer(output, (columns.output.cloud + level) * bytesPerField, Float32Array.from(clouds.layerCloudFraction[level]))
          device.queue.writeBuffer(output, (columns.output.liquid + level) * bytesPerField, Float32Array.from(clouds.liquidWaterMassFraction[level]))
        }
        device.queue.writeBuffer(parameters, 0, stockGpuColumnParameters(physicalSpanS, landStepS, cloudSettings, true))
      },
      /** Pack all varying sunlight planes in one upload, before encoding the batch. */
      uploadLighting(light: readonly StockGpuLighting[]) {
        if (light.length < 1 || light.length > stockGpuMaxBatchSteps) throw new RangeError('Invalid stock GPU batch lighting length')
        for (const [step, forcing] of light.entries()) {
          const base = step * 2 * points
          for (let point = 0; point < points; point++) {
            const incident = forcing.incomingShortwaveWPerM2[point]
            packedLight[base + point] = incident > stockShortwaveMinimumIncidentWPerM2 ? incident : 0
          }
          packedLight.set(forcing.zenithCosine, base + points)
        }
        device.queue.writeBuffer(lightBuffer, 0, packedLight, 0, light.length * 2 * points)
      },
      /** Evaluate radiation and column physics using only device-resident inputs. */
      encode(encoder: GPUCommandEncoder, step: number, forecast: StockGpuForecastGrid, surface: StockGpuSurfaceView) {
        const vapor = forecast.vapor
        if (!vapor) throw new Error('Stock GPU batch requires resident vapor fields')
        /** Copy a set of fields to the shared radiation and column input. */
        const copy = (from: GPUBuffer, sourceOffset: number, first: number, count: number) =>
          encoder.copyBufferToBuffer(from, sourceOffset, input, first * bytesPerField, count * bytesPerField)
        copy(forecast.buffer, vapor.pressureOffsetBytes, offset.pressure + layers, 1)
        copy(forecast.buffer, vapor.humidityOffsetBytes, offset.vapor, layers)
        copy(forecast.buffer, vapor.supplyOffsetBytes, columns.input.transport, layers)
        copy(forecast.buffer, forecast.temperatureAnomalyOffsetBytes, shortwaveOffset, layers)
        copy(forecast.buffer, forecast.windOffsetBytes, columns.input.east, 2 * layers)
        copy(output, columns.output.cloud * bytesPerField, shortwaveOffset + layers, 2 * layers)
        copy(lightBuffer, step * 2 * bytesPerField, shortwaveOffset + 3 * layers, 2)
        copy(surface.buffer, surface.offsetBytes + 6 * bytesPerField, shortwaveOffset + 3 * layers + 3, 2)
        copy(surface.buffer, surface.offsetBytes, columns.input.surface, 6)
        encoder.clearBuffer(failedDry)
        const pass = encoder.beginComputePass()
        pass.setBindGroup(0, bindings)
        for (const pipeline of [prepareGpuSurface, prepareResidentSigma, longwave, shortwave, ...columnPipelines]) {
          pass.setPipeline(pipeline)
          pass.dispatchWorkgroups(workgroups)
        }
        pass.end()
      },
      checks: [{ buffer: output, first: columns.output.cloud * points, count: 2 * layers * points, rule: 'unitInterval',
        message: 'Invalid stock GPU cloud history' }] satisfies StockGpuBatchCheck[],
      /** Save the cloud fractions and liquid water needed by a checkpoint. */
      encodeReadback(encoder: GPUCommandEncoder) {
        encoder.copyBufferToBuffer(output, columns.output.cloud * bytesPerField, readback, 0, 2 * layers * bytesPerField)
      },
      /** Wait for the submitted batch and decode the remaining cloud history. */
      async readClouds() {
        const bytes = 2 * layers * bytesPerField
        await readback.mapAsync(GPUMapMode.READ, 0, bytes)
        try {
          const values = new Float32Array(readback.getMappedRange(0, bytes))
          if (values.some(value => !Number.isFinite(value) || value < 0 || value > 1)) throw new RangeError('Invalid stock GPU cloud history')
          const planes = (first: number) => Array.from({ length: layers }, (_, level) => {
            const start = (first + level) * points
            return Float64Array.from(values.subarray(start, start + points))
          })
          return { layerFraction: planes(0), liquidMassFraction: planes(layers) }
        } finally {
          readback.unmap()
        }
      },
    } : undefined

  return { solveLongwave, solveRadiation, solveColumns, batched,
    /** Release the batch buffers when the probe finishes. */
    destroy() {
      destroyed = true
      input.destroy()
      output.destroy()
      readback.destroy()
      parameters?.destroy()
      failedDry?.destroy()
      lightBuffer?.destroy()
    } }
}


/** Run only the longwave band with the shared column layout. */
export async function createStockLongwaveWebGpu(device: GPUDevice, points: number) {
  const { solveLongwave: solve, destroy } = await createRadiationBuffers(device, points, false)
  return { solve, destroy }
}

/** Run both radiation kernels with a common upload and a single readback. */
export async function createStockRadiationWebGpu(device: GPUDevice, points: number) {
  const { solveRadiation: solve, destroy } = await createRadiationBuffers(device, points, true)
  return { solve, destroy }
}

/** Run radiation and the stock boundary and moist column physics without an intermediate readback. */
export async function createStockColumnWebGpu(device: GPUDevice, points: number, config: DryCoreConfig, keepDryRates = false) {
  const { solveColumns: solve, batched, destroy } = await createRadiationBuffers(device, points, true, config, keepDryRates)
  return { solve, batched, destroy }
}
