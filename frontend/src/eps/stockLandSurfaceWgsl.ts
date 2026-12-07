import { stockLandPhysics } from './stockLandColumn'
import { TRIPLE_POINT_K, TRIPLE_POINT_VAPOR_PRESSURE_PA, TETENS_SLOPE, TETENS_TEMPERATURE_OFFSET_K } from './moistColumn'
import { seawaterFreezingTemperatureK } from './seaIce'
import { stockWaterVaporGasConstantJPerKgK } from './stockThermodynamics'
import { oceanIceBudgetFields } from './stockOceanIceWgsl'
import type { StockSurfaceConfig } from './stockSurfaceStep'
import type { DryCoreConfig } from './dryCore'

const soilLayers = stockLandPhysics.soilDepthM.length
const temperaturePlanes = soilLayers + 1

export const landState = {
  skin: 0, soil: 1, low: temperaturePlanes,
  snow: 2 * temperaturePlanes, water: 2 * temperaturePlanes + 1,
  river: 2 * temperaturePlanes + 2, wetness: 2 * temperaturePlanes + 3,
}
export const landDiagnostics = {
  runoff: landState.wetness + 1, melt: landState.wetness + 2, glacierHeat: landState.wetness + 3,
  heatResidual: landState.wetness + 4, oceanRunoff: landState.wetness + 5,
}
export const landSurfaceOutput = landDiagnostics.oceanRunoff + 1
export const landStatePlanes = landState.wetness + 1
export const landSurfaceFields = 8
export const soilPartsPerK = 256
export const surfaceBudgetSize = 11

/** Generate the land physics, conservative river transport and atmosphere boundary kernels. */
export function stockLandSurfaceShader(points: number, longitudes: number, groupSize: number,
  config: Pick<StockSurfaceConfig, 'landOptics' | 'oceanOptics'>, air: Pick<DryCoreConfig, 'gasConstantJPerKgK' | 'gravityMPerS2'>) {
  const { soilDepthM, ...physics } = stockLandPhysics
  const { landOptics, oceanOptics } = config
  const declarations = Object.entries({
    ...physics, partsPerK: soilPartsPerK, tripleK: TRIPLE_POINT_K, seaFreezingK: seawaterFreezingTemperatureK,
    triplePressurePa: TRIPLE_POINT_VAPOR_PRESSURE_PA, tetensSlope: TETENS_SLOPE, tetensOffsetK: TETENS_TEMPERATURE_OFFSET_K,
    gravity: air.gravityMPerS2, gas: air.gasConstantJPerKgK, vaporGasRatio: air.gasConstantJPerKgK / stockWaterVaporGasConstantJPerKgK,
  }).map(([name, value]) => `const ${name}: f32 = ${value};`).join('\n')
  /** Write a visible and near infrared albedo pair as shader constants. */
  const optics = (name: string, values: readonly [number, number]) =>
    `const ${name} = vec2<f32>(${values[0]}, ${values[1]});`
  return /* wgsl */`
${declarations}
${optics('BARE', landOptics.bare)}
${optics('COLD_SNOW', landOptics.coldSnow)}
${optics('MELTING_SNOW', landOptics.meltingSnow)}
${optics('MELTING_GLACIER', landOptics.meltingGlacier ?? landOptics.meltingSnow)}
${optics('OPEN_WATER', oceanOptics.openWater)}
${optics('ICE_AT_273', oceanOptics.iceAt273K)}
${optics('MAXIMUM_ICE', oceanOptics.maximumIce)}
const POINTS = ${points}u;
const WIDTH = ${longitudes}u;
const GROUP_SIZE = ${groupSize}u;
const SOIL_LAYERS = ${soilLayers}u;
const SOIL_DEPTH = array<f32, SOIL_LAYERS>(${[...soilDepthM].join(', ')});
const TEMP_PLANES = ${temperaturePlanes}u;
const SNOW = ${landState.snow}u;
const WATER = ${landState.water}u;
const RIVER = ${landState.river}u;
const WETNESS = ${landState.wetness}u;
const RUNOFF = ${landDiagnostics.runoff}u;
const MELT = ${landDiagnostics.melt}u;
const GLACIER_HEAT = ${landDiagnostics.glacierHeat}u;
const HEAT_RESIDUAL = ${landDiagnostics.heatResidual}u;
const OCEAN_RUNOFF = ${landDiagnostics.oceanRunoff}u;
const SURFACE = ${landSurfaceOutput}u;

@group(0) @binding(0) var<storage, read> geography: array<f32>;
@group(0) @binding(1) var<storage, read> prior: array<f32>;
@group(0) @binding(2) var<storage, read> forcing: array<f32>;
@group(0) @binding(3) var<storage, read_write> next: array<f32>;
@group(0) @binding(4) var<storage, read> ocean: array<f32>;
@group(0) @binding(5) var<storage, read> clock: array<f32>;
@group(0) @binding(6) var<storage, read_write> surfaceBudget: array<f32>;

var<workgroup> integratedPartial: array<vec4<f32>, GROUP_SIZE>;
var<workgroup> phasePartial: array<vec2<f32>, GROUP_SIZE>;
var<workgroup> riverPartial: array<f32, GROUP_SIZE>;
var<workgroup> maximumPartial: array<vec4<f32>, GROUP_SIZE>;

fn geo(field: u32, point: u32) -> f32 { return geography[field * POINTS + point]; }
fn old(field: u32, point: u32) -> f32 { return prior[field * POINTS + point]; }
fn flux(field: u32, point: u32) -> f32 { return forcing[field * POINTS + point]; }
fn readLand(field: u32, point: u32) -> f32 { return next[field * POINTS + point]; }
fn writeLand(field: u32, point: u32, value: f32) { next[field * POINTS + point] = value; }
fn beforeTemperature(field: u32, point: u32) -> vec2<f32> { return vec2(old(field, point), old(TEMP_PLANES + field, point)); }
fn writeTemperature(field: u32, point: u32, temperature: vec2<f32>) {
  writeLand(field, point, temperature.x);
  writeLand(TEMP_PLANES + field, point, temperature.y);
}
fn offsetK(temperature: vec2<f32>) -> f32 { return temperature.x + temperature.y; }
fn temperatureDifference(a: vec2<f32>, b: vec2<f32>) -> f32 { return (a.x - b.x) + (a.y - b.y); }

// Freezing-point anomalies are stored as integral 1/256 K quanta plus a fraction.
fn addWarming(before: vec2<f32>, warming: f32) -> vec2<f32> {
  let fraction = before.y + warming;
  let carry = floor(fraction * partsPerK + 0.5) / partsPerK;
  return vec2(before.x + carry, fraction - carry);
}

struct SnowSoil {
  skinCapacity: f32,
  topResistance: f32,
  topCapacity: f32,
}

fn snowSoil(snowWater: f32, capacity: f32, conductivity: f32) -> SnowSoil {
  let snowDepth = snowWater / snowDensityKgPerM3;
  let skinSnow = min(skinDepthM, snowDepth);
  let remaining = min(snowDepth, snowDepthLimitM) - skinSnow;
  let topDepth = SOIL_DEPTH[0u] + remaining;
  return SnowSoil(
    skinDepthM * skinDepthM / (skinSnow / snowHeatCapacityJPerM3K + (skinDepthM - skinSnow) / capacity),
    SOIL_DEPTH[0u] / conductivity + remaining / snowConductivityWPerMK,
    topDepth * topDepth / (SOIL_DEPTH[0u] / capacity + remaining / snowHeatCapacityJPerM3K));
}

fn solveSkin(skin: vec2<f32>, top: vec2<f32>, heat: f32, step: f32, properties: SnowSoil) -> vec2<f32> {
  let conductance = 2.0 / properties.topResistance;
  return addWarming(skin, (heat + conductance * temperatureDifference(top, skin)) / (properties.skinCapacity / step + conductance));
}

@compute @workgroup_size(GROUP_SIZE)
fn stepLandReservoir(@builtin(global_invocation_id) id: vec3u) {
  let point = id.x;
  if (point >= POINTS || geo(0u, point) == 0.0) { return; }
  let step = clock[0u];
  let glacier = geo(1u, point);
  let capacity = 2.4e6 * (1.0 - glacier) + 2.07e6 * glacier;
  let conductivity = 1.8 * (1.0 - glacier) + 2.03 * glacier;
  let netHeat = flux(0u, point);
  let evaporation = flux(1u, point);
  let snowfall = flux(3u, point);
  let priorSnow = old(SNOW, point);
  let snowSource = max(0.0, snowfall) - select(0.0, evaporation, priorSnow > 0.0);
  var snow = max(0.0, priorSnow + step * snowSource);
  var properties = snowSoil(snow, capacity, conductivity);
  var skinSolveCapacity = properties.skinCapacity;
  let top = beforeTemperature(1u, point);
  let originalSkin = beforeTemperature(0u, point);
  var skin = solveSkin(originalSkin, top, netHeat, step, properties);
  var soilHeat = 2.0 * temperatureDifference(skin, top) / properties.topResistance;
  var melt = 0.0;
  if (snow > 0.0 && offsetK(skin) > 0.0) {
    skin = vec2(0.0);
    soilHeat = -2.0 * offsetK(top) / properties.topResistance;
    let meltHeat = max(0.0, netHeat - soilHeat + properties.skinCapacity * offsetK(originalSkin) / step);
    melt = min(snow, meltHeat * step / fusionHeatJPerKg);
    snow -= melt;
    properties = snowSoil(snow, capacity, conductivity);
    if (snow == 0.0 && melt > 0.0) {
      skinSolveCapacity = properties.skinCapacity;
      skin = solveSkin(originalSkin, top, netHeat - melt * fusionHeatJPerKg / step, step, properties);
      soilHeat = 2.0 * temperatureDifference(skin, top) / properties.topResistance;
    }
  }

  var soil: array<vec2<f32>, SOIL_LAYERS>;
  var mass: array<f32, SOIL_LAYERS>;
  var downstream: array<f32, SOIL_LAYERS - 1u>;
  mass[0u] = properties.topCapacity;
  soil[0u] = addWarming(top, step * soilHeat / mass[0u]);
  var effective = mass[0u];
  for (var upper = 0u; upper + 1u < SOIL_LAYERS; upper++) {
    let lower = upper + 1u;
    mass[lower] = SOIL_DEPTH[lower] * capacity;
    soil[lower] = beforeTemperature(lower + 1u, point);
    let resistance = SOIL_DEPTH[lower] / conductivity + select(SOIL_DEPTH[upper] / conductivity, properties.topResistance, upper == 0u);
    let exchange = 2.0 * step / resistance;
    downstream[upper] = exchange / (effective + exchange);
    let transmitted = downstream[upper] * effective;
    effective = mass[lower] + transmitted;
    soil[lower] = addWarming(soil[lower], transmitted / effective * temperatureDifference(soil[upper], soil[lower]));
  }
  for (var layer = SOIL_LAYERS - 1u; layer > 0u; layer--) {
    let above = layer - 1u;
    soil[above] = addWarming(soil[above], downstream[above] * temperatureDifference(soil[layer], soil[above]));
  }
  var glacierHeat = 0.0;
  var soilStorage = 0.0;
  for (var layer = 0u; layer < SOIL_LAYERS; layer++) {
    if (glacier > 0.5 && offsetK(soil[layer]) > 0.0) {
      glacierHeat += mass[layer] * offsetK(soil[layer]);
      soil[layer] = vec2(0.0);
    }
    soilStorage += mass[layer] * temperatureDifference(soil[layer], beforeTemperature(layer + 1u, point));
    writeTemperature(layer + 1u, point, soil[layer]);
  }

  let skinAfterSolve = skin;
  if (snow > stockLandSnowWaterLimitKgPerM2) {
    let excess = snow - stockLandSnowWaterLimitKgPerM2;
    snow = stockLandSnowWaterLimitKgPerM2;
    melt += excess;
    skin = addWarming(skin, -excess * fusionHeatJPerKg / properties.skinCapacity);
  }
  let unsaturated = old(WATER, point) + step * (flux(2u, point) - evaporation) - (snow - priorSnow);
  let waterCapacity = geo(3u, point);
  let runoff = max(0.0, unsaturated - waterCapacity);
  let skinStorage = skinSolveCapacity * temperatureDifference(skinAfterSolve, originalSkin)
    + properties.skinCapacity * temperatureDifference(skin, skinAfterSolve);
  writeTemperature(0u, point, skin);
  writeLand(SNOW, point, snow);
  writeLand(WATER, point, clamp(unsaturated, 0.0, waterCapacity));
  writeLand(RUNOFF, point, runoff);
  writeLand(MELT, point, melt);
  writeLand(GLACIER_HEAT, point, glacierHeat);
  writeLand(HEAT_RESIDUAL, point, skinStorage + soilStorage + melt * fusionHeatJPerKg + glacierHeat - netHeat * step);
}

// An oriented edge uses the same donor flux on both sides. Incoming depth is
// multiplied by donor area / receiver area; a sea cell receives but never donates.
fn transferTo(first: u32, second: u32, rate: f32, point: u32) -> f32 {
  let donor = select(second, first, rate > 0.0);
  if (geo(0u, donor) == 0.0) { return 0.0; }
  let depth = abs(rate) * clock[0u] * old(RIVER, donor);
  return select(depth * geo(5u, donor) / geo(5u, point), -depth, point == donor);
}

@compute @workgroup_size(GROUP_SIZE)
fn routeRiverWater(@builtin(global_invocation_id) id: vec3u) {
  let point = id.x;
  if (point >= POINTS) { return; }
  let first = point - point % WIDTH;
  let west = first + ((point + WIDTH - 1u) % WIDTH);
  let east = first + ((point + 1u) % WIDTH);
  var water = readLand(RUNOFF, point);
  // Follow global CPU edge order at the wrap seam and the two latitude neighbours.
  if (point % WIDTH == 0u) {
    water += transferTo(point, east, geo(6u, point), point);
    water += transferTo(west, point, geo(6u, west), point);
  } else {
    water += transferTo(west, point, geo(6u, west), point);
    water += transferTo(point, east, geo(6u, point), point);
  }
  if (point >= WIDTH) { water += transferTo(point - WIDTH, point, geo(7u, point - WIDTH), point); }
  if (point + WIDTH < POINTS) { water += transferTo(point, point + WIDTH, geo(7u, point), point); }
  let land = geo(0u, point) != 0.0;
  writeLand(RIVER, point, select(0.0, old(RIVER, point) + water, land));
  writeLand(OCEAN_RUNOFF, point, select(water, 0.0, land));
}

fn skinSaturation(deltaK: f32, pressurePa: f32) -> f32 {
  let vapor = triplePressurePa * exp(tetensSlope * deltaK / ((tripleK - tetensOffsetK) + deltaK));
  if (pressurePa <= vapor) { return -1.0; }
  return vaporGasRatio * vapor / (pressurePa - (1.0 - vaporGasRatio) * vapor);
}

@compute @workgroup_size(GROUP_SIZE)
fn updateSurfaceExchange(@builtin(global_invocation_id) id: vec3u) {
  let point = id.x;
  if (point >= POINTS) { return; }
  let isLand = geo(0u, point) != 0.0;
  let pressure = flux(4u, point);
  var skin = ocean[point] + (seaFreezingK - tripleK);
  var available = -1.0;
  var wet = 1.0;
  var roughness = 0.0;
  var albedo = vec2(0.0);
  if (isLand) {
    skin = readLand(0u, point) + readLand(TEMP_PLANES, point);
    available = readLand(WATER, point);
    let snow = readLand(SNOW, point);
    let cap = geo(3u, point);
    let glacier = geo(1u, point) > 0.5;
    let forest = geo(2u, point);
    let warmth = (skin + 10.0) / 10.0;
    roughness = geo(4u, point);
    if (glacier) {
      albedo = max(MELTING_GLACIER, min(COLD_SNOW, COLD_SNOW - (COLD_SNOW - MELTING_GLACIER) * warmth));
    } else {
      let upper = (1.0 - forest) * COLD_SNOW + forest * 0.5 * COLD_SNOW;
      let lower = (1.0 - forest) * MELTING_SNOW + forest * 0.375 * COLD_SNOW;
      albedo = BARE + snow / (snow + 10.0) * (max(lower, min(upper, upper - (upper - lower) * warmth)) - BARE);
      if (snow == 0.0) {
        wet = old(WETNESS, point);
        if (cap > 0.0) { wet = min(1.0, available / (0.4 * cap)); }
      }
    }
  } else {
    let exposed = ocean[4u * POINTS + point];
    let ice = min(MAXIMUM_ICE, ICE_AT_273 + 0.025 * ((273.0 - tripleK) - skin));
    albedo = (1.0 - exposed) * OPEN_WATER + exposed * ice;
    let open = max(1.5e-5, 0.018 * flux(5u, point) * gas * (tripleK + skin) / (gravity * pressure));
    roughness = (1.0 - exposed) * open + exposed * 0.001;
  }
  writeLand(WETNESS, point, wet);
  writeLand(SURFACE, point, tripleK + skin);
  writeLand(SURFACE + 1u, point, skinSaturation(skin, pressure));
  writeLand(SURFACE + 2u, point, roughness);
  writeLand(SURFACE + 3u, point, wet);
  writeLand(SURFACE + 4u, point, available);
  writeLand(SURFACE + 5u, point, select(0.0, 1.0, isLand) + select(0.0, 2.0, skin <= 0.0));
  writeLand(SURFACE + 6u, point, albedo.x);
  writeLand(SURFACE + 7u, point, albedo.y);
}

// Accumulate real boundary fluxes and independent reservoir closure checks.
@compute @workgroup_size(GROUP_SIZE)
fn accumulateSurfaceBudget(@builtin(local_invocation_index) lane: u32) {
  var integrated = vec4(0.0);
  var phases = vec2(0.0);
  var river = 0.0;
  var maximum = vec4(0.0);
  for (var point = lane; point < POINTS; point += GROUP_SIZE) {
    let weight = geo(5u, point);
    integrated += weight * vec4(flux(0u, point), flux(6u, point), flux(1u, point), flux(2u, point));
    phases += weight * vec2(flux(3u, point), flux(7u, point));
    river += weight * (readLand(RIVER, point) - old(RIVER, point) + readLand(OCEAN_RUNOFF, point) - readLand(RUNOFF, point));
    let residual = vec4(readLand(HEAT_RESIDUAL, point), ocean[${oceanIceBudgetFields.mixedHeat}u * POINTS + point],
      ocean[${oceanIceBudgetFields.iceHeat}u * POINTS + point], ocean[${oceanIceBudgetFields.iceSnow}u * POINTS + point]);
    maximum = max(maximum, abs(residual));
  }
  integratedPartial[lane] = integrated;
  phasePartial[lane] = phases;
  maximumPartial[lane] = maximum;
  riverPartial[lane] = river;
  workgroupBarrier();
  for (var stride = GROUP_SIZE / 2u; stride > 0u; stride >>= 1u) {
    if (lane < stride) {
      integratedPartial[lane] += integratedPartial[lane + stride];
      phasePartial[lane] += phasePartial[lane + stride];
      maximumPartial[lane] = max(maximumPartial[lane], maximumPartial[lane + stride]);
      riverPartial[lane] += riverPartial[lane + stride];
    }
    workgroupBarrier();
  }
  if (lane == 0u) {
    let norm = 2.0 * f32(WIDTH);
    let daily = integratedPartial[0u] * (clock[0u] / norm);
    let maximumResidual = maximumPartial[0u];
    for (var field = 0u; field < 4u; field++) {
      surfaceBudget[field] += daily[field];
      surfaceBudget[5u + field] = max(surfaceBudget[5u + field], maximumResidual[field]);
    }
    surfaceBudget[4u] = max(surfaceBudget[4u], abs(riverPartial[0u] / norm));
    surfaceBudget[9u] += phasePartial[0u].x * (clock[0u] / norm);
    surfaceBudget[10u] += phasePartial[0u].y * (clock[0u] / norm);
  }
}
`
}
