/** Solve Kuo convection and dry adjustment using the shared boundary and radiation fields. */
export const stockColumnConvectionWgsl = /* wgsl */`
// Saturation returns specific humidity, its derivative and the pressure correction.
fn saturation(t: f32, p: f32, divide: bool, priorCorrection: f32) -> vec3<f32> {
  let offset = t - TETENS_OFFSET;
  let capped = min(RATIO * TETENS_PRESSURE * exp(TETENS_COEFFICIENT * (t - TRIPLE) / offset) / p, RATIO);
  let denominator = 1.0 - (1.0 / RATIO - 1.0) * capped;
  let correction = 1.0 / denominator;
  let q = select(capped * correction, capped / denominator, divide);
  let derivative = TETENS_DERIVATIVE * q * select(correction, priorCorrection, priorCorrection > 0.0) / (offset * offset);
  return vec3(q, derivative, correction);
}

struct Parcel {
  temperature: f32,
  humidity: f32,
  saturationHumidity: f32,
  correction: f32,
  saturated: bool,
}

fn liftParcel(t: f32, q: f32, p: f32, priorCorrection: f32) -> Parcel {
  let first = saturation(t, p, priorCorrection > 0.0, priorCorrection);
  if (q <= first.x) { return Parcel(0.0, 0.0, 0.0, 0.0, false); }
  let heating = select(VAPORIZATION, SUBLIMATION, t < TRIPLE) / moistCp(q);
  let removed = (q - first.x) / (1.0 + heating * first.y);
  let nextT = t + heating * removed;
  let nextQ = q - removed;
  let second = saturation(nextT, p, false, 0.0);
  let remainder = (nextQ - second.x) / (1.0 + heating * second.y);
  return Parcel(nextT + heating * remainder, nextQ - remainder, second.x, second.z, true);
}

struct ConvectionTargets {
  warming: Profile,
  moistening: Profile,
  heat: f32,
  water: f32,
  humiditySum: f32,
  count: u32,
}

fn addConvectionTarget(targets: ptr<function, ConvectionTargets>, l: u32, parcelT: f32, parcelQ: f32,
  sat: f32, t: f32, q: f32, mass: f32, cp: f32) {
  let dT = parcelT - t;
  let dQ = max(0.0, parcelQ - q);
  (*targets).warming[l] = dT;
  (*targets).moistening[l] = dQ;
  (*targets).heat += mass * cp * dT;
  (*targets).water += mass * dQ;
  (*targets).humiditySum += min(1.0, q / sat);
  (*targets).count++;
}

struct Thermal {
  t: Profile,
  q: Profile,
}

fn mixShallow(state: Thermal, pressure: f32, span: f32, top: u32, source: u32) -> Thermal {
  var mixingTop = top;
  for (var l = top + 1u; l < BOTTOM && pressure * SIGMA[l] < 70000.0; l++) { mixingTop = l; }
  let gain = 10.0 * span * (GRAVITY / GAS) * (GRAVITY / GAS);
  var waterExchange: Interfaces;
  var thetaExchange: Interfaces;
  var widths: Profile;
  var thetaCapacity: Profile;
  var theta: Profile;
  for (var l = 0u; l < LAYERS; l++) {
    widths[l] = WIDTH;
    thetaCapacity[l] = WIDTH * EXNER[l];
    theta[l] = state.t[l] / EXNER[l];
    if (l >= BOTTOM) { continue; }
    let face = f32(l + 1u) * WIDTH;
    let rate = face / ((state.t[l] + state.t[l + 1u]) * 0.5);
    let exchange = gain * (rate * rate) / WIDTH;
    if (l >= mixingTop && l < source) {
      waterExchange[l] = exchange;
    } else if (l + 1u == mixingTop) {
      let above = state.q[l] / saturation(state.t[l], pressure * SIGMA[l], false, 0.0).x;
      let below = state.q[l + 1u] / saturation(state.t[l + 1u], pressure * SIGMA[l + 1u], false, 0.0).x;
      waterExchange[l] = exchange * abs((above - 0.8) / 0.2 * (below - above));
    }
    thetaExchange[l] = waterExchange[l] * FACE_EXNER[l];
  }
  var result = Thermal(diffuse(theta, thetaCapacity, thetaExchange), diffuse(state.q, widths, waterExchange));
  for (var l = 0u; l < LAYERS; l++) { result.t[l] *= EXNER[l]; }
  return result;
}

// Return net downward flux at the interface from both radiation bands.
fn radiativeNet(face: u32, point: u32) -> f32 {
  let lw = take(FACES + face, point) - take(face, point);
  let sw = take(SW_OUTPUT + FACES + face, point) - take(SW_OUTPUT + face, point);
  return sw + lw;
}

// Each thread can finish its own dry adjustment. The following dispatch reads the grid-wide failure flag.
fn dryAdjustment(initial: Thermal) -> Thermal {
  var candidate = initial;
  var theta: Profile;
  for (var l = 0u; l < LAYERS; l++) { theta[l] = candidate.t[l] / DRY_EXNER[l]; }
  for (var iteration = 0u; iteration <= 2u * LAYERS; iteration++) {
    var bottom = BOTTOM;
    while (bottom > 0u && theta[bottom - 1u] >= theta[bottom]) { bottom--; }
    if (bottom == 0u) { return candidate; }
    var top = bottom - 1u;
    var weight = DRY_HEAT[bottom] + DRY_HEAT[top];
    var heat = DRY_HEAT[bottom] * theta[bottom] + DRY_HEAT[top] * theta[top];
    var mass = DRY_WIDTH[bottom] + DRY_WIDTH[top];
    var vapor = DRY_WIDTH[bottom] * candidate.q[bottom] + DRY_WIDTH[top] * candidate.q[top];
    while (top > 0u && theta[top - 1u] < heat / weight) {
      top--;
      weight += DRY_HEAT[top];
      heat += DRY_HEAT[top] * theta[top];
      mass += DRY_WIDTH[top];
      vapor += DRY_WIDTH[top] * candidate.q[top];
    }
    let mixedTheta = heat / weight;
    let mixedQ = vapor / mass;
    for (var l = top; l <= bottom; l++) {
      theta[l] = mixedTheta;
      candidate.t[l] = mixedTheta * DRY_EXNER[l];
      candidate.q[l] = mixedQ;
    }
  }
  atomicOr(&failedDry, 1u);
  return initial;
}

@compute @workgroup_size(COLUMN_WORKGROUP)
fn columnConvection(@builtin(global_invocation_id) id: vec3u) {
  let point = id.x;
  if (point >= POINTS) { return; }
  let pressure = input(PRESSURE + LAYERS, point);
  let mass = pressure * WIDTH / GRAVITY;
  let span = columnParams[0u];
  var state: Thermal;
  var baseQ: Profile;
  var supply: Profile;
  var convectiveRain: Profile;
  var flags: Profile;
  for (var l = 0u; l < LAYERS; l++) {
    baseQ[l] = input(VAPOR + l, point);
    state.t[l] = take(col_mixedTemperature + l, point)
      + ((radiativeNet(l, point) - radiativeNet(l + 1u, point)) / (mass * moistCp(baseQ[l]))) * span;
    state.q[l] = take(col_mixedHumidity + l, point);
    supply[l] = take(col_supply + l, point);
  }
  var targets: ConvectionTargets;
  var parcel: Parcel;
  var source = LAYERS;
  var top = BOTTOM;
  let liftedSkinT = surfaceInput(0u, point) * EXNER[BOTTOM];
  if (supply[BOTTOM] > 0.0 && liftedSkinT > state.t[BOTTOM]) {
    let sat = saturation(state.t[BOTTOM], pressure * SIGMA[BOTTOM], true, 0.0).x;
    let liftedSkinQ = surfaceInput(1u, point) * min(1.0, state.q[BOTTOM] / sat);
    parcel = liftParcel(liftedSkinT, liftedSkinQ, pressure * SIGMA[BOTTOM], 0.0);
    if (parcel.saturated) {
      addConvectionTarget(&targets, BOTTOM, parcel.temperature, sat, sat, state.t[BOTTOM], state.q[BOTTOM], mass, moistCp(baseQ[BOTTOM]));
    }
  }
  for (var l = BOTTOM; !parcel.saturated && l > 0u; l--) {
    if (supply[l] <= 0.0) { continue; }
    let above = l - 1u;
    let lifted = liftParcel(state.t[l] * LIFT_FACTOR[above], state.q[l], pressure * SIGMA[above], 0.0);
    if (!lifted.saturated || lifted.temperature <= state.t[above]) { continue; }
    parcel = lifted;
    source = l;
    top = above;
    let sat = saturation(state.t[top], pressure * SIGMA[top], true, 0.0).x;
    addConvectionTarget(&targets, top, parcel.temperature, sat, sat, state.t[top], state.q[top], mass, moistCp(baseQ[top]));
    let equilibrated = liftParcel(state.t[source], state.q[source], pressure * SIGMA[source], parcel.correction);
    if (equilibrated.saturated) {
      addConvectionTarget(&targets, source, equilibrated.temperature, equilibrated.humidity, equilibrated.saturationHumidity,
        state.t[source], state.q[source], mass, moistCp(baseQ[source]));
    }
  }
  if (parcel.saturated) {
    for (var l = top; l > 0u; l--) {
      let above = l - 1u;
      let lifted = liftParcel(parcel.temperature * LIFT_FACTOR[above], parcel.humidity, pressure * SIGMA[above], 0.0);
      if (!lifted.saturated || lifted.temperature <= state.t[above]) { break; }
      parcel = lifted;
      top = above;
      let sat = saturation(state.t[top], pressure * SIGMA[top], true, 0.0).x;
      addConvectionTarget(&targets, top, parcel.temperature, sat, sat, state.t[top], state.q[top], mass, moistCp(baseQ[top]));
    }
    let bottom = min(BOTTOM, source);
    var available = 0.0;
    for (var l = bottom + 1u; l > top; l--) { available += supply[l - 1u]; }
    if (available <= 0.0 || pressure * SIGMA[top] > 999999.0) {
      state = mixShallow(state, pressure, span, top, source);
    } else {
      let meanHumidity = targets.humiditySum / f32(targets.count);
      let dry = 1.0 - meanHumidity;
      let beta = select(1.0, dry * dry * dry, meanHumidity >= 0.0);
      var heatFraction = 0.0;
      var moistureFraction = 0.0;
      if (targets.heat > 0.0) { heatFraction = available * (1.0 - beta) * VAPORIZATION / targets.heat; }
      if (targets.water > 0.0) { moistureFraction = available * beta / targets.water; }
      for (var l = top; l <= bottom; l++) {
        let warming = heatFraction * targets.warming[l];
        state.t[l] += warming;
        state.q[l] = baseQ[l] + moistureFraction * targets.moistening[l] - input(col_transport + l, point) / mass;
        convectiveRain[l] = warming * mass * moistCp(baseQ[l]) / VAPORIZATION;
        if (convectiveRain[l] > 0.0) { flags[l] = select(1.0, 2.0, l == top && SIGMA[l] < 0.4); }
      }
    }
  }
  let adjusted = dryAdjustment(state);
  for (var l = 0u; l < LAYERS; l++) {
    put(col_convectedTemperature + l, point, state.t[l]);
    put(col_convectedHumidity + l, point, state.q[l]);
    put(col_adjustedTemperature + l, point, adjusted.t[l]);
    put(col_adjustedHumidity + l, point, adjusted.q[l]);
    put(col_rainSource + l, point, convectiveRain[l]);
    put(col_cloudFlags + l, point, flags[l]);
  }
}
`
