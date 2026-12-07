/** Run each Fourier and latitude stage across all active spectral planes. */
export const stockAdiabaticTransformsWgsl = /* wgsl */`
@group(0) @binding(0) var<storage, read> coefficients: array<f32>;
@group(0) @binding(1) var<storage, read> sourceSpectra: array<vec2<f32>>;
@group(0) @binding(2) var<storage, read_write> gridFields: array<f32>;
@group(0) @binding(3) var<storage, read_write> longitudeSeries: array<vec2<f32>>;
@group(0) @binding(4) var<storage, read_write> tendencySpectra: array<vec2<f32>>;
override COLUMN_WRITEBACK: u32 = 0u;
override FORECAST: u32 = 0u;
override WIND_GROUPS: u32 = 0u;
override SCALAR_BATCH: u32 = 0u;

fn rotate(value: vec2<f32>) -> vec2<f32> { return vec2(-value.y, value.x); }
fn gridRead(field: u32, point: u32) -> f32 { return gridFields[field * POINTS + point]; }
fn gridWrite(field: u32, point: u32, value: f32) { gridFields[field * POINTS + point] = value; }
fn storedSpectrum(field: u32, mode: u32) -> vec2<f32> {
  if (WIND_GROUPS == 2u) { return tendencySpectra[(END_WINDS + field) * MODES + mode]; }
  if (FORECAST != 0u) { return tendencySpectra[field * MODES + mode]; }
  return sourceSpectra[field * MODES + mode];
}
fn seriesAt(field: u32, latitude: u32, order: u32) -> u32 { return field * ROWS + latitude * ORDERS + order; }
fn pair(offset: u32) -> vec2<f32> { return vec2(coefficients[offset], coefficients[offset + 1u]); }

fn reconstructField(channel: u32) -> u32 {
  if (FORECAST == 0u || channel == 0u) { return channel; }
  if (channel <= LEVELS) { return GRID_TEMPERATURE + channel - 1u; }
  if (channel <= 2u * LEVELS) { return GRID_VAPOR + channel - 1u - LEVELS; }
  if (channel <= 3u * LEVELS) { return GRID_FORECAST_RATES + channel - 1u - 2u * LEVELS; }
  return GRID_WIND_EAST + channel - 1u - 3u * LEVELS;
}

fn latitudeTerm(field: u32, mode: u32, degree: u32, latitude: u32) -> vec2<f32> {
  let at = latitude * MODES + mode;
  if (WIND_GROUPS != 0u) {
    let group = field / (2u * LEVELS);
    let level = field % LEVELS;
    let start = group * 2u * LEVELS + level;
    let stream = storedSpectrum(start, mode);
    let potential = storedSpectrum(start + LEVELS, mode);
    let inverse = coefficients[TABLE_INVERSE_LAPLACIAN + degree];
    let east = coefficients[TABLE_EAST + at];
    let north = coefficients[TABLE_NORTH + at];
    if (field % (2u * LEVELS) < LEVELS) { return inverse * (east * rotate(potential) - north * stream); }
    return inverse * (north * potential + east * rotate(stream));
  }
  if (field < SPECTRAL_FIELDS) {
    return coefficients[TABLE_SCALAR + at] * storedSpectrum(field, mode);
  }
  if (field >= GRID_FORECAST_RATES) {
    return coefficients[TABLE_SCALAR + at] * storedSpectrum(SPECTRAL_FIELDS + field - GRID_FORECAST_RATES, mode);
  }
  let gradientEast = coefficients[TABLE_EAST + at];
  let gradientNorth = coefficients[TABLE_NORTH + at];
  if (field == GRID_P_EAST) { return gradientEast * rotate(storedSpectrum(0u, mode)); }
  if (field == GRID_P_NORTH) { return gradientNorth * storedSpectrum(0u, mode); }
  let level = (field - GRID_WIND_EAST) % LEVELS;
  let stream = storedSpectrum(GRID_VORTICITY + level, mode);
  let potential = storedSpectrum(GRID_DIVERGENCE + level, mode);
  let inverse = coefficients[TABLE_INVERSE_LAPLACIAN + degree];
  if (field < GRID_WIND_NORTH) {
    return inverse * (gradientEast * rotate(potential) - gradientNorth * stream);
  }
  return inverse * (gradientNorth * potential + gradientEast * rotate(stream));
}

@compute @workgroup_size(GROUP_SIZE)
fn reconstructLatitudes(@builtin(global_invocation_id) id: vec3<u32>) {
  let row = id.x;
  let field = reconstructField(id.y);
  if (row >= ROWS) { return; }
  let latitude = row / ORDERS;
  let order = row % ORDERS;
  var parts: array<vec2<f32>, 4>;
  for (var degree = order; degree < ORDERS; degree++) {
    let mode = degree * (degree + 1u) / 2u + order;
    parts[degree % 4u] += latitudeTerm(field, mode, degree, latitude);
  }
  longitudeSeries[id.y * ROWS + row] = (parts[0u] + parts[1u]) + (parts[2u] + parts[3u]);
}

@compute @workgroup_size(GROUP_SIZE)
fn reconstructLongitudes(@builtin(global_invocation_id) id: vec3<u32>) {
  let point = id.x;
  let field = reconstructField(id.y);
  if (point >= POINTS) { return; }
  let latitude = point / LONGITUDES;
  let longitude = point % LONGITUDES;
  var parts: array<f32, 4>;
  parts[0u] = longitudeSeries[seriesAt(id.y, latitude, 0u)].x;
  for (var order = 1u; order < ORDERS; order++) {
    let phase = pair(TABLE_INVERSE_PHASE + 2u * (order * LONGITUDES + longitude));
    let value = longitudeSeries[seriesAt(id.y, latitude, order)];
    parts[order % 4u] += 2.0 * (value.x * phase.x - value.y * phase.y);
  }
  gridWrite(field, point, (parts[0u] + parts[1u]) + (parts[2u] + parts[3u]));
}

@compute @workgroup_size(GROUP_SIZE)
fn projectLongitudes(@builtin(global_invocation_id) id: vec3<u32>) {
  let row = id.x;
  let field = id.y;
  if (row >= ROWS) { return; }
  let latitude = row / ORDERS;
  let order = row % ORDERS;
  var parts: array<vec2<f32>, 4>;
  for (var longitude = 0u; longitude < LONGITUDES; longitude++) {
    let phase = pair(TABLE_FORWARD_PHASE + 2u * (longitude * ORDERS + order));
    let value = gridRead(GRID_D_PRESSURE + field, latitude * LONGITUDES + longitude);
    parts[longitude % 4u] += value * vec2(phase.x, -phase.y);
  }
  longitudeSeries[field * ROWS + row] = LONGITUDE_STEP * ((parts[0u] + parts[1u]) + (parts[2u] + parts[3u]));
}

fn fluxSeries(field: u32, latitude: u32, order: u32) -> vec2<f32> {
  return longitudeSeries[seriesAt(field - GRID_D_PRESSURE, latitude, order)];
}

fn divergence(east: vec2<f32>, north: vec2<f32>, e: f32, n: f32) -> vec2<f32> {
  return e * rotate(east) - n * north;
}

@compute @workgroup_size(GROUP_SIZE)
fn projectLatitudes(@builtin(global_invocation_id) id: vec3<u32>) {
  let mode = id.x;
  let field = id.y + COLUMN_WRITEBACK;
  if (mode >= MODES) { return; }
  let degree = u32(coefficients[TABLE_DEGREES + mode]);
  let order = u32(coefficients[TABLE_ORDERS + mode]);
  let level = (max(field, 1u) - 1u) % LEVELS;
  var scalar: array<vec2<f32>, 4>;
  var vector: array<vec2<f32>, 4>;
  for (var latitude = 0u; latitude < LATITUDES; latitude++) {
    let at = latitude * MODES + mode;
    let weight = coefficients[TABLE_WEIGHTED_SCALAR + at];
    let eastWeight = coefficients[TABLE_WEIGHTED_EAST + at];
    let northWeight = coefficients[TABLE_WEIGHTED_NORTH + at];
    let part = latitude % 4u;
    if (SCALAR_BATCH != 0u) {
      scalar[part] += weight * longitudeSeries[seriesAt(field, latitude, order)];
    } else if (COLUMN_WRITEBACK != 0u) {
      if (field < GRID_TEMPERATURE) {
        let east = longitudeSeries[seriesAt(level, latitude, order)];
        let north = longitudeSeries[seriesAt(LEVELS + level, latitude, order)];
        if (field < GRID_DIVERGENCE) {
          vector[part] += northWeight * east + eastWeight * rotate(north);
        } else {
          vector[part] += divergence(east, north, eastWeight, northWeight);
        }
      } else {
        let channel = select(3u * LEVELS, 2u * LEVELS, field < GRID_VAPOR);
        scalar[part] += weight * longitudeSeries[seriesAt(channel + level, latitude, order)];
      }
    } else if (field == 0u) {
      scalar[part] += weight * fluxSeries(GRID_D_PRESSURE, latitude, order);
    } else if (field < GRID_DIVERGENCE) {
      let east = fluxSeries(GRID_MOMENTUM_EAST + level, latitude, order);
      let north = fluxSeries(GRID_MOMENTUM_NORTH + level, latitude, order);
      vector[part] += northWeight * east + eastWeight * rotate(north);
    } else if (field < GRID_TEMPERATURE) {
      scalar[part] += weight * fluxSeries(GRID_POTENTIAL + level, latitude, order);
      vector[part] += divergence(fluxSeries(GRID_MOMENTUM_EAST + level, latitude, order),
        fluxSeries(GRID_MOMENTUM_NORTH + level, latitude, order), eastWeight, northWeight);
    } else if (field < GRID_VAPOR) {
      scalar[part] += weight * fluxSeries(GRID_HEAT_SOURCE + level, latitude, order);
      vector[part] += divergence(fluxSeries(GRID_HEAT_EAST + level, latitude, order),
        fluxSeries(GRID_HEAT_NORTH + level, latitude, order), eastWeight, northWeight);
    } else {
      scalar[part] += weight * fluxSeries(GRID_VAPOR_VERTICAL + level, latitude, order);
      vector[part] += divergence(fluxSeries(GRID_VAPOR_EAST + level, latitude, order),
        fluxSeries(GRID_VAPOR_NORTH + level, latitude, order), eastWeight, northWeight);
    }
  }
  let s = (scalar[0u] + scalar[1u]) + (scalar[2u] + scalar[3u]);
  let v = (vector[0u] + vector[1u]) + (vector[2u] + vector[3u]);
  var rate = s - v;
  if (field >= GRID_VORTICITY && field < GRID_DIVERGENCE) { rate = v; }
  if (field >= GRID_DIVERGENCE && field < GRID_TEMPERATURE) {
    rate = v - coefficients[TABLE_LAPLACIAN + degree] * s;
  }
  if (COLUMN_WRITEBACK != 0u) { rate = select(s, v, field < GRID_TEMPERATURE); }
  if (SCALAR_BATCH != 0u) { rate = s; }
  tendencySpectra[field * MODES + mode] = vec2(rate.x, select(rate.y, 0.0, order == 0u));
}
`
