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

float cloudDensity(vec3 p, int layer, float footprint, float level) {
  vec2 uv = vec2(atan(-p.z, p.x) * .15915494309, asin(clamp(p.y,-1.,1.)) * .31830988618) + .5;
  // Each pixel spans many atlas texels on a distant disc. Implicit
  // derivatives inside the ray-hit branch can select the base image.
  // Convert the spherical pixel footprint to equirectangular texels.
  float span = footprint * float(textureSize(cloudAtlas, 0).x) * .15915494309;
  float lod = log2(max(1., span / max(length(p.xz), .01)));
  vec2 pair = textureLod(cloudAtlas, uv, lod).rg;
  float a = pair[layer];
  float detail = 1. - smoothstep(.00032, .002, footprint);
  if (a <= .001 || detail <= 0.) return a;

  // Retain the weather envelope. Within it, break a translucent sheet into
  // denser towers and clear gaps. Use the same field on the solar ray.
  float n = bodyNoise(p * 570.);
  vec3 q = p * 1720. + 1.8 * n;
  float fine = 1. - smoothstep(.0001, .00042, footprint);
  if (layer == 1) {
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
    n += .64 * bodyNoise(q + .23 * level) * fine;
    if (footprint < .00018) {
      n += .5 * bodyNoise(p * 5200. + 2. * n) * (1. - smoothstep(.000045,.00018,footprint));
    }
    if (footprint < .000055) {
      n += .31 * bodyNoise(p * 17000. + 2. * n) * (1. - smoothstep(.000012,.000055,footprint));
    }
    if (footprint < .000014) {
      n += .19 * bodyNoise(p * 58000. + 1.3 * n) * (1. - smoothstep(.000003,.000014,footprint));
    }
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
      if (t > 0.) shadow *= 1. - (i == 0 ? .32 : .16) * cloudDensity(sampleDir, i, groundSpan, 0.);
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
    a *= smoothstep(0., shellHeights.x, abs(altitude - h));
    if (altitude < h) a *= 1. - smoothstep(.015, .05, t);
    float light = dot(p, sun);
    float day = smoothstep(-.055, .085, light);
    vec3 warm = mix(vec3(1.,.64,.43), vec3(.98,.995,1.), smoothstep(-.02,.24,light));
    vec3 cloud = mix(vec3(.026,.035,.061), warm * (.43 + .6*sqrt(max(0., light))), day);
    if (i == 0 && nearDeck > 0. && density > .005) {
      vec3 litSide = normalize(p + sun * shellHeights.x * .65);
      float facing = density - cloudDensity(litSide, 0, footprint, level);
      cloud *= 1. + nearDeck * (.16 * level + .38 * facing);
    }
    if (altitude < h) cloud *= .76;
    rgb = mix(rgb, cloud, a);
  }
  return rgb;
}
