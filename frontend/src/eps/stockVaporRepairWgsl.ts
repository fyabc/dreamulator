/** Repair forecast vapor by borrowing from the column, its latitude ring and then the planet. */
export const stockVaporRepairWgsl = /* wgsl */`
var<workgroup> waterPartial: array<vec2<f32>, GROUP_SIZE>;

fn reduceWater(lane: u32, pairSum: vec2<f32>) -> vec2<f32> {
  waterPartial[lane] = pairSum;
  workgroupBarrier();
  for (var stride = GROUP_SIZE / 2u; stride > 0u; stride >>= 1u) {
    if (lane < stride) { waterPartial[lane] += waterPartial[lane + stride]; }
    workgroupBarrier();
  }
  return waterPartial[0u];
}

// Replace the quadrature drift in the reconstructed vapor and transport planes
// with their spectral means before testing for negative moisture.
@compute @workgroup_size(GROUP_SIZE)
fn measureVaporOffsets(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) group: vec3u) {
  let level = group.x;
  var sum = vec2(0.0);
  for (var point = lane; point < POINTS; point += GROUP_SIZE) {
    let weight = coefficients[TABLE_GAUSSIAN + point / LONGITUDES];
    sum += weight * vec2(gridRead(GRID_VAPOR + level, point), gridRead(GRID_FORECAST_RATES + level, point));
  }
  let mean = reduceWater(lane, sum) / (2.0 * f32(LONGITUDES));
  if (lane == 0u) {
    let vapor = tendencySpectra[(GRID_VAPOR + level) * MODES].x / MEAN_MODE;
    let transport = tendencySpectra[(SPECTRAL_FIELDS + level) * MODES].x / MEAN_MODE;
    gridWrite(GRID_VAPOR_REPAIR_WORK, level, vapor - mean.x);
    gridWrite(GRID_VAPOR_REPAIR_WORK, LEVELS + level, transport - mean.y);
  }
}

fn rawVapor(level: u32, point: u32) -> f32 {
  return gridRead(GRID_VAPOR + level, point) + gridRead(GRID_VAPOR_REPAIR_WORK, level);
}

const RING_FACTOR = 2u * LEVELS;
const RING_CREDIT = RING_FACTOR + LATITUDES;
const RING_DEBT = RING_CREDIT + LATITUDES;
const GLOBAL_FACTOR = RING_DEBT + LATITUDES;

@compute @workgroup_size(GROUP_SIZE)
fn repairVaporColumns(@builtin(global_invocation_id) id: vec3u) {
  let point = id.x;
  if (point >= POINTS) { return; }
  var credit = 0.0;
  var debt = 0.0;
  var column: array<f32, LEVELS>;
  for (var level = 0u; level < LEVELS; level++) {
    let vapor = rawVapor(level, point);
    column[level] = vapor;
    credit += max(0.0, vapor);
    debt += max(0.0, -vapor);
  }
  let resolved = debt > 0.0 && debt <= credit;
  var scale = 1.0;
  if (resolved) { scale = (credit - debt) / credit; }
  for (var level = 0u; level < LEVELS; level++) {
    let source = column[level];
    gridWrite(GRID_REPAIRED_VAPOR + level, point, select(source, max(0.0, source * scale), resolved));
  }
  gridWrite(GRID_VAPOR_CREDIT, point, select(credit, credit - debt, resolved));
  gridWrite(GRID_VAPOR_DEBT, point, select(debt, 0.0, resolved));
}

@compute @workgroup_size(GROUP_SIZE)
fn measureVaporRings(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) group: vec3u) {
  let ring = group.x;
  var sum = vec2(0.0);
  for (var longitude = lane; longitude < LONGITUDES; longitude += GROUP_SIZE) {
    let point = ring * LONGITUDES + longitude;
    sum += vec2(gridRead(GRID_VAPOR_CREDIT, point), gridRead(GRID_VAPOR_DEBT, point));
  }
  let water = reduceWater(lane, sum);
  if (lane == 0u) {
    let resolved = water.y > 0.0 && water.y <= water.x;
    var scale = -1.0;
    if (resolved) { scale = (water.x - water.y) / water.x; }
    let weight = coefficients[TABLE_GAUSSIAN + ring];
    gridWrite(GRID_VAPOR_REPAIR_WORK, RING_FACTOR + ring, scale);
    gridWrite(GRID_VAPOR_REPAIR_WORK, RING_CREDIT + ring, weight * select(water.x, water.x - water.y, resolved));
    gridWrite(GRID_VAPOR_REPAIR_WORK, RING_DEBT + ring, weight * select(water.y, 0.0, resolved));
  }
}

@compute @workgroup_size(GROUP_SIZE)
fn measureGlobalVapor(@builtin(local_invocation_index) lane: u32) {
  var sum = vec2(0.0);
  for (var ring = lane; ring < LATITUDES; ring += GROUP_SIZE) {
    sum += vec2(gridRead(GRID_VAPOR_REPAIR_WORK, RING_CREDIT + ring), gridRead(GRID_VAPOR_REPAIR_WORK, RING_DEBT + ring));
  }
  let water = reduceWater(lane, sum);
  if (lane == 0u) {
    var scale = 1.0;
    if (water.y > 0.0) {
      // A negative marker signals that every remaining column is dry.
      scale = -1.0;
      if (water.x > 0.0) { scale = max(0.0, (water.x - water.y) / water.x); }
    }
    gridWrite(GRID_VAPOR_REPAIR_WORK, GLOBAL_FACTOR, scale);
    if (scale < 0.0) { gridWrite(GRID_VAPOR_REPAIR_WORK, GLOBAL_FACTOR + 1u, 1.0); }
  }
}

@compute @workgroup_size(GROUP_SIZE)
fn prepareVaporPhysics(@builtin(global_invocation_id) id: vec3u) {
  let point = id.x;
  if (point >= POINTS) { return; }
  let globalScale = gridRead(GRID_VAPOR_REPAIR_WORK, GLOBAL_FACTOR);
  let ringScale = gridRead(GRID_VAPOR_REPAIR_WORK, RING_FACTOR + point / LONGITUDES);
  let pressureRatio = exp(gridRead(GRID_PRESSURE, point));
  gridWrite(GRID_DISSIPATION_PRESSURE, point, REFERENCE_PRESSURE * pressureRatio);
  for (var level = 0u; level < LEVELS; level++) {
    var vapor = gridRead(GRID_REPAIRED_VAPOR + level, point);
    if (ringScale >= 0.0) { vapor = max(0.0, vapor * ringScale); }
    vapor = max(0.0, vapor * max(0.0, globalScale));
    let transport = gridRead(GRID_FORECAST_RATES + level, point) + gridRead(GRID_VAPOR_REPAIR_WORK, LEVELS + level);
    gridWrite(GRID_DISSIPATION_HUMIDITY + level, point, vapor / pressureRatio);
    gridWrite(GRID_VAPOR_REPAIR_DELTA + level, point, vapor - rawVapor(level, point));
    gridWrite(GRID_TRANSPORT_SUPPLY + level, point, transport * forecastParameters[1u] * REFERENCE_LAYER_MASS);
  }
}

// The moist column hands back its updated specific humidity. Convert the
// change and the dry transport repair to the stock pressure-weighted source.
@compute @workgroup_size(GROUP_SIZE)
fn prepareVaporWriteback(@builtin(global_invocation_id) id: vec3u) {
  let point = id.x;
  let level = id.y;
  if (point >= POINTS) { return; }
  let before = gridRead(GRID_DISSIPATION_HUMIDITY + level, point);
  let after = gridRead(GRID_REPAIRED_VAPOR + level, point);
  let wetRate = (after - before) / forecastParameters[1u];
  let pressureRatio = gridRead(GRID_DISSIPATION_PRESSURE, point) / REFERENCE_PRESSURE;
  let repairRate = gridRead(GRID_VAPOR_REPAIR_DELTA + level, point) / forecastParameters[2u];
  gridWrite(GRID_D_PRESSURE + 3u * LEVELS + level, point, pressureRatio * wetRate + repairRate);
}

// Accumulate the pressure-weighted vapor source and leapfrog filter separately.
@compute @workgroup_size(GROUP_SIZE)
fn accumulateBatchVapor(@builtin(local_invocation_index) lane: u32) {
  var sum = vec2(0.0);
  for (var point = lane; point < POINTS; point += GROUP_SIZE) {
    let weight = coefficients[TABLE_GAUSSIAN + point / LONGITUDES];
    for (var level = 0u; level < LEVELS; level++) {
      sum += weight * vec2(gridRead(GRID_D_PRESSURE + 3u * LEVELS + level, point), gridRead(GRID_VAPOR_REPAIR_DELTA + level, point));
    }
  }
  let mass = reduceWater(lane, sum) * (REFERENCE_LAYER_MASS / (2.0 * f32(LONGITUDES)));
  if (lane == 0u) {
    var filterWater = 0.0;
    for (var level = 0u; level < LEVELS; level++) {
      let mode = (SPECTRAL_FIELDS + GRID_VAPOR + level) * MODES;
      filterWater += tendencySpectra[mode].x - previousSpectra[mode].x;
    }
    let first = GLOBAL_FACTOR + 2u;
    gridWrite(GRID_VAPOR_REPAIR_WORK, first, gridRead(GRID_VAPOR_REPAIR_WORK, first) + mass.x * forecastParameters[2u]);
    gridWrite(GRID_VAPOR_REPAIR_WORK, first + 1u, gridRead(GRID_VAPOR_REPAIR_WORK, first + 1u) + mass.y);
    gridWrite(GRID_VAPOR_REPAIR_WORK, first + 2u, gridRead(GRID_VAPOR_REPAIR_WORK, first + 2u)
      + filterWater * (REFERENCE_LAYER_MASS / (2.0 * MEAN_MODE)));
  }
}
`
