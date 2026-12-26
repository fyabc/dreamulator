float bodyHash(vec3 p) {
  p = fract(p * vec3(.1031, .1030, .0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.x + p.y) * p.z);
}

float bodyNoise(vec3 p) {
  vec3 i = floor(p), t = fract(p);
  t = t * t * (3.0 - 2.0 * t);
  vec3 x = vec3(1,0,0), y = x.zxy, z = x.yzx;
  return mix(
    mix(mix(bodyHash(i), bodyHash(i+x), t.x), mix(bodyHash(i+y), bodyHash(i+x+y), t.x), t.y),
    mix(mix(bodyHash(i+z), bodyHash(i+x+z), t.x), mix(bodyHash(i+y+z), bodyHash(i+x+y+z), t.x), t.y),
    t.z) - .5;
}

vec3 giantAlbedo(vec3 p, float footprint) {
  // Fade details below a pixel before they shimmer at the limb or on zoom.
  float detail = 1. - smoothstep(.005, .023, footprint);
  float belts = 1. - smoothstep(.045, .18, footprint);
  // An oval vortex deflects neighbouring jets. The feature stays fixed in
  // the rotating body frame, including at the longitude seam.
  vec2 oval = (p.zy - vec2(0.,.32)) * vec2(5.,10.);
  float distance2 = dot(oval, oval);
  float storm = exp(-distance2) * step(p.x, 0.);
  float twist = 2.9 * storm;
  p.zy = vec2(0.,.32) + mat2(cos(twist),sin(twist),-sin(twist),cos(twist)) * oval / vec2(5.,10.);
  // Warp the belts on a sphere so the pattern has no longitude seam.
  vec3 q = p * vec3(9., 24., 9.);
  float large = bodyNoise(q);
  float curl = bodyNoise(q * 2.4 + 1.8 * large) * belts;
  float wisps = detail > 0. ? bodyNoise(q * 5.8 + 2.4 * curl) * detail : 0.;
  if (footprint < .005) wisps += .33 * bodyNoise(q * 14. + 2. * wisps) * (1. - smoothstep(.001,.005,footprint));
  float lat = p.y + (.047 * large + .022 * curl + .009 * wisps) * (1. - p.y*p.y);
  float jet = sin(29. * lat + 1.8 * sin(9. * lat)) + .48 * sin(61. * lat + .7);
  float stripes = (.22 * sin(137. * lat + curl) + .13 * sin(238. * lat)) * detail;
  float band = smoothstep(-1.2, 1.05, (jet + stripes + .55 * wisps) * belts);
  vec3 cloud = mix(vec3(.63,.34,.15), vec3(1.,.87,.67), band);
  cloud = mix(cloud, vec3(.90,.41,.20) + .23 * curl, storm * belts);
  cloud += (.09 * large + .12 * curl + .11 * wisps + .13 * stripes);
  cloud = mix(cloud, vec3(.59,.48,.39), smoothstep(.62, 1., abs(p.y)) * .75);
  return cloud;
}

// Body-fixed reflectance or photosphere emission. The offline baker calls
// this same function without observer lighting or any atmosphere in the way.
vec3 bodyAlbedo(vec3 p, float kind, vec3 tint, float footprint, vec3 convection) {
  if (kind == 1.) return giantAlbedo(p, footprint);
  if (kind == 2.) {
    vec3 bands = giantAlbedo(p, footprint);
    return tint * (.82 + .36 * bands.g);
  }
  float broad = bodyNoise(p * 8.);
  float fine = 1. - smoothstep(.008,.06,footprint);
  if (kind == 3.) {
    // Multiscale photospheric granulation and sparse darker active regions.
    // Advect only fine granulation. Large active regions stay fixed to the star.
    float granules = fine * bodyNoise(p * 42. + broad + convection);
    if (footprint < .016) granules += .72 * bodyNoise(p * 155. - 1.7 * convection) * (1. - smoothstep(.003,.016,footprint));
    float spot = smoothstep(.31,.48,broad + .26 * granules);
    return tint * (1. + .12 * broad + .34 * granules - .41 * spot);
  }
  // No terrain data: subtle mineral variation only, no invented coastlines.
  return tint * (1. + .29 * broad + .15 * fine * bodyNoise(p * 36.));
}

float bodyFootprint(vec3 p) {
  return max(length(dFdx(p)), length(dFdy(p)));
}

vec3 bodyLighting(vec3 albedo, float mu, float sun, float kind, float atmosphere) {
  if (kind == 3.) {
    // A warm limb and a brighter core retain the stellar tint at high exposure.
    float limb = sqrt(max(mu, 0.));
    return albedo * mix(vec3(.73, .49, .35), vec3(1.14), limb);
  }
  // Broad terminator penumbra and forward-lit limb. Keep the night side
  // dark in space. Foreground air is applied separately by the observer.
  float daylight = smoothstep(-.065, .095, sun);
  float direct = .32 + .79 * sqrt(max(0.,sun));
  float rim = atmosphere * pow(1. - clamp(mu,0.,1.), 3.);
  vec3 shaded = mix(vec3(.022,.024,.040), albedo * direct, daylight);
  return clamp(shaded + rim * vec3(.46,.53,.65) * smoothstep(-.10,.28,sun), 0., 1.);
}

vec3 bodySurface(vec3 p, float mu, float sun, float kind, vec3 tint, float atmosphere, vec3 convection) {
  float footprint = bodyFootprint(p);
  vec3 albedo = bodyAlbedo(p, kind, tint, footprint, convection);
  // Small stellar disks overexpose before photospheric detail is resolved.
  if (kind == 3.) {
    float glare = smoothstep(.008, .042, footprint * max(mu, .12));
    albedo = mix(albedo, mix(tint, vec3(1.), .82) * 1.28, glare);
  }
  return bodyLighting(albedo, mu, sun, kind, atmosphere);
}
