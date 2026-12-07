/** Advance the implicit wave and vapor predictor on the spectral buffer. */
export const stockAdiabaticForecastWgsl = /* wgsl */`
@group(0) @binding(5) var<storage, read> previousSpectra: array<vec2<f32>>;
@group(0) @binding(6) var<storage, read> gravityDelta: array<f32>;
@group(0) @binding(7) var<storage, read> forecastParameters: array<f32>;

var<workgroup> fluxPartial: array<f32, GROUP_SIZE>;

@compute @workgroup_size(GROUP_SIZE)
fn meanVaporInterfaces(@builtin(local_invocation_id) lane: vec3<u32>, @builtin(workgroup_id) group: vec3<u32>) {
  let face = group.x;
  var sum = 0.0;
  for (var point = lane.x; point < POINTS; point += GROUP_SIZE) {
    let weights = coefficients[TABLE_GAUSSIAN + point / LONGITUDES];
    let velocity = gridRead(GRID_SIGMA_VELOCITY + face, point);
    let q = 0.5 * (gridRead(GRID_VAPOR + face, point) + gridRead(GRID_VAPOR + face + 1u, point));
    sum += weights * velocity * q;
  }
  fluxPartial[lane.x] = sum;
  workgroupBarrier();
  for (var stride = GROUP_SIZE / 2u; stride > 0u; stride >>= 1u) {
    if (lane.x < stride) { fluxPartial[lane.x] += fluxPartial[lane.x + stride]; }
    workgroupBarrier();
  }
  if (lane.x == 0u) {
    gridWrite(GRID_MEAN_VAPOR_FLUX, face, fluxPartial[0] / (2.0 * f32(LONGITUDES)));
  }
}

fn gravitySpectrumField(field: u32) -> u32 {
  if (field == 0u) { return 0u; }
  return GRID_DIVERGENCE + field - 1u;
}

@compute @workgroup_size(GROUP_SIZE)
fn advanceForecastSpectra(@builtin(global_invocation_id) id: vec3<u32>) {
  let mode = id.x;
  if (mode >= MODES) { return; }
  let degree = u32(coefficients[TABLE_DEGREES + mode]);
  let order = u32(coefficients[TABLE_ORDERS + mode]);
  let halfSpan = forecastParameters[0] * 0.5;
  var midpoint: array<vec2<f32>, GRAVITY_FIELDS>;
  var explicitAdvance: array<vec2<f32>, GRAVITY_FIELDS>;
  for (var field = 0u; field < GRAVITY_FIELDS; field++) {
    let slot = gravitySpectrumField(field);
    let location = slot * MODES + mode;
    var rate = tendencySpectra[location];
    if (slot >= GRID_DIVERGENCE && slot < GRID_TEMPERATURE) {
      rate -= pair(TABLE_TERRAIN + 2u * mode);
    }
    midpoint[field] = previousSpectra[location] + halfSpan * rate;
    explicitAdvance[field] = midpoint[field] + halfSpan * rate;
  }
  for (var field = 0u; field < GRAVITY_FIELDS; field++) {
    var value = explicitAdvance[field];
    if (degree != 0u) {
      let start = ((degree - 1u) * GRAVITY_FIELDS + field) * GRAVITY_FIELDS;
      var delta = vec2(0.0);
      for (var sourceField = 0u; sourceField < GRAVITY_FIELDS; sourceField++) {
        delta += gravityDelta[start + sourceField] * midpoint[sourceField];
      }
      value += delta;
    }
    if (field == 0u && mode == 0u) { value = vec2(0.0); }
    if (order == 0u) { value.y = 0.0; }
    tendencySpectra[gravitySpectrumField(field) * MODES + mode] = value;
  }
  for (var level = 0u; level < LEVELS; level++) {
    let vort = (GRID_VORTICITY + level) * MODES + mode;
    let moisture = (GRID_VAPOR + level) * MODES + mode;
    let vorticityIncrement = halfSpan * tendencySpectra[vort];
    var qRate = tendencySpectra[moisture];
    if (mode == 0u) {
      var below = 0.0;
      var above = 0.0;
      if (level > 0u) { above = gridRead(GRID_MEAN_VAPOR_FLUX, level - 1u); }
      if (level + 1u < LEVELS) { below = gridRead(GRID_MEAN_VAPOR_FLUX, level); }
      qRate = vec2((above - below) * MEAN_MODE / WIDTH, 0.0);
    }
    let step = halfSpan * qRate;
    tendencySpectra[vort] = (previousSpectra[vort] + vorticityIncrement) + vorticityIncrement;
    tendencySpectra[moisture] = (previousSpectra[moisture] + step) + step;
    tendencySpectra[(SPECTRAL_FIELDS + level) * MODES + mode] = qRate;
  }
}
`
