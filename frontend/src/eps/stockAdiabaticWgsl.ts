/** Compute stock dry advection and vapor transport from one reconstructed Gaussian grid column. */
export const stockAdiabaticWgsl = /* wgsl */`
alias Layers = array<f32, LEVELS>;
alias Faces = array<f32, LEVELS + 1u>;

@compute @workgroup_size(GROUP_SIZE)
fn adiabaticColumns(@builtin(global_invocation_id) id: vec3<u32>) {
  let point = id.x;
  if (point >= POINTS) { return; }
  let latitude = point / LONGITUDES;
  let pressureEast = gridRead(GRID_P_EAST, point);
  let pressureNorth = gridRead(GRID_P_NORTH, point);
  let inversePressureRatio = exp(-gridRead(GRID_PRESSURE, point));
  var temperature: Layers;
  var east: Layers;
  var north: Layers;
  var divergence: Layers;
  var advection: Layers;
  var weightedHumidity: Layers;
  var virtualAnomaly: Layers;
  var compressionalAnomaly: Layers;
  var excess: Layers;
  var geopotential: Layers;
  var interfaces: Faces;
  var integratedDivergence = 0.0;
  var integratedAdvection = 0.0;
  for (var level = 0u; level < LEVELS; level++) {
    let t = gridRead(GRID_TEMPERATURE + level, point);
    temperature[level] = t;
    east[level] = gridRead(GRID_WIND_EAST + level, point);
    north[level] = gridRead(GRID_WIND_NORTH + level, point);
    divergence[level] = gridRead(GRID_DIVERGENCE + level, point);
    advection[level] = east[level] * pressureEast + north[level] * pressureNorth;
    integratedDivergence += WIDTH * divergence[level];
    integratedAdvection += WIDTH * advection[level];
    interfaces[level + 1u] = integratedDivergence + integratedAdvection;
    weightedHumidity[level] = gridRead(GRID_VAPOR + level, point);
    let humidity = max(0.0, weightedHumidity[level] * inversePressureRatio);
    // Work with anomalies so the moist correction survives at small vapor concentrations.
    let moist = (REFERENCE_T + t) * GAS_CONTRAST * humidity;
    let cpChange = CP_CONTRAST * humidity;
    excess[level] = moist;
    virtualAnomaly[level] = t + moist;
    compressionalAnomaly[level] = (t + moist - REFERENCE_T * cpChange) / (1.0 + cpChange);
  }
  var geopotentialBelow = 0.0;
  for (var back = LEVELS; back > 0u; back--) {
    let level = back - 1u;
    let gasTemperature = GAS * excess[level];
    geopotential[level] = geopotentialBelow + gasTemperature * HYDRO_CENTER[level];
    geopotentialBelow += gasTemperature * HYDRO_FACE[level];
  }
  gridWrite(GRID_D_PRESSURE, point, -integratedAdvection);
  let wholeColumn = integratedDivergence + integratedAdvection;
  for (var face = 1u; face < LEVELS; face++) {
    interfaces[face] = f32(face) * WIDTH * wholeColumn - interfaces[face];
    gridWrite(GRID_SIGMA_VELOCITY + face - 1u, point, interfaces[face]);
  }
  var vaporFlux: Faces;
  for (var face = 1u; face < LEVELS; face++) {
    vaporFlux[face] = interfaces[face] * (weightedHumidity[face - 1u] + weightedHumidity[face]) * 0.5;
  }
  var momentumEast: Layers;
  var momentumNorth: Layers;
  var heatSource: Layers;
  let coriolis = coefficients[TABLE_CORIOLIS + latitude];
  for (var level = 0u; level < LEVELS; level++) {
    let absoluteVorticity = gridRead(GRID_VORTICITY + level, point) + coriolis;
    let u = east[level];
    let v = north[level];
    var pressureWork = 0.0;
    var totalWork = 0.0;
    for (var above = 0u; above <= level; above++) {
      let weight = select(HYDRO_FACE[level], HYDRO_CENTER[level], above == level);
      pressureWork += weight * advection[above];
      totalWork += weight * (advection[above] + divergence[above]);
    }
    momentumEast[level] = absoluteVorticity * v - GAS * virtualAnomaly[level] * pressureEast;
    momentumNorth[level] = -absoluteVorticity * u - GAS * virtualAnomaly[level] * pressureNorth;
    heatSource[level] = temperature[level] * divergence[level]
      + KAPPA * compressionalAnomaly[level] * (advection[level] - totalWork)
      + (KAPPA * REFERENCE_T) * (advection[level] - pressureWork);
    gridWrite(GRID_POTENTIAL + level, point, geopotential[level] + (u * u + v * v) * 0.5);
    gridWrite(GRID_HEAT_EAST + level, point, u * temperature[level]);
    gridWrite(GRID_HEAT_NORTH + level, point, v * temperature[level]);
    gridWrite(GRID_VAPOR_EAST + level, point, u * weightedHumidity[level]);
    gridWrite(GRID_VAPOR_NORTH + level, point, v * weightedHumidity[level]);
    gridWrite(GRID_VAPOR_VERTICAL + level, point, (vaporFlux[level] - vaporFlux[level + 1u]) / WIDTH);
  }
  for (var upper = 0u; upper < LEVELS - 1u; upper++) {
    let lower = upper + 1u;
    let factor = interfaces[lower] / (2.0 * WIDTH);
    let u = factor * (east[lower] - east[upper]);
    let v = factor * (north[lower] - north[upper]);
    let t = factor * (temperature[lower] - temperature[upper]);
    momentumEast[upper] -= u;
    momentumEast[lower] -= u;
    momentumNorth[upper] -= v;
    momentumNorth[lower] -= v;
    heatSource[upper] -= t;
    heatSource[lower] -= t;
  }
  for (var level = 0u; level < LEVELS; level++) {
    gridWrite(GRID_MOMENTUM_EAST + level, point, momentumEast[level]);
    gridWrite(GRID_MOMENTUM_NORTH + level, point, momentumNorth[level]);
    gridWrite(GRID_HEAT_SOURCE + level, point, heatSource[level]);
  }
}
`
