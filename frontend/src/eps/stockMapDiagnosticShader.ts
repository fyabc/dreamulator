import { epsMapDiagnosticPlanes, type EpsStoredMapDiagnostic } from './mapDiagnostics'
import { landDiagnostics, landState, landSurfaceOutput } from './stockLandSurfaceWgsl'
import { SIGMA_LAYER_COUNT as layers, SIGMA_CENTERS } from './sigmaColumn'
import { TETENS_SLOPE, TETENS_TEMPERATURE_OFFSET_K, TRIPLE_POINT_K, TRIPLE_POINT_VAPOR_PRESSURE_PA } from './moistColumn'
import { stockWaterVaporGasConstantJPerKgK } from './stockThermodynamics'
import type { createStockColumnWebGpu } from './stockLongwaveWebGpu'
import type { createStockSurfaceWebGpu } from './stockSurfaceWebGpu'

type Columns = NonNullable<Awaited<ReturnType<typeof createStockColumnWebGpu>>['batched']>['diagnosticView']
type Ocean = Awaited<ReturnType<typeof createStockSurfaceWebGpu>>['batched']['oceanDiagnosticPlanes']

/** Read the column and surface solvers' resident fields in the same formal step. */
export function stockMapDiagnosticShader(points: number, offset: number, c: Columns, o: Ocean,
  icePlane: number, secondsPerDay: number, secondsPerStep: number, gravity: number, gas: number) {
  const faces = layers + 1
  const col = (plane: number) => `columns[${plane * points}u + i]`
  const land = (plane: number) => `skin[${plane * points}u + i]`
  const ice = (plane: number) => `seaIce[${plane * points}u + i]`
  const input = (plane: number) => `geometry[${plane * points}u + i]`
  const bottom = layers - 1
  const ratio = gas / stockWaterVaporGasConstantJPerKgK
  const pressure = col(c.forcing + 4)
  const values: Record<EpsStoredMapDiagnostic, (level: number) => string> = {
    surfacePressure: () => `${pressure} / 100.0`,
    cloudCover: () => '100.0 * (1.0 - clearSky)',
    waterVapor: () => `vapor * ${pressure} / ${gravity * layers}`,
    relativeHumidity: () => `100.0 * ${col(c.humidity + bottom)} / max(1.e-9, saturation)`,
    layerTemperature: level => `${col(c.temperature + level)} - 273.15`,
    layerWind: level => `length(vec2f(${col(c.east + level)}, ${col(c.north + level)}))`,
    layerHumidity: level => `1000.0 * ${col(c.humidity + level)}`,
    layerCloud: level => `100.0 * ${col(c.cloud + level)}`,
    convectivePrecipitation: () => `${col(c.rain)} * ${secondsPerDay}`,
    largeScalePrecipitation: () => `${col(c.rain + 1)} * ${secondsPerDay}`,
    evaporation: () => `${col(c.exchange + 2)} * ${secondsPerDay}`,
    runoff: () => `${land(landDiagnostics.runoff)} * ${secondsPerDay / secondsPerStep}`,
    soilWater: () => land(landState.water),
    seaIce: () => `${ice(icePlane)} * 100.0`,
    seaIceThickness: () => ice(o.thickness),
    snowWater: () => `${land(landState.snow)} + ${ice(o.snow)}`,
    snowfall: () => `${col(c.rain + 2)} * ${secondsPerDay}`,
    snowmelt: () => `(${land(landDiagnostics.melt)} + ${ice(o.melt)}) * ${secondsPerDay / secondsPerStep}`,
    solarZenithCosine: () => input(c.zenith),
    albedo: () => `100.0 * mix(${land(landSurfaceOutput + 7)}, ${land(landSurfaceOutput + 6)}, ${input(c.visibleShare)})`,
    outgoingLongwave: () => col(0),
    toaNet: () => col(c.forcing + 6),
    toaSolar: () => `${col(c.shortwave + faces)} - ${col(c.shortwave)}`,
    toaThermal: () => `-${col(0)}`,
    surfaceNet: () => col(c.forcing),
    surfaceSolar: () => `${col(c.shortwave + faces + layers)} - ${col(c.shortwave + layers)}`,
    surfaceThermal: () => `${col(faces + layers)} - ${col(layers)}`,
    sensibleHeat: () => `-${col(c.exchange)}`,
    latentHeat: () => `-${col(c.exchange + 1)}`,
  }
  const columns = /* wgsl */`
  var clearSky = 1.0;
  var vapor = 0.0;
  for (var l = 0u; l < ${layers}u; l++) {
    clearSky *= 1.0 - columns[(${c.cloud}u + l) * ${points}u + i];
    vapor += columns[(${c.humidity}u + l) * ${points}u + i];
  }
  let temperature = ${col(c.temperature + bottom)};
  let airPressure = ${pressure} * ${SIGMA_CENTERS[bottom]};
  let vaporPressure = min(airPressure, ${TRIPLE_POINT_VAPOR_PRESSURE_PA} * exp(
    ${TETENS_SLOPE} * (temperature - ${TRIPLE_POINT_K}) / (temperature - ${TETENS_TEMPERATURE_OFFSET_K})));
  let saturation = ${ratio} * vaporPressure / (airPressure - ${1 - ratio} * vaporPressure);
`
  const samples = (target: string, start: number, operator: string) =>
    epsMapDiagnosticPlanes.map(({ field, level }, plane) =>
      `${target}[${start + plane * points}u + i] ${operator} ${values[field](level - 1)};`).join('\n  ')

  return /* wgsl */`
@group(0) @binding(6) var<storage, read> geometry: array<f32>;
@group(0) @binding(7) var<storage, read_write> diagnostics: array<f32>;

fn accumulateDiagnostics(i: u32) {
  ${columns}
  ${samples('sums', offset, '+=')}
}

@compute @workgroup_size(64)
fn snapshotDiagnostics(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= ${points}u) { return; }
  ${columns}
  ${samples('diagnostics', 0, '=')}
}
`
}
