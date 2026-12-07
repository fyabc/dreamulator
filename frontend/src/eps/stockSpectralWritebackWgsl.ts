/** Apply the wet tendencies, damping, heating and time filter on the atmospheric buffers. */
export const stockSpectralWritebackWgsl = /* wgsl */`
fn dampingFraction(rate: f32, step: f32) -> f32 {
  let exposure = step * rate;
  return -exposure / (1.0 + exposure);
}

@compute @workgroup_size(GROUP_SIZE)
fn prepareSpectralWriteback(@builtin(global_invocation_id) id: vec3<u32>) {
  let mode = id.x;
  if (mode >= MODES) { return; }
  let degree = u32(coefficients[TABLE_DEGREES + mode]);
  let step = forecastParameters[2u];
  for (var field = 0u; field < SPECTRAL_FIELDS; field++) {
    let index = field * MODES + mode;
    var value = sourceSpectra[index];
    if (field != 0u) {
      value += step * tendencySpectra[index];
      let group = (field - 1u) / LEVELS;
      let level = (field - 1u) % LEVELS;
      let diffused = dampingFraction(coefficients[TABLE_FINAL_DIFFUSION + group * ORDERS + degree], step) * value;
      if (field < GRID_TEMPERATURE) {
        let dragged = dampingFraction(coefficients[TABLE_FINAL_DRAG + level], step) * value;
        let wind = (END_WINDS + field - 1u) * MODES + mode;
        tendencySpectra[wind] = value;
        tendencySpectra[wind + 2u * LEVELS * MODES] = dragged;
        tendencySpectra[wind + 4u * LEVELS * MODES] = diffused;
        value = (value + dragged) + diffused;
      } else {
        value += diffused;
      }
    }
    tendencySpectra[(END_WORKING + field) * MODES + mode] = value;
  }
}

@compute @workgroup_size(GROUP_SIZE)
fn completeSpectralWriteback(@builtin(global_invocation_id) id: vec3<u32>) {
  let mode = id.x;
  if (mode >= MODES) { return; }
  let order = u32(coefficients[TABLE_ORDERS + mode]);
  let step = forecastParameters[2u];
  let applyTimeFilter = forecastParameters[3u] != 0.0;
  var heating: array<vec2<f32>, LEVELS>;
  for (var level = 0u; level < LEVELS; level++) {
    let drag = tendencySpectra[level * MODES + mode];
    let diffusion = tendencySpectra[(LEVELS + level) * MODES + mode];
    heating[level] = drag + diffusion;
    tendencySpectra[(END_WINDS + level) * MODES + mode] = drag;
    tendencySpectra[(END_WINDS + LEVELS + level) * MODES + mode] = diffusion;
  }
  for (var field = 0u; field < SPECTRAL_FIELDS; field++) {
    let plane = field * MODES + mode;
    var value = tendencySpectra[(END_WORKING + field) * MODES + mode];
    if (field >= GRID_TEMPERATURE && field < GRID_VAPOR) {
      value += step * heating[field - GRID_TEMPERATURE];
    }
    var previous = previousSpectra[plane];
    if (applyTimeFilter) {
      let central = previousSpectra[SPECTRAL_FIELDS * MODES + plane];
      previous = (0.8 * central + 0.1 * previous) + 0.1 * value;
    }
    if (order == 0u) {
      value.y = 0.0;
      previous.y = 0.0;
    }
    tendencySpectra[plane] = value;
    tendencySpectra[SPECTRAL_FIELDS * MODES + plane] = previous;
  }
}
`
