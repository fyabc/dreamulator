import { stockOceanIcePhysics } from './stockOceanIce'

export const oceanIceBudgetFields = { mixedHeat: 16, iceHeat: 17, iceSnow: 18 }

/** Advance sea ice before updating the mixed layer so the two stores exchange the same flux. */
export function stockOceanIceShader(points: number, groupSize: number, iceStepS: number, oceanStepS: number, mixedPartsPerK: number) {
  const parameters = { ...stockOceanIcePhysics, iceStepS, oceanStepS }
  const declarations = Object.entries(parameters).map(([name, value]) => `const ${name}: f32 = ${value};`).join('\n')
  return /* wgsl */`
${declarations}
const POINTS = ${points}u;
const GROUP_SIZE = ${groupSize}u;
const SKIN = 0u;
const MIXED = 1u;
const THICKNESS = 2u;
const COMPACTNESS = 3u;
const EXPOSED = 4u;
const SNOW = 5u;
const PENDING = 6u;
const MIXED_LOW = 7u;
const MIXED_PARTS_PER_K: f32 = ${mixedPartsPerK};
const OCEAN_HEAT = 8u;
const EXCESS = 9u;
const SNOW_MELT = 10u;
const FLOODED = 11u;
const SKIN_STORAGE = 12u;
const CUTOFF = 13u;
const THIN_ICE = 14u;
const SNOWFALL = 15u;
const MIXED_HEAT_RESIDUAL = ${oceanIceBudgetFields.mixedHeat}u;
const ICE_HEAT_RESIDUAL = ${oceanIceBudgetFields.iceHeat}u;
const ICE_SNOW_RESIDUAL = ${oceanIceBudgetFields.iceSnow}u;
const REDISTRIBUTED = ICE_SNOW_RESIDUAL + 1u;
@group(0) @binding(0) var<storage, read> geography: array<f32>;
@group(0) @binding(1) var<storage, read> prior: array<f32>;
@group(0) @binding(2) var<storage, read> forcing: array<f32>;
@group(0) @binding(3) var<storage, read_write> next: array<f32>;
var<workgroup> exchangePartial: array<vec2<f32>, GROUP_SIZE>;

fn old(field: u32, point: u32) -> f32 { return prior[field * POINTS + point]; }
fn readOcean(field: u32, point: u32) -> f32 { return next[field * POINTS + point]; }
fn put(field: u32, point: u32, value: f32) { next[field * POINTS + point] = value; }

@compute @workgroup_size(GROUP_SIZE)
fn accumulateIce(@builtin(global_invocation_id) id: vec3u) {
  let point = id.x;
  if (point >= POINTS) { return; }
  if (geography[point] != 0.0) {
    for (var field = 0u; field <= MIXED_LOW; field++) { put(field, point, old(field, point)); }
    return;
  }
  let mixed = old(MIXED, point) + old(MIXED_LOW, point);
  let initialDepth = old(THICKNESS, point);
  let heat = forcing[point];
  let snowHeld = old(EXPOSED, point) >= exposedIceFraction;
  let snowfallRate = forcing[POINTS + point];
  let snowfall = select(max(0.0, snowfallRate), snowfallRate, snowHeld) * iceStepS;
  var snow = old(SNOW, point) + select(0.0, snowfall, snowHeld);
  var skin = mixed;
  var storageHeat = 0.0;
  var conducted = heat;
  var conductiveCorrection = 0.0;
  var surfaceMelt = select(0.0, heat, initialDepth > 0.0);
  if (initialDepth >= minimumCoveredIceThicknessM) {
    let snowDepth = snow / snowDensityKgPerM3;
    let layeredDepth = initialDepth + snowDepth;
    let conduction = select((iceConductivityWPerMK * initialDepth + snowConductivityWPerMK * snowDepth)
      / (layeredDepth * layeredDepth), 0.0, initialDepth >= maximumIceThicknessM);
    let priorSkin = min(snowMeltOffsetK, old(SKIN, point));
    let inertia = skinHeatCapacityJPerM2K / iceStepS;
    let implicitSkin = priorSkin + (heat + conduction * (mixed - priorSkin)) / (inertia + conduction);
    skin = min(implicitSkin, snowMeltOffsetK);
    storageHeat = inertia * (skin - priorSkin);
    conducted = conduction * (skin - mixed);
    conductiveCorrection = -conduction * mixed;
    surfaceMelt = select(0.0, heat - conducted - storageHeat, implicitSkin > snowMeltOffsetK);
  }
  var melted = select(snowfall, 0.0, snowHeld);
  conducted -= melted * snowFusionHeatJPerKg / iceStepS;
  if (initialDepth > 0.0) {
    let demand = snow * snowFusionHeatJPerKg / iceStepS;
    if (surfaceMelt > demand) {
      melted += snow;
      snow = 0.0;
      surfaceMelt -= demand;
    } else if (surfaceMelt > 0.0 && snow > 0.0) {
      let fromSnow = surfaceMelt * iceStepS / snowFusionHeatJPerKg;
      melted += fromSnow;
      snow -= fromSnow;
      surfaceMelt = 0.0;
    }
    conducted += surfaceMelt;
  } else {
    conducted -= snow * snowFusionHeatJPerKg / iceStepS;
    melted += snow;
    snow = 0.0;
  }
  let flooded = max(0.0, snow - densityContrastKgPerM3 * initialDepth) * seaIceDensityKgPerM3 / seawaterDensityKgPerM3;
  let floodedHeat = flooded * snowFusionHeatJPerKg / iceStepS;
  snow -= flooded;
  melted += flooded;

  var heatToOcean = conducted + old(PENDING, point);
  var depth = initialDepth;
  if (mixed <= 0.0 || initialDepth > 0.0) {
    depth -= (heatToOcean - floodedHeat - conductiveCorrection) * iceStepS / iceFusionHeatJPerM3;
    heatToOcean = conductiveCorrection;
  }
  if (depth <= 0.0) { heatToOcean -= depth * iceFusionHeatJPerM3 / iceStepS; }
  let tinyHeat = select(0.0, max(0.0, depth) * iceFusionHeatJPerM3, depth < smallestIceThicknessM);
  if (depth < smallestIceThicknessM) { depth = 0.0; }
  var compactness = 0.0;
  if (depth > 0.0) {
    let change = depth - initialDepth;
    let previous = old(COMPACTNESS, point);
    if (change >= 0.0) { compactness = min(1.0, previous + (1.0 - previous) * change / spreadIceThicknessM); }
    else { compactness = max(0.0, previous + previous * change / (2.0 * initialDepth)); }
  }
  let excessHeat = max(0.0, depth - maximumIceThicknessM) * iceFusionHeatJPerM3 / iceStepS;
  put(SKIN, point, skin);
  put(THICKNESS, point, min(depth, maximumIceThicknessM));
  put(COMPACTNESS, point, compactness);
  put(EXPOSED, point, select(0.0, 1.0, compactness >= exposedIceFraction));
  put(SNOW, point, snow);
  put(OCEAN_HEAT, point, heatToOcean);
  put(EXCESS, point, excessHeat);
  put(SNOW_MELT, point, melted);
  put(FLOODED, point, flooded);
  put(SKIN_STORAGE, point, storageHeat);
  put(CUTOFF, point, tinyHeat);
  put(THIN_ICE, point, select(0.0, heat * iceStepS, initialDepth > 0.0 && initialDepth < minimumCoveredIceThicknessM));
  put(SNOWFALL, point, snowfall);
}

@compute @workgroup_size(GROUP_SIZE)
fn sumExcessIce(@builtin(local_invocation_index) lane: u32) {
  var sum = vec2(0.0);
  for (var point = lane; point < POINTS; point += GROUP_SIZE) {
    if (geography[point] == 0.0) {
      let capacity = (maximumIceThicknessM - readOcean(THICKNESS, point)) * iceFusionHeatJPerM3 / iceStepS;
      sum += geography[POINTS + point] * vec2(readOcean(EXCESS, point), capacity);
    }
  }
  exchangePartial[lane] = sum;
  workgroupBarrier();
  for (var stride = GROUP_SIZE / 2u; stride > 0u; stride >>= 1u) {
    if (lane < stride) { exchangePartial[lane] += exchangePartial[lane + stride]; }
    workgroupBarrier();
  }
  if (lane == 0u) {
    let totals = exchangePartial[0u];
    var ratio = 0.0;
    if (totals.y > 0.0) { ratio = min(1.0, totals.x / totals.y); }
    put(REDISTRIBUTED, 0u, ratio);
  }
}

@compute @workgroup_size(GROUP_SIZE)
fn advanceMixedLayer(@builtin(global_invocation_id) id: vec3u) {
  let point = id.x;
  if (point >= POINTS || geography[point] != 0.0) { return; }
  let depth = readOcean(THICKNESS, point);
  let spreadHeat = readOcean(REDISTRIBUTED, 0u) * (maximumIceThicknessM - depth) * iceFusionHeatJPerM3 / iceStepS;
  var heat = readOcean(OCEAN_HEAT, point) - spreadHeat;
  var snow = readOcean(SNOW, point);
  var melted = readOcean(SNOW_MELT, point);
  if (depth == 0.0 && snow > 0.0) {
    melted += snow;
    heat -= snow * snowFusionHeatJPerKg / iceStepS;
    snow = 0.0;
  }
  let high = old(MIXED, point);
  let low = old(MIXED_LOW, point);
  let capacityPerStep = geography[2u * POINTS + point] / oceanStepS;
  if (depth > 0.0 || high + low < 0.0) {
    put(MIXED, point, 0.0);
    put(MIXED_LOW, point, 0.0);
    put(PENDING, point, (heat + high * capacityPerStep) + low * capacityPerStep);
  } else {
    // Keep the fractional part small so a weak heat flux can still change it.
    // The integral quanta and the fraction survive shader reassociation.
    let fraction = low + heat / capacityPerStep;
    let carry = floor(fraction * MIXED_PARTS_PER_K + 0.5) / MIXED_PARTS_PER_K;
    put(MIXED, point, high + carry);
    put(MIXED_LOW, point, fraction - carry);
    put(PENDING, point, 0.0);
  }
  put(SNOW, point, snow);
  put(SNOW_MELT, point, melted);
  put(OCEAN_HEAT, point, heat);
  let excess = readOcean(EXCESS, point) - spreadHeat;
  put(EXCESS, point, excess);

  let change = (readOcean(MIXED, point) - high) + (readOcean(MIXED_LOW, point) - low);
  let mixedHeat = oceanStepS * (capacityPerStep * change + readOcean(PENDING, point) - heat);
  let iceHeat = (readOcean(SKIN_STORAGE, point) + heat - excess - forcing[point] - old(PENDING, point)) * iceStepS
    + melted * snowFusionHeatJPerKg - (depth - old(THICKNESS, point)) * iceFusionHeatJPerM3
    - readOcean(THIN_ICE, point) - readOcean(CUTOFF, point);
  put(MIXED_HEAT_RESIDUAL, point, mixedHeat);
  put(ICE_HEAT_RESIDUAL, point, iceHeat);
  put(ICE_SNOW_RESIDUAL, point, (snow - old(SNOW, point)) + melted - readOcean(SNOWFALL, point));
}
`
}
