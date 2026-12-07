/** Return spectral damping losses to the same column grid as heat. */
export const stockDissipationWgsl = /* wgsl */`
fn windLoss(base: vec2<f32>, change: vec2<f32>, span: f32) -> f32 {
  let product = change * (2.0 * base + change);
  return -(product.x + product.y) / (2.0 * span);
}

fn dissipationWind(group: u32, level: u32, point: u32) -> vec2<f32> {
  let start = group * 2u * LEVELS + level;
  return vec2(gridRead(start, point), gridRead(start + LEVELS, point));
}

// Diffusion returns the area-integrated kinetic energy loss as pressure-weighted heat.
@compute @workgroup_size(GROUP_SIZE)
fn reduceDiffusionHeat(@builtin(local_invocation_id) lane: vec3<u32>, @builtin(workgroup_id) group: vec3<u32>) {
  let level = group.x;
  let span = forecastParameters[1];
  var sum = 0.0;
  for (var point = lane.x; point < POINTS; point += GROUP_SIZE) {
    let weight = coefficients[TABLE_GAUSSIAN + point / LONGITUDES];
    let pressure = gridRead(GRID_DISSIPATION_PRESSURE, point);
    let loss = windLoss(dissipationWind(0u, level, point), dissipationWind(2u, level, point), span);
    sum += weight * pressure * loss;
  }
  fluxPartial[lane.x] = sum;
  workgroupBarrier();
  for (var stride = GROUP_SIZE / 2u; stride > 0u; stride >>= 1u) {
    if (lane.x < stride) { fluxPartial[lane.x] += fluxPartial[lane.x + stride]; }
    workgroupBarrier();
  }
  if (lane.x == 0u) { gridWrite(GRID_DIFFUSION_HEAT_MEAN, level, fluxPartial[0] / (2.0 * f32(LONGITUDES))); }
}

@compute @workgroup_size(GROUP_SIZE)
fn dissipationHeat(@builtin(global_invocation_id) id: vec3<u32>) {
  let point = id.x;
  let level = id.y;
  if (point >= POINTS) { return; }
  let span = forecastParameters[1];
  let humidity = gridRead(GRID_DISSIPATION_HUMIDITY + level, point);
  let cp = DRY_CP + (VAPOR_CP - DRY_CP) * humidity;
  let pressure = gridRead(GRID_DISSIPATION_PRESSURE, point);
  let drag = windLoss(dissipationWind(0u, level, point), dissipationWind(1u, level, point), span) / cp;
  let diffusion = gridRead(GRID_DIFFUSION_HEAT_MEAN, level) / (pressure * cp);
  gridWrite(GRID_D_PRESSURE + level, point, drag);
  gridWrite(GRID_D_PRESSURE + LEVELS + level, point, diffusion);
}
`
