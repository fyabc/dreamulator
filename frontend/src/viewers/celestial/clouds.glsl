// The video atlas is north-first, flipped on upload in both viewers.
// Body coordinates are +Y north, +X at longitude zero, -Z east.
uniform sampler2D cloudAtlas;
uniform vec2 shellHeights;

float opacityAt(vec3 p, int layer, bool fine) {
  vec2 uv = vec2(atan(-p.z, p.x) * 0.15915494309, asin(clamp(p.y,-1.,1.)) * 0.31830988618) + .5;
  // Cesium clamps at the image border. Interpolate across the date line too.
  float edge = abs(uv.x - .5) * 2.;
  float weight = .5 * max(0., 1. - (1. - edge) * float(textureSize(cloudAtlas, 0).x));
  vec2 pair = texture(cloudAtlas, uv).rg;
  if (weight > 0.) pair = mix(pair, texture(cloudAtlas, vec2(1. - uv.x, uv.y)).rg, weight);
  float a = pair[layer];
  // Resolve sub-texel wisps only under magnification. The same coordinates
  // feed the sun ray. Zero and fully opaque pixels never change coverage.
  if (!fine) return a;
  float footprint = bodyFootprint(p);
  float detail = 1. - smoothstep(.00025, .0016, footprint);
  if (detail > 0. && a > .01 && a < .99) {
    float n = bodyNoise(p * 540.);
    n += .62 * bodyNoise(p * 1430.) * (1. - smoothstep(.0002, .00065, footprint));
    if (footprint < .0002) n += .37 * bodyNoise(p * 4950.) * (1. - smoothstep(.00005,.0002,footprint));
    a += 1.6 * detail * n * a * (1. - a);
  }
  return clamp(a, 0., 1.);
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

vec3 cloudView(vec3 base, vec3 eye, vec3 ray, float distanceToGround, vec3 sun) {
  float altitude = length(eye) - 1.;
  // Fade the projection near each shell. A single image cannot resolve a
  // cloud from within, or represent ground-level visibility inside a cloud.
  vec3 rgb = base;
  if (distanceToGround > 0.) {
    vec3 ground = eye + distanceToGround * ray;
    float daylight = smoothstep(0., .18, dot(ground, sun));
    float shadow = 1.;
    for (int i=0; i<2; i++) {
      float t = shellDistance(ground, sun, shellHeights[i]);
      if (t > 0.) shadow *= 1. - (i == 0 ? .32 : .16) * opacityAt(normalize(ground + t * sun), i, false);
    }
    rgb *= mix(1., shadow, daylight * smoothstep(0., shellHeights.x, altitude));
  }
  for (int pass=0; pass<2; pass++) {
    int i = altitude < shellHeights.x ? 1 - pass : pass;
    float h = shellHeights[i];
    float t = shellDistance(eye, ray, h);
    if (t <= 0. || (distanceToGround > 0. && t >= distanceToGround)) continue;
    vec3 p = normalize(eye + t * ray);
    float a = opacityAt(p, i, true) * smoothstep(0., .55 * shellHeights.x, abs(altitude - h));
    if (altitude < h) a *= 1. - smoothstep(.015, .05, t);
    float light = dot(p, sun);
    float day = smoothstep(-.055, .085, light);
    vec3 warm = mix(vec3(1.,.64,.43), vec3(.98,.995,1.), smoothstep(-.02,.24,light));
    vec3 cloud = mix(vec3(.026,.035,.061), warm * (.43 + .6*sqrt(max(0., light))), day);
    if (altitude < h) cloud *= .78;
    rgb = mix(rgb, cloud, a);
  }
  return rgb;
}
