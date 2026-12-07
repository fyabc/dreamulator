/** Apply stock surface exchange and boundary diffusion, one thread per column. */
export const stockColumnBoundaryWgsl = /* wgsl */`
const BOTTOM = LAYERS - 1u;
const FUSION: f32 = SUBLIMATION - VAPORIZATION;
@group(0) @binding(2) var<storage, read> columnParams: array<f32>;
@group(0) @binding(3) var<storage, read_write> failedDry: atomic<u32>;

alias Profile = array<f32, LAYERS>;
alias Interfaces = array<f32, LAYERS - 1u>;

fn put(field: u32, point: u32, value: f32) { fluxes[field * POINTS + point] = value; }
fn take(field: u32, point: u32) -> f32 { return fluxes[field * POINTS + point]; }
fn surfaceInput(field: u32, point: u32) -> f32 { return input(col_surface + field, point); }
fn moistCp(q: f32) -> f32 { return CP + (VAPOR_CP - CP) * q; }

// The implicit sweeps are shared with shallow convection.
fn diffuse(values: Profile, capacity: Profile, exchange: Interfaces) -> Profile {
  var means = values;
  var down: Interfaces;
  var effective = capacity[0u];
  for (var upper = 0u; upper < BOTTOM; upper++) {
    let lower = upper + 1u;
    let coupling = exchange[upper];
    down[upper] = coupling / (effective + coupling);
    let transferred = down[upper] * effective;
    effective = capacity[lower] + transferred;
    means[lower] += transferred / effective * (means[upper] - means[lower]);
  }
  for (var back = BOTTOM; back > 0u; back--) {
    means[back - 1u] += down[back - 1u] * (means[back] - means[back - 1u]);
  }
  return means;
}

fn louis(ri: f32, denominator: f32, momentum: bool) -> f32 {
  if (ri <= 0.0) { return 1.0 - select(15.0, 10.0, momentum) * ri / denominator; }
  let root = sqrt(1.0 + 5.0 * ri);
  return 1.0 / (1.0 + 5.0 * ri * select(3.0 * root, 2.0 / root, momentum));
}

@compute @workgroup_size(COLUMN_WORKGROUP)
fn columnBoundary(@builtin(global_invocation_id) id: vec3u) {
  let point = id.x;
  if (point >= POINTS) { return; }
  let pressure = input(PRESSURE + LAYERS, point);
  let span = columnParams[0u];
  let mass = pressure * WIDTH / GRAVITY;
  let skin = surfaceInput(0u, point);
  let surfaceQ = surfaceInput(1u, point);
  let surfaceFlags = u32(surfaceInput(5u, point));
  let land = (surfaceFlags & 1u) != 0u;
  let frozen = (surfaceFlags & 2u) != 0u;
  var t: Profile;
  var q: Profile;
  var u: Profile;
  var v: Profile;
  for (var l = 0u; l < LAYERS; l++) {
    t[l] = input(SW_TEMPERATURE + l, point);
    q[l] = input(VAPOR + l, point);
    u[l] = input(col_east + l, point);
    v[l] = input(col_north + l, point);
  }
  let potential = BOTTOM_POTENTIAL;
  let virtualAir = t[BOTTOM] * potential * (1.0 + VIRTUAL * q[BOTTOM]);
  let virtualDifference = surfaceInput(7u, point);
  let height = -GAS * (t[BOTTOM] + virtualAir) * LOG_BOTTOM_SIGMA / (2.0 * GRAVITY);
  let wind = max(1.0, length(vec2(u[BOTTOM], v[BOTTOM])));
  let roughRatio = height / surfaceInput(2u, point);
  let neutralRoot = 0.4 / log(1.0 + roughRatio);
  let neutral = neutralRoot * neutralRoot;
  let ri = GRAVITY * height * virtualDifference / (wind * wind * virtualAir);
  let denominator = 1.0 + 75.0 * neutral * sqrt(max(0.0, -ri) * (1.0 + roughRatio));
  let exchangeScale = span * GRAVITY / (GAS * skin * WIDTH);
  let momentumExposure = wind * neutral * louis(ri, denominator, true) * exchangeScale;
  var scalarSpeed = wind * neutral * louis(ri, denominator, false);
  if (ri <= 0.0 && !land) {
    let free = 0.0016 * pow(max(0.0, -virtualDifference), 1.0 / 3.0);
    scalarSpeed = pow(pow(wind * neutral, 1.25) + pow(free, 1.25), 0.8);
  }
  let nextU = u[BOTTOM] / (1.0 + momentumExposure);
  let nextV = v[BOTTOM] / (1.0 + momentumExposure);
  let loss = momentumExposure / (1.0 + momentumExposure);
  let work = ((u[BOTTOM] * loss) * (u[BOTTOM] + nextU) + (v[BOTTOM] * loss) * (v[BOTTOM] + nextV)) * 0.5;
  let bottomCp = moistCp(q[BOTTOM]);
  let scalarExposure = scalarSpeed * exchangeScale;
  let sensibleWarming = scalarExposure * surfaceInput(8u, point) / (1.0 + scalarExposure * potential);
  let vaporExposure = surfaceInput(3u, point) * scalarExposure;
  var added = max(0.0, surfaceQ - q[BOTTOM]) * vaporExposure / (1.0 + vaporExposure);
  let available = surfaceInput(4u, point);
  if (available >= 0.0) { added = min(added, available / mass * span / columnParams[1u]); }
  let evaporation = added * mass / span;
  put(col_exchange, point, sensibleWarming * mass * bottomCp / span);
  put(col_exchange + 1u, point, evaporation * select(VAPORIZATION, SUBLIMATION, land && frozen));
  put(col_exchange + 2u, point, evaporation);
  put(col_exchange + 3u, point, length(vec2(nextU, nextV)) * mass * momentumExposure / span);
  put(col_exchange + 4u, point, (t[BOTTOM] + sensibleWarming) * potential);
  t[BOTTOM] = t[BOTTOM] + sensibleWarming + work / bottomCp;
  q[BOTTOM] += added;
  u[BOTTOM] = nextU;
  v[BOTTOM] = nextV;

  var speed: Profile;
  var theta: Profile;
  var virtualTheta: Profile;
  var widths: Profile;
  var thetaCapacity: Profile;
  var kinetic: Profile;
  for (var l = 0u; l < LAYERS; l++) {
    speed[l] = length(vec2(u[l], v[l]));
    theta[l] = t[l] / EXNER[l];
    virtualTheta[l] = theta[l] * (1.0 + VIRTUAL * q[l]);
    widths[l] = WIDTH;
    thetaCapacity[l] = WIDTH * EXNER[l];
    kinetic[l] = speed[l] * speed[l] * 0.5;
  }
  var momentum: Interfaces;
  var scalar: Interfaces;
  var heat: Interfaces;
  for (var l = 0u; l < BOTTOM; l++) {
    let face = f32(l + 1u) * WIDTH;
    let spacing = SIGMA_SPACING[l];
    let shear = max(1.0, abs(speed[l + 1u] - speed[l])) / spacing;
    let ri = FACE_EXNER[l] * GAS * (virtualTheta[l] - virtualTheta[l + 1u]) / (face * shear * shear * spacing);
    let a = GRAVITY * face / (GAS * ((t[l] + t[l + 1u]) * 0.5));
    let scale = span * (a * a * a) * shear / spacing;
    let denominatorScale = 75.0 * SIMILARITY[l] * sqrt(max(0.0, -ri));
    let momentumLength = MOMENTUM_LENGTH_SQUARED[l];
    let scalarLength = SCALAR_LENGTH_SQUARED[l];
    momentum[l] = scale * momentumLength * louis(ri, 1.0 + denominatorScale * momentumLength, true);
    scalar[l] = scale * scalarLength * louis(ri, 1.0 + denominatorScale * scalarLength, false);
    heat[l] = scalar[l] * FACE_EXNER[l];
  }
  let mixedU = diffuse(u, widths, momentum);
  let mixedV = diffuse(v, widths, momentum);
  let mixedQ = diffuse(q, widths, scalar);
  let mixedTheta = diffuse(theta, thetaCapacity, heat);
  let mixedKinetic = diffuse(kinetic, widths, momentum);
  for (var l = 0u; l < LAYERS; l++) {
    let baseQ = input(VAPOR + l, point);
    let windLoss = ((u[l] - mixedU[l]) * (u[l] + mixedU[l]) + (v[l] - mixedV[l]) * (v[l] + mixedV[l])) * 0.5;
    let friction = (windLoss + (mixedKinetic[l] - kinetic[l]) * 0.5) / moistCp(baseQ);
    put(col_mixedTemperature + l, point, mixedTheta[l] * EXNER[l] + friction);
    put(col_mixedHumidity + l, point, mixedQ[l]);
    put(col_supply + l, point, input(col_transport + l, point) + (mixedQ[l] - baseQ) * pressure * WIDTH / GRAVITY);
    put(col_eastOut + l, point, mixedU[l]);
    put(col_northOut + l, point, mixedV[l]);
  }
}
`
