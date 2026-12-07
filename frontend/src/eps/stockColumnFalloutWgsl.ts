/** Solve stratiform condensation, fallout and the cloud handoff of one time step. */
export const stockColumnFalloutWgsl = /* wgsl */`
struct FallingPhase {
  rain: vec2<f32>,
  snow: vec2<f32>,
  heat: f32,
}

fn convertPhase(rain: vec2<f32>, snow: vec2<f32>, frozen: bool) -> FallingPhase {
  if (frozen && rain.x + rain.y > 0.0) { return FallingPhase(vec2(0.0), snow + rain, (rain.x + rain.y) * FUSION); }
  if (!frozen && snow.x + snow.y > 0.0) { return FallingPhase(rain + snow, vec2(0.0), -(snow.x + snow.y) * FUSION); }
  return FallingPhase(rain, snow, 0.0);
}

// Compute the cloud-water scale without losing the small increment in log(1 + water).
fn cloudScale(water: f32) -> f32 {
  if (water <= 1.1102230246251565e-16) { return 0.0; }
  if (water < 0.125) {
    let ratio = water / (2.0 + water);
    let square = ratio * ratio;
    return 1400.0 * ratio * (1.0 + square * (1.0 / 3.0 + square * (1.0 / 5.0 + square / 7.0)));
  }
  return 700.0 * log(1.0 + water);
}

@compute @workgroup_size(COLUMN_WORKGROUP)
fn columnFallout(@builtin(global_invocation_id) id: vec3u) {
  let point = id.x;
  if (point >= POINTS) { return; }
  let pressure = input(PRESSURE + LAYERS, point);
  let span = columnParams[0u];
  let mass = pressure * WIDTH / GRAVITY;
  let aborted = atomicLoad(&failedDry) != 0u;
  let coldLayers = u32(surfaceInput(6u, point));
  let coldSurface = (u32(surfaceInput(5u, point)) & 2u) != 0u;
  var temperature: Profile;
  var humidity: Profile;
  // The two streams keep stratiform and convective precipitation distinct.
  var rain = vec2<f32>(0.0);
  var snow = vec2<f32>(0.0);
  for (var l = 0u; l < LAYERS; l++) {
    let p = pressure * SIGMA[l];
    let cp = moistCp(input(VAPOR + l, point));
    var t = take(select(col_adjustedTemperature, col_convectedTemperature, aborted) + l, point);
    var q = take(select(col_adjustedHumidity, col_convectedHumidity, aborted) + l, point);
    let originalQ = q;
    var sat = saturation(t, p, false, 0.0);
    var stratiform = 0.0;
    if (q > sat.x) {
      let gain = VAPORIZATION / cp;
      for (var iteration = 0u; iteration < 2u; iteration++) {
        let condensed = (q - sat.x) / (1.0 + gain * sat.y);
        q -= condensed;
        t += gain * condensed;
        if (iteration == 0u) { sat = saturation(t, p, false, 0.0); }
      }
      stratiform = mass * max(0.0, originalQ - q);
    }
    rain += vec2(stratiform, take(col_rainSource + l, point));
    if (any(rain != vec2(0.0)) || any(snow != vec2(0.0))) {
      var phase = convertPhase(rain, snow, (coldLayers & (1u << l)) != 0u);
      var heat = phase.heat;
      if (l == BOTTOM) {
        phase = convertPhase(phase.rain, phase.snow, coldSurface);
        heat += phase.heat;
      }
      rain = phase.rain;
      snow = phase.snow;
      sat = saturation(t, p, false, 0.0);
      let deficit = sat.x - q;
      if (deficit > 0.0) {
        let rainCapacity = mass * 0.01 * deficit / (1.0 + VAPORIZATION / cp * sat.y);
        let snowCapacity = mass * 0.01 * deficit / (1.0 + SUBLIMATION / cp * sat.y);
        for (var stream = 0u; stream < 2u; stream++) {
          if (rain[stream] > 0.0) {
            let evaporated = min(rain[stream], rainCapacity);
            rain[stream] -= evaporated;
            q += evaporated / mass;
            heat -= evaporated * VAPORIZATION;
          }
        }
        for (var stream = 0u; stream < 2u; stream++) {
          if (snow[stream] > 0.0) {
            let evaporated = min(snow[stream], snowCapacity);
            snow[stream] -= evaporated;
            q += evaporated / mass;
            heat -= evaporated * SUBLIMATION;
          }
        }
      }
      t += heat / (mass * cp);
    }
    temperature[l] = t;
    humidity[l] = q;
    put(col_temperature + l, point, t);
    put(col_humidity + l, point, q);
    if (columnParams[3u + LAYERS] != 0.0) {
      put(col_dryEastRate + l, point, (take(col_eastOut + l, point) - input(col_east + l, point)) / span);
      put(col_dryNorthRate + l, point, (take(col_northOut + l, point) - input(col_north + l, point)) / span);
      put(col_dryHeatRate + l, point, (t - input(SW_TEMPERATURE + l, point)) / span);
    }
  }
  let convective = (rain.y + snow.y) / span;
  put(col_rain, point, convective);
  put(col_rain + 1u, point, (rain.x + snow.x) / span);
  put(col_rain + 2u, point, (snow.x + snow.y) / span);
  if (columnParams[3u + LAYERS] != 0.0) {
    let shortwave = take(SW_OUTPUT + FACES + LAYERS, point) - take(SW_OUTPUT + LAYERS, point);
    let longwave = take(FACES + LAYERS, point) - take(LAYERS, point);
    let netHeat = (shortwave + longwave) - take(col_exchange, point) - take(col_exchange + 1u, point);
    put(col_surfaceForcing, point, netHeat);
    put(col_surfaceForcing + 1u, point, take(col_exchange + 2u, point));
    put(col_surfaceForcing + 2u, point, convective + take(col_rain + 1u, point));
    put(col_surfaceForcing + 3u, point, take(col_rain + 2u, point));
    put(col_surfaceForcing + 4u, point, pressure);
    put(col_surfaceForcing + 5u, point, take(col_exchange + 3u, point));
    put(col_surfaceForcing + 6u, point, (take(SW_OUTPUT + FACES, point) - take(SW_OUTPUT, point)) - take(0u, point));
    put(col_surfaceForcing + 7u, point, take(col_exchange + 1u, point));
  }
  if (point == 0u) { put(col_status, point, select(0.0, 1.0, aborted)); }

  var vapor = 0.0;
  var convectiveCount = 0u;
  for (var back = LAYERS; back > 0u; back--) {
    let l = back - 1u;
    vapor += input(VAPOR + l, point) * WIDTH;
    convectiveCount += select(0u, 1u, take(col_cloudFlags + l, point) > 0.0);
  }
  let scale = cloudScale(vapor * pressure / GRAVITY);
  var convectiveCover = 0.05;
  var localCover = 0.05;
  let dailyRain = convective * columnParams[2u];
  if (dailyRain > 0.0) {
    convectiveCover = clamp(0.245 + 0.125 * log(dailyRain), 0.05, 0.8);
    if (convectiveCount > 0u) {
      localCover = -expMinusOne(log(1.0 - convectiveCover) / f32(convectiveCount));
    }
  }
  var bottomHeight = 0.0;
  for (var back = LAYERS; back > 0u; back--) {
    let l = back - 1u;
    let p = pressure * SIGMA[l];
    let sat = saturation(temperature[l], p, true, 0.0).x;
    let flag = take(col_cloudFlags + l, point);
    let anvil = select(0.0, 2.0 * max(0.0, convectiveCover - 0.3), flag == 2.0);
    let convection = select(0.0, min(1.0, localCover + anvil), flag > 0.0);
    let relativeHumidity = humidity[l] / sat * (1.0 - convection);
    let critical = columnParams[3u + l];
    let surplus = max(0.0, (relativeHumidity - critical) / (1.0 - critical));
    let cover = min(1.0, convection + surplus * surplus);
    let gasTemperature = GAS * input(SW_TEMPERATURE + l, point);
    let thickness = gasTemperature / GRAVITY * CLOUD_THICKNESS[l];
    var liquid = 0.0;
    if (cover > 0.0 && scale > 0.0) {
      let center = bottomHeight + 0.5 * thickness;
      liquid = max(1e-9, 0.00021 * exp(-center / scale) * gasTemperature / p);
    }
    bottomHeight += thickness;
    put(col_cloud + l, point, cover);
    put(col_liquid + l, point, liquid);
  }
}
`
