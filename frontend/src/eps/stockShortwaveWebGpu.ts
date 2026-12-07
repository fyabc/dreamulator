import { stockShortwaveCloudCoefficients as cloud, stockShortwaveStandardAirColumnKgPerM2 } from './stockShortwave'

/** Add the stock two-band shortwave kernel to the shared radiation bindings. */
export function stockShortwaveShader(workgroupSize: number, extra: number, outlet: number) {
  return /* wgsl */`
const SW_TEMPERATURE = ${extra}u;
const SW_COVER = SW_TEMPERATURE + LAYERS;
const SW_LIQUID = SW_COVER + LAYERS;
const SW_SURFACE = SW_LIQUID + LAYERS;
const SW_OUTPUT = ${outlet}u;

// The returned pair contains reflectance and transmittance in that order.
fn cloudTransfer(depth: f32, cosine: f32, visible: bool) -> vec2<f32> {
  if (depth == 0.0) { return vec2(0.0, 1.0); }
  let angle = sqrt(cosine);
  if (visible) {
    let transmitted = 1.0 / (1.0 + ${cloud.visibleBackscatter} * depth / angle);
    return vec2(1.0 - transmitted, transmitted);
  }
  let absorption = clamp(${cloud.nearInfraredAbsorption} * cosine * cosine * (log(1000.0) - log(depth)), 1e-4, 1.0);
  let backscatter = ${cloud.nearInfraredBackscatter} * angle / log(3.0 + 0.1 * depth) * (1.0 - absorption);
  let attenuation = sqrt(absorption * (absorption + 2.0 * backscatter));
  let effective = min(25.0, depth * attenuation / cosine);
  let escaped = exp(-effective);
  let lost = -expMinusOne(-2.0 * effective);
  let denominator = attenuation * (1.0 + escaped * escaped) + (absorption + backscatter) * lost;
  return vec2(backscatter * lost / denominator, 2.0 * attenuation * escaped / denominator);
}

fn solarGas(path: f32, fraction: f32, visible: bool) -> f32 {
  if (visible) {
    let uvPath = 103.6 * path;
    let absorbed = 0.02118 * path / (1.0 + 0.042 * path + 0.000323 * path * path)
      + 1.082 * path / pow(1.0 + 138.6 * path, 0.805) + 0.0658 * path / (1.0 + uvPath * uvPath * uvPath);
    return 1.0 - absorbed / fraction;
  }
  let absorbed = 2.9 * path / (pow(1.0 + 141.5 * path, 0.635) + 5.925 * path);
  return 1.0 - absorbed / fraction;
}

@compute @workgroup_size(${workgroupSize})
fn shortwaveMain(@builtin(global_invocation_id) id: vec3<u32>) {
  let point = id.x;
  if (point >= POINTS) { return; }
  let incident = input(SW_SURFACE, point);
  var upward: array<f32, FACES>;
  var downward: array<f32, FACES>;
  if (incident > 0.0) {
    let cosine = input(SW_SURFACE + 1u, point);
    let visibleFraction = input(SW_SURFACE + 2u, point);
    let nearInfraredFraction = input(SW_SURFACE + 6u, point);
    let gravity = input(SURFACE + 2u, point);
    let massFactor = input(SW_SURFACE + 5u, point) * (input(PRESSURE + LAYERS, point) / gravity) / ${stockShortwaveStandardAirColumnKgPerM2};
    let directRayleigh = -expMinusOne(massFactor * log(1.0 - 0.219 / (1.0 + 0.816 * cosine)));
    let diffuseRayleigh = -expMinusOne(massFactor * ${Math.log1p(-0.144)});
    let airMass = 35.0 / sqrt(1.0 + 1224.0 * cosine * cosine);
    var cloudDepth: array<f32, LAYERS>;
    var cover: array<f32, LAYERS>;
    var aboveClear: array<f32, FACES>;
    var solarWater: array<f32, FACES>;
    var solarOzone: array<f32, FACES>;
    aboveClear[0] = 1.0;
    for (var layer = 0u; layer < LAYERS; layer++) {
      let upper = input(PRESSURE + layer, point);
      let lower = input(PRESSURE + layer + 1u, point);
      let mass = (lower - upper) / gravity;
      let weightedMass = mass * ((upper + lower) * 0.5 / 100000.0);
      solarWater[layer + 1u] = solarWater[layer] + 0.1 * input(VAPOR + layer, point) * weightedMass
        * sqrt(273.0 / input(SW_TEMPERATURE + layer, point));
      solarOzone[layer + 1u] = solarOzone[layer] + (100.0 / 2.14) * input(OZONE + layer, point) * mass;
      cover[layer] = input(SW_COVER + layer, point);
      aboveClear[layer + 1u] = aboveClear[layer] * (1.0 - cover[layer]);
      if (cover[layer] > 0.0) {
        let liquid = min(1.0, input(SW_LIQUID + layer, point));
        cloudDepth[layer] = 2.0 * pow(log2(1000.0 * liquid + 1.5) * ${Math.LOG10E * Math.LN2}, 3.9);
      }
    }
    for (var band = 0u; band < 2u; band++) {
      let visible = band == 0u;
      let fraction = select(nearInfraredFraction, visibleFraction, visible);
      let albedo = input(SW_SURFACE + 3u + band, point);
      let diffuseAirMass = select(1.66, 1.9, visible);
      var gasPath: array<f32, FACES>;
      var beam: array<f32, FACES>;
      for (var face = 1u; face < FACES; face++) {
        gasPath[face] = select(solarWater[face], solarOzone[face], visible);
        beam[face] = beam[face - 1u] + (gasPath[face] - gasPath[face - 1u])
          * (diffuseAirMass + (airMass - diffuseAirMass) * aboveClear[face - 1u]);
      }
      var transDown: array<f32, FACES>;
      var transUp: array<f32, FACES>;
      for (var face = 0u; face < FACES; face++) {
        transDown[face] = solarGas(beam[face], fraction, visible);
        transUp[face] = solarGas(beam[LAYERS] + diffuseAirMass * (gasPath[LAYERS] - gasPath[face]), fraction, visible);
      }
      var fromAbove: array<vec2<f32>, LAYERS>;
      var fromBelow: array<vec2<f32>, LAYERS>;
      var directDown: array<f32, FACES>;
      var upperReflectance: array<f32, FACES>;
      directDown[0] = incident * fraction;
      for (var layer = 0u; layer < LAYERS; layer++) {
        let direct = cloudTransfer(cloudDepth[layer], cosine, visible);
        let diffuse = cloudTransfer(cloudDepth[layer], 0.5, visible);
        let clear = aboveClear[layer];
        let cloudy = cover[layer];
        var downReflectance = cloudy * (clear * direct.x + (1.0 - clear) * diffuse.x);
        var upReflectance = cloudy * diffuse.x;
        let gasDown = transDown[layer + 1u] / transDown[layer];
        let gasUp = transUp[layer] / transUp[layer + 1u];
        if (visible) {
          if (layer == LAYERS - 1u) {
            downReflectance += directRayleigh * aboveClear[LAYERS] + diffuseRayleigh * (1.0 - aboveClear[LAYERS] - cloudy);
            upReflectance += diffuseRayleigh * (1.0 - cloudy);
          }
          fromAbove[layer] = vec2(downReflectance, 1.0 - (1.0 - gasDown) * (1.0 - cloudy) - downReflectance);
          fromBelow[layer] = vec2(upReflectance, 1.0 - (1.0 - gasUp) * (1.0 - cloudy) - upReflectance);
        } else {
          let cloudDown = clear * direct.y + (1.0 - clear) * diffuse.y;
          fromAbove[layer] = vec2(downReflectance, gasDown * (1.0 - cloudy) + cloudDown * cloudy);
          fromBelow[layer] = vec2(upReflectance, gasUp * (1.0 - cloudy) + diffuse.y * cloudy);
        }
        let feedback = 1.0 - upperReflectance[layer] * fromBelow[layer].x;
        directDown[layer + 1u] = directDown[layer] * fromAbove[layer].y / feedback;
        upperReflectance[layer + 1u] = fromBelow[layer].x
          + fromBelow[layer].y * upperReflectance[layer] * fromAbove[layer].y / feedback;
      }
      var directReflectance = albedo;
      var diffuseReflectance = albedo;
      for (var reverse = 0u; reverse < FACES; reverse++) {
        let face = LAYERS - reverse;
        let intensity = directDown[face] / (1.0 - upperReflectance[face] * diffuseReflectance);
        downward[face] += intensity;
        upward[face] += intensity * directReflectance;
        if (face == 0u) { break; }
        let above = fromAbove[face - 1u];
        let below = fromBelow[face - 1u];
        let returnFactor = below.y / (1.0 - diffuseReflectance * below.x);
        directReflectance = above.x + above.y * directReflectance * returnFactor;
        diffuseReflectance = below.x + below.y * diffuseReflectance * returnFactor;
      }
    }
  }
  for (var face = 0u; face < FACES; face++) {
    fluxes[(SW_OUTPUT + face) * POINTS + point] = upward[face];
    fluxes[(SW_OUTPUT + FACES + face) * POINTS + point] = downward[face];
  }
}`
}
