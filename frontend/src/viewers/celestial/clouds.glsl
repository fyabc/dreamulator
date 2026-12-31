// The video atlas is north-first, flipped on upload in both viewers.
// Body coordinates are +Y north, +X at longitude zero, -Z east.
uniform sampler2D cloudAtlas;
uniform vec2 shellHeights;

// Resolve azimuth before interpolation, including when the wind veers
// through +/- pi. A legacy atlas has no blue channel and uses zonal wisps.
vec2 windAt(ivec2 texel, ivec2 size) {
  texel.x = (texel.x + size.x) % size.x;
  texel.y = clamp(texel.y, 0, size.y - 1);
  float code = texelFetch(cloudAtlas, texel, 0).b * 255.;
  float angle = code > .5 ? (code - 128.) * .02473695 : 0.;
  return vec2(cos(angle), sin(angle));
}

vec3 cloudFlow(vec2 uv, vec3 p) {
  ivec2 size = textureSize(cloudAtlas, 0);
  vec2 xy = uv * vec2(size) - .5;
  ivec2 i = ivec2(floor(xy));
  vec2 t = fract(xy);
  vec2 w = mix(mix(windAt(i, size), windAt(i + ivec2(1,0), size), t.x),
               mix(windAt(i + ivec2(0,1), size), windAt(i + ivec2(1,1), size), t.x), t.y);
  vec3 east = vec3(p.z, 0., -p.x) / max(.0001, length(p.xz));
  return east * w.x + cross(p, east) * w.y;
}

// Rotate the noise lattice between scales. Offsets live in the body frame
// so a shadow and its cloud follow the same weather through a camera move.
const mat3 cloudTurn = mat3(.0, .8, .6, -.8, .36, -.48, -.6, -.48, .64);

// Compact Worley lobes. With jitter <= .38 and a support radius .62
// only the eight corners of the enclosing cell can contribute.
float cloudLobes(vec3 p) {
  vec3 cell = floor(p);
  vec3 f = fract(p);
  float d2 = .62 * .62;
  for (int i = 0; i < 8; i++) {
    vec3 corner = vec3(i & 1, (i >> 1) & 1, i >> 2);
    vec3 h = fract((cell + corner) * vec3(.1031, .1030, .0973));
    h += dot(h, h.yxz + 33.33);
    vec3 offset = .76 * (fract((h.xxy + h.yxx) * h.zyx) - .5);
    vec3 d = f - corner - offset;
    d2 = min(d2, dot(d, d));
  }
  return 1. - smoothstep(.03, .62 * .62, d2);
}

float cloudBanks(vec3 p, float footprint, float level) {
  vec3 q = cloudTurn * p * 84.;
  vec3 warp = vec3(bodyNoise(q), bodyNoise(q.yzx + 13.), bodyNoise(q.zxy - 7.));
  q = cloudTurn * (q * 2.13 + 1.08 * warp);
  float n = 1.08 * warp.x;
  float amplitude = 1.;
  float span = footprint * 179.;
  // The last octave is only resolved on the way through the deck. Roll
  // off before the pixel spans a cell, including its local distortion.
  for (int j = 0; j < 8; j++) {
    if (span >= .9) break;
    float puff = bodyNoise(q + level * .13);
    float shape = puff;
    if ((j == 1 || j == 3) && span < .48) {
      // The sharper lobe edges need to fade earlier than the parent field.
      float edge = cloudLobes(q + .33 * puff) - .29;
      shape += .28 * edge * (1. - smoothstep(.1, .48, span));
    }
    n += amplitude * shape * (1. - smoothstep(.22, .9, span));
    q = cloudTurn * (q * 2.26 + puff * vec3(.73, -.45, .58));
    span *= 2.26;
    amplitude *= .8;
  }
  return n;
}

float cloudDensity(vec3 p, int layer, float footprint, float level) {
  vec2 uv = vec2(atan(-p.z, p.x) * .15915494309, asin(clamp(p.y,-1.,1.)) * .31830988618) + .5;
  // Each pixel spans many atlas texels on a distant disc. Implicit
  // derivatives inside the ray-hit branch can select the base image.
  // Convert the spherical pixel footprint to equirectangular texels.
  float span = footprint * float(textureSize(cloudAtlas, 0).x) * .15915494309;
  float lod = log2(max(1., span / max(length(p.xz), .01)));
  // Treat the low deck as an envelope. A magnified atlas texel would
  // otherwise show up as an isolated square tower in the close-up.
  float envelope = log2(max(1., float(textureSize(cloudAtlas, 0).x) / 768.));
  vec2 pair = textureLod(cloudAtlas, uv, layer == 0 ? max(lod, envelope) : lod).rg;
  float a = pair[layer];
  float detail = 1. - smoothstep(.00032, .002, footprint);
  if (a <= .001 || detail <= 0.) return a;

  // Retain the weather envelope. Within it, break a translucent sheet into
  // denser towers and clear gaps. Use the same field on the solar ray.
  float n;
  if (layer == 1) {
    n = bodyNoise(p * 570.);
    vec3 q = p * 1720. + 1.8 * n;
    float fine = 1. - smoothstep(.0001, .00042, footprint);
    vec3 along = cloudFlow(uv, p);
    float threads = 0.;
    for (int i = -2; i <= 2; ++i) threads += bodyNoise(q + float(i) * .63 * along);
    n = .45 * n + .36 * threads * fine;
    if (footprint < .00015) {
      vec3 plume = 3.9 * q + 2. * n;
      float silk = bodyNoise(plume - along) + bodyNoise(plume) + bodyNoise(plume + along);
      n += .31 * silk * (1. - smoothstep(.00003,.00015,footprint));
    }
  } else {
    n = .58 * cloudBanks(p, footprint, level);
  }
  float broken = clamp(a + (n * 5.2 - .48) * a * (1. - a), 0., 1.);
  // Thin, broken edges leave clear gaps when resolved instead of
  // spreading the subpixel haze floor over the entire landscape.
  broken *= mix(.42, 1., smoothstep(.04, .47, broken));
  return mix(a, broken, detail);
}

// Distances are in body radii. Solve around the local closest point on the ray
// so that an observer can be on either side of each deck.
float shellDistance(vec3 eye, vec3 ray, float h) {
  float b = dot(eye, ray);
  float c = dot(eye, eye) - (1. + h) * (1. + h);
  float disc = b*b - c;
  if (disc < 0.) return -1.;
  return -b + (c < 0. ? 1. : -1.) * sqrt(disc);
}

vec3 cloudView(vec3 base, vec3 eye, vec3 ray, float distanceToGround, vec3 sun, float sampleScale) {
  // Take derivatives before the per-pixel hit tests and divergent loop.
  // At a shell, a pixel spans angle * range along the tangent plane,
  // stretched by the inverse incidence cosine towards the limb.
  // Filter procedural detail for the delivered pixel, even when recording at a higher resolution.
  float pixelAngle = bodyFootprint(ray) * sampleScale;
  float altitude = length(eye) - 1.;
  float nearDeck = 1. - smoothstep(.018, .065, altitude);
  vec3 rgb = base;
  if (distanceToGround > 0.) {
    vec3 ground = eye + distanceToGround * ray;
    float daylight = smoothstep(0., .18, dot(ground, sun));
    float groundSpan = pixelAngle * distanceToGround / max(.01, abs(dot(ground, ray)));
    float shadow = 1.;
    for (int i=0; i<2; i++) {
      float t = shellDistance(ground, sun, shellHeights[i]);
      vec3 sampleDir = normalize(ground + t * sun);
      if (t > 0.) {
        float gap = shellHeights[i] + 1. - length(ground);
        float separation = smoothstep(0., shellHeights[i] * .35, gap);
        shadow *= 1. - separation * (i == 0 ? .32 : .16) * cloudDensity(sampleDir, i, groundSpan, 0.);
      }
    }
    rgb *= mix(1., shadow, daylight * smoothstep(0., shellHeights.x, altitude));
  }
  // Integrate the low deck as three slices only at close range. Split
  // optical depth (not alpha), so adding slices does not triple opacity.
  bool descending = dot(eye, ray) < 0.;
  for (int pass=0; pass<4; pass++) {
    int slice = descending ? pass : 3 - pass;
    int i = slice == 3 ? 1 : 0;
    float level = i == 0 ? float(slice - 1) : 0.;
    float fraction = level == 0. ? (i == 0 ? 1. - .58 * nearDeck : 1.) : .29 * nearDeck;
    if (fraction <= 0.) continue;
    float h = shellHeights[i] * (1. + .19 * level);
    float t = shellDistance(eye, ray, h);
    if (t <= 0. || (distanceToGround > 0. && t >= distanceToGround)) continue;
    vec3 p = normalize(eye + t * ray);
    float footprint = pixelAngle * t / max(.01, abs(dot(p, ray)));
    float density = cloudDensity(p, i, footprint, level);
    // The last few kilometres of a descent resolve individual slices.
    // Soften saturated cores before converting density to optical depth,
    // otherwise even a thin slice turns into a solid white patch.
    float closeUp = 1. - smoothstep(0., 4. * shellHeights.x, t);
    density *= 1. - .34 * closeUp * density;
    float a = 1. - pow(max(.0001, 1. - density), fraction);
    // Fade the intersected fraction of a deck into mountain slopes.
    if (distanceToGround > 0.) {
      float clearance = (distanceToGround - t) * abs(dot(p, ray));
      a *= smoothstep(0., shellHeights[i] * .35, clearance);
    }
    a *= smoothstep(0., shellHeights.x, abs(altitude - h));
    if (altitude < h) a *= 1. - smoothstep(.015, .05, t);
    float light = dot(p, sun);
    float day = smoothstep(-.055, .085, light);
    vec3 warm = mix(vec3(1.,.64,.43), vec3(.98,.995,1.), smoothstep(-.02,.24,light));
    vec3 cloud = mix(vec3(.026,.035,.061), warm * (.43 + .6*sqrt(max(0., light))), day);
    float relief = 1. - smoothstep(.00025, .0012, footprint);
    if (i == 0 && relief > 0. && density > .005) {
      vec3 litSide = normalize(p + sun * shellHeights.x * 1.2);
      float facing = density - cloudDensity(litSide, 0, footprint, level);
      cloud *= 1. + nearDeck * .16 * level + relief * (.27 * facing - .05);
    }
    if (altitude < h) cloud *= .76;
    rgb = mix(rgb, cloud, a);
  }
  return rgb;
}
